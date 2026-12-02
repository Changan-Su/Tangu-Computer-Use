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
let bounds = { x: 10, y: 10, w: 90, h: 60 };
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
    const root = { pid: wrongPid ? 51 : 50, windowId: 12, rootRef: '@w9', appName: 'Fixture',
      title: 'Demo', kind: 'window', framePoints: { ...bounds }, scaleFactor: 1, isOnscreen: true };
    const result = cmd === 'listRoots' ? [root] : cmd === 'act' ? { outcome: 'worked' } : {
      lookId: 'sample', window: root, outline: { role: 'Window' },
      image: { jpegBase64: 'Zg==', mimeType: 'image/png', width: bounds.w, height: bounds.h },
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
  let intercepted = false;
  await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { windowsBackend } from './src/vendor/platform/windows/backend.ts';
      export { WindowsHelperClient, windowsHelper } from './src/vendor/platform/windows/helper.ts';
      export { executeFind, executeObserve, executeWaitFor, executeAct } from './src/vendor/bridge.ts';
      export { render } from './src/tools.ts';
    ` },
    outfile: out, platform: 'node', bundle: true, format: 'esm',
    banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    define: { 'process.env.TANGU_HOME': JSON.stringify(dir) },
    plugins: [{ name: 'sample-helper', setup(b) {
      b.onResolve({ filter: /platform\/index\.ts$/ }, () => ({ path: 'platform', namespace: 'windows-platform' }));
      b.onLoad({ filter: /.*/, namespace: 'windows-platform' }, () => ({ resolveDir: process.cwd(),
        contents: "import {windowsBackend} from './src/vendor/platform/windows/backend.ts'; export const currentPlatformBackend = {...windowsBackend, ensureReady:async(_,state)=>state};" }));
      b.onResolve({ filter: /^node:child_process$/ }, args => {
        if (!/[/\\]windows[/\\]helper\.ts$/.test(args.importer)) return;
        intercepted = true;
        return { path: 'helper', namespace: 'fixture' };
      });
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const spawn = (...args) => globalThis.spawnSampleTestHelper(...args)' }));
    } }],
  });
  assert.ok(intercepted, 'the mock transport must replace the native helper before executing the test');
  const { windowsBackend, WindowsHelperClient, windowsHelper, executeFind, executeObserve, executeWaitFor, executeAct, render } = await import(pathToFileURL(out).href);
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
  // Exercise normal bridge/tool entry points. The shared helper must receive no wait-generated look,
  // whether the isolated frame changes, times out, or a model cancels eight consecutive slow reads.
  stall = false;
  const main = clients[1];
  const ctx = { cwd: dir, foregroundAllowed: true };
  const observe = root => executeObserve('', { root, mode: 'pixels' }, undefined, undefined, ctx);
  const wait = (id, timeoutMs, signal) => executeWaitFor('', { stateId: id, visualChange: true, timeoutMs }, signal, undefined, ctx);
  const roots = await executeFind('', { app: 'Fixture' }, undefined, undefined, ctx);
  const observed = await observe(roots.details.windows[0].windowRef);
  const baseId = observed.details.capture.stateId;
  const sharedLooks = () => main.requests.filter(req => req.cmd === 'look').length;
  const before = sharedLooks();
  bounds = { x: 280, y: 120, w: 150, h: 100 };
  const moved = await wait(baseId, 1000);
  assert.equal(moved.details.readOnly, true);
  assert.equal(moved.details.found, true);
  assert.equal(moved.details.capture, undefined);
  assert.equal(moved.details.stateId, undefined);
  const images = [];
  const reply = render(moved, { collectImage: img => images.push(img) });
  assert.match(reply, /Read-only Windows screenshot.*observe_ui/);
  assert.ok(!reply.includes('x / y for act_ui'));
  assert.equal(images.length, 1);
  assert.equal(sharedLooks(), before);
  await assert.rejects(executeAct('', { stateId: baseId, actions: [{action:'click',x:5,y:5}] }, undefined, undefined, ctx), /Windows screenshot geometry changed/);
  assert.equal(main.requests.filter(req => req.cmd === 'act').length, 0);

  const fresh = await observe(moved.details.root.ref);
  const freshId = fresh.details.capture.stateId;
  const afterFreshObservation = sharedLooks();
  const unchanged = await wait(freshId, 130);
  assert.equal(sharedLooks(), afterFreshObservation);
  assert.equal(unchanged.details.timedOut, true);
  assert.equal(unchanged.details.stateId, undefined);
  const beforeCancel = sharedLooks();
  stall = true;
  for (let i = 0; i < 8; i++) {
    const ctrl = new AbortController();
    const dispatched = new Promise(resolve => { blocked = resolve; });
    const pending = assert.rejects(wait(freshId, 1000, ctrl.signal), /abort/i);
    await dispatched;
    ctrl.abort();
    await pending;
  }
  assert.equal(sharedLooks(), beforeCancel);
  stall = false;
  await windowsHelper.command('diagnostics');
  assert.equal(main.requests.at(-1).cmd, 'diagnostics');
  await executeAct('', { stateId: freshId, actions: [{action:'click',x:5,y:5}] }, undefined, undefined, ctx);
  assert.equal(main.requests.filter(req => req.cmd === 'act').length, 1);
  windowsHelper.dispose();
  console.log('PASS Windows wait previews, moved-window geometry, fresh-state actions and eight cancelled private readers.');
} finally {
  delete globalThis.spawnSampleTestHelper;
  await rm(dir, { recursive: true, force: true });
}
