// Replay a real background form session against the draft submission guard with the in-memory native backend.
// setText into a chip input, a coordinate click on that field, Backspace, three scrolls, then the real submit button.
// Chromium wraps the page in a pressable AXGroup and its text fields expose AXPress too, so the guard must not
// treat the page container or the edited field as a possible submit control. Both outline shapes are replayed:
// the click hits the outer group and the text field, or the click lands on a chip token and hits only the outer group.
// In both, the first real submit goes out and its repeat is refused. Two more sessions keep a real send control
// pinned: a full-width pressable Send bar, and a floating Send button overlapped by the edited field's rect.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { PNG } from 'pngjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(path.join(tmpdir(), 'cu-draft-replay-'));
try {
  const out = path.join(dir, 'replay.mjs');
  await build({
    stdin: { contents: `
      export { executeFind, executeObserve, executeAct } from './src/vendor/bridge.ts';
      export { withOverlayRun } from './src/overlayState.ts';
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
            const framePoints = { x: 0, y: 0, w: 1600, h: 1107 };
            const target = { appName: 'Fixture', bundleId: 'test.local', pid: 23, windowId: 44,
              kind: 'window', rootRef: 'cgwindow:23:44', title: 'Store', framePoints, isOnscreen: true, scaleFactor: 1 };
            export const fixture = { target, front: { pid: 99, windowId: 98 }, requests: [], activations: [], replies: [] };
            let look = 0;
            export const currentPlatformBackend = {
              name: 'macos',
              ensureReady: async (_, ready) => ready,
              isBrowserApp: () => false,
              isChromeFamilyApp: () => false,
              listApps: async () => [{ ...target, isFrontmost: false }],
              listRoots: async () => [target],
              getFrontmost: async () => fixture.front,
              activateWindow: async (request) => { fixture.activations.push(request); return true; },
              observe: async () => parseLookResponse({ lookId: 'look-' + ++look, window: target, outline: fixture.outline, image: fixture.image }),
              act: async (request) => {
                fixture.requests.push(request);
                const reply = fixture.replies.shift();
                return reply ?? { outcome: 'worked', performed: { delivery: request.params.delivery, verification: 'pixels' } };
              },
            };
          `,
        }));
      },
    }],
  });
  const { executeFind, executeObserve, executeAct, withOverlayRun, fixture } = await import(pathToFileURL(out).href);
  const pctx = { cwd: dir, foregroundAllowed: true };
  const failures = [];
  const blank = new PNG({ width: 1600, height: 1107 });
  blank.data.fill(255);
  fixture.image = { width: 1600, height: 1107, mimeType: 'image/png', jpegBase64: PNG.sync.write(blank).toString('base64') };

  // Real outline shape: the web area holds one pressable AXGroup that covers the whole page.
  const page = (children) => ({ role: 'AXWindow', title: 'Store', rect: { x: 0, y: 0, w: 1600, h: 1107 }, children: [
    { role: 'AXWebArea', title: 'Store', ref: 'web', rect: { x: 0, y: 52, w: 1600, h: 1055 }, children: [
      { role: 'AXGroup', ref: 'page-group', canPress: true, rect: { x: 0, y: 52, w: 1600, h: 1055 }, children },
    ] },
  ] });
  const submit = { role: 'AXButton', title: 'Submit for review', ref: 'submit', canPress: true, rect: { x: 900, y: 930, w: 150, h: 46 } };
  const shapes = {
    // The click hits the outer group and the pressable Chromium text field.
    'outer group and text field': {
      editing: () => page([{ role: 'AXTextField', title: 'Platforms', ref: 'platforms', canPress: true, canFocus: true, canSetValue: true, isTextInput: true, rect: { x: 820, y: 628, w: 560, h: 46 } }]),
      scrolled: () => page([{ role: 'AXTextField', title: 'Platforms', ref: 'platforms', canPress: true, canFocus: true, canSetValue: true, isTextInput: true, rect: { x: 820, y: 228, w: 560, h: 46 } }, submit]),
    },
    // The click lands on a chip token left of the inner input, so it hits only the outer group.
    // It is near the edited field, so it is editing and the real submit becomes the possible submission.
    'only the outer group': {
      editing: () => page([
        { role: 'AXGroup', title: 'a', ref: 'chip', rect: { x: 930, y: 640, w: 40, h: 24 } },
        { role: 'AXTextField', title: 'Platforms', ref: 'platforms', canPress: true, canFocus: true, canSetValue: true, isTextInput: true, rect: { x: 1000, y: 640, w: 380, h: 24 } },
      ]),
      scrolled: () => page([{ role: 'AXTextField', title: 'Platforms', ref: 'platforms', canPress: true, canFocus: true, canSetValue: true, isTextInput: true, rect: { x: 1000, y: 240, w: 380, h: 24 } }, submit]),
    },
  };

  const findRef = (node, title) => node?.title === title ? node.ref : (node?.children ?? []).map(child => findRef(child, title)).find(Boolean);
  const pidReply = (outcome, grounding, verification) => ({ outcome, performed: { delivery: 'pid', grounding, ...(verification ? { verification } : {}) } });

  for (const [name, shape] of Object.entries(shapes)) {
    try {
      await withOverlayRun('draft replay ' + name, async () => {
        fixture.requests.length = 0;
        fixture.replies.length = 0;
        fixture.outline = shape.editing();
        const roots = await executeFind('', { bundleId: 'test.local' }, undefined, undefined, pctx);
        const root = roots.details.windows[0].windowRef;
        const observe = async (mode = 'pixels') => (await executeObserve('', { root, mode }, undefined, undefined, pctx));
        const act = (stateId, actions) => executeAct('', { stateId, actions }, undefined, undefined, pctx);
        const first = await observe('fused'); // The session took the field ref from an outline observation.
        const field = findRef(first.details.outline.root, 'Platforms');
        assert.ok(field, 'the fixture field has a ref');
        // Both background setText calls reach the helper and report a failure, as in the session.
        fixture.replies.push(pidReply('didnt', 'keyboard-events'));
        const cleared = await act(first.details.capture.stateId, [{ action: 'setText', ref: field, text: '' }]);
        fixture.replies.push(pidReply('didnt', 'keyboard-events'));
        await act(cleared.details.capture.stateId, [{ action: 'setText', ref: field, text: 'desktop, macos, windows, linux, android, ios, web' }]);
        let state = (await observe()).details.capture.stateId;
        fixture.replies.push(pidReply('unknown', 'coordinates', 'pixels'));
        state = (await act(state, [{ action: 'click', x: 949, y: 651 }])).details.capture.stateId;
        fixture.replies.push(pidReply('unknown', 'coordinates'));
        state = (await act(state, [{ action: 'keypress', keys: ['Backspace'], x: 949, y: 668 }])).details.capture.stateId;
        fixture.outline = shape.scrolled();
        for (const scrollY of [-600, 900, 700]) state = (await act(state, [{ action: 'scroll', scrollY, x: 1185, y: 500 }])).details.capture.stateId;
        state = (await observe()).details.capture.stateId;
        fixture.replies.push(pidReply('unknown', 'coordinates', 'pixels'));
        // The real submit button: nothing has been submitted yet, so the click must be sent.
        await act(state, [{ action: 'click', x: 975, y: 953 }]);
        // A long coordinate scroll may be sent as several native steps.
        assert.deepEqual(fixture.requests.map(r => r.action).filter(a => a !== 'scroll'), ['setText', 'setText', 'click', 'keypress', 'click']);
        assert.equal(fixture.requests.at(-1).target.x, 975);
        // The guard still holds a repeat of that unconfirmed submit.
        await refusesRepeat(observe, act, 977, 951);
      });
      console.log('PASS draft replay: ' + name);
    } catch (error) {
      failures.push(error);
      console.error('FAIL draft replay: ' + name, error?.message ?? error);
    }
  }

  async function refusesRepeat(observe, act, x, y) {
    const sent = fixture.requests.length;
    const again = (await observe()).details.capture.stateId;
    await assert.rejects(act(again, [{ action: 'click', x, y }]), error => {
      assert.equal(error.code, 'computer_use_recovery_exhausted');
      assert.match(error.message, /No repeat input was sent/);
      assert.doesNotMatch(error.message, /Observe this window|observe_ui/);
      return true;
    });
    assert.equal(fixture.requests.length, sent, 'the repeat did not reach the helper');
  }

  // Type into a composer, click a send control once (it must go out), then click it again (it must be refused).
  const sends = {
    // The whole Send bar is one pressable AXGroup that does not hold the field; a repeat at its other end is the same control.
    'full-width pressable send bar': {
      outline: page([
        { role: 'AXTextField', title: 'Message', ref: 'message', canPress: true, canFocus: true, canSetValue: true, isTextInput: true, rect: { x: 200, y: 880, w: 1200, h: 50 } },
        { role: 'AXGroup', title: 'Send', ref: 'send-bar', canPress: true, rect: { x: 0, y: 1000, w: 1600, h: 80 } },
      ]),
      first: { x: 200, y: 1040 }, repeat: { x: 1400, y: 1040 },
    },
    // The edited field's AX rect is smaller than the floating Send button and reaches under it.
    'edited field overlapping a floating send button': {
      outline: page([
        { role: 'AXTextField', title: 'Message', ref: 'message', canPress: true, canFocus: true, canSetValue: true, isTextInput: true, rect: { x: 1100, y: 910, w: 80, h: 20 } },
        { role: 'AXButton', title: 'Send', ref: 'send', canPress: true, rect: { x: 1150, y: 900, w: 60, h: 40 } },
      ]),
      first: { x: 1165, y: 920 }, repeat: { x: 1166, y: 921 },
    },
  };
  for (const [name, shape] of Object.entries(sends)) {
    try {
      await withOverlayRun('draft send ' + name, async () => {
        fixture.requests.length = 0;
        fixture.replies.length = 0;
        fixture.outline = shape.outline;
        const roots = await executeFind('', { bundleId: 'test.local' }, undefined, undefined, pctx);
        const root = roots.details.windows[0].windowRef;
        const observe = async (mode = 'pixels') => (await executeObserve('', { root, mode }, undefined, undefined, pctx));
        const act = (stateId, actions) => executeAct('', { stateId, actions }, undefined, undefined, pctx);
        const first = await observe('fused');
        const field = findRef(first.details.outline.root, 'Message');
        assert.ok(field, 'the fixture field has a ref');
        fixture.replies.push(pidReply('worked', 'keyboard-events'));
        await act(first.details.capture.stateId, [{ action: 'setText', ref: field, text: 'hello' }]);
        let state = (await observe()).details.capture.stateId;
        fixture.replies.push(pidReply('unknown', 'coordinates', 'pixels'));
        await act(state, [{ action: 'click', ...shape.first }]);
        assert.deepEqual(fixture.requests.map(r => r.action), ['setText', 'click']);
        assert.equal(fixture.requests.at(-1).target.x, shape.first.x);
        await refusesRepeat(observe, act, shape.repeat.x, shape.repeat.y);
      });
      console.log('PASS draft send: ' + name);
    } catch (error) {
      failures.push(error);
      console.error('FAIL draft send: ' + name, error?.message ?? error);
    }
  }
  if (failures.length) { process.exitCode = 1; console.error(failures.length + ' draft replay case(s) failed'); }
  else console.log('draft-guard-replay: all cases passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
