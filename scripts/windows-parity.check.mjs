import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';

const [helper, mode = 'input', outputPath] = process.argv.slice(2);
if (process.platform !== 'win32' || (mode !== 'lifecycle' &&
    (process.env.GITHUB_ACTIONS !== 'true' || process.env.CU_PARITY_DEDICATED_DESKTOP !== 'true'))) {
  throw new Error('This check requires a dedicated GitHub Actions Windows desktop');
}

assert.ok(helper && ['input', 'virtual-desktops', 'lifecycle'].includes(mode), 'Pass the Windows helper path and a test mode');
const output = outputPath ? path.resolve(outputPath) : path.resolve('outputs/windows-parity', mode);
fs.mkdirSync(output, { recursive: true });
const stateFile = path.join(output, 'fixture.json');
const commandFile = path.join(output, 'fixture-command.txt');
assert.ok(!fs.existsSync(stateFile) && !fs.existsSync(commandFile), 'Use a fresh evidence directory');
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const script = [
  '$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"',
  'Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions',
  '$refs = @([System.Windows.Forms.Form].Assembly.Location,[System.Drawing.Bitmap].Assembly.Location,[System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location)',
  `Add-Type -TypeDefinition (Get-Content -LiteralPath ${quote(path.resolve('scripts/vision-fixture/windows-parity.cs'))} -Raw) -ReferencedAssemblies $refs`,
  mode === 'lifecycle' ? `[WindowsParityFixture]::RunLifecycle(${quote(stateFile)}, ${quote(commandFile)})`
    : `[WindowsParityFixture]::Run(${quote(stateFile)}, ${quote(commandFile)}, $${mode === 'virtual-desktops'})`,
].join('\r\n');
const fixture = spawn('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
fixture.on('error', err => fs.appendFileSync(path.join(output, 'fixture-log.txt'), String(err)));
for (const stream of [fixture.stdout, fixture.stderr]) {
  stream.on('data', data => fs.appendFileSync(path.join(output, 'fixture-log.txt'), data));
}
const bridge = spawn(path.resolve(helper), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
bridge.stderr.on('data', data => fs.appendFileSync(path.join(output, 'bridge-stderr.txt'), data));
const replies = new Map();
let sequence = 0;
const bridgeLog = path.join(output, 'protocol.ndjson');
function settleRequests(error) {
  for (const complete of replies.values()) complete(error);
}
bridge.on('error', settleRequests);
bridge.on('close', code => settleRequests(new Error(`Helper exited with code ${code}`)));
createInterface({ input: bridge.stdout }).on('line', line => {
  let reply;
  try { reply = JSON.parse(line); } catch (err) { settleRequests(err); return; }
  replies.get(reply.id)?.(null, reply);
});
function request(cmd, args = {}) {
  const id = String(++sequence);
  return new Promise((resolve, reject) => {
    const complete = (error, reply) => {
      clearTimeout(timeout);
      replies.delete(id);
      if (error) return reject(error);
      const result = reply.result;
      const loggedReply = result?.image
        ? { ...reply, result: { ...result, image: { ...result.image, jpegBase64: '<omitted>' } } }
        : reply;
      fs.appendFileSync(bridgeLog, JSON.stringify({ id, cmd, args, reply: loggedReply }) + '\n');
      resolve(reply);
    };
    const timeout = setTimeout(() => complete(new Error(`${cmd} timed out`)), 16000);
    replies.set(id, complete);
    bridge.stdin.write(JSON.stringify({ protocolVersion: 4, id, cmd, args }) + '\n', error => {
      if (error && replies.has(id)) complete(error);
    });
  });
}
function snapshot() {
  if (fixture.exitCode !== null || fixture.signalCode) {
    throw new Error(`Fixture exited (${fixture.exitCode ?? fixture.signalCode}); see fixture-log.txt`);
  }
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; }
}
async function until(label, predicate, timeout = 6000) {
  const end = Date.now() + timeout;
  do {
    const info = snapshot();
    if (info && predicate(info)) return info;
    await delay(40);
  } while (Date.now() < end);
  throw new Error(`${label}: ${JSON.stringify(snapshot())}`);
}
let serial = 0;
async function command(name, predicate = () => true, timeout = 6000) {
  const id = ++serial;
  fs.writeFileSync(commandFile, `${id}:${name}`);
  return until(name, info => {
    if (info.serial >= id && info.error) throw new Error(info.error);
    return info.serial >= id && predicate(info);
  }, timeout);
}
let checks = [];
function check(name, pass, detail) {
  const record = { name, pass: !!pass, detail };
  checks.push(record);
  console.log(JSON.stringify(record));
}
function skip(name, detail) {
  const record = { name, status: 'skipped', detail };
  checks.push(record);
  console.log(JSON.stringify(record));
}
function accepted(reply) { return reply.ok && reply.result.outcome !== 'didnt' && !reply.result.error; }
function rejected(reply) { return !reply.ok || reply.result.outcome === 'didnt' || !!reply.result.error; }
const list = async () => {
  const rows = await request('listRoots', { pid: snapshot()?.pid });
  assert.equal(rows.ok, true, JSON.stringify(rows.error));
  return rows.result.roots ?? rows.result.windows ?? rows.result;
};
async function look(row, image = true) {
  const root = (await list()).find(candidate => candidate.windowId === row.hwnd);
  if (!root) return { ok: false, error: { message: 'Fresh listRoots did not include the owned fixture HWND', windowId: row.hwnd } };
  return request('look', { rootRef: root.rootRef, includeImage: image, readText: 'never' });
}
function checkImage(name, reply, target) {
  if (!reply.ok || !reply.result.image?.jpegBase64) {
    check(name, false, { error: reply.error ?? reply.result });
    return;
  }
  const bytes = Buffer.from(reply.result.image.jpegBase64, 'base64');
  const png = PNG.sync.read(bytes);
  let same = 0, opacity = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    if (png.data[i + 3] === 255) opacity++;
    if (target.marker.every((channel, j) => Math.abs(channel - png.data[i + j]) <= 5)) same++;
  }
  fs.writeFileSync(path.join(output, name.replaceAll(' ', '-') + '.png'), bytes);
  const total = png.width * png.height;
  check(name, reply.result.window.windowId === target.hwnd && same / total > 0.2 && opacity / total > 0.99,
    { windowId: reply.result.window.windowId, marker: same / total, opacity: opacity / total });
}
function xy(looked, rectangle, x = 0.5, y = 0.5) {
  const { framePoints: frame } = looked.result.window;
  const image = looked.result.image;
  return {
    x: Math.round((rectangle[0] + rectangle[2] * x - frame.x) * image.width / frame.w),
    y: Math.round((rectangle[1] + rectangle[3] * y - frame.y) * image.height / frame.h),
  };
}
function activity(row) {
  return [row.clicks, row.input, row.shortcut, row.down, row.heldMoves, row.up, row.wheel, row.top, row.doubles, row.rights, row.nativeClicks];
}
function unchanged(before, after) { return JSON.stringify(activity(before)) === JSON.stringify(activity(after)); }
function action(looked, pid, name, target, params = {}, policy = 'foreground') {
  assert.ok(looked.ok && looked.result.lookId, JSON.stringify(looked.error));
  return { lookId: looked.result.lookId, pid, policy, action: name, target, params };
}
function nodeByLabel(node, name) {
  if ((node?.label ?? node?.name ?? node?.title) === name) return node;
  for (const child of node?.children ?? []) {
    const found = nodeByLabel(child, name);
    if (found) return found;
  }
}
async function input() {
  const first = await until('Alpha fixture is visible', s => s.a.visible, 45000);
  await command('focus-a', s => s.a.hwnd === s.foreground && s.a.inputFocused);
  await command('show-b', s => s.b?.hwnd === s.foreground);
  const start = await command('focus-a', s => s.a.hwnd === s.foreground);
  let seen = await look(start.a);
  checkImage('same desktop foreground screenshot', seen, start.a);
  assert.ok(seen.ok, JSON.stringify(seen.error));
  let current = () => snapshot() ?? start;
  const run = (name, target, params, policy) => request('act', action(seen, start.pid, name, target, params, policy));
  const button = xy(seen, start.a.button);
  const result = await run('click', button);
  await delay(130);
  check('coordinate button click reaches Alpha once', accepted(result) && current().a.clicks === 1 && current().b.clicks === 0, result);
  const outline = await look(start.a, false);
  const buttonRef = nodeByLabel(outline.result?.outline, 'Parity button Alpha')?.ref;
  if (buttonRef) {
    const semantic = await request('act', action(outline, start.pid, 'click', { ref: buttonRef }));
    await delay(120);
    check('semantic button reference invokes Alpha once', accepted(semantic) && current().a.clicks === 2 && current().b.clicks === 0, semantic);
  } else {
    check('semantic button reference invokes Alpha once', false, { reason: 'no real UIA ref', outline });
  }

  const canvas = start.a.canvas;
  const doubleAt = xy(seen, canvas, 0.25, 0.25);
  const double = await run('click', doubleAt, { clickCount: 2 });
  await delay(120);
  check('native WM double-click reaches Alpha', accepted(double) && current().a.doubles === 1 && current().b.doubles === 0,
    { reply: double, alpha: current().a, beta: current().b });
  const right = await run('click', xy(seen, canvas, 0.75, 0.25), { button: 'right' });
  await delay(120);
  check('native right button release reaches Alpha', accepted(right) && current().a.rights === 1 && current().b.rights === 0, right);

  await command('focus-a', s => s.a.inputFocused && s.foreground === s.a.hwnd);
  const inputPoint = xy(seen, start.a.inputBox);
  const select = await run('keypress', inputPoint, { keys: ['ctrl', 'a'] });
  const unicode = '%%%%% 线路 café 😀';
  const typed = await run('typeText', inputPoint, { text: unicode });
  const shortcut = await run('keypress', inputPoint, { keys: ['ctrl', 'shift', 'k'] });
  await delay(120);
  check('shortcut and Unicode keyboard input reach only Alpha', accepted(select) && accepted(typed) && accepted(shortcut) &&
    current().a.input === unicode && current().a.shortcut === 1 && current().b.input === 'initial-Beta' && current().b.shortcut === 0 &&
    !current().controlDown && !current().shiftDown, { alpha: current().a, beta: current().b });
  // Deliberately leave focus outside the input before using its accessibility reference.
  await run('click', button);
  const beforeDirected = await until('Alpha button moves focus out of its text input',
    s => s.foreground === s.a.hwnd && !s.a.inputFocused);
  const currentOutline = await look(start.a, false);
  const inputRef = nodeByLabel(currentOutline.result?.outline, 'Parity input Alpha')?.ref;
  if (inputRef) {
    const token = ' directed-input-428';
    const targeted = await request('act', action(currentOutline, start.pid, 'typeText', { ref: inputRef }, { text: token }));
    await delay(130);
    const afterDirected = current();
    check('a UIA input reference directs physical typing to Alpha input exactly once',
      accepted(targeted) && afterDirected.a.input.includes(token) && afterDirected.a.input.split(token).length === 2 &&
      !beforeDirected.a.input.includes(token) && afterDirected.a.inputFocused && unchanged(beforeDirected.b, afterDirected.b),
      { reply: targeted, before: beforeDirected.a, after: afterDirected.a });
  } else {
    check('a UIA input reference directs physical typing to Alpha input exactly once', false, currentOutline.error ?? 'Missing input reference');
  }

  const listAt = xy(seen, start.a.list);
  await run('click', listAt);
  const wheel = await run('scroll', listAt, { scrollY: 3 });
  await delay(120);
  check('wheel scroll reaches the native Alpha list', accepted(wheel) && current().a.wheel < 0 && current().a.top > 0 && current().b.wheel === 0, wheel);

  const dragPath = [[0.2, 0.45], [0.45, 0.78], [0.82, 0.62]].map(([x, y]) => xy(seen, canvas, x, y));
  const initialDrag = current();
  const drag = await run('drag', dragPath[0], { path: dragPath });
  await delay(120);
  const endDrag = current();
  check('native drag follows held moves and releases the button and capture', accepted(drag)
    && endDrag.a.down === initialDrag.a.down + 1 && endDrag.a.heldMoves >= initialDrag.a.heldMoves + 3
    && endDrag.a.up === initialDrag.a.up + 1 && !endDrag.a.mouseCapture && !endDrag.leftDown
    && endDrag.a.heldPath.some(([x, y]) => Math.abs(x - canvas[2] * 0.45) <= 7 && Math.abs(y - canvas[3] * 0.78) <= 7)
    && Math.abs(endDrag.a.last[0] - canvas[2] * 0.82) <= 4 && Math.abs(endDrag.a.last[1] - canvas[3] * 0.62) <= 4
    && unchanged(initialDrag.b, endDrag.b), { before: initialDrag.a, after: endDrag.a, reply: drag });

  const preMove = await command('move-a', s => s.a.button[0] > start.a.button[0]);
  const stale = await run('click', button);
  await delay(130);
  check('old screenshot coordinates are rejected after the window moves', rejected(stale) && unchanged(preMove.a, current().a) && unchanged(preMove.b, current().b), stale);
  await command('restore-a', s => s.a.button[0] === start.a.button[0]);
  await command('focus-b', s => s.foreground === s.b.hwnd && s.b.inputFocused);
  const covered = current();
  const blocked = await run('typeText', inputPoint, { text: 'Strict background should refuse' }, 'ax_only');
  await delay(120);
  check('strict background protects the foreground window from raw typing', rejected(blocked) &&
    current().foreground === covered.b.hwnd && unchanged(covered.a, current().a) && unchanged(covered.b, current().b), blocked);

  const backgroundClick = await run('click', xy(seen, start.a.nativeButton), { button: 'left' }, 'background');
  await delay(120);
  const afterBackgroundClick = current();
  check('background click on ordinary Win32 Button refuses before input',
    rejected(backgroundClick) && unchanged(covered.a, afterBackgroundClick.a) &&
    afterBackgroundClick.foreground === covered.b.hwnd && unchanged(covered.b, afterBackgroundClick.b),
    { reply: backgroundClick, before: covered, after: afterBackgroundClick });
  const backgroundWheel = await run('scroll', listAt, { scrollY: 2 }, 'background');
  await delay(120);
  const afterBackgroundWheel = current();
  check('background list scroll reaches covered Alpha without activating it', accepted(backgroundWheel) &&
    afterBackgroundWheel.a.top > afterBackgroundClick.a.top && afterBackgroundWheel.foreground === covered.b.hwnd &&
    unchanged(covered.b, afterBackgroundWheel.b), { reply: backgroundWheel, before: afterBackgroundClick, after: afterBackgroundWheel });

  const noActivate = await command('show-noactivate', s => s.c && s.foreground === s.b.hwnd);
  const gamma = await look(noActivate.c);
  checkImage('background screenshot of no-activate Win32 root', gamma, noActivate.c);
  const noActivateClick = await request('act', action(gamma, start.pid, 'click',
    xy(gamma, noActivate.c.nativeButton), { button: 'left' }, 'background'));
  await delay(120);
  const noActivateResult = current();
  check('background click on the current desktop NOACTIVATE Button refuses before input', rejected(noActivateClick) &&
    unchanged(noActivate.c, noActivateResult.c) && unchanged(noActivate.a, noActivateResult.a) &&
    unchanged(noActivate.b, noActivateResult.b) && noActivateResult.foreground === noActivate.b.hwnd,
    { reply: noActivateClick, before: noActivate, after: noActivateResult });

  await command('focus-a', s => s.foreground === s.a.hwnd);
  seen = await look(start.a);
  const armed = await command('steal-on-held-move');
  const batch = await request('actBatch', { actions: [
    action(seen, start.pid, 'drag', dragPath[0], { path: dragPath }),
    action(seen, start.pid, 'typeText', inputPoint, { text: '[parity foreign keyboard]', preserveFocus: true }),
  ] });
  await delay(160);
  const after = current();
  check('Beta took real foreground focus during the batch drag', after.steals === armed.steals + 1 && after.stolenTo === armed.b.hwnd,
    { before: armed.steals, after: after.steals, stolenTo: after.stolenTo });
  check('batch stops or keeps keyboard input out of Beta after Beta takes focus', after.steals > armed.steals &&
    after.stolenTo === armed.b.hwnd && after.b.input === armed.b.input, { batch, before: armed, after });
  check('fixture identity remains stable', first.a.hwnd === start.a.hwnd, { alpha: first.a.hwnd, beta: start.b.hwnd });
  const alpha = await command('focus-a', s => s.foreground === s.a.hwnd);
  seen = await look(alpha.a);
  await command('arm-details');
  const opened = await run('click', xy(seen, alpha.a.button));
  const details = await until('details is a distinct window', s => s.details && s.details !== s.a.hwnd);
  const item = opened.result?.rootDelta?.find(d => d.change === 'appeared' && d.title === 'CU details from Alpha' && d.ref);
  const acquired = item && await request('look', { pid: start.pid, rootRef: item.ref, readText: 'never', includeImage: false });
  check('new details root is actionable from the first click without another enumeration',
    accepted(opened) && details.a.clicks === alpha.a.clicks + 1 && acquired?.result?.window?.windowId === details.details,
    { ref: item?.ref, actual: acquired?.result?.window?.windowId, expected: details.details });
}

let secondDesktopCreated = false;
async function lifecycle() {
  const splash = await until('temporary splash is visible', s => s.a.visible && s.foreground === s.originalForeground);
  const splashLook = await look(splash.a);
  checkImage('splash has its own image and identity', splashLook, splash.a);
  const main = await command('show-main', s => s.a.visible && s.a.hwnd !== splash.a.hwnd);
  const oldList = xy(splashLook, splash.a.list);
  const stale = await request('act', action(splashLook, main.pid, 'scroll', oldList, { scrollY: 2 }, 'background'));
  const retired = await request('look', { rootRef: splashLook.result.window.rootRef, includeImage: true, readText: 'never' });
  const afterSplash = await until('new main window remains untouched', s => s.a.top === main.a.top);
  check('same-position, same-title main window cannot inherit the splash look or root ref',
    stale.error?.code === 'stale_look' && !retired.ok && afterSplash.foreground === splash.originalForeground,
    { splash: splash.a.hwnd, main: main.a.hwnd, stale, retired: retired.error, top: afterSplash.a.top,
      foreground: afterSplash.foreground });
  let mainLook = await look(main.a);
  checkImage('fresh main image binds to the replacement HWND', mainLook, main.a);
  const opened = await command('show-same-title-popup', s => s.b?.visible);
  const sameTitle = (await list()).filter(row => [opened.a.hwnd, opened.b.hwnd].includes(row.windowId));
  const popupLook = await look(opened.b);
  checkImage('owned same-title popup has an independent image', popupLook, opened.b);
  const editDrag = (entry, observed, row) => {
    const points = row.editPath.map(([x, y]) => xy(observed, [x, y, 1, 1], 0.25, 0.25));
    return request('act', action(observed, entry.pid, 'drag', points[0], { path: points }, 'background'));
  };
  const popupDrag = await editDrag(opened, popupLook, opened.b);
  await delay(100);
  const afterPopup = snapshot();
  check('background drag changes the exact same-title popup and leaves the main Edit untouched',
    sameTitle.length === 2 && sameTitle[0].title === sameTitle[1].title &&
      sameTitle[0].rootRef !== sameTitle[1].rootRef && popupDrag.result?.outcome === 'worked' &&
      afterPopup.b.selection === (5 << 16 | 2) && afterPopup.a.selection === opened.a.selection &&
      afterPopup.foreground === splash.originalForeground && !afterPopup.leftDown,
    { main: opened.a.hwnd, popup: opened.b.hwnd, popupDrag, popupSelection: afterPopup.b.selection,
      mainSelection: afterPopup.a.selection, foreground: afterPopup.foreground });
  const closed = await command('close-popup');
  const afterClose = await editDrag(opened, popupLook, opened.b);
  check('closed owned popup look refuses the next drag', afterClose.error?.code === 'stale_look' &&
    closed.a.selection === opened.a.selection, afterClose);
  const moved = await command('move-main');
  const rezoned = await editDrag(opened, mainLook, opened.a);
  check('an old screenshot rejects a window moved to another zone',
    rezoned.error?.code === 'stale_look' && moved.a.selection === opened.a.selection, rezoned);
  mainLook = await look(moved.a);
  checkImage('fresh observation rebinds the frame after rezoning', mainLook, moved.a);
  if (!moved.other || moved.desktopError || moved.a.currentResult !== 0 || !moved.a.current) {
    skip('moving only the fixture requires another existing virtual desktop', {
      desktopError: moved.desktopError, other: moved.other, currentResult: moved.a.currentResult,
    });
    return;
  }
  const parked = await command('park-main', s => s.a.currentResult === 0 && !s.a.current);
  // Deliberately do not refresh the helper's root cache between migration and action.
  const raced = await editDrag(moved, mainLook, moved.a);
  const afterRace = snapshot();
  check('current-desktop state is rechecked after the observed HWND moves to another desktop',
    raced.error?.code === 'foreground_required' && afterRace.a.desktopId === parked.a.desktopId &&
      afterRace.a.desktopId !== moved.a.desktopId && !afterRace.a.current &&
      afterRace.a.selection === moved.a.selection && afterRace.foreground === splash.originalForeground &&
      !afterRace.leftDown, { raced, currentDesktop: afterRace.a.current, beforeId: moved.a.desktopId,
        parkedId: parked.a.desktopId, selection: afterRace.a.selection, foreground: afterRace.foreground });
  const listed = (await list()).find(row => row.windowId === moved.a.hwnd);
  check('fresh enumeration marks the same migrated HWND off screen', listed?.isOnscreen === false, listed);
  const returned = await command('return-main', s => s.a.current && s.a.desktopId === moved.a.desktopId);
  mainLook = await look(returned.a);
  const landed = await editDrag(returned, mainLook, returned.a);
  await delay(100);
  const afterReturn = snapshot();
  check('only the fixture moves back and a fresh observation allows exact input',
    landed.result?.outcome === 'worked' && afterReturn.a.hwnd === moved.a.hwnd &&
      afterReturn.a.selection === (5 << 16 | 2) && afterReturn.foreground === splash.originalForeground &&
      !afterReturn.leftDown, { landed, selection: afterReturn.a.selection, foreground: afterReturn.foreground });
}

async function virtualDesktops() {
  const fixtureState = await until('Alpha fixture is visible', s => s.a.visible, 45000);
  if (fixtureState.desktopError || !fixtureState.a.current || fixtureState.a.currentResult !== 0 || fixtureState.a.idResult !== 0) {
    skip('Windows shell must provide the public virtual desktop service and its current desktop', fixtureState);
    return;
  }
  const initial = await command('focus-a', s => s.a.hwnd === s.foreground, 2500).catch(() => snapshot() ?? fixtureState);
  const initialFocus = initial.foreground === initial.a.hwnd;
  if (!initialFocus) skip('Windows runner allows initial foreground ownership to transfer to Alpha', initial);
  const seen = await look(initial.a);
  checkImage('virtual desktop current screenshot', seen, initial.a);
  const alphaBefore = (await list()).find(row => row.windowId === initial.a.hwnd);
  check('virtual desktop current window is discoverable with matching focus status',
    alphaBefore?.isOnscreen && alphaBefore.isFocused === initialFocus, alphaBefore);
  try {
    await command('new-desktop', s => s.a.currentResult === 0 && !s.a.current, 9000);
    secondDesktopCreated = true;
  } catch (error) {
    skip('Windows shell must create and switch to a distinct desktop before cross-desktop input', snapshot());
    return;
  }
  const other = await command('show-b', s => s.b?.current);
  assert.equal(other.b.idResult, 0, JSON.stringify(other.b));
  assert.notEqual(other.a.desktopId, other.b.desktopId, 'Fixture windows must have distinct desktop GUIDs');
  const rows = await list();
  const alphaAway = rows.find(row => row.windowId === other.a.hwnd);
  const betaHere = rows.find(row => row.windowId === other.b.hwnd);
  check('other desktop window remains discoverable and is marked off screen', alphaAway?.isOnscreen === false && !alphaAway.isFocused, alphaAway);
  check('current desktop reports the correct Beta root and focus status', betaHere?.isOnscreen &&
    betaHere.isFocused === (other.foreground === other.b.hwnd), betaHere);
  const off = await look(other.a);
  checkImage('virtual desktop background screenshot', off, other.a);
  let after = snapshot();
  check('capture leaves the virtual desktop and foreground unchanged', after?.foreground === other.foreground && !after.a.current && after.b.current, after);
  const hit = xy(seen, initial.a.button);
  const track = [[0.25, 0.36], [0.41, 0.75], [0.8, 0.58]].map(([x, y]) => xy(seen, initial.a.canvas, x, y));
  for (const policy of ['ax_only', 'foreground']) {
    if (policy === 'foreground' && other.foreground !== other.b.hwnd) {
      skip('Foreground click and drag require Beta to own foreground on the second desktop', other);
      continue;
    }
    for (const [name, target, params] of [['click', hit, {}], ['drag', track[0], { path: track }]]) {
      const before = snapshot() ?? other;
      const reply = await request('act', action(seen, initial.pid, name, target, params, policy));
      await delay(150);
      after = snapshot();
      check(`virtual desktop ${policy} ${name} refuses physical input without retargeting`,
        rejected(reply) && after.foreground === other.foreground && !after.a.current && after.b.current &&
          unchanged(before.a, after.a) && unchanged(before.b, after.b) && !after.leftDown, { reply, before, after });
    }
  }
  const position = snapshot();
  const back = position?.a.current && !position.b.current
    ? position : await command('switch-left', s => s.a.current && !s.b.current);
  const refocused = await command('focus-a', s => s.foreground === s.a.hwnd, 2500).catch(() => snapshot() ?? back);
  const returned = (await list()).find(row => row.windowId === initial.a.hwnd);
  check('switching back restores visibility to the same Alpha HWND',
    back.a.desktopId === initial.a.desktopId && returned?.isOnscreen, returned);
  const returnedLook = await look(back.a);
  checkImage('virtual desktop returned screenshot', returnedLook, back.a);
  if (refocused.foreground !== back.a.hwnd) {
    skip('Returned desktop click and drag require Alpha to own foreground', refocused);
    return;
  }
  const click = await request('act', action(returnedLook, initial.pid, 'click', xy(returnedLook, back.a.button)));
  await delay(130);
  after = snapshot();
  check('returned virtual desktop accepts click on Alpha only', accepted(click) && after.a.clicks === back.a.clicks + 1 &&
    after.b.clicks === back.b.clicks, { click, after });
  const canvas = back.a.canvas;
  const dragPath = [[0.2, 0.42], [0.5, 0.68], [0.77, 0.53]].map(([x, y]) => xy(returnedLook, canvas, x, y));
  const drag = await request('act', action(returnedLook, initial.pid, 'drag', dragPath[0], { path: dragPath }));
  await delay(130);
  after = snapshot();
  check('returned virtual desktop accepts drag and releases its left button', accepted(drag) &&
    after.a.up === back.a.up + 1 && after.a.heldMoves >= back.a.heldMoves + 3 && !after.leftDown &&
    !after.a.mouseCapture && after.b.up === back.b.up, { drag, after });
}

try {
  await (mode === 'virtual-desktops' ? virtualDesktops() : mode === 'lifecycle' ? lifecycle() : input());
} catch (error) {
  check('suite completed', false, error.stack ?? String(error));
} finally {
  try {
    if (secondDesktopCreated) {
      let active = snapshot();
      if (active?.a.current) active = await command('switch-right', s => !s.a.current && (!s.b || s.b.current));
      if (active && !active.a.current) {
        await command('close-desktop', s => s.a.current);
        check('temporary virtual desktop closed and original restored', true);
      }
    }
    const exited = once(fixture, 'exit');
    fs.writeFileSync(commandFile, `${++serial}:quit`);
    await Promise.race([exited, delay(2000)]);
  } catch (error) {
    check('fixture cleanup', false, error.stack ?? String(error));
  } finally {
    if (fixture.exitCode === null && !fixture.signalCode) fixture.kill();
    bridge.stdin.end();
    if (bridge.exitCode === null && !bridge.signalCode) bridge.kill();
    fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify(checks, null, 2));
  }
}
if (checks.some(record => record.pass === false)) process.exitCode = 1;
