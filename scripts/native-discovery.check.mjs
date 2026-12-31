// Exercise a window that is replaced between enumeration and capture.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
if (process.platform === 'win32') await import('./windows-app-discovery.check.mjs');
if (process.platform !== 'darwin') process.exit(0);
const dir = mkdtempSync(path.join(tmpdir(), 'cu-native-discovery-'));
process.env.TANGU_HOME = dir;
process.env.PI_CU_SOCKET_PATH = path.join(dir, 'no-helper.sock');
try {
  const probe = path.join(dir, 'voice-app-names');
  execFileSync('xcrun', ['swiftc', '-parse-as-library', 'native/macos/voice_app_names.swift',
    'native/macos/voice_app_names_tests.swift', '-o', probe], { stdio: 'inherit' });
  execFileSync(probe, [], { stdio: 'inherit' });
  const file = path.join(dir, 'discovery.mjs');
  await build({ stdin: { contents: `
    export { runEnsureApp } from './src/tools.ts';
    export { withOverlayRun } from './src/overlayState.ts';
    export { rememberClick, clickReceipt } from './src/backgroundRecovery.ts';
    export { macosHelper } from './src/vendor/platform/macos/helper.ts';
    export { currentPlatformBackend } from './src/vendor/platform/index.ts';
    export { executeFind } from './src/vendor/bridge.ts';
  `, resolveDir: process.cwd() }, outfile: file, platform: 'node', bundle: true, format: 'esm',
    alias: { '@earendil-works/pi-coding-agent': path.resolve('src/pi-compat.ts') },
    banner: {js:"import { createRequire } from 'node:module';const require = createRequire(import.meta.url);"} });
  const { runEnsureApp, withOverlayRun, rememberClick, clickReceipt, macosHelper, currentPlatformBackend, executeFind } =
    await import(pathToFileURL(file).href);
  const owner = { pid: 19, bundleId: 'test.local', appName: 'Fixture', appNames: ['示例应用'] };
  const main = {
    pid: owner.pid, app: owner.appName, bundleId: owner.bundleId, windowRef: '@r21', windowId: 21,
    kind: 'window', role: 'AXWindow', subrole: 'AXStandardWindow', windowTitle: 'Document', zOrder: 0,
    isMain: true, isOnscreen: true, isMinimized: false, isFocused: false, isModal: false, sheetCount: 0,
    pairing: { confidence: 'exact', score: 100 },
  };
  const hidden = {
    ...main, windowRef: '@r36', windowId: 36, windowTitle: '(untitled)', zOrder: 9999,
    isMain: false, isOnscreen: false, nativeWindowRef: 'cgwindow:19:36',
    subrole: undefined, pairing: undefined, sheetCount: undefined,
  };
  for (const runningOnly of [true, false]) {
    const voice = { runningOnly };
    const query = async (windows, args = { app: 'Fixture' }, extra = {}, apps = [owner], signal) => {
      const discovery = {
        listApps: async () => apps,
        identifiers: async () => assert.fail('A running name or bundle needs no installed app scan'),
        find: async (_, filter) => {
          assert.deepEqual(filter, { pid: owner.pid });
          const details = { windows, totalMatches: windows.length, returned: windows.length, hasMore: false, ...extra };
          return { details, content: [{ type: 'text', text: '- @r999 window Fake (main)' }] };
        },
        activate: async () => assert.fail('No foreground activation'),
        observe: async () => assert.fail('The caller picks up the verified root'),
      };
      return runEnsureApp({ ...args, mode: 'roots' }, { signal }, { cwd: dir, foregroundAllowed: false }, discovery, voice);
    };
    assert.equal(await query([hidden, main]), '- @r21');
    assert.equal(await query([main, hidden], { app: '示例应用' }), '- @r21');
    assert.equal(await query([main], { bundleId: owner.bundleId }), '- @r21');
    assert.equal(await query([{ ...main, isMain: false }]), '- @r21');
    assert.equal(await query([{ ...main, pairing: { confidence: 'high', score: 50 } }]), '- @r21');
    const ambiguous = 'No unique running window.';
    for (const change of [
      { isOnscreen: true }, { isMain: true }, { isFocused: true }, { isMinimized: true }, { isModal: true },
      { windowTitle: 'Other' }, { zOrder: 1 }, { windowId: 0 }, { pid: 20 }, { bundleId: 'other' },
      { kind: 'sheet' }, { nativeWindowRef: 'cgwindow:19:21' }, { pairing: { confidence: 'low', score: 0 } },
    ]) {
      assert.equal(await query([main, { ...hidden, ...change }]), ambiguous, JSON.stringify(change));
    }
    for (const change of [
      { isOnscreen: false }, { isModal: true }, { sheetCount: 1 }, { windowId: undefined },
      { pairing: { confidence: 'low', score: 0 } }, { kind: 'menu' }, { isMinimized: true },
    ]) {
      assert.equal(await query([{ ...main, ...change }]), ambiguous, JSON.stringify(change));
    }
    assert.equal(await query([{ ...main, isMain: false }, hidden]), ambiguous);
    assert.equal(await query([main, { ...main, isMain: false, windowRef: '@r22', windowId: 22 }]), ambiguous);
    for (const extra of [{ hasMore: true }, { totalMatches: 2 }, { returned: 0 }]) {
      assert.equal(await query([main], undefined, extra), ambiguous);
    }
    const duplicate = { ...owner, pid: 20 };
    for (const args of [{ app: 'Fixture' }, { app: '示例应用' }, { bundleId: owner.bundleId }]) {
      assert.equal(await query([main], args, {}, [owner, duplicate]), 'No unique running app.');
    }
    assert.equal(await query([main], { app: '示例应用' }, {}, [owner, { ...duplicate, appName: '示例应用' }]), 'No unique running app.');
    await assert.rejects(query([main], undefined, {}, [owner], AbortSignal.abort()), { name: 'AbortError' });
  }
  // Exercise the same parser and catalog as the live path. A CG-only window has no AX flags or pairing.
  const command = macosHelper.command, ready = currentPlatformBackend.ensureReady;
  try {
    const visible = {
      kind: 'window', role: 'AXWindow', windowId: 21, windowRef: 'w21', title: 'Document',
      isMain: true, isOnscreen: true, metadata: { pairing: main.pairing, sheetCount: 0 },
    };
    const auxiliary = {
      kind: 'window', role: 'AXWindow', windowId: 36, windowRef: 'cgwindow:19:36',
      isOnscreen: false, zOrder: 9999, title: '',
    };
    let roots = [visible, auxiliary];
    macosHelper.command = async (cmd, args) => {
      if (cmd === 'listApps') return [owner];
      assert.equal(cmd, 'listRoots');
      assert.equal(args.pid, owner.pid);
      return { roots };
    };
    currentPlatformBackend.ensureReady = async (_, state) => state;
    const discovery = { listApps: currentPlatformBackend.listApps, find: executeFind };
    const ctx = { cwd: dir, foregroundAllowed: false };
    const resolve = () => runEnsureApp({ app: '示例应用', mode: 'roots' }, {}, ctx, discovery, { runningOnly: true });
    const found = await executeFind('', { pid: owner.pid }, undefined, undefined, ctx);
    const [target, extra] = found.details.windows;
    assert.equal(target.windowId, visible.windowId);
    assert.equal(extra.nativeWindowRef, auxiliary.windowRef);
    assert.equal(extra.windowTitle, '(untitled)');
    assert.equal(await resolve(), `- ${target.windowRef}`);
    let scans = 0;
    const normal = await runEnsureApp({app:'示例应用', mode:'roots'}, {}, ctx, {
      ...discovery, identifiers: async () => { scans++; return []; }, screenLocked: async () => false,
    });
    assert.match(normal, /@r\d+/);
    assert.equal(scans, 0, 'The running bundle already declared this localized name');
    roots = [{ ...visible, isMain: false }];
    assert.equal(await resolve(), `- ${target.windowRef}`);
    roots = [{ ...visible, metadata: { pairing: { confidence: 'low', score: 0 } } }];
    assert.equal(await resolve(), 'No unique running window.');
    roots = [{ ...visible, metadata: { ...visible.metadata, sheetCount: 1 } }];
    assert.equal(await resolve(), 'No unique running window.');
  } finally {
    macosHelper.command = command;
    currentPlatformBackend.ensureReady = ready;
  }
  console.log('PASS voice selects one verified running window and rejects ambiguous catalogs');
  for (const code of ['window_not_found', 'root_not_found']) {
    for (const deliver of [true, false]) {
      const roots = [], captures = [];
      const backend = {
        screenLocked: async () => { throw new Error('A capturable window needs no lock probe'); },
        listApps: async () => [{ pid: 19, bundleId: 'test.local', appName: 'Fixture' }],
        async find(_id, query) {
          assert.equal(query.bundleId, 'test.local');
          const ref = '@r' + (roots.length + 1);
          roots.push(ref);
          return { content: [{ type: 'text', text: 'Window\n' + ref + ' Fixture' }],
            details: { windows: [{ pid: 19, windowRef: ref }] } };
        },
        async observe(_id, {root}) {
          captures.push(root);
          if (root === '@r1') throw Object.assign(new Error('capture failed'), {code});
          return {content: [{type: 'text', text: 'Use image coordinates for ' + root}, {type: 'image', data: 'Zg=='}],
            details: {tool:'observe_ui', pixelsOnly:true, root:{ref:root}}};
        }
      };
      const result = await runEnsureApp({ bundleId: 'test.local', mode: 'pixels' },
        {collectImage: () => deliver}, { cwd: dir }, backend);
      assert.deepEqual(captures, ['@r1','@r2']);
      assert.ok(!result.includes('@r1'));
      assert.equal(result.includes('Use image coordinates'), deliver);
      assert.equal(result.includes('Screenshot unavailable for @r2'), !deliver);
    }
  }
  // An unreadable second window cannot make a first one unique. Avoid the launch retry
  // loop when the helper has already identified a locked session or incomplete listing.
  for (const code of ['read_failed', 'screen_locked', 'permission_denied']) {
    for (const voice of [undefined, { runningOnly: true }, { runningOnly: false }]) {
      let finds = 0;
      const discovery = {
        listApps: async () => [{ pid: 19, bundleId: 'test.local', appName: 'Fixture' }],
        async find() {
          if (++finds === 1) throw Object.assign(new Error('Incomplete window list'), { code });
          return { content: [], details: { windows: [{ pid: 19, windowRef: '@r2', windowId: 1 }] } };
        },
        async observe() { assert.fail('An incomplete listing must stop before observation') },
        async activate() { assert.fail('An incomplete listing must not raise a window') },
      };
      await assert.rejects(runEnsureApp({ bundleId: 'test.local', mode: 'roots' }, {}, { cwd: dir }, discovery, voice),
        error => error.code === code);
      assert.equal(finds, 1);
    }
  }
  const raised = [];
  const window = { pid: 19, windowId: 572, windowRef: '@r2', isOnscreen: true };
  const backend = {
    listApps: async () => [{ pid: 19, bundleId: 'test.local', appName: 'Fixture' }],
    find: async () => ({ content: [], details: { windows: [window] } }),
    getFrontmost: async (_signal, requireExact) => { assert.strictEqual(requireExact, true); return window; },
    activate: async target => { raised.push(target); return true; }
  };
  const request = (foregroundRoot, allowed = true) => runEnsureApp({ bundleId: 'test.local', mode: 'roots', foregroundRoot },
    { runId: 'local-run' }, { cwd: dir, foregroundAllowed: allowed }, backend);
  await request(undefined);
  await assert.rejects(request('@r1'), /Window unavailable/);
  await assert.rejects(request('@r2', false), /Foreground access is unavailable/);
  window.isOnscreen = false;
  await assert.rejects(request('@r2'), /background first/);
  assert.deepEqual(raised, []);
  window.isOnscreen = true;
  assert.match(await request('@r2'), /Brought test.local @r2 forward/);
  assert.deepEqual(raised, [{ pid: 19, windowId: 572 }]);
  const exact = { pid: window.pid, windowId: window.windowId };
  const capture = { stateId: 'new-frame', timestamp: Date.now() };
  for (const outcome of ['lost-focus', 'not-raised', 'wrong-window', 'sibling-focused', 'no-image', 'no-capture', 'full-queue', 'root_not_found', 'window_not_found', 'capture_failed', 'focus-pending', 'success']) {
    await withOverlayRun('recovery-' + outcome, async () => {
      rememberClick(exact, { x: 0.5, y: 0.5 }, undefined, true);
      let activations = 0, observations = 0;
      const recovery = {
        ...backend,
        getFrontmost: async () => outcome === 'focus-pending' && observations === 1 ? {pid: exact.pid} : outcome === 'sibling-focused' ? { ...exact, windowId: 999 } : exact,
        listApps: async () => [{ pid: exact.pid, bundleId: 'test.local', appName: 'Fixture', isFrontmost: outcome !== 'lost-focus' }],
        activate: async () => { activations++; return outcome !== 'not-raised'; },
        observe: async () => {
          observations++;
          if (observations === 1 && ['root_not_found', 'window_not_found', 'capture_failed'].includes(outcome)) {
            throw Object.assign(new Error('temporary capture failure'), { code: outcome });
          }
          return {
            content: outcome === 'no-image' ? [] : [{ type: 'image', data: 'Zg==', mimeType: 'image/png' }],
            details: { tool: 'observe_ui', pixelsOnly: true, root: { ref: '@r2' },
              capture: outcome === 'no-capture' ? undefined : capture,
              target: outcome === 'wrong-window' ? { ...exact, windowId: 999 } : exact }
          };
        }
      };
      const attempt = () => runEnsureApp({ bundleId: 'test.local', foregroundRoot: '@r2' },
        { runId: 'local-run', collectImage: () => outcome !== 'full-queue' }, { cwd: dir, foregroundAllowed: true }, recovery);
      if (outcome === 'full-queue') {
        await assert.rejects(attempt(), error => error.code === 'image_queue_full' && /image queue is full/.test(error.message));
        assert.equal(clickReceipt(exact).phase, 'foreground');
        await assert.rejects(attempt(), /already/);
      } else if (['success', 'root_not_found', 'window_not_found', 'capture_failed', 'focus-pending'].includes(outcome)) {
        assert.match(await attempt(), /Mini recovery brought/);
        assert.deepEqual(clickReceipt(exact).freshCapture, capture);
        assert.equal(observations, outcome === 'success' ? 1 : 2);
      } else {
        await assert.rejects(attempt(), { code: 'computer_use_recovery_exhausted' });
        assert.equal(clickReceipt(exact).phase, 'blocked');
        await assert.rejects(attempt(), { code: 'computer_use_recovery_exhausted' });
      }
      assert.equal(activations, 1);
    });
  }
  for (const running of [false, true]) {
    const backend = {
      screenLocked: async () => true,
      listApps: async () => running ? [{ pid: 19, bundleId: 'test.local', appName: 'Fixture' }] : [],
      async find() {
        assert.ok(running, 'a cold launch must stop before window enumeration');
        return { content: [], details: { windows: [] } };
      },
      observe: async () => assert.fail('no target to capture')
    };
    const result = await runEnsureApp({ bundleId: 'test.local' }, {}, { cwd: dir }, backend);
    assert.match(result, /screen_locked.*test\.local.*unlock their Mac/);
    await assert.rejects(runEnsureApp({ bundleId: 'test.local', mode: 'roots' },
      {}, { cwd: dir }, backend, { runningOnly: false }), { code: 'screen_locked' });
  }
  console.log('PASS unavailable targets on a locked desktop end with a request to unlock');
  console.log('PASS fresh window and image delivery for both native capture errors');
} finally { rmSync(dir, { recursive: true, force:true }); }
