// Exercise the native negotiation without launching an app or opening a socket.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runtimeProtocolVersion } from './helper-protocol.mjs';

if (process.platform !== 'darwin') {
  console.log('SKIP native macOS protocol negotiation');
  process.exit(0);
}

const dir = mkdtempSync(path.join(tmpdir(), 'cu-wire-protocol-'));
try {
  const probe = path.join(dir, 'main.swift');
  const binary = path.join(dir, 'protocol-check');
  const swift = readFileSync('native/macos/bridge.swift', 'utf8');
  const budget = swift.match(/static func rootObservationDuration[^]*?\n\t}/)?.[0];
  const threshold = swift.match(/static let pixelChangeThreshold = \d+/)?.[0];
  assert(budget && threshold);
  writeFileSync(probe, `
    import Foundation
    enum Probe {
        ${threshold}
        ${budget}
    }
    for pixels in [nil, -2, -1, 0, 12, Int.max] as [Int?] {
        precondition(Probe.rootObservationDuration(clickCompleted: 1, pixels: pixels, now: 1.5) == 0.40)
    }
    precondition(Probe.rootObservationDuration(clickCompleted: nil, pixels: 30, now: 1.5) == 0.40)
    precondition(abs(Probe.rootObservationDuration(clickCompleted: 1, pixels: 30, now: 1.15) - 0.25) < 0.0001)
    precondition(Probe.rootObservationDuration(clickCompleted: 1, pixels: 30, now: 2) == 0.12)
    let requests: [[String: Any]] = [
        ["cmd": "diagnostics"], ["cmd": "look"], ["cmd": "act"],
        ["cmd": "diagnostics", "protocolVersion": ${runtimeProtocolVersion()}],
        ["cmd": "act", "protocolVersion": ${runtimeProtocolVersion()}],
        ["cmd": "actBatch", "protocolVersion": ${runtimeProtocolVersion()}],
        ["cmd": "act", "protocolVersion": 25],
        ["cmd": "act", "protocolVersion": 24], ["cmd": "diagnostics", "protocolVersion": 24],
        ["cmd": "act", "protocolVersion": 23]
    ]
    for request in requests {
        let wire = MacosWireProtocol(request: request)
        print("\\(wire.rawValue):\\(wire.windowBoundKeys)")
    }
  `);
  execFileSync('xcrun', ['swiftc', '-module-cache-path', path.join(dir, 'cache'),
    'native/macos/wire_protocol.swift', probe, '-o', binary], { stdio: 'inherit' });
  const result = execFileSync(binary, { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(result, ['23:false', '23:false', '23:false', '26:true', '26:true', '26:true', '25:true', '24:true', '24:true', '23:false']);
  console.log('PASS protocols 23 through 26 negotiate per request');

  // Run the real client packet and version check against an in-memory transport.
  const clientModule = path.join(dir, 'client.mjs');
  await build({
    stdin: { contents: "export { MacosHelperClient } from './src/vendor/platform/macos/helper.ts'; export { fixture } from 'node:net';", resolveDir: process.cwd() },
    outfile: clientModule, bundle: true, platform: 'node', format: 'esm',
    define: { 'process.env.PI_CU_SOCKET_PATH': 'undefined' },
    plugins: [{
      name: 'fixture-transport',
      setup(b) {
        b.onResolve({ filter: /^node:net$/ }, () => ({ path: 'net', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
          import { EventEmitter } from 'node:events';
          export const fixture = { version: 23, requests: [] };
          function createConnection() {
            const socket = Object.assign(new EventEmitter(), {
              setEncoding() {}, end() {}, destroy() {},
              write(line) {
                const request = JSON.parse(line);
                fixture.requests.push(request);
                const protocolVersion = request.protocolVersion <= fixture.version ? request.protocolVersion : 23;
                socket.emit('data', JSON.stringify({ id: request.id, ok: true, result: { protocolVersion } }) + '\\n');
              },
            });
            queueMicrotask(() => socket.emit('connect'));
            return socket;
          }
          export default { createConnection };
        ` }));
      },
    }],
  });
  const { MacosHelperClient, fixture } = await import(pathToFileURL(clientModule).href);
  for (const version of [23, 24, 25]) {
    fixture.version = version;
    const client = new MacosHelperClient();
    const repair = [];
    client.installBundledHelper = async () => { repair.push('install'); };
    client.restart = async () => { repair.push('restart'); fixture.version = runtimeProtocolVersion(); };
    assert.equal((await client.ensureProtocol()).protocolVersion, runtimeProtocolVersion());
    assert.deepEqual(repair, ['install', 'restart']);
    assert.ok(fixture.requests.every(packet => packet.protocolVersion === runtimeProtocolVersion()));
    assert.equal((await client.ensureProtocol()).protocolVersion, runtimeProtocolVersion());
    assert.deepEqual(repair, ['install', 'restart'], 'a negotiated daemon stays running');
  }
  console.log('PASS protocol 26 client repairs older installs and keeps a compatible daemon running');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
