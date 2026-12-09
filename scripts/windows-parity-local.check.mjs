import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';

const [helperPath, outputPath] = process.argv.slice(2);
assert.ok(process.platform === 'win32' && helperPath && outputPath, 'Provide the Windows helper and a new evidence directory');
const output = path.resolve(outputPath);
fs.mkdirSync(output, { recursive: true });
const stateFile = path.join(output, 'local-fixture.json');
const stopFile = path.join(output, 'stop-fixture');
assert.ok(!fs.existsSync(stateFile) && !fs.existsSync(stopFile), 'Use a fresh directory for each run');
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const fixtureScript = [
  '$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"',
  'Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions',
  '$refs = @([System.Windows.Forms.Form].Assembly.Location, [System.Drawing.Bitmap].Assembly.Location, [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location)',
  `Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath ${quote(path.resolve('scripts/vision-fixture/windows-parity-local.cs'))}) -ReferencedAssemblies $refs`,
  `[WindowsParityLocalFixture]::Run(${quote(stateFile)}, ${quote(stopFile)})`,
].join('\r\n');
const fixture = spawn('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(fixtureScript, 'utf16le').toString('base64'),
], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
fixture.stderr.on('data', data => fs.appendFileSync(path.join(output, 'fixture-log.txt'), data));
fixture.on('error', error => fs.appendFileSync(path.join(output, 'fixture-log.txt'), String(error)));
const exited = once(fixture, 'exit');
let bridge, sequence = 0;
const pending = new Map();
function put(name, pass, detail) {
  const record = { name, pass: !!pass, detail };
  checks.push(record);
  console.log(JSON.stringify(record));
}
const checks = [];
async function state() {
  for (let attempt = 0; attempt < 10; attempt++) {
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
    await delay(100);
  }
  return null;
}
async function ready() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const info = await state();
    if (info) return info;
    if (fixture.exitCode !== null) throw new Error('Fixture quit before publishing its virtual-desktop state');
  }
  throw new Error('Fixture did not publish a state within 30 seconds');
}
function request(cmd, args) {
  const id = String(++sequence);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${cmd} did not reply within 20 seconds`));
    }, 20000);
    pending.set(id, (error, response) => {
      clearTimeout(timeout);
      pending.delete(id);
      if (error) reject(error);
      else resolve(response);
    });
    bridge.stdin.write(JSON.stringify({ protocolVersion: 4, id, cmd, args }) + '\n',
      error => { if (error) pending.get(id)?.(error); });
  });
}
function xy(result, rect) {
  const { framePoints: frame } = result.window;
  return {
    x: Math.round((rect[0] + rect[2] / 2 - frame.x) * result.image.width / frame.w),
    y: Math.round((rect[1] + rect[3] / 2 - frame.y) * result.image.height / frame.h),
  };
}
function neverActivate(info, original) {
  assert.ok(info.moved && !info.current && info.foreground === original, 'The foreground or virtual-desktop precondition changed');
}
try {
  const boot = await ready();
  if (boot.failure) throw new Error(boot.failure);
  neverActivate(boot, boot.originalForeground);
  put('Only the fixture moves to a distinct existing inactive virtual desktop', boot.destinationDesktop !== boot.originalDesktop &&
    boot.destinationDesktop === boot.currentDesktop, boot);

  bridge = spawn(path.resolve(helperPath), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  bridge.stderr.on('data', data => fs.appendFileSync(path.join(output, 'helper-log.txt'), data));
  const failPending = error => { for (const notify of pending.values()) notify(error); };
  bridge.on('error', failPending);
  bridge.on('close', code => failPending(new Error(`Helper exited with code ${code}`)));
  createInterface({ input: bridge.stdout }).on('line', line => {
    try {
      const response = JSON.parse(line);
      pending.get(response.id)?.(null, response);
    } catch (error) { failPending(error); }
  });
  const roots = await request('listRoots', { pid: boot.pid });
  const root = roots.result?.roots?.find(row => row.windowId === boot.hwnd);
  put('Inactive fixture is discoverable and marked off screen', root?.isOnscreen === false && !root.isFocused, root);
  assert.ok(root, 'listRoots did not include the other-desktop fixture');
  const look = await request('look', { rootRef: root.rootRef, includeImage: true, readText: 'always' });
  assert.ok(look.ok && look.result.image, JSON.stringify(look.error ?? look.result));
  const capture = look.result;
  const png = PNG.sync.read(Buffer.from(capture.image.jpegBase64, 'base64'));
  const offset = (Math.floor(png.width * 0.9) + Math.floor(png.height * 0.74) * png.width) * 4;
  const color = Array.from(png.data.subarray(offset, offset + 4));
  const recognized = capture.outline.children?.find(node => node.pictureOnly && /WINDOW\s+CAPTURE\s+428/i.test(node.title));
  const afterLook = await state();
  neverActivate(afterLook, boot.originalForeground);
  put('Inactive target screenshot contains its opaque blue marker', capture.window.windowId === boot.hwnd &&
    color[3] === 255 && color[2] >= 130 && color[2] > color[0] * 2, { size: [png.width, png.height], color });
  put('Windows OCR reads fixture text painted only in pixels', !!recognized, recognized ?? {
    pictureNodes: capture.outline.children?.filter(node => node.pictureOnly).map(node => node.title),
    recognition: capture.recognition,
  });
  const list = xy(capture, boot.list);
  const button = xy(capture, boot.button);
  // Never send a foreground/global physical action on a shared desktop.
  for (const probe of [
    { name: 'Background ListBox scroll on the inactive desktop', action: 'scroll', target: list, policy: 'background', params: { scrollY: 2 } },
    { name: 'Background NOACTIVATE Button click on the inactive desktop', action: 'click', target: button, policy: 'background', params: { button: 'left' } },
    { name: 'Strict background coordinate click rejects before global input', action: 'click', target: button, policy: 'ax_only', params: {} },
    { name: 'Strict background drag rejects before global input', action: 'drag', target: button, policy: 'ax_only', params: { path: [button, list] } },
  ]) {
    const before = await state();
    neverActivate(before, boot.originalForeground);
    const { name, ...args } = probe;
    const result = await request('act', { ...args, lookId: capture.lookId, pid: boot.pid });
    await delay(240);
    const after = await state();
    neverActivate(after, boot.originalForeground);
    const same = after.clicks === before.clicks && after.top === before.top;
    const rejected = !result.ok || result.result.outcome === 'didnt' || !!result.result.error;
    const landed = probe.action === 'scroll' ? after.top > before.top : after.clicks === before.clicks + 1;
    const focusReported = result.result?.rootDelta?.some(delta => delta.change === 'focused');
    put(name, probe.policy === 'ax_only' ? rejected && same : !rejected && landed && !focusReported, {
      before: { clicks: before.clicks, top: before.top }, after: { clicks: after.clicks, top: after.top, foreground: after.foreground }, result,
    });
  }
} catch (error) {
  put('Local suite completed', false, error.stack ?? String(error));
} finally {
  if (bridge) {
    bridge.stdin.end();
    if (bridge.exitCode === null) bridge.kill();
  }
  if (fixture.exitCode === null) {
    fs.writeFileSync(stopFile, 'close');
    await Promise.race([exited, delay(5000)]);
    if (fixture.exitCode === null) fixture.kill();
  }
  const final = await state();
  if (final) {
    put('Fixture returned to the original virtual desktop and closed without changing focus',
      final.complete && !final.failure && final.currentDesktop === final.originalDesktop &&
      final.foreground === final.originalForeground && fixture.exitCode !== null, final);
  }
  fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify(checks, null, 2));
}
if (checks.some(record => !record.pass)) process.exitCode = 1;
