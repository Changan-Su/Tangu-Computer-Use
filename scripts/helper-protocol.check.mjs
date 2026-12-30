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
assert.equal(current, 28, 'DSH input requires protocol 28');
assert.equal(nativeProtocolVersion(), current, 'native and runtime protocol versions must agree');

if (process.platform !== 'darwin') {
  console.log('SKIP native macOS protocol negotiation');
  process.exit(0);
}

const dir = mkdtempSync(path.join(tmpdir(), 'cu-wire-protocol-'));
try {
  const probe = path.join(dir, 'main.swift');
  const binary = path.join(dir, 'protocol-check');
  const commands = ['diagnostics', 'listRoots', 'listWindows', 'look', 'windowImage', 'act', 'actBatch', 'recordSubscribe'];
  writeFileSync(probe, `
    import Foundation
    for cmd in ${JSON.stringify(commands)} {
        let versions: [Int?] = [nil, 27, 26, 25, 24, 23, ${current + 1}, ${current}, nil]
        for version in versions {
            var request: [String: Any] = ["cmd": cmd]
            if let version { request["protocolVersion"] = version }
            let wire = MacosWireProtocol(request: request)
            print("\\(wire.rawValue):\\(wire.windowBoundKeys):\\(wire.literalWindowKeys):\\(wire.supportsCommittedWindowText):\\(wire.usesDSHObservation):\\(wire.usesDSHInput)")
        }
    }
  `);
  execFileSync('xcrun', ['swiftc', '-module-cache-path', path.join(dir, 'cache'),
    'native/macos/wire_protocol.swift', probe, '-o', binary], { stdio: 'inherit' });
  const result = execFileSync(binary, { encoding: 'utf8' }).trim().split('\n');
  const legacy = '23:false:false:false:false:false';
  const expected = [legacy, '27:true:true:true:true:false', '26:true:true:true:false:false',
    '25:true:true:false:false:false', '24:true:false:false:false:false', legacy, legacy,
    '28:true:true:true:true:true', legacy];
  assert.deepEqual(result, commands.flatMap(() => expected));
  console.log(`PASS protocols 23 through ${current} negotiate input capabilities per request`);

  // Run the real client packet and version check against an in-memory transport.
  async function clientBundle(external) {
    const clientModule = path.join(dir, external ? 'external.mjs' : 'client.mjs');
    await build({
      stdin: { contents: "export { MacosHelperClient, HELPER_APP_EXECUTABLE_PATH } from './src/vendor/platform/macos/helper.ts'; export { fixture } from 'node:net';", resolveDir: process.cwd() },
      outfile: clientModule, bundle: true, platform: 'node', format: 'esm',
      define: { 'process.env.PI_CU_SOCKET_PATH': external ? JSON.stringify(path.join(dir, 'external.sock')) : 'undefined' },
      plugins: [{
        name: 'fixture-transport',
        setup(b) {
          b.onResolve({ filter: /helper-path\.mjs$/ }, () => ({ path: 'app', namespace: 'fixture' }));
          b.onLoad({ filter: /^app$/, namespace: 'fixture' }, () => ({
            contents: `export const resolveMacosHelperAppPath = () => ${JSON.stringify(path.join(dir, 'helper.app'))};`,
          }));
          b.onResolve({ filter: /^node:net$/ }, () => ({ path: 'net', namespace: 'fixture' }));
          b.onLoad({ filter: /^net$/, namespace: 'fixture' }, () => ({ contents: `
            import { EventEmitter } from 'node:events';
            export const fixture = { version: 23, requests: [] };
            function createConnection() {
              const socket = Object.assign(new EventEmitter(), {
                setEncoding() {}, end() {}, destroy() {},
                write(line) {
                  const request = JSON.parse(line);
                  fixture.requests.push(request);
                  const protocolVersion = request.protocolVersion <= fixture.version ? request.protocolVersion : 23;
                  const result = { protocolVersion, executablePath: fixture.executablePath };
                  socket.emit('data', JSON.stringify({ id: request.id, ok: true, result }) + '\\n');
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
    return import(pathToFileURL(clientModule).href);
  }
  const { MacosHelperClient, fixture } = await clientBundle(false);
  for (const version of [23, 24, 25, 26, 27, current]) {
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

  const external = await clientBundle(true);
  const client = new external.MacosHelperClient();
  const repairs = [];
  client.installBundledHelper = async () => { repairs.push('install'); };
  client.restart = async () => { repairs.push('restart'); };
  client.launchDaemon = async () => { repairs.push('launch'); };
  await client.ensureInstalled();
  for (const version of [23, 27]) {
    external.fixture.version = version;
    await assert.rejects(client.ensureProtocol(), /External helper socket .*requires protocol 28/);
    await assert.rejects(client.command('act', {}), /External helper socket .*requires protocol 28/);
  }
  external.fixture.version = current;
  external.fixture.executablePath = path.join(dir, 'other.app', 'Contents', 'MacOS', 'bridge');
  await assert.rejects(client.command('actBatch', {}), /External helper socket .*requires protocol 28/);
  assert.ok(external.fixture.requests.every(packet => packet.cmd === 'diagnostics'));
  assert.deepEqual(repairs, [], 'an external socket never triggers installation, launch or restart');
  external.fixture.executablePath = external.HELPER_APP_EXECUTABLE_PATH;
  assert.equal((await client.ensureProtocol()).protocolVersion, current);
  await client.command('act', { protocolVersion: 27 });
  assert.equal(external.fixture.requests.at(-1).protocolVersion, current);
  console.log('PASS external sockets reject older daemons and the wrong executable before sending input');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
