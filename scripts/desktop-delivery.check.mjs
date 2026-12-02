// Run the real observe/act and Mini recovery code against a local in-memory native backend.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(path.join(tmpdir(), 'cu-delivery-'));
try {
  const out = path.join(dir, 'delivery.mjs');
  await build({
    stdin: { contents: `
      export { executeFind, executeObserve, executeAct } from './src/vendor/bridge.ts';
      export { runEnsureApp, syncSettings } from './src/tools.ts';
      export { clickReceipt } from './src/backgroundRecovery.ts';
      export { withOverlayRun } from './src/overlayState.ts';
      export { fixture } from './src/vendor/platform/index.ts';
    `, resolveDir: process.cwd() },
    outfile: out, platform: 'node', bundle: true, format: 'esm',
    define: { 'process.platform': '"darwin"', 'process.env.TANGU_HOME': JSON.stringify(dir) },
    banner: { js: "import { createRequire } from 'node:module';const require = createRequire(import.meta.url);" },
    plugins: [{
      name: 'fixture-native-backend',
      setup(b) {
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
              ensureReady: async (_, ready) => ready,
              isBrowserApp: () => false,
              isChromeFamilyApp: () => false,
              listApps: async () => [{ ...target, isFrontmost: fixture.front.pid === target.pid }],
              listRoots: async () => [target],
              getFrontmost: async () => fixture.front,
              activateWindow: async (request) => {
                fixture.activations.push(request);
                fixture.front = target;
                return true;
              },
              observe: async () => parseLookResponse({
                lookId: 'look-' + ++look, window: target,
                outline: { role: 'AXWindow', title: 'Document', children: [{ role: 'AXTextArea', title: 'Body' }] },
                image: { width: 100, height: 100, jpegBase64: 'Zg==', grid: { cols: 2, rows: 2, cell: 50, data: Buffer.alloc(4,fixture.frame).toString('base64') } }
              }),
              act: async (request) => {
                fixture.requests.push(request);
                if (fixture.repaint) fixture.frame = 255 - fixture.frame;
                return { outcome: request.action === 'click' ? fixture.clickOutcome : 'worked', performed: { delivery: request.params.delivery, verification: 'pixels' } };
              },
            };
          `,
        }));
      },
    }],
  });
  const { executeFind, executeObserve, executeAct, runEnsureApp, syncSettings, withOverlayRun, clickReceipt, fixture } =
    await import(pathToFileURL(out).href);
  const pctx = { cwd: dir, foregroundAllowed: true };
  const tcx = (runId, collectImage = () => true) => ({ runId, collectImage });
  const click = { action: 'click', x: 12, y: 20 };
  const type = { action: 'typeText', text: 'Example' };
  const failures = [];
  async function check(name, test) {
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
    return { root, stateId: frame.details.capture.stateId };
  }
  const act = (stateId, actions) => executeAct('', { stateId, actions }, undefined, undefined, pctx);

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
    await assert.rejects(act(successor, [{ ...type, text: 'line 1\nline 2' }]), /No input sent/);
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

  console.log(`${4 - failures.length} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
