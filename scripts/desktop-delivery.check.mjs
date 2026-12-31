// Run the real observe/act and Mini recovery code against a local in-memory native backend.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { PNG } from 'pngjs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import net from 'node:net';

const dir = mkdtempSync(path.join(tmpdir(), 'cu-delivery-'));
try {
  const out = path.join(dir, 'delivery.mjs');
  await build({
    stdin: { contents: `
      export { executeFind, executeObserve, executeAct, executeWaitFor, shutdownComputerUseSession } from './src/vendor/bridge.ts';
      export { buildToolProvider, runEnsureApp, syncSettings } from './src/tools.ts';
      export { clickReceipt } from './src/backgroundRecovery.ts';
      export { withOverlayRun } from './src/overlayState.ts';
      export { jevRuntime } from './src/jevRun.ts';
      export { withActOutcome } from './src/actOutcome.ts';
      export { executionNote, foregroundNote } from './src/foregroundNote.ts';
      export { fixture } from './src/vendor/platform/index.ts';
      export { macosHelper } from './src/vendor/platform/macos/helper.ts';
    `, resolveDir: process.cwd() },
    outfile: out, platform: 'node', bundle: true, format: 'esm',
    define: { 'process.platform': '"darwin"', 'process.env.TANGU_HOME': JSON.stringify(dir) },
    banner: { js: "import { createRequire } from 'node:module';const require = createRequire(import.meta.url);" },
    plugins: [{
      name: 'fixture-native-backend',
      setup(b) {
        b.onResolve({ filter: /\/wheel\.ts$/ }, args => args.namespace === 'wheel-fixture' ? undefined : { path: 'wheel', namespace: 'wheel-fixture' });
        b.onLoad({ filter: /.*/, namespace: 'wheel-fixture' }, () => ({resolveDir: process.cwd(), contents: `
          import {fixture} from './src/vendor/platform/index.ts';
          export const wheelFix = async () => fixture.wheelFix ?? { sign: 1, gain: 1 };
          export { applyWheelFix } from './src/wheel.ts';
        `}));
        b.onResolve({ filter: /onboarding\.ts$/ }, () => ({path: 'onboarding', namespace: 'setup-fixture'}));
        b.onLoad({ filter: /.*/, namespace: 'setup-fixture' }, () => ({resolveDir: process.cwd(), contents: `
          import {fixture} from './src/vendor/platform/index.ts';
          export const autoInstallFailed = () => false;
          export const ensureHelperCurrent = async () => undefined;
          export const guideMissingPermissions = async () => fixture.permissions;
        `}));
        b.onResolve({ filter: /platform\/index\.ts$/ }, () => ({ path: 'platform', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          resolveDir: process.cwd(),
          contents: `
            import { parseLookResponse } from './src/vendor/outline.ts';
            const framePoints = { x: 0, y: 0, w: 100, h: 100 };
            const target = { appName: 'Fixture', bundleId: 'test.local', pid: 23, windowId: 44,
              kind: 'window', rootRef: 'cgwindow:23:44', title: 'Document', framePoints, isOnscreen: true, scaleFactor: 1 };
            export const fixture = { target, front: { pid: 99, windowId: 98 }, requests: [], activations: [],
              clickOutcome: 'unknown', frame: 0, repaint: false };
            let look = 0;
            export const currentPlatformBackend = {
              name: 'macos',
              ensureReady: async (_, ready) => {
                if (fixture.setupError) throw fixture.setupError;
                return ready;
              },
              isBrowserApp: (_app, id) => id === 'com.google.Chrome',
              isChromeFamilyApp: () => false,
              listApps: async () => {
                if (fixture.appError) throw fixture.appError;
                return [{ ...target, isFrontmost: fixture.front.pid === target.pid }];
              },
              listRoots: async () => fixture.sheet ? [target, fixture.sheet] : [target],
              waitFor: async request => fixture.semanticWait(request),
              getFrontmost: async () => fixture.front,
              activateWindow: async (request) => {
                fixture.activations.push(request);
                fixture.front = target;
                return true;
              },
              observe: async request => {
                fixture.trackObservation?.(request);
                await fixture.blockObservation?.(request);
                return parseLookResponse({
                lookId: 'look-' + ++look, window: fixture.capturedWindow ?? target,
                outline: fixture.outline ?? { role: 'AXWindow', title: 'Document', children: [{ role: 'AXTextArea', title: 'Body' }] },
                image: fixture.hideImage ? undefined : fixture.waitImage ?? { width: framePoints.w, height: framePoints.h, jpegBase64: 'Zg==', grid: { cols: 2, rows: 2, cell: 50, data: Buffer.alloc(4,fixture.frame).toString('base64') } }
                });
              },
              actBatch: async (requests) => {
                fixture.requests.push(...requests);
                return fixture.batchReply;
              },
              act: async (request, options) => {
                fixture.requests.push(request);
                fixture.receive?.(request);
                await fixture.answer?.(request, options);
                if (fixture.replies?.length) {
                  const reply = fixture.replies.shift();
                  if (reply instanceof Error) throw reply;
                  return reply;
                }
                if (fixture.repaint) fixture.frame = 255 - fixture.frame;
                return { outcome: request.action === 'click' ? fixture.clickOutcome : 'worked', performed: { delivery: request.params.delivery, verification: 'pixels' } };
              },
            };
          `,
        }));
      },
    }],
  });
  const { executeFind, executeObserve, executeAct, executeWaitFor, shutdownComputerUseSession, buildToolProvider, runEnsureApp, syncSettings, withOverlayRun, clickReceipt, jevRuntime, withActOutcome, executionNote, foregroundNote, fixture, macosHelper } =
    await import(pathToFileURL(out).href);
  const pctx = { cwd: dir, foregroundAllowed: true };
  const tcx = (runId, collectImage = () => true) => ({ runId, collectImage });
  const click = { action: 'click', x: 12, y: 20 };
  const type = { action: 'typeText', text: 'Example' };
  const failures = [];
  let casesRun = 0;
  // The chat replays mostly wait for repeated screenshots and share one in-memory window, so a plain run starts them in
  // separate processes next to the other cases. `--chat i/n` runs only that share of them, `--only text` those with it in the name.
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : '';
  const chatShare = process.argv.includes('--chat') ? process.argv[process.argv.indexOf('--chat') + 1].split('/').map(Number) : undefined;
  const shares = 6;
  const chatRuns = chatShare || only ? [] : Array.from({ length: shares }, (_, i) => new Promise((resolve) => {
    execFile(process.execPath, [fileURLToPath(import.meta.url), '--chat', `${i}/${shares}`], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ error, output: stdout + stderr }));
  }));
  async function check(name, test) {
    if (chatShare || !name.includes(only)) return;
    casesRun++;
    // Some cases start with discovery and a default-mode capture, bypassing observe().
    fixture.requests.length = 0;
    fixture.activations.length = 0;
    try { await withOverlayRun(name, test); console.log('PASS ' + name); }
    catch (error) { failures.push(error); console.error('FAIL ' + name, error); }
  }
  let chatCases = 0;
  async function checkChat(name, test) {
    if (!chatShare || !name.includes(only) || chatCases++ % chatShare[1] !== chatShare[0]) return;
    casesRun++;
    try { await withOverlayRun(name, test); console.log('PASS ' + name); }
    catch (error) { failures.push(error); console.error('FAIL ' + name, error); }
  }
  async function observe(bundleId, mode = 'visual') {
    fixture.target.bundleId = bundleId;
    fixture.requests.length = 0;
    fixture.activations.length = 0;
    const roots = await executeFind('', { bundleId }, undefined, undefined, pctx);
    const root = roots.details.windows[0].windowRef;
    const frame = await executeObserve('', { root, mode }, undefined, undefined, pctx);
    return { root, stateId: frame.details.capture.stateId, frame };
  }
  const act = (stateId, actions) => executeAct('', { stateId, actions }, undefined, undefined, pctx);

  await check('voice window: localized running name agrees with find_roots without weakening bundle or PID', async () => {
    fixture.target.appNames = ['播放器', 'Fixture Player'];
    const query = async params => (await executeFind('', params, undefined, undefined, pctx)).details.windows.map(w => w.pid);
    try {
      assert.deepEqual(await query({app:'播放器'}), [23]);
      assert.deepEqual(await query({app:'fixture player', bundleId:'test.local', pid:23}), [23]);
      assert.deepEqual(await query({app:'播放器', bundleId:'different'}), []);
      assert.deepEqual(await query({app:'播放器', pid:24}), []);
      assert.deepEqual(await query({app:'Player'}), []);
    } finally { delete fixture.target.appNames; }
  });

  await check('voice window: failed goal excludes further input from the same turn even in a mixed batch', async () => {
    const tools = buildToolProvider({ getScopeSettings: () => ({live_control:true}), isPluginEnabledSync: () => true }).tools();
    const ensure = tools.find(t => t.name === 'ensure_app'), action = tools.find(t => t.name === 'act_ui');
    const ctx = { ...tcx('voice-window'), userTurnId:'a', userTurnSignal:new AbortController().signal, cwd:dir,
      liveInput:{voice:true, said:['Open Fixture'], open:() => ({next:() => new Promise(() => {}),close() {}})},
      askModel:async () => assert.fail('unexpected plan'), say:async () => assert.fail('unexpected speech') };
    const { stateId } = await observe('test.local');
    const exhausted = {code:'computer_use_recovery_exhausted'};
    fixture.appError = Object.assign(new Error('private detail'), {code:'read_failed'});
    try { await assert.rejects(ensure.execute({app:'Fixture',goal:'Open Fixture'},ctx), exhausted); }
    finally { delete fixture.appError; }
    await assert.rejects(action.execute({stateId,actions:[click]},ctx), exhausted);
    assert.deepEqual(fixture.requests, []);
    await action.execute({stateId,actions:[click]}, {...ctx, userTurnId:'b',userTurnSignal:new AbortController().signal});
    assert.equal(fixture.requests.length, 1);
  });

  for (const mode of ['drift', 'raise', 'two alternatives', 'new page', 'new instruction']) {
    const runId = 'voice direct: ' + mode;
    await check(runId, async () => {
      const tools = buildToolProvider({ getScopeSettings: () => ({live_control:true}), isPluginEnabledSync: () => true }).tools();
      const ensure = tools.find(t => t.name === 'ensure_app'), action = tools.find(t => t.name === 'act_ui');
      const ctx = { ...tcx(runId), userTurnSignal:new AbortController().signal, cwd:dir, liveInput:{voice:true,open(){}}, say(){}, askModel(){} };
      const run = (stateId, x) => action.execute({stateId, actions:[{action:'click', x, y:230}]},ctx);
      const { framePoints } = fixture.target;
      const earlier = {...framePoints};
      const picture = data => ({width:1600,height:1140,jpegBase64:'Zg==',grid:{cols:80,rows:57,cell:20,data:data.toString('base64')}});
      const grid = Buffer.alloc(80 * 57, 180);
      Object.assign(framePoints,{x:-147,y:-1050,w:1600,h:1140});
      fixture.waitImage = picture(grid);
      fixture.clickOutcome = 'unknown';
      try {
        const {root,stateId} = await observe('test.local');
        const next = async () => (await executeObserve('', {root,mode:'visual'}, undefined, undefined, pctx)).details.capture.stateId;
        const blocked = {code:'computer_use_recovery_exhausted'};
        await run(stateId, 465);
        assert.equal(fixture.requests.length, 1);
        if (mode === 'raise') {
          await assert.rejects(ensure.execute({bundleId:'test.local',foregroundRoot:root},ctx), blocked);
          assert.equal(fixture.activations.length, 0);
        } else {
          grid.fill(0, 80 * 55, 80 * 56); // A meter far below the button.
          if (mode === 'new page') grid.fill(0);
          fixture.waitImage = picture(grid);
          if (mode === 'new instruction') ctx.userTurnSignal = new AbortController().signal;
          if (mode.startsWith('new ')) await run(await next(), 480);
          else if (mode === 'two alternatives') {
            await run(await next(), 795);
            await assert.rejects(run(await next(), 960), blocked);
          } else await assert.rejects(run(await next(), 480), blocked);
        }
        assert.equal(fixture.requests.length, mode === 'raise' || mode === 'drift' ? 1 : 2);
      } finally { Object.assign(framePoints, earlier); fixture.waitImage = undefined; }
    });
  }

  const nativeScale = 'native window coordinates survive magnify, clicks and foreground recovery';
  await check(nativeScale, async () => {
    const { framePoints, scaleFactor, bundleId } = fixture.target, front = fixture.front;
    const size = { x: 0, y: 0, w: 1056, h: 752 };
    const center = ({width, height}) => ({ x: Math.round(width / 2), y: Math.round(height / 2) });
    const marker = [32, 170, 84, 255];
    Object.assign(fixture.target, { framePoints: size, scaleFactor: 2 });
    fixture.outline = { role: 'AXWindow', pictureOnly: true };
    fixture.trackObservation = ({ maxDimension, includeImage }) => {
      fixture.hideImage = !includeImage;
      const width = Math.min(size.w * 2, maxDimension), height = Math.floor(width * size.h / size.w);
      if (!includeImage || fixture.waitImage?.width === width) return;
      const image = new PNG({ width, height }), { x, y } = center(image);
      image.data.fill(255);
      image.data.set(marker, 4 * (y * width + x));
      fixture.waitImage = { width, height, mimeType: 'image/png', jpegBase64: PNG.sync.write(image).toString('base64') };
    };
    try {
      const roots = await executeFind('', { bundleId }, undefined, undefined, pctx);
      const root = roots.details.windows[0].windowRef;
      const see = mode => executeObserve('', { root, mode }, undefined, undefined, pctx);
      const initial = await see(), point = center(initial.details.capture);
      const images = [];
      const tools = buildToolProvider({ getScopeSettings: () => ({}), isPluginEnabledSync: () => true }).tools();
      const inspect = tools.find(tool => tool.name === 'observe_ui');
      await inspect.execute({ root, magnify: point }, { ...tcx(nativeScale, image => images.push(image)), cwd: dir });
      const detail = images.find(image => image.name === 'detail-2x.png');
      const crop = PNG.sync.read(Buffer.from(detail.url.split(',')[1], 'base64'));
      const offset = 4 * (crop.height / 2 * crop.width + crop.width / 2);
      assert.deepEqual([...crop.data.subarray(offset, offset + 4)], marker, 'magnify lost the center of the default screenshot');
      const sameSize = capture => assert.deepEqual([capture.width, capture.height], [1600, 1139]);
      sameSize(initial.details.capture);
      const actions = [{ action: 'click', ...point }];
      const clicked = await act(initial.details.capture.stateId, actions);
      sameSize(clicked.details.capture);
      assert.equal(fixture.requests[0].lookId, initial.details.lookId);
      await runEnsureApp({ bundleId, foregroundRoot: root }, tcx(nativeScale), pctx);
      const recovered = clickReceipt(fixture.target).freshCapture;
      sameSize(recovered);
      await assert.rejects(act(clicked.details.capture.stateId, actions), /stale|stateId/i);
      sameSize((await act(recovered.stateId, actions)).details.capture);
      assert.deepEqual(fixture.requests.map(r => [r.params.delivery, r.target]), [['pid', point], ['hid', point]]);
      sameSize((await see('visual')).details.capture);
      assert.ok(!(await see('semantic')).content.some(block => block.type === 'image'));
      assert.equal((await observe('com.google.Chrome', 'fused')).frame.details.capture.width, 900);
    } finally {
      Object.assign(fixture.target, { framePoints, scaleFactor, bundleId });
      fixture.front = front;
      delete fixture.outline;
      delete fixture.trackObservation;
      delete fixture.waitImage;
      delete fixture.hideImage;
    }
  });

  await check('voice PID scrolling keeps its direction when a wheel utility reverses physical input', async () => {
    fixture.wheelFix = { sign: -1, gain: 3 };
    fixture.batchReply = { outcome: 'worked', steps: [{ outcome: 'worked', performed: { delivery: 'pid', verification: 'pixels' } }] };
    try {
      for (const voiceSession of [true, false]) {
        const { stateId } = await observe('test.local', 'pixels');
        const actions = [{ action: 'scroll', x: 12, y: 20, scrollX: 0, scrollY: 60 }];
        await executeAct('', { stateId, actions }, undefined, undefined, { ...pctx, livePace: true, foregroundAllowed: false, voiceSession });
        assert.deepEqual(fixture.requests.map(r => r.params.delivery), voiceSession ? ['pid', 'pid'] : ['pid']);
        assert.deepEqual(fixture.requests.map(r => r.params.scrollY), voiceSession ? [0, -20] : [60]);
        assert.equal(fixture.activations.length, 0);
      }
    } finally { delete fixture.wheelFix; delete fixture.batchReply; }
  });

  await check('a compact repaint returns its exact pixels enlarged for reading small identifiers', async () => {
    const png = new PNG({width:240, height:140});
    png.data.fill(255);
    const frame = () => ({width:png.width, height:png.height, mimeType:'image/png', jpegBase64:PNG.sync.write(png).toString('base64')});
    const wait = stateId => executeWaitFor('', {stateId, visualChange:true, timeoutMs:1000}, undefined, undefined, pctx);
    try {
      fixture.waitImage = frame();
      const initialFrame = fixture.waitImage;
      const original = await observe('test.local', 'pixels');
      for (let y = 53; y < 63; y++) {
        for (let x = 90; x < 113; x++) {
          if (x % 3 === 0) png.data.set([35, 51, 72, 255], 4 * (y * png.width + x));
        }
      }
      fixture.waitImage = frame();
      const changedFrame = fixture.waitImage;
      const reading = await wait(original.stateId);
      const images = reading.content.filter(block => block.type === 'image');
      assert.equal(images.length, 2);
      assert.equal(images[0].data, fixture.waitImage.jpegBase64);
      const crop = PNG.sync.read(Buffer.from(images[1].data, 'base64'));
      assert.deepEqual([...crop.data.subarray(4 * (24 * crop.width + 24), 4 * (24 * crop.width + 24) + 4)], [35, 51, 72, 255]);
      assert.match(reading.content.map(block => block.text).join(' '), /at \(78, 41\)/);
      png.data.fill(0);
      fixture.waitImage = frame();
      const fullRepaint = await wait(reading.details.stateId);
      assert.equal(fullRepaint.content.filter(block => block.type === 'image').length, 1);
      assert.deepEqual(fixture.requests, []);
      fixture.waitImage = initialFrame;
      const fused = await observe('test.local', 'fused');
      fixture.trackObservation = () => { if (fixture.requests.length) fixture.waitImage = changedFrame; };
      const clicked = await act(fused.stateId, [{action:'click', x:35, y:41}]);
      assert.deepEqual(clicked.content.filter(block => block.type === 'image').map(block => block.data),
        [changedFrame.jpegBase64, images[1].data]);
      assert.equal(fixture.requests.length, 1);
    } finally { delete fixture.waitImage; delete fixture.trackObservation; }
  });

  await check('visual wait reads only the bound native screenshot, returns a fresh state and can be interrupted', async () => {
    const frame = red => {
      const png = new PNG({ width: 2, height: 2 });
      png.data.fill(255);
      png.data[0] = red;
      return { width: 2, height: 2, mimeType: 'image/png', jpegBase64: PNG.sync.write(png).toString('base64') };
    };
    const wait = (stateId, timeoutMs, signal) => executeWaitFor('', {stateId, visualChange:true, timeoutMs}, signal, undefined, pctx);
    const original = frame(60);
    const changed = frame(80);
    try {
      fixture.waitImage = original;
      const { stateId } = await observe('test.local', 'pixels');
      const changeTimer = setTimeout(() => { fixture.waitImage = changed; }, 30);
      let updated;
      try { updated = await wait(stateId, 2000); } finally { clearTimeout(changeTimer); }
      assert.equal(updated.details.found, true);
      assert.notEqual(updated.details.stateId, stateId);
      assert.equal(updated.content.find(b => b.type === 'image')?.data, changed.jpegBase64);
      const unchanged = await wait(updated.details.stateId, 110);
      assert.equal(unchanged.details.timedOut, true);
      assert.notEqual(unchanged.details.stateId, updated.details.stateId);
      assert.equal(unchanged.content.find(b => b.type === 'image')?.data, changed.jpegBase64);
      const id = unchanged.details.stateId;
      const abort = new AbortController();
      const cancelTimer = setTimeout(() => abort.abort(), 30);
      try { await assert.rejects(wait(id, 2000, abort.signal), /aborted/i); } finally { clearTimeout(cancelTimer); }
      fixture.hideImage = true;
      await assert.rejects(wait(id, 200), /no screenshot/i);
      fixture.hideImage = false;
      fixture.capturedWindow = { ...fixture.target, windowId: 999 };
      await assert.rejects(wait(id, 200), /different window/i);
      delete fixture.capturedWindow;
      await assert.rejects(executeWaitFor('', {stateId:id, text:'x', visualChange:true}, undefined, undefined, pctx), /separate wait/i);
      assert.deepEqual(fixture.requests, []);
      assert.deepEqual(fixture.activations, []);
      const staleWait = assert.rejects(wait(id, 2500), /stale/i);
      await new Promise(resolve => setTimeout(resolve, 30));
      await act(id, [{action:'click', x:1, y:1}]);
      await staleWait;
    } finally {
      delete fixture.waitImage;
      delete fixture.capturedWindow;
      delete fixture.hideImage;
    }
  });

  await check('visual sampling leaves actionable looks and Agent Desk alone, and stays on the original root when a sheet opens', async () => {
    const { stateId } = await observe('test.local', 'pixels');
    const captures = [];
    fixture.trackObservation = request => captures.push(request);
    fixture.sheet = { ...fixture.target, windowId: 99, rootRef: 'cgwindow:23:99', title: 'Choose file',
      kind: 'sheet', isModal: true, isFocused: true, isMinimized: false, zOrder: 0 };
    try {
      const result = await executeWaitFor('', {stateId, visualChange: true, timeoutMs: 520}, undefined, undefined, pctx);
      assert.equal(result.details.timedOut, true);
      assert.ok(captures.filter(r => r.sampleOnly).length >= 2);
      assert.equal(captures.filter(r => !r.sampleOnly).length, 1);
      assert.equal(captures.at(-1).preserveLiveTarget, true);
      assert.ok(captures.every(r => r.target.windowId === 44));
      assert.deepEqual(fixture.requests, []);
    } finally { delete fixture.sheet; delete fixture.trackObservation; }
  });

  await check('a cancelled final visual capture cannot hold the PID lock or publish a late frame', async () => {
    const { stateId } = await observe('test.local', 'pixels');
    const abort = new AbortController();
    let notifyStarted, release;
    const started = new Promise(resolve => { notifyStarted = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    fixture.blockObservation = request => {
      if (request.preserveLiveTarget) { notifyStarted(); return blocked; }
    };
    try {
      const pending = executeWaitFor('', { stateId, visualChange: true, timeoutMs: 150 }, abort.signal, undefined, pctx);
      await started;
      abort.abort();
      await assert.rejects(pending, /aborted/i);
      await act(stateId, [click]);
      assert.equal(fixture.requests.length, 1);
    } finally { release(); delete fixture.blockObservation; }
  });

  await check('shutdown cancels a sleeping visual wait and prevents a successor crossing into a new session', async () => {
    const { stateId } = await observe('test.local', 'pixels');
    let firstSample;
    const sampled = new Promise(resolve => { firstSample = resolve; });
    const captures = [];
    fixture.trackObservation = request => { captures.push(request); if (request.sampleOnly) firstSample(); };
    try {
      const interrupted = assert.rejects(
        executeWaitFor('', { stateId, visualChange: true, timeoutMs: 5000 }, undefined, undefined, pctx), /aborted|closed/i
      );
      await sampled;
      await shutdownComputerUseSession();
      await interrupted;
      assert.ok(captures.every(request => request.sampleOnly));
      await assert.rejects(act(stateId, [click]), /unavailable|evicted/i);
      await observe('test.local', 'pixels');
    } finally { delete fixture.trackObservation; }
  });

  await check('semantic wait assigns fresh refs when a different modal window appears during the wait', async () => {
    const { stateId } = await observe('test.local', 'semantic');
    try {
      fixture.semanticWait = async request => {
        assert.equal(request.windowId, fixture.target.windowId);
        fixture.sheet = { ...fixture.target, windowId: 99, rootRef: 'cgwindow:23:99', title: 'Choose file',
          kind: 'sheet', isModal: true, isFocused: true, isMinimized: false, zOrder: 0 };
        fixture.capturedWindow = fixture.sheet;
        fixture.outline = { role: 'AXWindow', title: 'Choose file', children: [{ role:'AXButton', title:'Open' }] };
        return { found: true };
      };
      const result = await executeWaitFor('', {stateId, text:'Choose file', timeoutMs:250}, undefined, undefined, pctx);
      assert.equal(result.details.outline.root.title, 'Choose file');
      assert.equal(result.details.outline.root.ref, '@e1');
      assert.equal(result.details.outline.root.children[0].ref, '@e2');
    } finally {
      delete fixture.sheet;
      delete fixture.capturedWindow;
      delete fixture.semanticWait;
      delete fixture.outline;
    }
  });

  await check('legacy settings keep same-desktop input in the background until exact recovery', async () => {
    mkdirSync(path.join(dir, '.pi'));
    writeFileSync(path.join(dir, '.pi/computer-use.json'), '{"headless":true}');
    syncSettings({ getScopeSettings: () => ({ headless: true }) });
    const { root, stateId } = await observe('test.local');
    const result = await act(stateId, [click, type]);
    assert.deepEqual(fixture.requests.map(r => [r.action, r.policy]), [['click', 'background']]);
    assert.deepEqual(fixture.activations, []);
    assert.equal(result.details.execution.error?.code, 'foreground_required');
    assert.match(result.details.execution.steps[0].recoveryHint, /caret.*in the background/);
    assert.doesNotMatch(result.details.execution.steps[0].recoveryHint, /ensure_app/);
    assert.equal(clickReceipt(fixture.target)?.phase, 'background');

    const ensure = { bundleId: fixture.target.bundleId, foregroundRoot: root };
    const runId = 'legacy settings keep same-desktop input in the background until exact recovery';
    await assert.rejects(runEnsureApp(ensure, tcx(runId), { ...pctx, foregroundAllowed: false }), /Foreground access is unavailable/);
    assert.equal(fixture.requests.length, 1);
    assert.match(await runEnsureApp(ensure, tcx(runId), pctx), /Mini recovery brought/);
    assert.deepEqual(fixture.activations.map(r => [r.pid, r.windowId, r.recoverBackgroundClick]), [[23, 44, true]]);
    const capture = clickReceipt(fixture.target).freshCapture;
    const oldFrame = result.details.capture.stateId;
    await assert.rejects(act(oldFrame, [click]), /stale|stateId/i);
    await act(capture.stateId, [click]);
    assert.deepEqual(fixture.requests.map(r => [r.action, r.policy, r.recoveredWindow]),
      [['click', 'background', undefined], ['click', 'foreground', 44]]);
  });

  await check('Chrome legacy click then coordinate typing follows only verified window focus', async () => {
    const legacyType = { ...type, x: 12, y: 20 };
    fixture.front = { ...fixture.target };
    fixture.clickOutcome = 'worked';
    let frame = await observe('com.google.Chrome');
    await assert.rejects(act(frame.stateId, [legacyType]), /focused window/);
    await assert.rejects(act(frame.stateId, [click, { ...legacyType, x: 1000 }]), /outside/);
    assert.deepEqual(fixture.requests, []);

    await act(frame.stateId, [click, legacyType]);
    assert.deepEqual(fixture.requests.map(r => [r.action, r.target]), [
      ['click', { x: 12, y: 20 }],
      ['typeText', { focus: { x: 50, y: 50 } }],
    ]);

    fixture.front = { pid: fixture.target.pid, windowId: 45 };
    frame = await observe('com.google.Chrome');
    const blocked = await act(frame.stateId, [click, legacyType]);
    assert.equal(blocked.details.execution.error?.code, 'foreground_required');
    assert.deepEqual(fixture.requests.map(r => [r.action, r.policy]), [['click', 'background']]);
    assert.deepEqual(fixture.activations, []);
  });

  await check('screenshot click then literal draft stays in the exact background window', async () => {
    fixture.front = { pid: 99, windowId: 98 };
    fixture.clickOutcome = 'worked';
    fixture.repaint = true;
    const { stateId } = await observe('test.local', 'pixels');
    const clicked = await act(stateId, [click]);
    assert.equal(clicked.details.execution.outcome, 'unknown');
    assert.equal(clicked.details.execution.frameChange, 'changed');
    assert.equal(clicked.details.execution.steps[0].recoveryHint, undefined);
    assert.equal(clickReceipt(fixture.target)?.phase, 'background', 'repaint keeps the repeat guard');
    assert.match(clicked.content[0].text, /intended caret/);
    const successor = clicked.details.capture.stateId;
    await assert.rejects(act(successor, [{ ...type, text: 'draft\u001b' }]), /No input sent/);
    const draft = await act(successor, [{ ...type, text: '草稿🌸 Sakura' }]);
    assert.deepEqual(fixture.requests.map(r => [r.action, r.target, r.params.delivery]), [
      ['click', { x: click.x, y: click.y }, 'pid'], ['typeText', { x: click.x, y: click.y }, 'pid'],
    ]);
    assert.deepEqual(fixture.activations, []);
    assert.doesNotMatch(draft.content[0].text, /intended caret/);
    assert.equal(fixture.requests[1].expectedWindowId, fixture.target.windowId);
    assert.equal(fixture.requests[1].verifyTextScreenshot, true);
    await assert.rejects(act(successor, [{ ...type, x: 12, y: 20 }]), /stale/);
  });

  await check('rejected focus check preserves the screenshot for a corrected targeted call', async () => {
    fixture.front = { pid: 99, windowId: 98 };
    fixture.clickOutcome = 'unknown';
    fixture.repaint = false;
    const frame = await observe('test.local', 'pixels');
    await assert.rejects(act(frame.stateId, [type]), /no focus to follow/);
    assert.deepEqual(fixture.requests, []);
    const clicked = await act(frame.stateId, [click]);
    assert.equal(clicked.details.execution.frameChange, 'similar');
    assert.doesNotMatch(clicked.details.execution.steps[0].recoveryHint, /ensure_app/);
    const successor = clicked.details.capture.stateId;
    await withOverlayRun('another-run', () => assert.rejects(act(successor, [type]), /no focus to follow/));
    await assert.rejects(act(successor, [{ action: 'keypress', keys: ['return'] }]), /no focus to follow/);
    await act(successor, [{ ...type, x: 12, y: 20 }]);
    assert.deepEqual(fixture.requests.map(r => r.action), ['click', 'typeText']);
    assert.deepEqual(fixture.activations, []);
  });

  await check('visual observation preserves screenshots for native windows without semantic content', async () => {
    fixture.front = { pid: 99, windowId: 98 };
    fixture.repaint = true;
    fixture.clickOutcome = 'worked';
    const capture = async (bundle = 'test.local', mode = 'visual') => (await observe(bundle, mode)).frame;
    try {
      for (const outline of [
        {role:'AXWindow', pictureOnly:true},
        {role:'AXWindow', children:[{role:'AXGroup', children:[{role:'AXButton', subrole:'AXCloseButton', canPress:true}]}]},
      ]) {
        fixture.outline = outline;
        const initial = await capture();
        assert.equal(initial.details.pixelsOnly, true);
        assert.equal(initial.details.target.bundleId, 'test.local');
        assert.ok(initial.content.some(b => b.type === 'image'));
        await assert.rejects(act(initial.details.capture.stateId, [click,type]), /only the first action/);
        const successor = await act(initial.details.capture.stateId, [click]);
        assert.equal(successor.details.pixelsOnly, true);
        assert.equal(successor.details.target.bundleId, 'test.local');
        assert.ok(successor.content.some(b => b.type === 'image'));
        const guidance = successor.content.find(b => b.type === 'text')?.text ?? '';
        assert.match(guidance, new RegExp(`State ${successor.details.capture.stateId}\\. Before leaving this screen, .*observedFacts on the next act_ui call`));
        assert.match(guidance, /If submitting, submit only once/);
        const draft = await act(successor.details.capture.stateId, [type]);
        assert.ok(draft.content.some(b => b.type === 'image'));
        assert.equal(fixture.requests.at(-1).params.delivery, 'pid');
      }
      for (const child of [{role:'AXTextArea'}, {role:'AXStaticText',value:'Document text'}, {role:'AXWebArea'}]) {
        fixture.outline = {role:'AXWindow', children:[child]};
        assert.notEqual((await capture()).details.pixelsOnly, true);
      }
      fixture.outline = {role:'AXWindow', pictureOnly:true};
      assert.notEqual((await capture('com.google.Chrome')).details.pixelsOnly, true);
      assert.notEqual((await capture('test.local','semantic')).details.pixelsOnly, true);
      assert.notEqual((await capture('test.local','fused')).details.pixelsOnly, true);
      const {root} = await observe('test.local');
      const jev = await jevRuntime.observe(root, true, pctx, new AbortController().signal);
      assert.ok(jev.details.outline.root && jev.details.capture.stateId && jev.details.target.windowId);
      assert.ok(jev.content.some(block => block.type === 'image'));
      const images = [];
      const context = tcx('empty-native-window', image => images.push(image));
      assert.match(await runEnsureApp({bundleId:'test.local'}, context, pctx), /Screenshot only/);
      assert.equal(images.length, 1);
      await runEnsureApp({bundleId:'test.local',mode:'roots'}, context, pctx);
      assert.equal(images.length, 1);
    } finally { delete fixture.outline; }
  });

  // Render two wrapped, underlined labels. Marked pixels are the only possible anchor witnesses.
  function linkFrame(changed = false) {
    const png = new PNG({width:100,height:100});
    png.data.fill(255);
    const paint = (x,y) => png.data.set([30,95,180,255],(y*100+x)*4);
    for (const [row,count] of [[20,12],[40,7]]) {
      for (let i=0;i<count;i++) {
        for (let y=row-6;y<=row;y++) paint(12+i*4,y);
        for (let x=12+i*4;x<=14+i*4;x++) paint(x,row-6);
      }
      for (let x=12;x<12+count*4;x++) paint(x,row+3);
    }
    if (changed) paint(99,99);
    return {width:100,height:100,mimeType:'image/png',jpegBase64:PNG.sync.write(png).toString('base64')};
  }

  await check('a fused click with a native no-change receipt keeps its original ink evidence for pixels inspection', async () => {
    fixture.waitImage = linkFrame();
    fixture.replies = [{outcome:'didnt', performed:{delivery:'pid', grounding:'coordinates', verification:'pixels', deltaSource:'snapshot'}}];
    try {
      const {stateId,root} = await observe('test.local','fused');
      const result = await act(stateId,[{...click,x:53,y:19}]);
      assert.equal(result.details.execution.outcome,'didnt');
      const frame = await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
      assert.match(frame.content.find(b => b.type === 'text').text, /underlined text at full-image coordinates/);
      assert.equal(frame.content.filter(b => b.type === 'image').length, 2);
      assert.equal(fixture.requests.length, 1);
    } finally { delete fixture.waitImage; delete fixture.replies; }
  });

  const missedLink = 'a missed link returns the full screenshot and an annotated detail of distinct actual ink';
  await check(missedLink, async () => {
    fixture.clickOutcome = 'unknown';
    fixture.repaint = false;
    const original = linkFrame();
    fixture.waitImage = original;
    try {
      const {root,stateId,frame} = await observe('test.local','pixels');
      const message = result => result.content.find(block => block.type === 'text').text;
      const images = result => result.content.filter(block => block.type === 'image');
      const fresh = () => executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
      assert.doesNotMatch(message(frame), /last click at/);
      const result = await act(stateId,[{...click,x:53,y:19}]);
      assert.equal(images(result).length,2);
      assert.equal(images(result)[0].data,original.jpegBase64);
      const detail = PNG.sync.read(Buffer.from(images(result)[1].data,'base64'));
      assert.deepEqual([detail.width,detail.height],[200,200]);
      const pixel = (png,x,y) => [...png.data.subarray(4*(y*png.width+x),4*(y*png.width+x)+3)];
      assert.deepEqual(pixel(detail,2*53+5,2*19),[240,65,0]);
      const note = message(result);
      assert.match(note,/last click at \(53, 19\)/);
      const coords = note.match(/underlined text at full-image coordinates (.*?)\./)[1];
      const anchors = [...coords.matchAll(/\((\d+), (\d+)\)/g)].map(m => [Number(m[1]),Number(m[2])]);
      assert.ok(anchors.length >= 1 && anchors.length <= 2);
      const full = PNG.sync.read(Buffer.from(original.jpegBase64,'base64'));
      for (const [x,y] of anchors) assert.deepEqual(pixel(full,x,y),[30,95,180]);
      assert.ok(anchors.some(([,y]) => y >= 34));
      assert.equal(images(await fresh()).length,2);
      const collected = [];
      const tools = buildToolProvider({ getScopeSettings: () => ({}), isPluginEnabledSync: () => true }).tools();
      const inspect = tools.find(tool => tool.name === 'observe_ui');
      const explicit = await inspect.execute({ root, magnify:{ x:20, y:15, width:46, height:32 } },
        { ...tcx(missedLink, image => collected.push(image)), cwd: dir });
      assert.equal(collected.length, 2);
      assert.equal(collected[1].name, 'detail-2x.png');
      assert.doesNotMatch(String(explicit), /underlined text at full-image coordinates/);
      fixture.waitImage = linkFrame(true); // One changed pixel outside the crop invalidates it.
      assert.equal(images(await fresh()).length,1);
      assert.equal(fixture.requests.length,1);
      fixture.waitImage = original;
      const double = await act((await fresh()).details.capture.stateId,[{...click,x:53,y:19,clickCount:2}]);
      assert.equal(images(double).length,1);
    } finally { delete fixture.waitImage; }
  });

  await check('a fused coordinate draft and submit survive a pixels observation and timed-out wait', async () => {
    const size = fixture.target.framePoints;
    Object.assign(size, {w:760,h:440});
    const blank = new PNG({width:760,height:440});
    blank.data.fill(255);
    fixture.waitImage = {width:760,height:440,mimeType:'image/png',jpegBase64:PNG.sync.write(blank).toString('base64')};
    fixture.outline = {role:'AXWindow',pictureOnly:true};
    fixture.clickOutcome = 'unknown';
    fixture.front = {pid:99,windowId:98};
    try {
      const {root,stateId,frame} = await observe('test.local','fused');
      assert.notEqual(frame.details.pixelsOnly,true);
      const caret = await act(stateId,[{...click,x:394,y:379}]);
      const draft = await act(caret.details.capture.stateId,[{...type,x:340,y:374}]);
      await act(draft.details.capture.stateId,[{...click,x:692,y:378}]);
      const pixels = await executeObserve('',{root,mode:'pixels'},undefined,undefined,pctx);
      const waited = await executeWaitFor('',{stateId:pixels.details.capture.stateId,visualChange:true,timeoutMs:40},undefined,undefined,pctx);
      assert.equal(waited.details.timedOut,true);
      const receipts = [];
      await assert.rejects(withActOutcome('act_ui',{reportComputerUseOutcome:r=>receipts.push(r)},
        () => act(waited.details.stateId,[{...click,x:694,y:378}])), /No repeat input was sent/);
      assert.deepEqual(receipts,[{version:1,outcome:'not_sent'}]);
      assert.deepEqual(fixture.requests.map(r => [r.action,r.target.x]),[['click',394],['typeText',340],['click',692]]);
      assert.deepEqual(fixture.activations,[]);
    } finally {Object.assign(size,{w:100,h:100}); delete fixture.waitImage; delete fixture.outline;}
  });

  await check('a unique AX submit identifier survives relocation and the change from coordinates to a ref', async () => {
    fixture.clickOutcome = 'unknown';
    const button = {role:'AXButton',canPress:true,ref:'sender-1',identifier:'send-current',rect:{x:72,y:70,w:19,h:10}};
    fixture.outline = {role:'AXWindow',children:[button]};
    try {
      const {root,stateId} = await observe('test.local','fused');
      const draft = await act(stateId,[{...type,x:32,y:75}]);
      await act(draft.details.capture.stateId,[{...click,x:82,y:75}]);
      button.ref = 'sender-2';
      button.rect = {x:3,y:7,w:19,h:10};
      const changed = await executeObserve('',{root,mode:'fused'},undefined,undefined,pctx);
      const ref = changed.details.outline.root.children[0].ref;
      await assert.rejects(act(changed.details.capture.stateId,[{action:'press',ref}]), /No repeat input was sent/);
      assert.deepEqual(fixture.requests.map(r=>r.action),['typeText','click']);
    } finally { delete fixture.outline; }
  });

  for (const source of ['ax','pixels','unresolved']) {
    await check('a nearby submit and two points 31 pixels apart share one receipt with '+source+' evidence',async () => {
      const size=fixture.target.framePoints;
      Object.assign(size,{w:1000,h:300});
      const box={x:400,y:220,w:100,h:40};
      const other={x:515,y:220,w:100,h:40};
      const makeButton = (rect,ref) => ({role:'AXButton',canPress:true,ref,rect}); // no AXIdentifier
      fixture.outline=source==='ax' ? {role:'AXWindow',children:[makeButton(box,'send'),makeButton(other,'other')]} : {role:'AXWindow',pictureOnly:true};
      if (source==='pixels') {
        const png=new PNG({width:1000,height:300});
        png.data.fill(255);
        for (const rect of [box,other]) for (let y=rect.y;y<rect.y+rect.h;y++) for (let x=rect.x;x<rect.x+rect.w;x++) {
          png.data.set([38,105,185,255],4*(y*1000+x));
        }
        fixture.waitImage={width:1000,height:300,mimeType:'image/png',jpegBase64:PNG.sync.write(png).toString('base64')};
      }
      fixture.clickOutcome='unknown';
      try {
        const {root,stateId}=await observe('test.local',source==='ax' ? 'fused':'pixels');
        const fresh=async ()=>(await executeObserve('',{root,mode:source==='ax'?'fused':'pixels'},undefined,undefined,pctx)).details.capture.stateId;
        const first={...click,x:429,y:240};
        const draft=await act(stateId,[{...type,x:342,y:240}]);
        await act(draft.details.capture.stateId,[first]);
        for (const x of [429,460]) await assert.rejects(act(await fresh(),[{...first,x}]),/No repeat input was sent/);
        await act(await fresh(),[{...first,x:source==='unresolved'?100:525}]);
        assert.deepEqual(fixture.requests.map(r=>r.action),['typeText','click','click']);
      } finally {Object.assign(size,{w:100,h:100}); delete fixture.outline; delete fixture.waitImage;}
    });
  }
  await check('an exact ungrounded submit repeat close to the edited point stays blocked', async () => {
    Object.assign(fixture.target.framePoints,{w:1000,h:300});
    fixture.outline={role:'AXWindow',pictureOnly:true};
    fixture.clickOutcome='unknown';
    try {
      const {root,stateId}=await observe('test.local','pixels');
      const draft=await act(stateId,[{...type,x:380,y:240}]);
      const send={...click,x:429,y:240};
      await act(draft.details.capture.stateId,[send]);
      const next=await executeObserve('',{root,mode:'pixels'},undefined,undefined,pctx);
      await assert.rejects(act(next.details.capture.stateId,[send]),/No repeat input was sent/);
      assert.deepEqual(fixture.requests.map(r=>r.action),['typeText','click']);
    } finally {Object.assign(fixture.target.framePoints,{w:100,h:100}); delete fixture.outline;}
  });

  await check('an unknown out-of-row button after typing cannot invite or replay a possible submission', async () => {
    fixture.clickOutcome = 'unknown';
    fixture.repaint = false;
    fixture.waitImage = linkFrame();
    try {
      const {root,stateId} = await observe('test.local','pixels');
      const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
      const draft = await act(stateId,[{...type,x:31,y:87}]);
      const button = {...click,x:48,y:19};
      const result = await act(draft.details.capture.stateId,[button]);
      const note = result.content.find(b => b.type === 'text').text;
      assert.match(note,/missing confirmation/);
      assert.doesNotMatch(note,/full-image coordinates|try a visibly distinct/);
      assert.equal(result.content.filter(b => b.type === 'image').length,1);
      await assert.rejects(act(await fresh(),[{...button,x:49}]),/No repeat input was sent/);
      await assert.rejects(act(await fresh(),[{action:'keypress',keys:['Return'],x:48,y:19}]),/No repeat input was sent/);
      await act(await fresh(),[{...click,x:4,y:65}]); // A different navigation remains available.
      assert.deepEqual(fixture.requests.map(r => r.action),['typeText','click','click']);
      assert.deepEqual(fixture.activations,[]);
    } finally { delete fixture.waitImage; }
  });

  await check('an unverified submit after background typing is dispatched once across observations, nearby clicks and Return', async () => {
    const run = 'an unverified submit after background typing is dispatched once across observations, nearby clicks and Return';
    const size = fixture.target.framePoints;
    Object.assign(size, {w:760,h:440});
    fixture.front = {pid:99,windowId:98};
    fixture.clickOutcome = 'unknown';
    fixture.repaint = true;
    const edit = {action:'click',x:357,y:378};
    const submit = {action:'click',x:691,y:379};
    const retry = {...submit,x:688,y:378};
    const enter = {action:'keypress',keys:['Return'],x:686,y:378};
    const inputCount = () => fixture.requests.length;
    try {
      const {root,stateId} = await observe('test.local','pixels');
      const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
      const select = await act(stateId, [edit]);
      fixture.replies = [{outcome:'worked',performed:{delivery:'ax',grounding:'description',textMethod:'ax-selected-text'}}];
      const draft = await act(select.details.capture.stateId, [type]);
      assert.equal(draft.details.execution.steps[0].delivery, 'ax');
      const pending = await act(draft.details.capture.stateId, [submit]);
      assert.equal(pending.details.execution.outcome, 'unknown');
      const pendingNote = pending.content.find(b => b.type === 'text').text;
      assert.match(pendingNote, /If that click was Send or Submit.*missing confirmation/);
      assert.doesNotMatch(pendingNote, /retry once on a visibly distinct/);

      assert.deepEqual(fixture.requests.map(r => r.action), ['click','typeText','click']);
      fixture.frame = 73; // The old button repaints while waiting; image changes cannot reopen the submit.
      for (const input of [retry, enter]) {
        const next = await fresh();
        const receipts = [];
        await assert.rejects(withActOutcome('act_ui', {reportComputerUseOutcome: r => receipts.push(r)},
          () => act(next, [input])), /previous possible submission was dispatched and remains unconfirmed/);
        assert.deepEqual(receipts, [{version:1,outcome:'not_sent'}]);
        assert.equal(inputCount(), 3);
      }
      await assert.rejects(runEnsureApp({bundleId:'test.local',foregroundRoot:root}, tcx(run), pctx), /No repeat input was sent/);
      assert.deepEqual(fixture.activations, []);
      // Allow a different navigation, returning to edit, and a new nonempty draft in the exact same window.
      await act(await fresh(), [{action:'click',x:32,y:38}]);
      await assert.rejects(act(await fresh(), [{...enter,x:32,y:38}]), /No repeat input was sent/); // A static heading can't prove a change of field.
      fixture.replies = [{outcome:'worked',performed:{delivery:'pid',grounding:'coordinates',focused:true}}];
      await act(await fresh(), [{action:'click',x:56,y:45}]);
      await act(await fresh(), [{...enter,x:56,y:45}]); // Enter inside the separately clicked field.
      await assert.rejects(act(await fresh(), [enter]), /No repeat input was sent/);
      const editor = await act(await fresh(), [edit]);
      const second = await act(editor.details.capture.stateId, [{...type,text:'Another draft'}]);
      await act(second.details.capture.stateId, [enter]);
      assert.equal(inputCount(), 9);
      await assert.rejects(act(await fresh(), [retry]), /previous possible submission was dispatched/);
      await withOverlayRun('independent task', async () => { await act(await fresh(), [retry]); });
      assert.equal(inputCount(), 10);
      assert.ok(fixture.requests.every(r => r.params.delivery === 'pid'));
      assert.deepEqual(fixture.activations, []);
    } finally { Object.assign(size, {w:100,h:100}); }
  });

  // A screenshot-only chat window. For every message the caller types without coordinates and clicks Send. The composer really draws, loses and clears text, so the guard sees what a model sees.
  function chatWindow({ paintedButton = true, sendY = 1055, faint = false, search = false, labelled = false } = {}) {
    const width = 1600, height = 1137, cell = 8;
    const send = { x: 1394, y: sendY, w: 170, h: 57 };
    const app = { text: '', delivered: [], other: '', caret: true, notice: false, scrolled: false, lit: false, keep: false, focus: 'composer', loseText: false };
    const frame = () => {
      const png = new PNG({ width, height });
      png.data.fill(255);
      const box = (r, [red, green, blue]) => {
        for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) png.data.set([red, green, blue, 255], 4 * (y * width + x));
      };
      const ink = [40, 40, 40];
      const words = (text, x, y, color = ink) => { for (const [i, char] of [...text].entries()) for (let row = 0; row < 24; row += 6) box({ x: x + i * 25, y: y + row, w: char === '1' ? 5 : 21, h: 4 }, color); };
      if (app.above) words(app.above, 605, 865);
      if (app.echo) words(app.text, 1100, 1010);
      // A long text wraps, and its first line moves up.
      if ([...app.text].length > 12) words([...app.text].slice(0, 12).join(''), 605, 865);
      words([...app.text].slice([...app.text].length > 12 ? 12 : 0).join(''), 605, 905);
      if (app.caret) box({ x: 605 + [...app.text].length * 25, y: 900, w: 3, h: 36 }, ink);
      if (search) {
        // The search field is white while it has the focus. Its placeholder keeps its color when the background changes.
        // The text filters the contacts below it and moves them down, under a heading.
        if (app.focus !== 'other') box({ x: 210, y: 57, w: 350, h: 50 }, [225, 225, 225]);
        if (app.other) words(app.other, 255, 72);
        else words('搜索', 255, 72, [130, 130, 130]);
        if (app.focus === 'other') box({ x: 254 + [...app.other].length * 25, y: 66, w: 3, h: 30 }, ink);
        if (labelled) {
          // Only a label without a fill, which becomes dark. Glyphs vary in brightness.
          for (let i = 0; i < 6; i++) { const shade = app.other ? 20 + i * 30 : 240; box({ x: 296 + i * 14, y: 222 + (i % 2) * 8, w: 10, h: 18 }, [shade, shade, shade]); }
        } else for (let row = 0; row < (app.other ? 1 : 9); row++) words('韩梅梅周五见', 255, (app.other ? 226 : 176) + row * 100);
      } else words(app.other, 605, 300);
      if (app.notice) box({ x: 640, y: 420, w: 300, h: 60 }, [90, 90, 90]);
      if (app.scrolled) box({ x: 620, y: 292, w: 900, h: 600 }, [90, 90, 90]);
      if (paintedButton) box(send, faint ? (app.text ? [220, 220, 220] : [250, 250, 250]) : app.text || app.lit ? [7, 193, 96] : [200, 200, 200]);
      const cols = Math.ceil(width / cell), rows = Math.ceil(height / cell), grid = Buffer.alloc(cols * rows);
      for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
        let sum = 0, count = 0;
        for (let y = row * cell; y < Math.min(height, (row + 1) * cell); y++) for (let x = col * cell; x < Math.min(width, (col + 1) * cell); x++) {
          const at = 4 * (y * width + x);
          sum += (png.data[at] + png.data[at + 1] + png.data[at + 2]) / 3;
          count++;
        }
        grid[row * cols + col] = sum / count;
      }
      return { width, height, mimeType: 'image/png', jpegBase64: PNG.sync.write(png).toString('base64'), grid: { cols, rows, cell, data: grid.toString('base64') } };
    };
    const frames = new Map();
    const paint = () => {
      const key = JSON.stringify([app.text, app.other, app.caret, app.notice, app.scrolled, app.lit, app.above, app.echo, search && app.focus]);
      if (!frames.has(key)) frames.set(key, frame());
      fixture.waitImage = frames.get(key);
    };
    const receive = (request) => {
      const { x, y } = request.target;
      if (request.action === 'typeText' && !app.loseText) app[app.focus === 'other' ? 'other' : 'text'] += request.params.text;
      const onSend = request.action === 'click' && x >= send.x && x < send.x + send.w && y >= send.y && y < send.y + send.h;
      if ((onSend || (request.action === 'keypress' && !app.loseReturn)) && app.text) { app.delivered.push(app.text); if (!app.keep) app.text = ''; }
      app.afterInput?.(request);
    };
    return { app, paint, receive };
  }
  // A window with a search field above the contacts. A click on a contact clears the search and focuses the composer.
  const searchPoints = { search: { x: 304, y: 82 }, result: { x: 333, y: 238 }, composer: { x: 680, y: 925 } };
  const chatPoints = { contact: { x: 300, y: 995 }, composer: { x: 700, y: 920 }, send: { x: 1478, y: 1064 } };
  const chatReply = (request) => ({ outcome: 'unknown', performed: { delivery: 'pid', grounding: 'coordinates', ...(request.action === 'typeText' ? {} : { verification: 'pixels' }) } });
  async function inChat(options, session) {
    const size = fixture.target.framePoints, chat = chatWindow(options);
    Object.assign(size, { w: 1600, h: 1137 });
    fixture.outline = { role: 'AXWindow', pictureOnly: true };
    fixture.front = { pid: 99, windowId: 98 };
    fixture.trackObservation = chat.paint;
    fixture.replies = [];
    fixture.receive = (request) => { chat.receive(request); if (!fixture.replies.length) fixture.replies.push(chatReply(request)); };
    chat.paint();
    try {
      let { root, stateId: state } = await observe('test.local', 'pixels');
      const step = async (action) => { state = (await act(state, [action])).details.capture.stateId; };
      const clickAt = (point) => step({ action: 'click', ...point });
      const typeHere = (text) => step({ action: 'typeText', text }); // No coordinates, as the model sends it.
      const look = async () => { state = (await executeObserve('', { root, mode: 'pixels' }, undefined, undefined, pctx)).details.capture.stateId; };
      const refused = async (...inputs) => {
        for (const input of inputs) {
          await look();
          const before = fixture.requests.length;
          await assert.rejects(act(state, [input]), (error) => error.code === 'computer_use_recovery_exhausted' && /No repeat input was sent/.test(error.message));
          assert.equal(fixture.requests.length, before, 'nothing reached the helper');
        }
      };
      await session({ app: chat.app, clickAt, typeHere, look, refused, step, state: () => state });
    } finally {
      Object.assign(size, { w: 100, h: 100 });
      for (const key of ['outline', 'waitImage', 'trackObservation', 'receive']) delete fixture[key];
      fixture.replies = [];
    }
  }
  const sendAgain = [
    { action: 'click', ...chatPoints.send }, { action: 'click', x: chatPoints.send.x - 30, y: chatPoints.send.y },
    { action: 'click', x: chatPoints.send.x + 20, y: chatPoints.send.y + 8 }, { action: 'keypress', keys: ['Return'], ...chatPoints.send },
  ];
  // Return is allowed after any newer text at another point, for example in the second field of a form. That rule does not
  // look at the picture, so the cases where text without coordinates is missing or elsewhere cover clicks only.
  const clickAgain = sendAgain.slice(0, 3);
  // An exact window can supply both images before the window list sees its layer.
  // Missing visibility must not discard the evidence for a lost edit or allow focus reuse.
  for (const mode of ['cleared-lost', 'retained-lost', 'cleared-arrived']) {
    await checkChat('incomplete visibility preserves draft evidence ' + mode, async () => {
      const original = fixture.target.isOnscreen;
      fixture.target.isOnscreen = false;
      try {
        await inChat({}, async ({ app, clickAt, typeHere, step, look, refused }) => {
          const field = { x: 1084, y: 1020 }, send = { x: 1479, y: 1084 };
          const type = (text) => step({ action: 'typeText', text, ...field });
          app.keep = mode === 'retained-lost';
          await clickAt(chatPoints.contact);
          await clickAt(field);
          const sentBefore = fixture.requests.length;
          await assert.rejects(typeHere('unaddressed'), /no focus to follow/);
          assert.equal(fixture.requests.length, sentBefore);
          await look();
          await type('到了');
          await clickAt(send);
          app.loseText = mode.endsWith('lost');
          if (app.loseText) fixture.replies.push({ outcome: 'unknown', performed: { delivery: 'pid', grounding: 'coordinates', textMethod: 'window-unicode' } });
          await type('在楼下');
          await look();
          if (app.loseText) {
            await refused({ action: 'click', ...send }, { action: 'keypress', keys: ['Return'], ...field });
            assert.deepEqual(app.delivered, ['到了']);
          } else {
            await clickAt(send);
            assert.deepEqual(app.delivered, ['到了', '在楼下']);
          }
          assert.equal(fixture.activations.length, 0);
        });
      } finally { fixture.target.isOnscreen = original; }
    });
  }
  const chatShapes = { 'after a click in the text field': chatPoints.composer, 'after a click on the contact only': chatPoints.contact };
  for (const paintedButton of [true, false]) for (const [shape, start] of Object.entries(chatShapes)) {
    const name = `${shape}, Send ${paintedButton ? 'painted' : 'without visible bounds'}`;
    for (const count of [1, 2, 3]) await checkChat(`message ${count} of a series goes out once through the same Send button ${name}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, refused }) => {
        await clickAt(start);
        const messages = ['到了', '在楼下', '你慢慢来'].slice(0, count);
        for (const text of messages) { await typeHere(text); await clickAt(chatPoints.send); }
        assert.deepEqual(app.delivered, messages);
        // Unaddressed text goes to the last clicked point: the first message to the field or contact, the others to Send.
        assert.deepEqual(fixture.requests.filter(r => r.action === 'typeText').map(r => r.target), messages.map((_, i) => i ? chatPoints.send : start));
        // Without new text the button and Return stay closed after every message, also a few pixels away.
        await refused(...sendAgain);
        assert.deepEqual(app.delivered, messages);
      }));
    const unseen = {
      'nothing changed': () => {},
      'only the caret blinked': (app) => { app.caret = !app.caret; },
      'only another part of the window changed': (app) => { app.notice = !app.notice; },
      'only the Send button repainted': (app) => { app.lit = !app.lit; },
      'the message list scrolled during both edits': (app) => { app.scrolled = true; },
      'a small part of the window repainted during both edits': (app) => { app.notice = true; },
      'the app put the sent text back': (app) => { app.text = '到了'; },
    };
    for (const [what, change] of Object.entries(unseen)) await checkChat(`new text that never appeared cannot reopen Send ${name}: ${what}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, refused }) => {
        await clickAt(start);
        // The window is back to its old look before the next text.
        if (what.includes('both')) app.afterInput = (request) => { if (request.action === 'typeText') change(app); else app.notice = app.scrolled = false; };
        await typeHere('到了');
        await clickAt(chatPoints.send);
        app.loseText = true;
        app.afterInput = (request) => { if (request.action === 'typeText') change(app); };
        await typeHere('在楼下');
        await refused(...clickAgain);
        assert.deepEqual(app.delivered, ['到了']);
      }));
    await checkChat(`refused text cannot reopen Send ${name}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, look, refused }) => {
        await clickAt(start);
        await typeHere('到了');
        await clickAt(chatPoints.send);
        app.loseText = true;
        fixture.replies = [Object.assign(new Error('the field changed'), { code: 'keyboard_field_changed' })];
        await assert.rejects(typeHere('在楼下'), /the field changed/);
        await look();
        await refused(...sendAgain);
        assert.deepEqual(app.delivered, ['到了']);
      }));
    await checkChat(`a lost receipt keeps Send closed ${name}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, refused }) => {
        await clickAt(start);
        await typeHere('到了');
        fixture.replies = [Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' })];
        await assert.rejects(clickAt(chatPoints.send), /no acknowledgement/);
        await refused(...sendAgain);
        assert.deepEqual(app.delivered, ['到了']);
      }));
    await checkChat(`retyping at the Send point keeps the next message protected ${name}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, step, refused }) => {
        await clickAt(start);
        await typeHere('到了');
        await clickAt(chatPoints.send);
        await typeHere('在楼下');
        await step({ action: 'typeText', text: '等你', ...chatPoints.send });
        await clickAt(chatPoints.send);
        assert.deepEqual(app.delivered, ['到了', '在楼下等你']);
        await refused(...sendAgain);
        assert.deepEqual(app.delivered, ['到了', '在楼下等你']);
      }));
    if (start === chatPoints.contact) {
      await checkChat(`new text at the field's own coordinates opens Send once ${name}`, () =>
        inChat({ paintedButton }, async ({ app, clickAt, typeHere, step, refused }) => {
          await clickAt(start);
          await typeHere('到了');
          await clickAt(chatPoints.send);
          await step({ action: 'typeText', text: '在楼下', ...chatPoints.composer });
          await clickAt(chatPoints.send);
          assert.deepEqual(app.delivered, ['到了', '在楼下']);
          await refused(...sendAgain);
          assert.deepEqual(app.delivered, ['到了', '在楼下']);
        }));
      await checkChat(`new text after a lost receipt cannot reopen Send ${name}`, () =>
        inChat({ paintedButton }, async ({ app, clickAt, typeHere, look, step, refused }) => {
          await clickAt(start);
          await typeHere('到了');
          fixture.replies = [Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' })];
          await assert.rejects(clickAt(chatPoints.send), /no acknowledgement/);
          await look();
          await step({ action: 'typeText', text: '在楼下', ...chatPoints.composer });
          await refused(...clickAgain);
          assert.deepEqual(app.delivered, ['到了']);
        }));
    }
    // The form keeps the submitted text on screen, so every further click that gets through delivers it again.
    const typeAgain = (text, point) => ({ action: 'typeText', text, ...point });
    const kept = {
      'the next text is lost twice': async ({ app, typeHere, step }) => {
        app.loseText = true;
        await typeHere('在楼下');
        await step(typeAgain('在楼下', chatPoints.send));
      },
      'a small part of the window repaints with every text and the next text is lost': async ({ app, typeHere }) => {
        app.loseText = true;
        await typeHere('在楼下');
      },
      'the old text only disappears with the next text, which is lost': async ({ app, typeHere }) => {
        app.loseText = true;
        app.afterInput = (request) => { if (request.action === 'typeText') app.text = ''; };
        await typeHere('在楼下');
      },
      'the next text is appended to the old one': async ({ typeHere }) => { await typeHere('在楼下'); },
      'the next text wraps and moves the old one': async ({ typeHere }) => { await typeHere('在等你呢'); },
    };
    if (start === chatPoints.contact) kept['the next text is lost, then lost again in the clicked field'] = async ({ app, clickAt, typeHere }) => {
      app.loseText = true;
      await typeHere('在楼下');
      await clickAt(chatPoints.composer);
      await typeHere('在楼下');
    };
    for (const [what, next] of Object.entries(kept)) await checkChat(`text that stays after Send is not sent twice ${name}: ${what}`, () =>
      inChat({ paintedButton }, async (chat) => {
        const { app, clickAt, typeHere, refused } = chat, first = what.includes('wraps') ? '我已经到你家楼下了哦快来' : '到了';
        app.keep = true;
        // Something small changes with each text and is back to its old look before the next one.
        if (what.includes('repaints')) app.afterInput = (request) => { app.notice = request.action === 'typeText'; };
        await clickAt(start);
        await typeHere(first);
        await clickAt(chatPoints.send);
        await next(chat);
        await refused(...clickAgain);
        assert.deepEqual(app.delivered, [first]);
      }));
    await checkChat(`the same text again cannot reopen Send ${name}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, refused }) => {
        await clickAt(start);
        await typeHere('到了');
        await clickAt(chatPoints.send);
        await typeHere('到了');
        await refused(...clickAgain);
        assert.deepEqual(app.delivered, ['到了']);
      }));
    await checkChat(`the same text again cannot reopen Send when the field held other text before it ${name}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, look, refused }) => {
        app.text = '嗯嗯嗯';
        await look();
        await clickAt(start);
        await typeHere('我到楼下了');
        await clickAt(chatPoints.send);
        await typeHere('我到楼下了');
        await refused(...clickAgain);
        assert.deepEqual(app.delivered, ['嗯嗯嗯我到楼下了']);
      }));
    if (start === chatPoints.composer) {
      await checkChat(`two lost texts after a lost receipt keep Send closed ${name}`, () =>
        inChat({ paintedButton }, async ({ app, clickAt, typeHere, look, step, refused }) => {
          app.keep = true;
          await clickAt(start);
          await typeHere('到了');
          fixture.replies = [Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' })];
          await assert.rejects(clickAt(chatPoints.send), /no acknowledgement/);
          await look();
          app.loseText = true;
          await step(typeAgain('在楼下', chatPoints.send));
          await step(typeAgain('等你', chatPoints.send));
          await refused(...clickAgain);
          assert.deepEqual(app.delivered, ['到了']);
        }));
      await checkChat(`a search before opening the contact does not widen the way back to Send ${name}`, () =>
        inChat({ paintedButton }, async ({ app, clickAt, typeHere, step, refused }) => {
          app.keep = true;
          app.focus = 'other';
          await step(typeAgain('Sam', { x: 700, y: 310 }));
          await clickAt(chatPoints.contact);
          app.focus = 'composer';
          await typeHere('到了');
          await clickAt(chatPoints.send);
          await refused(...sendAgain, { action: 'click', x: chatPoints.send.x - 60, y: chatPoints.send.y });
          assert.deepEqual(app.delivered, ['到了']);
        }));
    }
    await checkChat(`text typed into another field cannot reopen Send ${name}`, () =>
      inChat({ paintedButton }, async ({ app, clickAt, typeHere, refused }) => {
        await clickAt(start);
        await typeHere('到了');
        await clickAt(chatPoints.send);
        app.focus = 'other';
        await typeHere('在楼下');
        await refused(...clickAgain);
        assert.deepEqual(app.delivered, ['到了']);
      }));
  }

  // Search for a contact, open it from the results and type without coordinates. The text is recorded at the clicked result,
  // but it appears in the composer. Return at the composer sends it once.
  {
    const enter = { action: 'keypress', keys: ['ENTER'], ...searchPoints.composer };
    const search = async ({ app, clickAt, typeHere, step }, { click = clickAt, opened, submitted } = {}) => {
      app.focus = 'other';
      await clickAt(searchPoints.search);
      await typeHere('韩梅梅');
      if (submitted) await step({ ...enter, ...searchPoints.search });
      app.afterInput = (request) => { if (request.action === 'click') { app.other = ''; app.focus = 'composer'; opened?.(app); } };
      await click(searchPoints.result);
      app.afterInput = undefined;
    };
    await checkChat('a message typed after opening a search result goes out once with Return', () => inChat({ search: true }, async (chat) => {
      const { app, typeHere, step, refused } = chat;
      await search(chat);
      await typeHere('周五见');
      await step(enter);
      assert.deepEqual(app.delivered, ['周五见']);
      assert.deepEqual(fixture.requests.at(-2).target, searchPoints.result); // Where the text is recorded.
      await refused(enter);
      assert.deepEqual(app.delivered, ['周五见']);
    }));
    await checkChat('every message typed after opening a search result goes out once with Return', () => inChat({ search: true }, async (chat) => {
      const messages = ['周五见', '在楼下', '你慢慢来'];
      await search(chat);
      for (const [i, text] of messages.entries()) {
        if (i) await chat.clickAt(searchPoints.composer);
        await chat.typeHere(text);
        await chat.step(enter);
      }
      await chat.refused(enter, { ...enter, ...chatPoints.send });
      assert.deepEqual(chat.app.delivered, messages);
    }));
    // The app keeps the sent text in the field, so a repeat would deliver it again.
    await checkChat('after Return in a chat opened from a search result, Send beside the text is a repeat', () => inChat({ search: true, sendY: 880 }, async (chat) => {
      chat.app.keep = true;
      await search(chat);
      await chat.typeHere('周五见');
      await chat.step(enter);
      await chat.refused(enter, { action: 'click', x: 1478, y: 909 }, { action: 'click', x: 940, y: 917 });
      assert.deepEqual(chat.app.delivered, ['周五见']);
    }));
    // Return aimed at Send: far from the text it stays closed. Close to the text it goes out, and Send is a repeat.
    await checkChat('after a search result, Return at a distant Send stays closed', () => inChat({ search: true, sendY: 880 }, async (chat) => {
      await search(chat);
      await chat.typeHere('周五见');
      await chat.refused({ ...enter, x: 1478, y: 909 });
      assert.deepEqual(chat.app.delivered, []);
    }));
    for (const x of [780, 1000]) await checkChat(`after a search result, Return beside the text counts as a click there: ${x}`, () => inChat({ search: true }, async (chat) => {
      const text = x === 780 ? '周五见' : '周五见在楼下你慢慢来哦好';
      chat.app.keep = true;
      await search(chat);
      await chat.typeHere(text);
      await chat.step({ ...enter, x, y: 917 });
      await chat.refused(enter, { action: 'click', x, y: 917 }, { action: 'click', x: x + 30, y: 917 }, { action: 'click', x: x + 200, y: 917 });
      assert.deepEqual(chat.app.delivered, [text]);
    }));
    await checkChat('a Return refused before input leaves the message after a search result open', () => inChat({ search: true }, async (chat) => {
      await search(chat);
      await chat.typeHere('周五见');
      chat.app.loseReturn = true;
      fixture.replies = [Object.assign(new Error('the look is stale'), { code: 'stale_look' })];
      await assert.rejects(chat.step(enter), /the look is stale/);
      chat.app.loseReturn = false;
      chat.app.text = '';
      await chat.refused(enter);
      chat.app.text = '周五见';
      await chat.look();
      await chat.step(enter);
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, ['周五见']);
    }));
    // The user writes while Return is on its way. Live control waits for the receipt, so the next message is not taken for a repeat.
    for (const live of [true, false]) await checkChat(`a new message from the user during Return ${live ? 'leaves the next text open in live control' : 'keeps Return closed without live control'}`, () => inChat({}, async (chat) => {
      const own = { ...enter, ...chatPoints.contact }, next = { ...enter, x: chatPoints.composer.x + 60, y: chatPoints.composer.y };
      await chat.clickAt(chatPoints.contact);
      await chat.typeHere('到了');
      const user = new AbortController();
      // Only the helper client knows when Return has been written. Deliver its receipt after cancellation.
      const create = net.createConnection;
      net.createConnection = () => {
        const socket = new EventEmitter();
        queueMicrotask(() => socket.emit('connect'));
        return Object.assign(socket, {
          setEncoding() {}, end() {}, destroy() { socket.destroyed = true; },
          write() {
            queueMicrotask(() => user.abort());
            setTimeout(() => { if (!socket.destroyed) socket.emit('data', '{"ok":true}\n'); }, 25);
          },
        });
      };
      fixture.answer = (request, options) => macosHelper.daemonCommand('act', request, 1000, options.signal);
      try { await assert.rejects(executeAct('', { stateId: chat.state(), actions: [own] }, user.signal, undefined, { ...pctx, livePace: live })); }
      finally { delete fixture.answer; net.createConnection = create; }
      await chat.look();
      await chat.step({ action: 'typeText', text: '我晚点到', ...chatPoints.composer });
      if (live) await chat.step(next); else await chat.refused(next);
      if (live) await chat.refused(next);
      assert.deepEqual(chat.app.delivered, live ? ['到了', '我晚点到'] : ['到了']);
    }));
    const long = '我已经到你家楼下了哦快来接我一下吧外面有点冷我在门口等你';
    await checkChat('a long message after opening a search result does not stop the next one', () => inChat({ search: true }, async (chat) => {
      await search(chat);
      await chat.typeHere(long);
      await chat.step(enter);
      await chat.clickAt(searchPoints.composer);
      await chat.typeHere('在楼下');
      await chat.step(enter);
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, [long, '在楼下']);
    }));
    for (const reply of ['arrives', 'is lost']) await checkChat(`a kept long message is not sent again when the next text is lost and the reply to Return ${reply}`, () => inChat({ search: true }, async (chat) => {
      chat.app.keep = true;
      await search(chat);
      await chat.typeHere(long);
      if (reply === 'is lost') {
        fixture.replies = [Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' })];
        await assert.rejects(chat.step(enter), /no acknowledgement/);
        await chat.look();
      } else await chat.step(enter);
      chat.app.loseText = true;
      await chat.step({ action: 'typeText', text: '在楼下', ...searchPoints.composer });
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, [long]);
    }));
    await checkChat('Return stays closed when the click was on a button with a label that lights up with the text', () => inChat({ search: true, labelled: true }, async (chat) => {
      await search(chat);
      await chat.typeHere('周五见');
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, []);
    }));
    // The pictures do not show that the new text is alone in a field that never held the earlier one.
    const next = (change) => async ({ app, typeHere }) => {
      app.loseText = true;
      app.afterInput = (request) => { if (request.action === 'typeText') change?.(app); };
      await typeHere('周五见');
    };
    const unclear = {
      'the message was lost': next(),
      'the message was lost and the caret blinked': next((app) => { app.caret = !app.caret; }),
      'the message was lost and Send repainted': next((app) => { app.lit = true; }),
      'the message was lost and another part of the window changed': next((app) => { app.notice = true; }),
      'the message went into the search field': async ({ app, typeHere }) => { app.focus = 'other'; await typeHere('周五见'); },
      'the message is also written elsewhere': async ({ app, typeHere }) => {
        app.afterInput = (request) => { if (request.action === 'typeText') app.other = '周五见'; };
        await typeHere('周五见');
      },
      'the message also appeared in another place of the window': async ({ app, typeHere }) => { app.echo = true; await typeHere('周五见'); },
      'the message was sent to another point': ({ step }) => step({ action: 'typeText', text: '周五见', x: 700, y: 400 }),
      'the message is the searched text': ({ typeHere }) => typeHere('韩梅梅'),
      'the searched text came back': async ({ app, typeHere }) => { await typeHere('周五见'); app.other = '韩梅梅'; },
      'the message is gone again': async ({ app, typeHere }) => { await typeHere('周五见'); app.text = ''; },
    };
    // What the click on the result leaves in the window before the message is typed.
    const opened = {
      'the searched text is still in its field': (app) => { app.other = '韩梅梅'; },
      'the earlier text moved into the composer': (app) => { app.text = '韩梅梅'; },
      'the earlier text moved into the line above the message': (app) => { app.above = '韩梅梅'; },
    };
    for (const what of Object.keys(opened)) unclear[what] = ({ typeHere }) => typeHere('周五见');
    opened['the earlier text moved into the composer and the message wraps'] = opened['the earlier text moved into the composer'];
    unclear['the earlier text moved into the composer and the message wraps'] = ({ typeHere }) => typeHere('周五见在楼下你慢慢来哦');
    for (const [what, after] of Object.entries(unclear)) await checkChat(`Return stays closed after a search result: ${what}`, () => inChat({ search: true }, async (chat) => {
      await search(chat, { opened: opened[what] });
      await after(chat);
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, []);
    }));
    await checkChat('Return stays closed after a search result when Return was pressed in the search field', () => inChat({ search: true }, async (chat) => {
      await search(chat, { submitted: true });
      await chat.typeHere('周五见');
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, []);
    }));
    await checkChat('Return stays closed after a click on a contact that did not appear with the searched text', () => inChat({ search: true }, async (chat) => {
      await search(chat, { click: () => chat.clickAt({ x: 333, y: 700 }) });
      await chat.typeHere('周五见');
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, []);
    }));
    await checkChat('two Returns in one key press stay closed after a search result', () => inChat({ search: true }, async (chat) => {
      await search(chat);
      await chat.typeHere('周五见');
      await chat.refused({ ...enter, keys: ['ENTER', 'ENTER'] });
      assert.deepEqual(chat.app.delivered, []);
    }));
    await checkChat('Return stays closed after a search result when the reply to its click is lost', () => inChat({ search: true }, async (chat) => {
      await search(chat, { click: async (point) => {
        fixture.replies = [Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' })];
        await assert.rejects(chat.clickAt(point), /no acknowledgement/);
        await chat.look();
      } });
      await chat.step({ action: 'typeText', text: '周五见', ...searchPoints.result });
      await chat.refused(enter);
      assert.deepEqual(chat.app.delivered, []);
    }));
  }

  // The same Return in a chat that keeps the sent text in its field.
  for (const [what, texts] of Object.entries({ 'is appended to the old one': ['到了', '在楼下'], 'wraps and moves the old one': ['我已经到你家楼下了哦快来', '在等你呢'] })) {
    for (const [shape, start] of Object.entries(chatShapes)) await checkChat(`Return does not send a kept text again ${shape}: the next text ${what}`, () => inChat({}, async ({ app, clickAt, typeHere, refused }) => {
      app.keep = true;
      await clickAt(start);
      await typeHere(texts[0]);
      await clickAt(chatPoints.send);
      await typeHere(texts[1]);
      await refused({ action: 'keypress', keys: ['Return'], ...chatPoints.composer });
      assert.deepEqual(app.delivered, [texts[0]]);
    }));
  }

  // Text sent to the field's own coordinates, and text without coordinates after a click on Send, which is recorded at
  // Send. `keep` leaves a sent text in the field, so every further submit that gets through delivers it again.
  for (const paintedButton of [true, false]) {
    const name = `Send ${paintedButton ? 'painted' : 'without visible bounds'}`;
    const inField = (text) => ({ action: 'typeText', text, ...chatPoints.composer });
    const sendFirst = async ({ app, clickAt, typeHere }, text = '到了') => {
      app.keep = true;
      await clickAt(chatPoints.composer);
      await typeHere(text);
      await clickAt(chatPoints.send);
      assert.deepEqual(app.delivered, [text]);
    };
    const lost = {
      'nothing changed': () => {},
      'only the caret blinked': (app) => { app.caret = !app.caret; },
      'only another part of the window changed': (app) => { app.notice = !app.notice; },
      'only the Send button repainted': (app) => { app.lit = !app.lit; },
      'the old text disappeared': (app) => { app.text = ''; },
    };
    for (const [what, change] of Object.entries(lost)) await checkChat(`addressed text that never appeared cannot reopen Send, ${name}: ${what}`, () =>
      inChat({ paintedButton }, async (chat) => {
        const { app, look, step, refused } = chat;
        await sendFirst(chat);
        app.loseText = true;
        app.afterInput = (request) => { if (request.action === 'typeText') change(app); };
        await step(inField('在楼下'));
        await refused(...sendAgain, { action: 'keypress', keys: ['Return'], ...chatPoints.composer });
        await look();
        await step(inField('在楼下'));
        await refused(...clickAgain);
        assert.deepEqual(app.delivered, ['到了']);
      }));
    await checkChat(`addressed text that never appeared cannot reopen Return, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, clickAt, typeHere, step, refused } = chat, enter = { action: 'keypress', keys: ['Return'], ...chatPoints.composer };
      app.keep = true;
      await clickAt(chatPoints.composer);
      await typeHere('到了');
      await step(enter);
      app.loseText = true;
      await step(inField('在楼下'));
      await refused(enter);
      assert.deepEqual(app.delivered, ['到了']);
    }));
    await checkChat(`addressed text that appears after two lost ones opens Send once, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, clickAt, step, refused } = chat;
      await sendFirst(chat);
      app.keep = false; app.text = ''; app.loseText = true;
      await step(inField('在楼下'));
      await clickAt(chatPoints.composer);
      await step(inField('在楼下'));
      app.loseText = false;
      await step(inField('在楼下'));
      await clickAt(chatPoints.send);
      await refused(...clickAgain);
      assert.deepEqual(app.delivered, ['到了', '在楼下']);
    }));
    for (const click of [false, true]) await checkChat(`addressed text that is drawn late opens Send ${click ? 'after a click in the field' : 'on the next look'}, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, clickAt, look, step } = chat;
      await sendFirst(chat);
      app.keep = false; app.text = ''; app.loseText = true;
      await look();
      await step(inField('在楼下'));
      if (click) await clickAt(chatPoints.composer);
      app.text = '在楼下';
      await look();
      await clickAt(chatPoints.send);
      assert.deepEqual(app.delivered, ['到了', '在楼下']);
    }));
    for (const text of ['好', '1']) await checkChat(`a message of one character goes out at the field's own coordinates, ${name}: ${text}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, clickAt, step } = chat;
      await sendFirst(chat);
      app.keep = false; app.text = ''; app.caret = false;
      await step(inField(text));
      await clickAt(chatPoints.send);
      await step(inField('在楼下'));
      await clickAt(chatPoints.send);
      assert.deepEqual(app.delivered, ['到了', text, '在楼下']);
    }));

    const emptySend = async ({ app, clickAt, typeHere }, text = '到了') => {
      app.keep = true;
      await clickAt(chatPoints.send);
      assert.deepEqual(app.delivered, []);
      await typeHere(text);
      await clickAt(chatPoints.send);
      assert.deepEqual(app.delivered, [text]);
    };
    await checkChat(`text typed after a click on Send with an empty field goes out once, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      await emptySend(chat);
      await chat.refused(...clickAgain);
      assert.deepEqual(chat.app.delivered, ['到了']);
    }));
    await checkChat(`a lost reply after a click on Send with an empty field keeps Send closed, ${name}`, () => inChat({ paintedButton }, async ({ app, clickAt, typeHere, refused }) => {
      app.keep = true;
      await clickAt(chatPoints.send);
      await typeHere('到了');
      fixture.replies = [Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' })];
      await assert.rejects(clickAt(chatPoints.send), /no acknowledgement/);
      await refused(...clickAgain);
      assert.deepEqual(app.delivered, ['到了']);
    }));
    await checkChat(`a click in the field between the text and Send does not hide the first Send, ${name}`, () => inChat({ paintedButton }, async ({ app, clickAt, typeHere, refused }) => {
      app.keep = true;
      await clickAt(chatPoints.send);
      await typeHere('到了');
      await clickAt(chatPoints.composer);
      await clickAt(chatPoints.send);
      await refused(...clickAgain);
      assert.deepEqual(app.delivered, ['到了']);
    }));
    // The faint button changes with its field, but its outline cannot be read from the picture.
    if (paintedButton) await checkChat('text typed after a click on Send with an empty field goes out once when a faint Send repaints', () => inChat({ faint: true, sendY: 955 }, async ({ app, clickAt, typeHere, refused }) => {
      const send = { x: 1478, y: 984 };
      app.keep = true;
      await clickAt(send);
      await typeHere('到了');
      await clickAt(send);
      await refused({ action: 'click', ...send }, { action: 'click', x: send.x - 30, y: send.y });
      assert.deepEqual(app.delivered, ['到了']);
    }));
    for (const [where, next] of Object.entries({ 'without coordinates': undefined, 'at the field': chatPoints.composer })) {
      const type = ({ typeHere, step }, text) => next ? step(inField(text)) : typeHere(text);
      await checkChat(`after a click on Send with an empty field, a lost next text cannot reopen Send, ${name}: ${where}`, () => inChat({ paintedButton }, async (chat) => {
        await emptySend(chat);
        chat.app.loseText = true;
        await type(chat, '在楼下');
        await chat.refused(...clickAgain);
        assert.deepEqual(chat.app.delivered, ['到了']);
      }));
      await checkChat(`after a click on Send with an empty field, every new message goes out once, ${name}: ${where}`, () => inChat({ paintedButton }, async (chat) => {
        await emptySend(chat);
        chat.app.keep = false; chat.app.text = '';
        for (const text of ['在楼下', '好', '你慢慢来']) { await type(chat, text); await chat.clickAt(chatPoints.send); }
        await chat.refused(...clickAgain);
        assert.deepEqual(chat.app.delivered, ['到了', '在楼下', '好', '你慢慢来']);
      }));
    }
    await checkChat(`a lost addressed text keeps Send closed after a repaint and after text in a search field, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, step, refused } = chat;
      await sendFirst(chat);
      app.loseText = true;
      await step(inField('在楼下'));
      app.scrolled = true;
      await refused(...clickAgain);
      app.scrolled = false; app.loseText = false; app.focus = 'other';
      await chat.look();
      await step({ action: 'typeText', text: 'Sam', x: 700, y: 310 });
      await refused(...clickAgain);
      assert.deepEqual(app.delivered, ['到了']);
    }));
    await checkChat(`addressed text whose reply is lost keeps Send closed when it is not in the field, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, look, step, refused } = chat;
      await sendFirst(chat);
      app.loseText = true;
      fixture.replies = [Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' })];
      await assert.rejects(step(inField('在楼下')), /no acknowledgement/);
      await look();
      await refused(...clickAgain);
      assert.deepEqual(app.delivered, ['到了']);
    }));
    await checkChat(`text drawn late after a click on Send with an empty field goes out once, ${name}`, () => inChat({ paintedButton }, async ({ app, clickAt, typeHere, look, refused }) => {
      app.keep = true; app.loseText = true;
      await clickAt(chatPoints.send);
      await typeHere('到了');
      app.text = '到了';
      await look();
      await clickAt(chatPoints.send);
      await refused(...clickAgain);
      assert.deepEqual(app.delivered, ['到了']);
    }));
    await checkChat(`Send just below the text field, clicked while the field was empty, sends the text once, ${name}`, () => inChat({ paintedButton, sendY: 955 }, async ({ app, clickAt, typeHere, refused }) => {
      const send = { x: 1478, y: 984 };
      app.keep = true;
      await clickAt(send);
      await typeHere('我已经到你家楼下了哦快来');
      await clickAt(send);
      await refused({ action: 'click', ...send }, { action: 'click', x: send.x - 30, y: send.y });
      assert.deepEqual(app.delivered, ['我已经到你家楼下了哦快来']);
    }));
    if (paintedButton) await checkChat('a click one pixel beside the first point on Send still covers the whole painted button', () => inChat({}, async ({ app, clickAt, typeHere, refused }) => {
      app.keep = true;
      await clickAt(chatPoints.send);
      await typeHere('到了');
      await clickAt({ x: chatPoints.send.x - 1, y: chatPoints.send.y });
      await refused(...sendAgain, { action: 'click', x: 1530, y: 1064 });
      assert.deepEqual(app.delivered, ['到了']);
    }));
    await checkChat(`after a click on Send with an empty field, text typed after a click in the field goes out, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, clickAt, typeHere } = chat;
      await emptySend(chat);
      app.keep = false; app.text = '';
      await clickAt(chatPoints.composer);
      await typeHere('在楼下');
      await clickAt(chatPoints.send);
      assert.deepEqual(app.delivered, ['到了', '在楼下']);
    }));
    for (const how of ['reaches the window', 'is refused before input']) await checkChat(`text drawn late after a narrow one opens Send although a click in the field ${how}, ${name}`, () => inChat({ paintedButton }, async (chat) => {
      const { app, clickAt, look, step } = chat;
      app.caret = false;
      await sendFirst(chat, '1');
      app.keep = false; app.text = ''; app.loseText = true;
      await look();
      await step(inField('在楼下'));
      if (how.includes('refused')) fixture.replies = [{ outcome: 'didnt', performed: { delivery: 'none', inputDispatch: 'none' }, error: { code: 'user_active', message: 'busy' } }];
      await clickAt(chatPoints.composer).catch(() => {});
      app.text = '在楼下';
      await look();
      await clickAt(chatPoints.send);
      assert.deepEqual(app.delivered, ['1', '在楼下']);
    }));
    // The typed point is the field or the contact, not a button: clicking it once more must not cost the send.
    for (const [what, point] of Object.entries({ field: chatPoints.composer, contact: chatPoints.contact, 'lower part of the field': { x: 1000, y: 1020 } }))
      for (const how of ['Send', 'Return']) await checkChat(`a second click on the ${what} before ${how} does not stop the message, ${name}`, () => inChat({ paintedButton }, async ({ app, clickAt, typeHere, step }) => {
        await clickAt(point);
        await typeHere('到了');
        await clickAt(point);
        await (how === 'Send' ? clickAt(chatPoints.send) : step({ action: 'keypress', keys: ['Return'], ...point }));
        assert.deepEqual(app.delivered, ['到了']);
      }));
  }

  // Two fields of a form: a click on the second one is not known to be a submit, but nothing confirms the opposite either.
  for (const [gap, second] of [['far apart', { x: 700, y: 600 }], ['one above the other', { x: 710, y: 370 }]]) {
    const fill = async ({ app, clickAt, typeHere }) => {
      app.focus = 'other';
      await clickAt({ x: 700, y: 310 });
      await typeHere('Sam');
      await clickAt(second);
      app.focus = 'composer';
      await typeHere('abc');
    };
    await checkChat('Return in the second of two fields goes out, ' + gap, () => inChat({ paintedButton: false }, async (chat) => {
      await fill(chat);
      await chat.step({ action: 'keypress', keys: ['Return'], ...second });
      assert.deepEqual(chat.app.delivered, ['abc']);
    }));
    await checkChat('a third field after two others can be clicked and submitted, ' + gap, () => inChat({ paintedButton: false }, async (chat) => {
      await fill(chat);
      await chat.clickAt({ x: second.x + 6, y: second.y + 45 });
      await chat.typeHere('x');
      await chat.clickAt(chatPoints.send);
      assert.deepEqual(chat.app.delivered, ['abcx']);
    }));
  }

  await check('lost focus twice across observations stops before any keyboard event', async () => {
    fixture.front = {pid:fixture.target.pid,windowId:fixture.target.windowId + 1};
    try {
      const {root,stateId} = await observe('test.local','pixels');
      await assert.rejects(act(stateId,[type]), /no focus to follow/);
      const next = await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
      await assert.rejects(act(next.details.capture.stateId,[{action:'keypress',keys:['Return']}]),
        {code:'computer_use_recovery_exhausted'});
      assert.deepEqual(fixture.requests,[]);
      assert.deepEqual(fixture.activations,[]);
    } finally { fixture.front = {pid:99,windowId:98}; }
  });

  await check('a second proven refusal ends recovery despite a fresh frame, new coordinates and a ticking clock', async () => {
    const {root,stateId} = await observe('test.local','pixels');
    const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
    const received = [];
    fixture.replies = ['stale_ref', 'stale_ref'].map(code => Object.assign(new Error('control disappeared'), {code}));
    const attempt = (id, x) => withActOutcome('act_ui', {reportComputerUseOutcome: r => received.push(r)},
      () => act(id, [{...click,x}]));
    try {
      await assert.rejects(attempt(stateId,12), /control disappeared/);
      fixture.frame = 111;
      await assert.rejects(attempt(await fresh(),28), {code:'computer_use_recovery_exhausted'});
      await assert.rejects(attempt(await fresh(),51), {code:'computer_use_recovery_exhausted'});
      assert.equal(fixture.requests.length,2);
      assert.deepEqual(received.slice(0,2), Array(2).fill({version:1,outcome:'not_sent',reason:'stale_state'}));
      assert.equal(received[2].outcome,'not_sent');
    } finally { fixture.replies = []; }
  });

  for (const mode of ['lost reply','empty reply','AX timeout']) {
    await check('one submission without a draft despite ' + mode + ', repaint and a switch to Return', async () => {
      fixture.front = {...fixture.target};
      const {root,stateId} = await observe('test.local','pixels');
      const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
      let accepted = 0;
      fixture.receive = () => { accepted++; };
      fixture.replies = [mode === 'empty reply' ? undefined :
        Object.assign(new Error('no acknowledgement'), {code:mode === 'AX timeout' ? 'press_delivery_uncertain' : 'transport_lost'})];
      try {
        await assert.rejects(act(stateId,[click]), /no acknowledgement|invalid result/);
        for (const next of [{...click,x:57}, {action:'keypress',keys:['Return']}]) {
          fixture.frame = 255 - fixture.frame;
          await assert.rejects(act(await fresh(),[next]), {code:'computer_use_recovery_exhausted',message:/check.*window/i});
        }
        assert.equal(accepted,1);
        assert.deepEqual(fixture.activations,[]);
      } finally { delete fixture.receive; fixture.replies = []; fixture.front = {pid:99,windowId:98}; }
    });
  }

  await check('two requested harmless button presses both reach the receiver', async () => {
    const {root,stateId} = await observe('test.local','pixels');
    let count = 0;
    fixture.receive = () => { count++; };
    fixture.replies = Array(2).fill({outcome:'worked',performed:{delivery:'ax',grounding:'description'}});
    try {
      await act(stateId,[click]);
      const next = await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
      await act(next.details.capture.stateId,[click]);
      assert.equal(count,2);
    } finally { delete fixture.receive; fixture.replies = []; }
  });

  for (const draft of [false, true]) {
    await check('focus loss after Return before Tab preserves the submission ' + (draft ? 'with' : 'without') + ' a draft', async () => {
      const {root,stateId} = await observe('test.local','pixels');
      const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
      let submissions = 0;
      try {
        if (draft) await act(stateId,[{...type,x:25,y:75}]);
        fixture.front = {...fixture.target};
        fixture.receive = () => { submissions++; };
        fixture.replies = [Object.assign(new Error('focus changed before Tab'), {code:'keyboard_window_changed'})];
        const reports = [];
        await assert.rejects(withActOutcome('act_ui', {reportComputerUseOutcome: r => reports.push(r)},
          async () => act(draft ? await fresh() : stateId,[{action:'keypress',keys:['Return','Tab']}])), /focus changed before Tab/);
        assert.deepEqual(reports,[{version:1,outcome:'unknown',reason:'focus_changed'}]);
        assert.equal(fixture.requests.at(-1).params.delivery,'hid');
        for (const retry of [{action:'keypress',keys:['Return']}, {...click,x:82,y:75}]) {
          await assert.rejects(act(await fresh(),[retry]), {code:'computer_use_recovery_exhausted'});
        }
        assert.equal(submissions,1);
      } finally { delete fixture.receive; fixture.replies = []; fixture.front = {pid:99,windowId:98}; }
    });
  }

  const enter = {action:'keypress',keys:['Return'],x:20,y:75};
  for (const [name, refused, draft] of [['text', {...type,x:20,y:75}], ['Return', enter], ['Return after a draft', enter, true]]) {
    await check('screen_locked replies to ' + name + ' leave the window usable', async () => {
      const {root,stateId} = await observe('test.local','pixels');
      const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
      let state = stateId;
      try {
        if (draft) { await act(state,[{...type,x:20,y:75}]); state = await fresh(); }
        // Three refusals: two would exhaust an ordinary focus failure.
        for (let i = 0; i < 3; i++) {
          fixture.replies = [Object.assign(new Error('The screen is locked'), {code:'screen_locked'})];
          const reports = [];
          await assert.rejects(withActOutcome('act_ui', {reportComputerUseOutcome: r => reports.push(r)},
            async () => act(state,[refused])), /The screen is locked/);
          assert.equal(reports[0].outcome,'not_sent');
          state = await fresh();
        }
        fixture.replies = [];
        const before = fixture.requests.length;
        await act(state,[refused]);
        assert.equal(fixture.requests.length,before + 1);
      } finally { fixture.replies = []; }
    });
  }

  await check('a partial edit cannot be replayed as a full insertion after observing', async () => {
    const {root,stateId} = await observe('test.local','pixels');
    const edit = {...type,x:20,y:75};
    fixture.replies = [Object.assign(new Error('draft interrupted'), {code:'partial_text_input'})];
    await assert.rejects(act(stateId,[edit]), /draft interrupted/);
    const next = await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
    await assert.rejects(act(next.details.capture.stateId,[{...edit,x:36}]), {code:'computer_use_recovery_exhausted'});
    const confirm = await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
    await assert.rejects(act(confirm.details.capture.stateId,[{action:'keypress',keys:['Return'],x:20,y:75}]),
      {code:'computer_use_recovery_exhausted'});
    const send = await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
    await assert.rejects(act(send.details.capture.stateId,[{...click,x:82,y:75}]), {code:'computer_use_recovery_exhausted'});
    fixture.outline = {role:'AXWindow',children:[{role:'AXButton',ref:'send',canPress:true,rect:{x:2,y:4,w:12,h:10}}]};
    try {
      const moved = await executeObserve('', {root,mode:'fused'}, undefined, undefined, pctx);
      await assert.rejects(act(moved.details.capture.stateId,[{action:'press',ref:moved.details.outline.root.children[0].ref}]),
        {code:'computer_use_recovery_exhausted'});
    } finally { delete fixture.outline; }
    assert.equal(fixture.requests.length,1);
  });

  const paused = () => ({outcome:'didnt',performed:{delivery:'hid',inputDispatch:'none'},error:{code:'user_active',message:'user is active'}});

  await check('an unsent foreground click waits for a new observation and never exhausts the window', async () => {
    fixture.front = {...fixture.target};
    const {root,stateId} = await observe('test.local','pixels');
    const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
    try {
      fixture.replies = [paused()];
      const first = await act(stateId,[click]).then(r => JSON.stringify(r), e => String(e.message));
      assert.match(first,/user/i);
      assert.equal(fixture.requests.length,1);
      await assert.rejects(act(stateId,[click]), /Observe this window again|stale/i);
      assert.equal(fixture.requests.length,1);
      for (let i=2;i<5;i++) {
        fixture.replies = [paused()];
        await act(await fresh(),[click]).catch(e => assert.notEqual(e.code,'computer_use_recovery_exhausted'));
        assert.equal(fixture.requests.length,i);
      }
      fixture.replies = [paused()];
      await assert.rejects(act(await fresh(),[click]), {code:'computer_use_recovery_exhausted',message:/computer is free/});
      assert.equal(fixture.requests.length,5);
      await act(await fresh(),[click]);
      assert.equal(fixture.requests.length,6);
    } finally { fixture.replies = []; fixture.front = {pid:99,windowId:98}; }
  });

  await check('a window used by someone else is observed again, twice in one turn if needed, and stays usable', async () => {
    const {root,stateId} = await observe('test.local','pixels');
    const outdated = () => ({outcome:'didnt',performed:{delivery:'none',inputDispatch:'none'},error:{code:'user_active',message:'No input sent for this step. The user or another program used this window'}});
    let look = stateId;
    try {
      for (let i=1;i<=2;i++) {
        fixture.replies = [outdated()];
        const refused = await act(look,[click]);
        assert.match(executionNote(refused.details),/used this window/);
        assert.equal(foregroundNote(refused.details.execution),'');
        assert.equal(fixture.requests.length,i);
        // The refused action already returns a new observation. It is usable without another observe call.
        assert.notEqual(refused.details.capture.stateId,look);
        look = refused.details.capture.stateId;
      }
      // A coordinate scroll sends a zero-distance event first. Both are refused, and the result still carries a new state.
      fixture.replies = [outdated(), outdated()];
      const scrolled = await act(look,[{action:'scroll',x:12,y:20,scrollX:0,scrollY:40}]);
      assert.match(executionNote(scrolled.details),/used this window/);
      assert.notEqual(scrolled.details.capture.stateId,look);
      const sent = fixture.requests.length;
      await act(scrolled.details.capture.stateId,[click]);
      assert.equal(fixture.requests.length,sent+1);
    } finally { fixture.replies = []; }
  });

  await check('repeated pauses never consume a recovered foreground window', async () => {
    fixture.front = {pid:99,windowId:98};
    const {root,stateId} = await observe('test.local');
    await act(stateId,[click]);
    const runId = 'repeated pauses never consume a recovered foreground window';
    await runEnsureApp({bundleId:'test.local',foregroundRoot:root}, tcx(runId), pctx);
    const fresh = async () => (await executeObserve('', {root}, undefined, undefined, pctx)).details.capture.stateId;
    try {
      let look = clickReceipt(fixture.target).freshCapture.stateId;
      for (let i=1;i<=5;i++) {
        fixture.replies = [paused()];
        const failure = await act(look,[click]).then(() => undefined, e => e);
        assert.equal(failure?.code === 'computer_use_recovery_exhausted', i === 5, failure?.message);
        assert.equal(clickReceipt(fixture.target)?.phase,'foreground');
        assert.equal(fixture.requests.length,1+i);
        if (i === 1) {
          await assert.rejects(act(look,[click]));
          assert.equal(clickReceipt(fixture.target)?.phase,'foreground');
          assert.equal(fixture.requests.length,2);
        }
        look = await fresh();
      }
      await act(look,[click]);
      assert.deepEqual([fixture.requests.at(-1).policy,fixture.requests.at(-1).recoveredWindow],['foreground',44]);
    } finally { fixture.replies = []; }
  });

  await check('a key refused before dispatch counts as a pause, not as an unavailable target', async () => {
    fixture.front = {...fixture.target};
    const {root,stateId} = await observe('test.local','pixels');
    const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
    const refused = () => Object.assign(new Error('paused before key'), {code:'user_active_before_key'});
    const tab = {action:'keypress',keys:['Tab']};
    try {
      let look = stateId;
      for (let i=1;i<5;i++) {
        fixture.replies = [refused()];
        await assert.rejects(act(look,[tab]), /paused before key/);
        look = await fresh();
      }
      fixture.replies = [refused()];
      await assert.rejects(act(look,[tab]), {code:'computer_use_recovery_exhausted',message:/computer is free/});
      await act(await fresh(),[tab]);
      assert.equal(fixture.requests.length,6);
    } finally { fixture.replies = []; fixture.front = {pid:99,windowId:98}; }
  });

  await check('an unsent foreground Return keeps the draft submittable', async () => {
    fixture.front = {pid:99,windowId:98};
    const {root,stateId} = await observe('test.local','pixels');
    const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
    const enter = {action:'keypress',keys:['Return']};
    try {
      await act(stateId,[{...type,x:40,y:78}]);
      fixture.front = {...fixture.target};
      fixture.replies = [paused()];
      await act(await fresh(),[enter]).catch(e => assert.match(e.message,/user/i));
      await act(await fresh(),[enter]);
      assert.deepEqual(fixture.requests.map(r => r.action),['typeText','keypress','keypress']);
      await assert.rejects(act(await fresh(),[enter]), /No repeat input was sent/);
    } finally { fixture.replies = []; fixture.front = {pid:99,windowId:98}; }
  });

  await check('an uncertain click only allows a control proven to be a different one', async () => {
    fixture.front = {pid:99,windowId:98};
    const send = {role:'AXButton',canPress:true,ref:'a1',identifier:'send',rect:{x:10,y:10,w:20,h:10}};
    const help = {role:'AXButton',canPress:true,ref:'b1',identifier:'help',rect:{x:60,y:10,w:20,h:10}};
    const plain = {role:'AXButton',canPress:true,ref:'c1',rect:{x:60,y:60,w:20,h:10}};
    fixture.outline = {role:'AXWindow',children:[send,help,plain]};
    const at = b => ({action:'click',x:b.rect.x+5,y:b.rect.y+5});
    try {
      const {root,stateId} = await observe('test.local','fused');
      const fresh = async () => (await executeObserve('',{root,mode:'fused'},undefined,undefined,pctx)).details.capture.stateId;
      const stopped = {code:'computer_use_recovery_exhausted'};
      fixture.replies = [Object.assign(new Error('no acknowledgement'),{code:'transport_lost'})];
      await assert.rejects(act(stateId,[at(send)]), /no acknowledgement/);
      await assert.rejects(act(await fresh(),[at(send)]), stopped);
      await assert.rejects(act(await fresh(),[at(plain)]), stopped);
      await assert.rejects(act(await fresh(),[{action:'keypress',keys:['Space']}]), stopped);
      assert.equal(fixture.requests.length,1);
      fixture.replies = [{outcome:'worked',performed:{delivery:'pid',grounding:'coordinates'}}];
      await act(await fresh(),[at(help)]);
      assert.equal(fixture.requests.length,2);
      Object.assign(send,{ref:'a2',rect:{x:10,y:60,w:20,h:10}});
      await assert.rejects(act(await fresh(),[at(send)]), stopped);
      assert.equal(fixture.requests.length,2);
    } finally { delete fixture.outline; fixture.replies = []; }
  });

  await check('only a proven pre-key refusal releases the foreground Return reservation', async () => {
    fixture.front = {pid:99,windowId:98};
    const {root,stateId} = await observe('test.local','pixels');
    const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
    const enter = {action:'keypress',keys:['Return']};
    try {
      await act(stateId, [{...type,x:40,y:78}]);
      assert.equal(fixture.requests.at(-1).params.delivery,'pid');
      fixture.front = {...fixture.target};
      fixture.replies = [Object.assign(new Error('paused before key'), {code:'user_active_before_key'})];
      await assert.rejects(act(await fresh(), [enter]), /paused before key/);
      assert.equal(fixture.requests.at(-1).params.delivery,'hid');
      fixture.replies = [Object.assign(new Error('uncertain input'), {code:'user_active'})];
      await assert.rejects(act(await fresh(), [enter]), /uncertain input/);
      await assert.rejects(act(await fresh(), [enter]), /No repeat input was sent/);
      assert.deepEqual(fixture.requests.map(r => r.action), ['typeText','keypress','keypress']);
    } finally {
      fixture.front = {pid:99,windowId:98};
      fixture.replies = [];
    }
  });

  await check('a hover and lost helper replies preserve the draft submission guard', async () => {
    fixture.front = {pid:99,windowId:98};
    fixture.clickOutcome = 'unknown';
    const {root,stateId} = await observe('test.local','pixels');
    const fresh = async () => (await executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx)).details.capture.stateId;
    const edit = {...type,x:40,y:78};
    const send = {action:'click',x:87,y:78};
    const enter = {action:'keypress',keys:['Return'],x:87,y:78};
    const lost = () => Object.assign(new Error('connection interrupted'), {code:'transport_lost'});
    fixture.replies = [lost()];
    await assert.rejects(act(stateId, [edit]), /connection interrupted/);
    await act(await fresh(), [{...send,action:'moveMouse'}]);
    fixture.replies = [lost()];
    await assert.rejects(act(await fresh(), [send]), /connection interrupted/);
    await assert.rejects(act(await fresh(), [enter]), /delivery is uncertain/);
    assert.deepEqual(fixture.requests.map(r => r.action), ['typeText','moveMouse','click']);
    await assert.rejects(act(await fresh(), [edit]), /No repeat input was sent/);
    // A known pre-dispatch rejection of replacement text cannot clear the older pending submission.
    fixture.replies = [Object.assign(new Error('field changed'), {code:'keyboard_field_changed'})];
    await assert.rejects(act(await fresh(), [{...edit,text:'Replacement'}]), /field changed/);
    await assert.rejects(act(await fresh(), [send]), /No repeat input was sent/);
    // An edit in a separate field, even beside the composer, leaves the original Send/Return receipt in place.
    await act(await fresh(), [{...edit,x:12,text:'Other field'}]);
    await assert.rejects(act(await fresh(), [enter]), /No repeat input was sent/);
    await act(await fresh(), [{...edit,y:12,text:'New field'}]);
    await assert.rejects(act(await fresh(), [send]), /No repeat input was sent/);
    // The first Return in the other field can follow native foreground focus. A missing reply preserves its guard.
    fixture.front = {...fixture.target};
    fixture.replies = [undefined];
    await assert.rejects(act(await fresh(), [{action:'keypress',keys:['Return']}]), /invalid result/);
    assert.equal(fixture.requests.at(-1).params.delivery,'hid');
    const beforeRepeat = fixture.requests.length;
    await assert.rejects(act(await fresh(), [{action:'keypress',keys:['Return']}]), /No repeat input was sent/);
    assert.equal(fixture.requests.length,beforeRepeat);
    fixture.front = {pid:99,windowId:98};
    const original = { windowId:fixture.target.windowId, rootRef:fixture.target.rootRef };
    try {
      Object.assign(fixture.target, {windowId:45,rootRef:'cgwindow:23:45'});
      const other = await observe('test.local','pixels');
      await act(other.stateId, [send]);
      assert.deepEqual(fixture.requests.map(r => r.action), ['click']);
    } finally { Object.assign(fixture.target, original); }
    assert.deepEqual(fixture.activations, []);
  });

  await check('a completed search-result navigation allows returning to another point in the search field', async () => {
    const size = fixture.target.framePoints;
    Object.assign(size, {w:760,h:440});
    fixture.front = {pid:99,windowId:98};
    const at = (x,y) => ({action:'click',x,y});
    try {
      let {stateId} = await observe('test.local', 'pixels');
      const actions = [
        at(235,36), {...type,text:'Sakura',x:235,y:36}, at(232,155), at(64,154), at(57,101),
        at(350,36), {...type,text:'Sakura',x:350,y:36}, at(218,155), at(57,155), at(56,101),
        at(350,35), {...type,text:'Sakura',x:350,y:35},
      ];
      for (const input of actions) {
        // As in the real-model fixture, opening the result/other page has an affirmative executor
        // receipt. A click whose only verification came from pixels would remain uncertain.
        fixture.replies = [{outcome:'worked',performed:{delivery:'pid', grounding:'coordinates'}}];
        stateId = (await act(stateId, [input])).details.capture.stateId;
      }
      assert.deepEqual(fixture.requests.map(r => r.action), actions.map(a => a.action));
      assert.deepEqual(fixture.activations, []);
    } finally { Object.assign(size, {w:100,h:100}); fixture.replies = []; }
  });

  await check('registered act_ui reports one bounded outcome for each call', async () => {
    const store = { getScopeSettings: () => ({}), isPluginEnabledSync: () => true };
    const tools = buildToolProvider(store).tools();
    const action = tools.find(tool => tool.name === 'act_ui');
    const receipts = [];
    const ctx = { appId: 'fixture', userId: 'local', sessionId: 'local', cwd: dir, runId: 'outcomes',
      reportComputerUseOutcome: r => receipts.push(r) };
    const factSchema = action.definition.function.parameters.properties.observedFacts;
    assert.equal(factSchema.type, 'string');
    assert.equal(factSchema.maxLength, 768);
    assert.ok(!action.definition.function.parameters.required.includes('observedFacts'));
    const checkReceipt = (outcome, reason) => assert.deepEqual(receipts.splice(0), [
      {version: 1, outcome, ...(reason && {reason})},
    ]);
    const invoke = (stateId, actions, overrides = {}) => action.execute({stateId, actions}, {...ctx, ...overrides});
    const noFrame = () => invoke('unavailable-state', [click]);
    const observed = async () => (await observe('test.local')).stateId;
    fixture.front = { pid: 99, windowId: 98 };
    fixture.setupError = new Error('private diagnostic detail');
    fixture.permissions = 'Open fixture permissions';
    assert.equal(await noFrame(), fixture.permissions);
    checkReceipt('not_sent', 'policy');
    fixture.permissions = undefined;
    assert.match(await noFrame(), /private diagnostic detail/);
    checkReceipt('not_sent', 'helper_unavailable');
    fixture.setupError = undefined;
    await assert.rejects(noFrame(), /unavailable/);
    checkReceipt('not_sent', 'stale_state');
    await assert.rejects(invoke(await observed(), []), /at least one/);
    checkReceipt('not_sent');
    const key = {...type, x: 14, y: 22};
    const reply = (outcome, extra = {}) => ({outcome, performed:{delivery:'pid', grounding:'coordinates'}, ...extra});
    const nativeError = code => Object.assign(new Error('private helper detail'), {code});
    const observedFacts = 'OBSERVATION_ONLY_SENTINEL';
    const noted = { stateId: await observed(), actions: [key], observedFacts };
    fixture.replies = [reply('worked')];
    const resultWithNote = await action.execute(noted, ctx);
    assert.equal(noted.observedFacts, observedFacts); // The original call keeps its note.
    assert.doesNotMatch(resultWithNote, new RegExp(observedFacts));
    assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)), new RegExp(observedFacts));
    checkReceipt('confirmed');
    for (const [delivery,textMethod] of [['ax','ax-selected-text'],['pid','window-unicode']]) {
      fixture.replies = [reply('unknown', {performed:{delivery,grounding:'coordinates',textMethod}})];
      const response = await invoke(await observed(), [key, {action:'keypress',keys:['Return'],x:14,y:22}]);
      assert.deepEqual(fixture.requests.map(r => r.action), ['typeText']);
      assert.match(response, /inspect the draft/i);
      checkReceipt('partial');
    }
    for (const [result, expected] of [
      [reply('worked'), 'confirmed'], [reply('unknown'), 'sent_unverified'],
      [reply('worked', {performed:{delivery:'ax',grounding:'description',textMethod:'ax-selected-text'}}), 'confirmed'],
      [reply('unknown', {performed:{delivery:'ax',grounding:'description',textMethod:'ax-selected-text'}}), 'sent_unverified'],
      [reply('didnt'), 'sent_unverified'], [{outcome:'unknown'}, 'unknown'],
      [reply('worked', {performed:{delivery:'none',verification:'document_already_open'}}), 'not_sent'],
    ]) {
      fixture.replies = [result];
      await invoke(await observed(), [key], {runId:'result-' + expected});
      checkReceipt(expected);
    }
    for (const [input,result,expected] of [
      [{...key,text:''}, reply('unknown'), 'not_sent'],
      [{...key,action:'setText',text:''}, reply('worked'), 'confirmed'],
      [{...key,text:''}, reply('worked',{performed:{delivery:'ax',grounding:'description'}}), 'confirmed'],
    ]) {
      fixture.replies = [result];
      await invoke(await observed(), [input]);
      checkReceipt(expected);
    }
    await assert.rejects(invoke(await observed(), [type]), /focus/);
    checkReceipt('not_sent', 'focus_changed');
    const multiline = {...key,text:'第一行\n第二行'};
    fixture.replies = [reply('worked', {performed:{delivery:'ax',grounding:'description',textMethod:'ax-selected-text'}})];
    await invoke(await observed(), [multiline]);
    assert.equal(fixture.requests.at(-1).params.text, multiline.text);
    checkReceipt('confirmed');
    fixture.replies = [Object.assign(new Error('opaque field rejects control characters'), {code:'unsafe_text_control'})];
    await assert.rejects(invoke(await observed(), [multiline]), /control characters/);
    checkReceipt('not_sent', 'unsafe_text');
    for (const [code,outcome,reason] of [
      ['partial_text_input','partial',undefined], ['keyboard_field_changed','not_sent','focus_changed'],
      ['protected_text_field','not_sent',undefined], ['unwritable_text_field','not_sent',undefined],
      ['keyboard_selection_changed','not_sent','focus_changed'],
      ['text_delivery_uncertain','unknown',undefined],
      ['user_active_before_key','not_sent',undefined], ['user_active','unknown',undefined],
      ['transport_lost','unknown',undefined],
    ]) {
      fixture.replies = [nativeError(code)];
      // Each row is a separate fault injection, not a retry of a partially written draft.
      await assert.rejects(invoke(await observed(), [key], {runId:'outcome-' + code}), /private helper detail/);
      checkReceipt(outcome, reason);
    }
    fixture.replies = [reply('worked'),nativeError('keyboard_window_changed')];
    await assert.rejects(invoke(await observed(), [key,key]), /private helper detail/);
    checkReceipt('partial','focus_changed');
    fixture.replies = [reply('worked')];
    await invoke(await observed(), [click,type]);
    checkReceipt('partial','focus_changed');
    // Use the actual strict native executor. Mac actBatch stops after a step that throws,
    // and explicitly returns that step's code without a performed record.
    for (const [code,prefix,performed,expected] of [
      ['stale_ref',false,undefined,'not_sent'], ['stale_look',false,undefined,'not_sent'],
      ['stale_ref',true,undefined,'partial'], ['transport_lost',true,undefined,'unknown'],
      ['stale_ref',false,{delivery:'pid'},'unknown'],
    ]) {
      const frame = await observed();
      const rejected = {outcome:'didnt',error:{code},performed};
      fixture.batchReply = {outcome:'didnt', stoppedAt:prefix ? 1 : 0, steps:prefix ? [reply('worked'),rejected] : [rejected]};
      await withActOutcome('act_ui', ctx, () => executeAct('', {stateId:frame,actions:[key,key]}, undefined, undefined, {...pctx,foregroundAllowed:false}));
      assert.equal(fixture.requests[0].policy, 'ax_only');
      checkReceipt(expected, code === 'transport_lost' ? undefined : 'stale_state');
    }
    let loseReply;
    const controller = new AbortController();
    const frame = await observed();
    fixture.replies = [new Promise((_, reject) => { loseReply = reject; })];
    const inflight = invoke(frame, [key], {runId:'inflight-cancel', userConfirmedCall:true, userTurnSignal: controller.signal});
    for (let i = 0; !fixture.requests.length && i < 1000; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(fixture.requests.length, 1, 'wait for dispatch before cancelling');
    controller.abort();
    loseReply(new Error('connection lost after write'));
    await assert.rejects(inflight, /turn has changed/);
    checkReceipt('unknown','cancelled');
    const stopped = AbortSignal.abort();
    await assert.rejects(invoke(await observed(), [key], {userTurnSignal: stopped}), /turn has changed/);
    checkReceipt('not_sent','cancelled');
    fixture.replies = [reply('worked')];
    assert.equal(typeof await invoke(await observed(), [key], {reportComputerUseOutcome: () => { throw new Error('local collector failed'); }}), 'string');
    fixture.replies = [reply('worked')];
    assert.equal(typeof await invoke(await observed(), [key], {reportComputerUseOutcome: undefined}), 'string');
    assert.deepEqual(receipts, []);
  });

  console.log(`${casesRun - failures.length} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
  for (const { error, output } of await Promise.all(chatRuns)) {
    process.stdout.write(output);
    if (error) process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
