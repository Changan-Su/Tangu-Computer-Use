// Run the production Windows transport with an in-memory helper on every OS.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const clients = [];
let blocked;
let stall = false;
let wrongPid = false;
function spawnHelper(_exe, _args, options) {
  assert.equal(options.windowsHide, true);
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, killed: false,
    unref() {}, requests: [],
    kill() {
      child.killed = true;
      setImmediate(() => { child.exitCode = 1; child.emit('exit', 1); child.emit('close', 1); });
    },
  });
  child.stdin = new Writable({ write(chunk, _encoding, written) {
    const { id, cmd, args, protocolVersion } = JSON.parse(chunk);
    child.requests.push({ cmd, args });
    const root = { pid: wrongPid ? 51 : 50, windowId: 12, rootRef: '@w9' };
    const result = cmd === 'listRoots' ? [root] : {
      lookId: 'sample', window: root, outline: { role: 'Window' },
      image: { jpegBase64: 'Zg==', mimeType: 'image/png', width: 1, height: 1 },
    };
    written();
    if (cmd === 'look' && stall) blocked();
    else queueMicrotask(() => child.stdout.write(JSON.stringify({ id, ok: true, protocolVersion, result }) + '\n'));
  } });
  clients.push(child);
  return child;
}

const dir = await mkdtemp(path.join(tmpdir(), 'cu-sample-'));
try {
  globalThis.spawnSampleTestHelper = spawnHelper;
  const out = path.join(dir, 'sample.mjs');
  await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { windowsBackend } from './src/vendor/platform/windows/backend.ts';
      export { WindowsHelperClient, windowsHelper } from './src/vendor/platform/windows/helper.ts';
    ` },
    outfile: out, platform: 'node', bundle: true, format: 'esm',
    plugins: [{ name: 'sample-helper', setup(b) {
      b.onResolve({ filter: /^node:child_process$/ }, () => ({ path: 'helper', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const spawn = (...args) => globalThis.spawnSampleTestHelper(...args)' }));
    } }],
  });
  const { windowsBackend, WindowsHelperClient, windowsHelper } = await import(pathToFileURL(out).href);
  WindowsHelperClient.prototype.ensureInstalled = async () => {};
  const controller = new AbortController();
  const sample = () => windowsBackend.observe({
    sampleOnly: true, readText: 'never', target: { pid: 50, windowId: 12, windowRef: '@w3' },
  }, { signal: controller.signal });
  assert.equal((await sample()).window.rootRef, '@w3');
  assert.equal((await sample()).window.windowId, 12);
  assert.equal(clients.length, 1);
  assert.equal(clients[0].requests.at(-1).args.windowRef, '@w9');
  wrongPid = true;
  await assert.rejects(sample(), /no longer available/);
  assert.equal(clients[0].requests.at(-1).cmd, 'listRoots');
  wrongPid = false;
  stall = true;
  const dispatched = new Promise(resolve => { blocked = resolve; });
  const pending = assert.rejects(sample(), /closed|abort/i);
  await dispatched;
  controller.abort();
  await pending;
  assert.equal(clients[0].exitCode, 1, 'retired native sample before releasing the wait');
  await windowsHelper.command('diagnostics');
  assert.equal(clients.length, 2);
  assert.deepEqual(clients[1].requests.map(r => r.cmd), ['diagnostics']);
  windowsHelper.dispose();
  console.log('PASS Windows sampling reuses a private reader, validates the PID and window handle, and retires a cancelled read.');
} finally {
  delete globalThis.spawnSampleTestHelper;
  await rm(dir, { recursive: true, force: true });
}
