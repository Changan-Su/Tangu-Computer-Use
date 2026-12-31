// Exercise the native bridge and macOS wire format without starting the helper or contacting an app.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), 'cu-dsh-observe-'));
try {
  const outfile = path.join(dir, 'fixture.mjs');
  await build({
    stdin: { resolveDir: root, contents: `
      export * from './src/vendor/bridge.ts';
      export { currentPlatformBackend as backend } from './src/vendor/platform/index.ts';
      export { macosHelper } from './src/vendor/platform/macos/helper.ts';
      export { parseLookResponse, serializeOutline, restoreOutline } from './src/vendor/outline.ts';
      export { webContentChanged, changesBetween, stabilizeRefs } from './src/vendor/view.ts';
      export { waits } from './src/webContent.ts';
    ` },
    outfile, bundle: true, platform: 'node', format: 'esm',
    define: { 'process.platform': '"darwin"', 'process.env.TANGU_HOME': JSON.stringify(dir),
      'process.env.PI_COMPUTER_USE_BROWSER_USE': '"true"' },
    banner: { js: "import { createRequire } from 'node:module';const require = createRequire(import.meta.url);" },
    plugins: [{ name: 'no-process-lookup', setup(b) {
      b.onLoad({ filter: /[/\\]webContent\.ts$/ }, () => ({ contents: `
        export const waits = { calls: 0, delay: 0 };
        export function noteContact() {}
        export async function webContentWait() { waits.calls++; return waits.delay; }
      ` }));
    } }],
  });
  const m = await import(pathToFileURL(outfile).href);
  const ctx = { cwd: dir, foregroundAllowed: true };
  const target = { appName: 'Fixture', title: 'Sheet', bundleId: 'test.local', pid: 42, windowId: 12,
    rootRef: 'cgwindow:42:12', framePoints: { x: 0, y: 0, w: 120, h: 80 }, scaleFactor: 1, isOnscreen: true };
  const image = { width: 120, height: 80, jpegBase64: 'Zg==', grid: { cols: 3, rows: 2, cell: 40, data: 'AAAAAAAA' } };
  const tree = (title = 'Open', label = 'Pending') => ({ role: 'AXWindow', ref: 'w', title: target.title, children: [
    { role: 'AXWebArea', ref: 'page', title: 'Form', children: [
      { role: 'AXButton', ref: 'button', canPress: true, title },
      { role: 'AXStaticText', ref: 'message', title: label },
    ] },
  ] });
  const meta = (outline, reason) => ({ provider: 'deepseek-harness', outline, ...(reason && { reason }) });
  const partial = meta('partial', 'deadline'), complete = meta('complete'), skipped = meta('skipped', 'pixels');
  const looks = [], samples = [], sent = [], waits = [];
  let reply, serial = 0, browser = false;
  m.backend.ensureReady = async (_, state) => state;
  m.backend.isChromeFamilyApp = () => false;
  m.backend.isBrowserApp = () => browser;
  m.macosHelper.command = async (command, args) => {
    if (command === 'listApps' || command === 'listRoots') return [target];
    if (command === 'getFrontmost') return target;
    if (command === 'windowImage') { samples.push(args); return reply.image ?? image; }
    if (command === 'look') {
      looks.push(args);
      return { lookId: 'look-' + ++serial, capturedAt: Date.now() / 1000, window: target, outline: tree(), image: args.includeImage ? image : undefined,
        readText: { requested: args.readText, executed: false }, ...reply };
    }
    if (command === 'act') { sent.push(args); return { outcome: 'unknown', performed: { delivery: 'ax' } }; }
    if (command === 'axWaitFor') { waits.push(args); return { found: true, gone: args.gone }; }
    throw new Error('Unexpected helper command ' + command);
  };
  const roots = await m.executeFind('', { pid: target.pid }, undefined, undefined, ctx);
  const windowRef = roots.details.windows[0].windowRef;
  const observe = (mode, context = ctx, extra = {}) => m.executeObserve('', { root: windowRef, mode, ...extra }, undefined, undefined, context);
  const id = frame => frame.details.capture.stateId;
  const act = (frame, action, expect) => m.executeAct('', { stateId: id(frame), actions: [action], expect }, undefined, undefined, ctx);
  const press = { action: 'press', ref: '@e3' };
  const text = result => result.content.filter(block => block.type === 'text').map(block => block.text).join(' ');
  const images = result => result.content.filter(block => block.type === 'image').map(block => block.data);
  let failed = 0, passed = 0;
  async function check(name, test) {
    looks.length = samples.length = sent.length = waits.length = m.waits.calls = m.waits.delay = 0;
    reply = { observation: complete };
    browser = false;
    try { await test(); passed++; }
    catch (error) { failed++; console.error('FAIL scripts/dsh-observe.check.mjs > ' + name, error); }
  }

  await check('ordinary and voice pixels preserve the actionable look and legacy live budget', async () => {
    reply = { observation: skipped, outline: { role: 'AXWindow', title: target.title } };
    for (const live of [false, true]) {
      const result = await observe('pixels', { ...ctx, livePace: live, voiceSession: live });
      const request = looks.at(-1);
      assert.equal(request.screenshotOnly, true);
      assert.equal(request.expectedPid, target.pid);
      assert.equal(request.outlineMs, live ? 1500 : undefined);
      assert.equal(!!request.voiceSession, live);
      assert.equal(result.details.lookId, 'look-' + serial);
      assert.deepEqual(result.details.observation, skipped);
      assert.deepEqual(images(result), [image.jpegBase64]);
    }
    assert.equal(m.waits.calls, 0);
  });
  await check('no image-only shortcut for scope, OCR, semantic or regular browser pixels', async () => {
    for (const extra of [{ scopeRef: 'group' }, { includeImage: false }, { readText: 'always' }, { readText: 'auto' }]) {
      await m.backend.observe({ target, screenshotOnly: true, readText: 'never', includeImage: true, ...extra });
    }
    await observe('visual');
    await observe('fused', ctx, { readText: 'never' });
    browser = true;
    await observe('pixels');
    assert.ok(looks.every(l => !l.screenshotOnly && l.expectedPid === target.pid));
  });
  await check('partial semantic is image-free and cached searches cannot trigger OCR or a second read', async () => {
    m.waits.delay = 1;
    reply = { observation: partial, image, readText: undefined };
    const frame = await observe('semantic', ctx, { readText: 'always' });
    assert.equal(looks[0].includeImage, false);
    assert.equal(looks[0].readText, 'never');
    assert.deepEqual(images(frame), []);
    assert.match(text(frame), /incomplete/i);
    assert.match(text(frame), /observe_ui.*pixels/i);
    const search = await m.executeSearchUi('', { stateId: id(frame), text: 'Missing' }, undefined, undefined, ctx);
    assert.match(text(search), /incomplete/i);
    const expanded = await m.executeExpandUi('', { stateId: id(frame), ref: '@e1' }, undefined, undefined, ctx);
    assert.match(text(expanded), /incomplete/i);
    assert.equal(m.waits.calls, 0);
    assert.equal(looks.length, 1);
    await assert.rejects(act(frame, press, { text: 'Missing', until: 'absent' }), /incomplete/i);
    await assert.rejects(m.executeWaitFor('', { stateId: id(frame), text: 'Missing', until: 'absent' }, undefined, undefined, ctx), /incomplete/i);
    assert.equal(sent.length, 0);
    assert.equal(waits.length, 0);
  });
  await check('partial fused returns real evidence even with many labelled nodes', async () => {
    for (const observation of [partial, meta('partial', 'limit'), meta('partial', 'unreadable'), meta('skipped', 'slow')]) {
      reply = { observation };
      const frame = await observe('fused');
      assert.deepEqual(images(frame), [image.jpegBase64]);
      assert.deepEqual(frame.details.observation, observation);
      assert.match(text(frame), /incomplete/i);
    }
    reply = { observation: partial, image: undefined };
    const missing = await observe('fused');
    assert.deepEqual(images(missing), []);
    assert.match(text(missing), /observe_ui.*pixels/i);
    assert.doesNotMatch(text(missing), /attached/i);
  });
  await check('complete and legacy results retain the ordinary second read and selective images', async () => {
    m.waits.delay = 1;
    for (const observation of [complete, undefined]) {
      reply = { observation };
      const frame = await observe('fused');
      assert.deepEqual(images(frame), []);
      assert.doesNotMatch(text(frame), /incomplete/i);
    }
    assert.equal(looks.length, 4);
    assert.equal(m.waits.calls, 2);
  });
  await check('a reused wire ID across incomplete views is not proof of identity or change', () => {
    const read = (observation, title) => m.parseLookResponse({ lookId: 'fixture', observation, outline: tree(title) }).parsedOutline;
    for (const [a, b] of [[complete, partial], [partial, complete], [skipped, complete]]) {
      const before = m.restoreOutline(m.serializeOutline(read(a, 'Old')));
      const after = m.stabilizeRefs(before, read(b, 'New'));
      assert.notEqual(before.wireRefToRef.get('button'), after.wireRefToRef.get('button'));
      assert.equal(m.webContentChanged(before, after), false);
      assert.equal(m.changesBetween(before, after).useFullView, true);
    }
    assert.ok(m.webContentChanged(read(complete, 'Old'), read(complete, 'New')));
  });
  await check('partial successor cannot confirm a press, removal or retry', async () => {
    const frame = await observe('semantic');
    reply = { observation: partial, outline: tree('Other'), image };
    const result = await act(frame, press, { text: 'Pending', until: 'absent' });
    assert.equal(sent.length, 1);
    assert.equal(result.details.view, 'full');
    assert.equal(result.details.changes, undefined);
    assert.equal(result.details.execution.outcome, 'unknown');
    assert.equal(result.details.execution.verification.status, 'unknown');
    assert.ok(!result.details.execution.pressConfirmed);
    assert.ok(!result.details.execution.steps?.some(step => step.pressConfirmed));
    assert.equal(looks.at(-1).includeImage, false);
    assert.deepEqual(images(result), []);
    assert.match(text(result), /incomplete/i);
    await assert.rejects(act(result, press), /incomplete|stale/i);
    assert.equal(sent.length, 1);
  });
  await check('an incomplete preflight cannot release a repeated web press', async () => {
    reply = { observation: complete, outline: tree('Retry') };
    const frame = await observe('fused');
    const first = await act(frame, press);
    assert.ok(first.details.execution.pressUnconfirmed);
    reply = { observation: partial, outline: tree('Retry') };
    await assert.rejects(act(first, press), /incomplete/i);
    assert.equal(sent.length, 1);
  });
  await check('wait_for never reports disappearance on partial refresh', async () => {
    const frame = await observe('semantic');
    reply = { observation: partial };
    const result = await m.executeWaitFor('', { stateId: id(frame), text: 'Pending', until: 'absent' }, undefined, undefined, ctx);
    assert.equal(result.details.found, false);
    assert.ok(!result.details.gone);
    assert.equal(result.details.view, 'full');
    assert.match(text(result), /incomplete/i);
    assert.doesNotMatch(text(result), /disappeared|timed out/i);
    assert.equal(looks.at(-1).includeImage, false);
  });
  await check('a scoped timeout never grafts a partial subtree over the original view', async () => {
    reply = { observation: complete, outline: { ...tree('Expand'), truncated: true } };
    const frame = await observe('semantic');
    reply = { observation: partial, outline: tree('Replacement') };
    await assert.rejects(m.executeExpandUi('', { stateId: id(frame), ref: '@e1' }, undefined, undefined, ctx), /incomplete/i);
    assert.equal(looks.at(-1).scopeRef, 'w');
    assert.equal(looks.at(-1).baseLookId, frame.details.lookId);
    assert.ok(!looks.at(-1).screenshotOnly);
    assert.equal(looks.at(-1).includeImage, false);
    const kept = await m.executeInspectUi('', { stateId: id(frame), ref: '@e3' }, undefined, undefined, ctx);
    assert.equal(kept.details.target.title, 'Expand');
  });
  await check('complete semantic press and postcondition can still be verified', async () => {
    reply = { observation: complete, outline: tree('Confirm') };
    const frame = await observe('semantic');
    reply = { observation: complete, outline: tree('Confirm', 'Done') };
    const result = await act(frame, press, { text: 'Pending', until: 'absent' });
    assert.equal(sent.length, 1);
    assert.equal(result.details.execution.outcome, 'worked');
    assert.equal(result.details.execution.verification.status, 'verified');
    assert.ok(result.details.execution.steps?.[0].pressConfirmed ?? result.details.execution.pressConfirmed);
    assert.equal(result.details.view, 'diff');
    assert.ok(looks.every(l => !l.includeImage && l.readText === 'never'));
  });
  await check('partial fused permits a screenshot click but refuses an old semantic ref', async () => {
    reply = { observation: partial };
    const frame = await observe('fused');
    await assert.rejects(act(frame, press), /incomplete/i);
    const result = await act(frame, { action: 'click', x: 51, y: 20 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].lookId, frame.details.lookId);
    assert.deepEqual(sent[0].target, { x: 51, y: 20 });
    assert.deepEqual(images(result), [image.jpegBase64]);
    assert.equal(result.details.execution.outcome, 'unknown');
  });
  await check('ordinary browser pixels keep covered-page detection only for comparable web trees', async () => {
    browser = true;
    for (const [i, observation] of [partial, complete].entries()) {
      reply = { observation: complete };
      const frame = await observe('pixels');
      reply = { observation, outline: tree('Opened') };
      const result = await act(frame, { action: 'click', x: 10 + i * 80, y: 15 });
      assert.equal(result.details.execution.frameChange, i ? 'changed' : 'similar');
      assert.equal(!!result.details.execution.pageChanged, !!i);
    }
    assert.ok(looks.every(l => !l.screenshotOnly));
  });
  await check('visual wait samples separately and returns an actionable image-only look', async () => {
    reply = { observation: skipped };
    const frame = await observe('pixels');
    reply = { observation: skipped, image: { ...image, width: image.width + 1 } };
    const next = await m.executeWaitFor('', { stateId: id(frame), visualChange: true, timeoutMs: 500 }, undefined, undefined, ctx);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].expectedPid, target.pid);
    assert.ok(next.details.found);
    assert.equal(looks.length, 2);
    assert.ok(looks.at(-1).preserveLiveTarget && looks.at(-1).screenshotOnly);
    assert.equal(next.details.lookId, 'look-' + serial);
    await act(next, { action: 'click', x: 52, y: 62 });
    assert.equal(sent[0].lookId, next.details.lookId);
    assert.ok(looks.every(l => l.screenshotOnly));
  });
  console.log('dsh-observe ' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
