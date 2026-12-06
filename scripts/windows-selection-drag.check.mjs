import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { PNG } from 'pngjs';

const [helperPath, outputPath] = process.argv.slice(2);
assert.ok(process.platform === 'win32' && helperPath && outputPath, 'Provide the Windows helper and a fresh evidence directory');
const output = path.resolve(outputPath);
fs.mkdirSync(output, { recursive: true });
const stateFile = path.join(output, 'state.json');
assert.ok(!fs.existsSync(stateFile), 'Use a fresh evidence directory');
const staging = path.join(output, 'plugin');
const bundled = path.join(staging, 'tangu-plugins/computer-use/dist/live.mjs');
const shippedHelper = path.join(staging, 'prebuilt/windows/windows-bridge.exe');
fs.mkdirSync(path.dirname(shippedHelper), { recursive: true });
fs.copyFileSync(path.resolve(helperPath), shippedHelper);
for (const file of ['scripts/setup-helper.mjs', 'scripts/macos-bundle.mjs', 'src/vendor/platform/macos/helper-path.mjs']) {
  const destination = path.join(staging, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(file, destination);
}
process.env.PI_COMPUTER_USE_WINDOWS_HELPER_PATH = path.join(staging, 'helper/windows-bridge.exe');
await build({
  stdin: { contents: "export {default} from './src/index.ts'; export {windowsHelper} from './src/vendor/platform/windows/helper.ts';", resolveDir: process.cwd() },
  outfile: bundled, platform: 'node', bundle: true, format: 'esm',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  alias: { '@earendil-works/pi-coding-agent': path.resolve('src/pi-compat.ts') },
});
const { default: plugin, windowsHelper } = await import(pathToFileURL(bundled).href);
let registered;
plugin.activate({
  registerPlugin(value) { registered = value; }, registerCommand() {}, log() {},
  sdk: { pluginStore: { getScopeSettings: () => ({}), isPluginEnabledSync: () => true } },
});
const tools = new Map(registered.toolProvider.tools().map(tool => [tool.name, tool]));
let image;
const context = {
  cwd: staging, runId: 'windows-selection-drag-acceptance', sessionId: 'windows-selection-drag-acceptance',
  execMode: 'host', capabilities: { hostExec: true },
  collectImage({ url }) { image = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64')); },
};
const call = (name, args) => tools.get(name).execute(args, context);
const commandFile = command => fs.writeFileSync(path.join(output, command), '');
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const fixtureScript = [
  '$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"',
  'Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions',
  '$refs = @([System.Windows.Forms.Form].Assembly.Location, [System.Drawing.Bitmap].Assembly.Location, [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location)',
  `Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath ${quote(path.resolve('scripts/vision-fixture/windows-selection-drag.cs'))}) -ReferencedAssemblies $refs`,
  `[WindowsSelectionDragFixture]::Run(${quote(output)})`,
].join('\r\n');
const fixture = spawn('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(fixtureScript, 'utf16le').toString('base64'),
], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
fixture.stderr.on('data', bytes => fs.appendFileSync(path.join(output, 'fixture.log'), bytes));
const fixtureExit = once(fixture, 'exit');
const bridge = spawn(path.resolve(helperPath), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
bridge.stderr.on('data', bytes => fs.appendFileSync(path.join(output, 'helper.log'), bytes));
const pending = new Map();
let sequence = 0;
createInterface({ input: bridge.stdout }).on('line', line => {
  const response = JSON.parse(line);
  pending.get(response.id)?.(null, response);
});
bridge.on('error', error => { for (const reply of pending.values()) reply(error); });
bridge.on('close', code => { for (const reply of pending.values()) reply(new Error(`Helper exited with code ${code}`)); });

function request(cmd, args) {
  const id = String(++sequence);
  return new Promise((resolve, reject) => {
    const complete = (error, response) => {
      clearTimeout(timeout);
      pending.delete(id);
      if (error) reject(error);
      else resolve(response);
    };
    const timeout = setTimeout(() => complete(new Error(`${cmd} timed out`)), 15000);
    pending.set(id, complete);
    bridge.stdin.write(JSON.stringify({ protocolVersion: 4, id, cmd, args }) + '\n',
      error => { if (error) complete(error); });
  });
}
async function state(ready = () => true) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (fixture.exitCode !== null) throw new Error('Win32 fixture exited before publishing its state');
    let snapshot;
    try { snapshot = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
    if (snapshot && ready(snapshot)) return snapshot;
    await delay(55);
  }
  throw new Error('Win32 fixture state did not match the expected state');
}
const evidence = {};
try {
  const initial = await state();
  evidence.initial = initial;
  assert.ok(initial.foreground && initial.foreground !== initial.hwnd);
  assert.equal(initial.capture, 0);
  assert.equal(initial.buttonHeld, false);
  assert.ok(initial.points.every(point => point.hit === initial.cover), 'Cover must win the physical hit test');
  const roots = (await request('listRoots', { pid: initial.pid })).result?.roots;
  const root = roots?.find(row => row.windowId === initial.hwnd);
  assert.ok(root?.isOnscreen && !root.isFocused, JSON.stringify(roots));
  const lookReply = await request('look', { rootRef: root.rootRef, includeImage: true, readText: 'never' });
  const look = lookReply.result;
  assert.ok(lookReply.ok && look?.image && look.window.windowId === initial.hwnd, JSON.stringify(lookReply.error));
  fs.writeFileSync(path.join(output, 'target.png'), Buffer.from(look.image.jpegBase64, 'base64'));
  const { framePoints: frame } = look.window;
  const points = initial.points.map(point => ({
    x: (point.x - frame.x + 0.25) * look.image.width / frame.w,
    y: (point.y - frame.y + 0.25) * look.image.height / frame.h,
  }));
  const act = (order, policy = 'background', args = {}) => request('act', {
    lookId: look.lookId, pid: initial.pid, policy, action: 'drag', target: points[order[0]],
    params: { path: order.map(index => points[index]) }, ...args,
  });
  const unchanged = snapshot => {
    assert.equal(snapshot.foreground, initial.foreground);
    assert.equal(snapshot.focus, initial.focus);
    assert.equal(snapshot.capture, 0);
    assert.equal(snapshot.buttonHeld, false);
    assert.deepEqual(snapshot.cursor, initial.cursor);
    assert.equal(snapshot.secondEditWrites, 0);
    assert.equal(snapshot.mouseMessages, initial.mouseMessages);
    assert.ok(snapshot.writes.every(write => write.foreground === initial.foreground && !write.buttonHeld));
  };
  evidence.wrongControl = await act([0, 3]);
  assert.equal(evidence.wrongControl.error?.code, 'foreground_required', JSON.stringify(evidence.wrongControl));
  evidence.strict = await act([0, 1], 'ax_only');
  assert.equal(evidence.strict.error?.code, 'coordinate_blocked', JSON.stringify(evidence.strict));
  evidence.wrongPid = await act([0, 1], 'background', { pid: initial.pid + 1 });
  assert.equal(evidence.wrongPid.error?.code, 'stale_look', JSON.stringify(evidence.wrongPid));
  const untouched = await state();
  unchanged(untouched);
  assert.deepEqual(untouched.writes, []);
  assert.deepEqual(untouched.selection, initial.selection);

  evidence.success = await act([0, 1, 2]);
  assert.equal(evidence.success.result?.outcome, 'worked', JSON.stringify(evidence.success));
  assert.equal(evidence.success.result.performed.delivery, 'pid');
  assert.equal(evidence.success.result.performed.semanticAction, 'edit_selection');
  assert.equal(evidence.success.result.evidence.confirmedWaypoints, 3);
  const selected = evidence.afterSuccess = await state(entry => entry.writes.length === 3);
  unchanged(selected);
  assert.deepEqual(selected.writes.map(({ anchor, end }) => [anchor, end]), [[2, 2], [2, 30], [2, 8]]);
  assert.deepEqual(selected.selection, [2, 8]);

  commandFile('interrupt');
  const armed = await state(entry => entry.failAt !== -1);
  assert.equal(armed.failAt, 5);
  evidence.interrupted = await act([4, 1, 0]);
  assert.equal(evidence.interrupted.result?.outcome, 'unknown', JSON.stringify(evidence.interrupted));
  assert.equal(evidence.interrupted.result.error?.code, 'delivery_uncertain');
  assert.equal(evidence.interrupted.result.evidence.confirmedWaypoints, 1);
  const interrupted = evidence.afterInterruption = await state(entry => entry.writes.length >= 5);
  unchanged(interrupted);
  assert.deepEqual(interrupted.writes.slice(3).map(({ anchor, end }) => [anchor, end]), [[37, 37], [37, 30]]);
  assert.ok([[37, 37], [30, 37]].some(range => range.every((value, index) => value === interrupted.selection[index])));

  commandFile('move');
  await state(entry => entry.moved);
  evidence.stale = await act([0, 1]);
  assert.equal(evidence.stale.error?.code, 'stale_look', JSON.stringify(evidence.stale));
  const after = evidence.afterStale = await state();
  unchanged(after);
  assert.deepEqual(after.writes, interrupted.writes);

  const found = await call('find_roots', { pid: initial.pid, kind: 'window' });
  const rootLine = found.split('\n').find(line => line.includes('Background Edit selection target'));
  const pluginRoot = rootLine?.match(/@r\d+/)?.[0];
  assert.ok(pluginRoot, found);
  const observed = await call('observe_ui', { root: pluginRoot, mode: 'pixels' });
  const stateId = /State ([\da-f-]{36})/i.exec(observed)?.[1];
  assert.ok(stateId && image, observed);
  const pluginPath = [0, 1, 2].map(index => ({
    x: points[index].x * image.width / look.image.width,
    y: points[index].y * image.height / look.image.height,
  }));
  const pluginResult = evidence.registeredAct = await call('act_ui', {
    stateId, actions: [{ action: 'drag', path: pluginPath }],
  });
  assert.match(pluginResult, /"semanticAction":"edit_selection"/);
  assert.match(pluginResult, /"delivery":"pid"/);
  assert.match(pluginResult, /"confirmedWaypoints":3/);
  const registeredState = evidence.afterRegisteredAct = await state(entry => entry.writes.length >= 8);
  unchanged(registeredState);
  assert.deepEqual(registeredState.writes.slice(5).map(({ anchor, end }) => [anchor, end]), [[2, 2], [2, 30], [2, 8]]);
  assert.deepEqual(registeredState.selection, [2, 8]);
  evidence.passed = true;
} catch (error) {
  evidence.failure = error.stack;
  process.exitCode = 1;
} finally {
  bridge.stdin.end();
  if (bridge.exitCode === null) bridge.kill();
  await windowsHelper.retireSampleClient();
  if (fixture.exitCode === null) {
    commandFile('stop');
    await Promise.race([fixtureExit, delay(3000)]);
    if (fixture.exitCode === null) fixture.kill();
  }
  fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ passed: evidence.passed === true, error: evidence.failure, output }));
}
