// --offline builds the fixture and checks selection only. Live mode requires the caller's GUI lock
// and an already running private test helper (PI_COMPUTER_USE_HELPER_APP_PATH, PI_CU_SOCKET_PATH).
// --offset proposes a click three image pixels above the OCR box. --english switches the button label.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const flag = { type: 'boolean' };
const { values: { offline, offset, english, dialog } } = parseArgs({ options: { offline: flag, offset: flag, english: flag, dialog: flag } });
assert.equal(process.platform, 'darwin');
const root = path.resolve(import.meta.dirname, '..');
const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'voice-window-'));
const name = 'WindowAtlas', localized = '图册小站', label = english ? 'Details' : '查看详情';
const bundleId = 'com.forsion.fixture.windowatlas.' + process.pid;
const goal = '在' + localized + '里打开“' + label + '”，只点一次。';
const contents = path.join(dir, name + '.app', 'Contents');
const bin = path.join(contents, 'MacOS', name);
let fixture;

function compile() {
  mkdirSync(path.dirname(bin), { recursive: true });
  const locale = path.join(contents, 'Resources/zh-Hans.lproj');
  mkdirSync(locale, { recursive: true });
  writeFileSync(path.join(contents, 'Info.plist'), `<plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>${name}</string>
    <key>CFBundleIdentifier</key><string>${bundleId}</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleName</key><string>${name}</string>
    <key>CFBundleDisplayName</key><string>${name}</string>
    <key>CFBundleDevelopmentRegion</key><string>en</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>NSQuitAlwaysKeepsWindows</key><false/>
  </dict></plist>`);
  writeFileSync(path.join(locale, 'InfoPlist.strings'), `"CFBundleName" = "${localized}";\n`);
  execFileSync('xcrun', ['swiftc', '-target', (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx14.0',
    '-module-cache-path', path.join(dir, 'modules'), path.join(import.meta.dirname, 'vision-fixture/voice-window.swift'), '-o', bin]);
}

async function plugin() {
  process.env.TANGU_HOME = dir;
  delete process.env.PI_CU_LIVE_TRACE;
  const outfile = path.join(dir, 'tools.mjs');
  await build({ stdin: { resolveDir: root, loader: 'ts', contents: `
    export {buildToolProvider} from './src/tools.ts'
    export {macosHelper, usingExternalHelperSocket} from './src/vendor/platform/macos/helper.ts'
    export {runningWindow} from './src/runningWindow.ts'
    export {matchingRunningApps} from './src/macRunningNames.ts'
    export {sessionText} from './src/i18n.ts'` },
    bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile,
    banner: { js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);" },
    alias: { '@earendil-works/pi-coding-agent': path.join(root, 'src/pi-compat.ts') },
    plugins: [{ name: 'no-launch', setup(b) {
      b.onResolve({ filter: /^(node:)?child_process$/ }, () => ({ path: 'deny', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents:
        'export const execFile = () => {throw Error("The plugin must not start another process")}, spawn = execFile, execFileSync = execFile;' }));
    } }],
  });
  return import(pathToFileURL(outfile).href);
}

function selection({ runningWindow, matchingRunningApps }) {
  const owner = { appName: name, pid: 451, bundleId, appNames: [name, localized] };
  assert.deepEqual(matchingRunningApps([owner], localized), [owner]);
  assert.deepEqual(matchingRunningApps([owner], localized.slice(1)), []);
  const main = { app: name, pid: owner.pid, bundleId, windowId: 11, windowRef: '@r1', kind: 'window', role: 'AXWindow',
    isModal: false, isMinimized: false, isMain: true, isOnscreen: true, pairing: { confidence: 'exact' } };
  // Only ScreenCaptureKit makes this synthetic sibling. A hidden -2 AppKit window cannot stand in for that catalog row.
  const aux = { ...main, windowId: 12, windowRef: '@r2', nativeWindowRef: 'cgwindow:451:12', windowTitle: '(untitled)',
    zOrder: 9999, isMain: false, isOnscreen: false, isFocused: false };
  const pick = change => runningWindow(owner, { totalMatches: 2, returned: 2, hasMore: false, windows: [{ ...aux, ...change }, main] });
  assert.equal(pick({}), main);
  assert.equal(pick({ isOnscreen: true }), undefined);
  assert.equal(pick({ nativeWindowRef: 'ax:12' }), undefined);
}

function privatePath(value) {
  assert(value && path.isAbsolute(value), 'Pass absolute test helper and socket paths');
  const file = realpathSync(value);
  assert(['/private/tmp/', realpathSync(tmpdir()) + '/'].some(prefix => file.startsWith(prefix)), 'Test paths must be temporary');
  return file;
}

async function live({ macosHelper, usingExternalHelperSocket, buildToolProvider, sessionText }) {
  const app = privatePath(process.env.PI_COMPUTER_USE_HELPER_APP_PATH);
  const socket = privatePath(process.env.PI_CU_SOCKET_PATH);
  assert(usingExternalHelperSocket && statSync(socket).isSocket() && statSync(socket).uid === process.getuid());
  const info = await macosHelper.diagnosticsCommand();
  assert.equal(realpathSync(info.executablePath), path.join(app, 'Contents/MacOS/bridge'));
  assert(info.accessibility && info.screenRecording, 'Use a pre-authorized test helper');
  fixture = spawn(bin, ['-AppleLanguages', '(en)', ...(english ? ['--english'] : []), ...(dialog ? ['--dialog'] : [])], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
  async function state() {
    fixture.stdin.write('read\n');
    const { value } = await Promise.race([lines.next(), delay(5000, {}, { ref: false })]);
    assert(value, 'Fixture unavailable or attempted to activate');
    const s = JSON.parse(value);
    assert(s.pid === fixture.pid && !s.active && !s.locked && s.regular);
    assert(s.main.visible && s.main.layer === -1 && s.main.id > 0);
    assert(!s.auxiliary.visible && s.auxiliary.layer === -2 && s.auxiliary.id !== s.main.id);
    assert.deepEqual(s.auxiliary.events, []);
    return s;
  }
  const initial = await state(), pid = initial.pid, id = initial.main.id;
  assert.deepEqual(initial.main.events, []);
  const command = macosHelper.command.bind(macosHelper), looks = new Map();
  const stop = new AbortController();
  let clicks = 0, plans = 0, closed = 0, aliases = 0, captureBusy = 0, first, box, proposed, delivered;
  macosHelper.command = async (cmd, args, options) => {
    try {
      assert(fixture.exitCode === null && fixture.signalCode === null);
      if (cmd === 'listApps') {
        const rows = (await command(cmd, args, options)).filter(row => row.pid === pid);
        assert(rows.length === 1 && rows[0].bundleId === bundleId && !rows[0].isFrontmost);
        assert(rows[0].appName !== localized && rows[0].appNames?.includes(localized), 'Expected the localized alias from the bundle');
        aliases++;
        return rows;
      }
      if (cmd === 'getFrontmost') return command(cmd, { pidOnly: true }, options);
      if (cmd === 'listRoots') assert.equal(args.pid, pid);
      else if (cmd === 'look' || cmd === 'windowImage') {
        assert(!dialog, 'A modal window cannot be selected automatically');
        assert(args.expectedPid === pid && args.windowId === id);
        // The planner cancels in-flight samples when it has a command. Only a full look may authorize input.
        if (cmd === 'windowImage') return command(cmd, args, options);
        const result = await command(cmd, args, options);
        assert.equal(result.window.windowId, id);
        looks.set(result.lookId, result.image);
        return result;
      } else if (cmd === 'userInput' || cmd === 'voiceLabels') {
        assert(args.pid === pid && args.windowId === id);
        if (cmd === 'voiceLabels') {
          const image = looks.get(args.lookId);
          assert(image && image.jpegBase64 === args.jpegBase64);
          const read = command(cmd, args, options);
          first ??= { image, read };
          return read;
        }
      } else if (cmd === 'act' || cmd === 'actBatch') {
        const actions = cmd === 'act' ? [args] : args.actions;
        assert(actions.length === 1 && ++clicks === 1 && plans > 0);
        const a = actions[0], image = looks.get(a.lookId);
        assert(a.pid === pid && a.expectedWindowId === id && a.action === 'click' && a.params.delivery === 'pid');
        assert(a.cursorOverlay === false && !a.target.ref && (a.params.clickCount ?? 1) === 1 && (a.params.button ?? 'left') === 'left');
        assert(image && Math.abs(a.target.x / image.width - initial.x) < .05 && Math.abs(a.target.y / image.height - initial.y) < .05);
        delivered = [a.target.x * first.image.width / image.width, a.target.y * first.image.height / image.height];
        assert(Math.abs(delivered[0] - box.x) < box.width / 2 && Math.abs(delivered[1] - box.y) < box.height / 2,
          'Refusing to deliver a click outside the recognized label');
        if (!offset) assert(delivered.every((value, i) => Math.abs(value - proposed[i]) < 1));
      } else assert(['diagnostics', 'checkPermissions'].includes(cmd), 'Forbidden helper command ' + cmd);
    } catch (error) {
      // The plugin owns read retries. A violated fixture boundary, in contrast, ends the entire test.
      if (error.code === 'ERR_ASSERTION') stop.abort(error);
      if (cmd === 'look' && error.code === 'capture_busy') captureBusy++;
      throw error;
    }
    return command(cmd, args, options);
  };
  const store = { getScopeSettings: () => ({ live_control: true, browser_use: false, cursor_overlay: false }), isPluginEnabledSync: () => true };
  const tool = buildToolProvider(store).tools().find(t => t.name === 'ensure_app');
  const pending = tool.execute({ app: localized, goal }, {
    userId: 'fixture', appId: 'fixture', sessionId: 'voice-window', runId: 'voice-window-' + pid, execMode: 'host', cwd: dir,
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]), say() {},
    liveInput: { voice: true, said: [goal], open: () => ({ close() { closed++; }, next: signal => new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }) },
    askModel: async ({ text, images }) => {
      if (text.includes('[MODE: LOW_THINK_REFLECT]')) return { text: '{}' };
      if (++plans > 1) return { text: 'bye' };
      try {
        // Voice recognition and planning start together. Give the stub the box from this exact screenshot.
        assert(first?.image.jpegBase64 && images?.at(-1)?.endsWith(first.image.jpegBase64) && text.includes(goal));
        const labels = (await first.read).filter(item => item.text.trim() === label);
        assert.equal(labels.length, 1, 'Expected one exact OCR label ' + label);
        [box] = labels;
        proposed = [Math.round(box.x), Math.round(box.y - (offset ? box.height / 2 + 3 : 0))];
        if (offset) assert(proposed[1] < box.y - box.height / 2);
        return { text: `click ${proposed.join(' ')} ${label}` };
      } catch (error) { stop.abort(error); throw error; }
    },
  });
  if (dialog) {
    await assert.rejects(pending, { code: 'computer_use_recovery_exhausted', message: sessionText(goal).chooseWindow });
    assert(aliases && !clicks && !plans && closed === 1);
    assert.deepEqual((await state()).main.events, []);
    console.log('PASS localized ensure_app, modal refused before observation and input');
    return;
  }
  const reply = await pending;
  stop.signal.throwIfAborted();
  assert.equal(reply, sessionText(goal).ended);
  await delay(200);
  const after = await state();
  assert(aliases && clicks === 1 && closed === 1 && after.selected);
  assert.equal(after.main.id, id);
  assert.deepEqual(after.main.events, ['down', 'up']);
  console.log('PASS localized ensure_app, one voice click, hidden auxiliary untouched', { label, proposed, delivered, captureBusy });
}

try {
  compile();
  const mod = await plugin();
  selection(mod);
  if (offline) console.log('PASS offline window selection, compiled fixture and plugin');
  else await live(mod);
} finally {
  fixture?.stdin.end();
  fixture?.kill();
  rmSync(dir, { recursive: true, force: true });
}
