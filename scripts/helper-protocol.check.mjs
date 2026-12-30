// Exercise the native negotiation without launching an app or opening a socket.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { nativeProtocolVersion, runtimeProtocolVersion } from './helper-protocol.mjs';

const current = runtimeProtocolVersion();
assert.ok(current >= 27, `DSH observation requires protocol 27 (client requests ${current})`);
assert.equal(nativeProtocolVersion(), current, 'native and runtime protocol versions must agree');

if (process.platform !== 'darwin') {
  console.log('SKIP native macOS protocol negotiation');
  process.exit(0);
}

const dir = mkdtempSync(path.join(tmpdir(), 'cu-wire-protocol-'));
try {
  const probe = path.join(dir, 'main.swift');
  const binary = path.join(dir, 'protocol-check');
  const commands = ['diagnostics', 'look', 'act', 'actBatch', 'recordSubscribe'];
  writeFileSync(probe, `
    import Foundation
    for cmd in ${JSON.stringify(commands)} {
        let versions: [Int?] = [nil, 27, 26, 25, 24, 23, ${current + 1}, ${current}, nil]
        for version in versions {
            var request: [String: Any] = ["cmd": cmd]
            if let version { request["protocolVersion"] = version }
            let wire = MacosWireProtocol(request: request)
            print("\\(wire.rawValue):\\(wire.windowBoundKeys):\\(wire.literalWindowKeys):\\(wire.supportsCommittedWindowText)")
        }
    }
  `);
  execFileSync('xcrun', ['swiftc', '-module-cache-path', path.join(dir, 'cache'),
    'native/macos/wire_protocol.swift', probe, '-o', binary], { stdio: 'inherit' });
  const result = execFileSync(binary, { encoding: 'utf8' }).trim().split('\n');
  const legacy = '23:false:false:false';
  const expected = [legacy, '27:true:true:true', '26:true:true:true', '25:true:true:false',
    '24:true:false:false', legacy, legacy, `${current}:true:true:true`, legacy];
  assert.deepEqual(result, commands.flatMap(() => expected));
  console.log(`PASS protocols 23 through ${current} negotiate input capabilities per request`);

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
  for (const version of [23, 24, 25, 26, current]) {
    fixture.version = version;
    fixture.requests.length = 0;
    const client = new MacosHelperClient();
    const repair = [];
    client.installBundledHelper = async () => { repair.push('install'); };
    client.restart = async () => { repair.push('restart'); fixture.version = current; };
    const expectedRepair = version === current ? [] : ['install', 'restart'];
    assert.equal((await client.ensureProtocol()).protocolVersion, current);
    assert.deepEqual(repair, expectedRepair);
    assert.equal((await client.ensureProtocol()).protocolVersion, current);
    assert.deepEqual(repair, expectedRepair, 'a negotiated daemon stays running');
    for (const cmd of ['look', 'act', 'actBatch']) {
      await client.command(cmd, { protocolVersion: 23 });
    }
    assert.ok(fixture.requests.every(packet => packet.protocolVersion === current));
  }
  console.log(`PASS protocol ${current} client repairs older installs and keeps a compatible daemon running`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
