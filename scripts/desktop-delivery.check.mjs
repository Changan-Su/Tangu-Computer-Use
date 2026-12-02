// Run the real observe/act and Mini recovery code against a local in-memory native backend.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { PNG } from 'pngjs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(path.join(tmpdir(), 'cu-delivery-'));
try {
  const out = path.join(dir, 'delivery.mjs');
  await build({
    stdin: { contents: `
      export { executeFind, executeObserve, executeAct, executeWaitFor } from './src/vendor/bridge.ts';
      export { buildToolProvider, runEnsureApp, syncSettings } from './src/tools.ts';
      export { clickReceipt } from './src/backgroundRecovery.ts';
      export { withOverlayRun } from './src/overlayState.ts';
      export { jevRuntime } from './src/jevRun.ts';
      export { withActOutcome } from './src/actOutcome.ts';
      export { fixture } from './src/vendor/platform/index.ts';
    `, resolveDir: process.cwd() },
    outfile: out, platform: 'node', bundle: true, format: 'esm',
    define: { 'process.platform': '"darwin"', 'process.env.TANGU_HOME': JSON.stringify(dir) },
    banner: { js: "import { createRequire } from 'node:module';const require = createRequire(import.meta.url);" },
    plugins: [{
      name: 'fixture-native-backend',
      setup(b) {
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
              listApps: async () => [{ ...target, isFrontmost: fixture.front.pid === target.pid }],
              listRoots: async () => fixture.sheet ? [target, fixture.sheet] : [target],
              waitFor: async request => fixture.semanticWait(request),
              getFrontmost: async () => fixture.front,
              activateWindow: async (request) => {
                fixture.activations.push(request);
                fixture.front = target;
                return true;
              },
              observe: async () => parseLookResponse({
                lookId: 'look-' + ++look, window: fixture.capturedWindow ?? target,
                outline: fixture.outline ?? { role: 'AXWindow', title: 'Document', children: [{ role: 'AXTextArea', title: 'Body' }] },
                image: fixture.hideImage ? undefined : fixture.waitImage ?? { width: framePoints.w, height: framePoints.h, jpegBase64: 'Zg==', grid: { cols: 2, rows: 2, cell: 50, data: Buffer.alloc(4,fixture.frame).toString('base64') } }
              }),
              actBatch: async (requests) => {
                fixture.requests.push(...requests);
                return fixture.batchReply;
              },
              act: async (request) => {
                fixture.requests.push(request);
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
  const { executeFind, executeObserve, executeAct, executeWaitFor, buildToolProvider, runEnsureApp, syncSettings, withOverlayRun, clickReceipt, jevRuntime, withActOutcome, fixture } =
    await import(pathToFileURL(out).href);
  const pctx = { cwd: dir, foregroundAllowed: true };
  const tcx = (runId, collectImage = () => true) => ({ runId, collectImage });
  const click = { action: 'click', x: 12, y: 20 };
  const type = { action: 'typeText', text: 'Example' };
  const failures = [];
  let casesRun = 0;
  async function check(name, test) {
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
        assert.ok(initial.content.some(b => b.type === 'image'));
        await assert.rejects(act(initial.details.capture.stateId, [click,type]), /only the first action/);
        const successor = await act(initial.details.capture.stateId, [click]);
        assert.equal(successor.details.pixelsOnly, true);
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

  await check('a fresh unchanged screenshot carries the missed click point, without issuing another click', async () => {
    fixture.clickOutcome = 'unknown';
    fixture.repaint = false;
    const {root,stateId,frame} = await observe('test.local','pixels');
    const message = result => result.content.find(block => block.type === 'text').text;
    assert.doesNotMatch(message(frame), /last click at/);
    const result = await act(stateId, [click]);
    assert.match(message(result), /last click at \(12, 20\).*distinct part/);
    const fresh = () => executeObserve('', {root,mode:'pixels'}, undefined, undefined, pctx);
    assert.match(message(await fresh()), /last click at \(12, 20\)/);
    fixture.frame = 131;
    assert.doesNotMatch(message(await fresh()), /last click at/);
    assert.equal(fixture.requests.length, 1);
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
    // A known pre-dispatch rejection of replacement text cannot clear the older pending submission.
    fixture.replies = [Object.assign(new Error('field changed'), {code:'keyboard_field_changed'})];
    await assert.rejects(act(await fresh(), [edit]), /field changed/);
    await assert.rejects(act(await fresh(), [send]), /No repeat input was sent/);
    // An edit in a separate field, even beside the composer, leaves the original Send/Return receipt in place.
    await act(await fresh(), [{...edit,x:12}]);
    await assert.rejects(act(await fresh(), [enter]), /No repeat input was sent/);
    await act(await fresh(), [{...edit,y:12}]);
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
      await invoke(await observed(), [key]);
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
      ['transport_lost','unknown',undefined],
    ]) {
      fixture.replies = [nativeError(code)];
      await assert.rejects(invoke(await observed(), [key]), /private helper detail/);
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
    const inflight = invoke(frame, [key], {userConfirmedCall:true, userTurnSignal: controller.signal});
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
} finally {
  rmSync(dir, { recursive: true, force: true });
}
