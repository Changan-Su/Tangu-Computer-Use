// Windows-only integration through the registered tools. The sole app opened
// is a temporary nonactivating fixture owned by this run.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PNG } from 'pngjs';

assert.equal(process.platform, 'win32', 'The check requires an interactive Windows desktop.');
const root = fileURLToPath(new URL('..', import.meta.url));
const work = await mkdtemp(path.join(tmpdir(), 'cu-launch-input-'));
const title = `TanguFixture-${randomUUID()}`;
const basename = `${title}.exe`;
const executable = path.join(work, basename);
const statePath = path.join(work, `${title}.json`);
const win = process.env.SystemRoot ?? 'C:\\Windows';
const powershell = path.join(win, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const compiler = path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const exec = promisify(execFile);
const registryScript = String.raw`
$ErrorActionPreference = 'Stop'
$root = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\App Paths', $true)
if (-not $root) { throw 'HKCU App Paths does not exist' }
$name = $env:TANGU_LAUNCH_FIXTURE_NAME
$path = $env:TANGU_LAUNCH_FIXTURE_EXE
$current = $root.OpenSubKey($name)
try {
  if ($env:TANGU_LAUNCH_FIXTURE_REGISTER -eq 'yes') {
    if ($current) { throw 'Unexpected fixture key collision' }
    $created = $root.CreateSubKey($name)
    try { $created.SetValue('', $path, [Microsoft.Win32.RegistryValueKind]::String) }
    finally { $created.Dispose() }
  } elseif ($current -and $current.GetValue('') -ceq $path) {
    $current.Dispose(); $current = $null
    $root.DeleteSubKey($name)
  }
} finally {
  if ($current) { $current.Dispose() }
  $root.Dispose()
}
`;
const runPS = (source, additionalEnv = {}) => exec(powershell, [
  '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64'),
], {
  env: { ...process.env, TANGU_LAUNCH_FIXTURE_NAME: basename, TANGU_LAUNCH_FIXTURE_EXE: executable, ...additionalEnv },
  windowsHide: true, timeout: 15000,
});
const readFixture = async () => JSON.parse(await readFile(statePath, 'utf8'));
const value = info => Buffer.from(info.value64, 'base64').toString('utf8');
async function waitForFixture(predicate) {
  for (let i = 0; i < 70; i++) {
    try {
      const info = await readFixture();
      if (predicate(info)) return info;
    } catch {}
    await delay(100);
  }
  assert.fail('The synthetic fixture did not reach the expected state');
}

let plugin;
let registered = false;
try {
  await exec(compiler, [
    '/nologo', '/target:winexe', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
    `/out:${executable}`, path.join(root, 'scripts/vision-fixture/windows-launch-input.cs'),
  ], { windowsHide: true, timeout: 15000 });
  await runPS(registryScript, { TANGU_LAUNCH_FIXTURE_REGISTER: 'yes' });
  registered = true;
  process.env.PI_COMPUTER_USE_WINDOWS_HELPER_PATH = path.join(work, 'windows-bridge.exe');
  plugin = (await import('../tangu-plugins/computer-use/dist/index.js')).default;
  let meta;
  plugin.activate({ registerPlugin(spec) { meta = spec; }, registerCommand() {}, log() {},
    sdk: { pluginStore: { isPluginEnabledSync: () => true, getScopeSettings: () => ({}) } } });
  const tools = new Map(meta.toolProvider.tools().map(tool => [tool.name, tool]));
  const images = [];
  const ctx = { runId: title, sessionId: title, cwd: root, execMode: 'host',
    collectImage(image) { images.push(image.url); return true; } };
  const call = (name, args) => tools.get(name).execute(args, ctx);

  const appId = `app-path:${executable}`;
  const refused = await call('ensure_app', { bundleId: appId, mode: 'pixels', launch: false });
  assert.match(refused, /not running.*No launch was requested/i);
  await assert.rejects(readFixture(), { code: 'ENOENT' });

  const launched = await call('ensure_app', { bundleId: appId, mode: 'pixels' });
  assert.match(launched, /Launched .* with foreground access permitted/);
  const rootRef = launched.match(/Screenshot only for (@r\d+)\./)?.[1];
  assert(rootRef && images.length === 1, 'The cold launch must return an exact root and first screenshot');
  const png = PNG.sync.read(Buffer.from(images[0].split(',')[1], 'base64'));
  assert.ok(png.width > 0 && png.height > 0);
  let marker = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    if (png.data[i] === 36 && png.data[i + 1] === 117 && png.data[i + 2] === 193 && png.data[i + 3] === 255) marker++;
  }
  assert.ok(marker > png.width * png.height * 0.3, 'The first screenshot is the synthetic window');
  const first = await waitForFixture(info => info.hwnd > 0);
  assert.equal(first.foregroundPreserved, true);
  for (const filter of ['app', 'text']) {
    const byDisplayName = await call('find_roots', { [filter]: 'Cu Localized Launcher Fixture', pid: first.pid });
    assert.ok(byDisplayName.includes(rootRef), 'The executable display name should find the original window');
  }
  const rediscovered = await call('ensure_app', { app: executable, mode: 'roots', launch: false });
  assert.match(rediscovered, /Observed the running app .* without requesting activation/);
  assert.match(rediscovered, new RegExp(`\\bpid ${first.pid}\\b`));
  console.log(JSON.stringify({ check: 'cold-launch', root: rootRef, pid: first.pid, width: png.width, height: png.height,
    exactPidOnSecondLookup: true, foregroundPreserved: true, launchFalseKeptFixtureStopped: true }));

  const seen = await call('observe_ui', { root: rootRef, mode: 'visual' });
  const ref = seen.split('\n').find(line => line.includes('Launch fixture editor'))?.match(/@e\d+/)?.[0];
  const stateId = seen.match(/\bstate(?:Id)?\s*[:=]?\s*([\da-f-]{36})\b/i)?.[1];
  assert.ok(ref && stateId, 'The fixture editor must be visible in the exact observation. ' + seen.slice(0, 800));
  const before = await readFixture();
  const synthetic = '%%%%% 后台输入 你好 — Καλημέρα 🧪';
  const receipt = await call('act_ui', { stateId, actions: [{ action: 'setText', ref, text: synthetic }] });
  const after = await waitForFixture(info => value(info) === synthetic);
  assert.match(receipt, /"delivery":"ax","policy":"background"/);
  assert.equal(after.pid, before.pid);
  assert.equal(after.hwnd, before.hwnd);
  assert.equal(after.edits, before.edits + 1);
  assert.equal(after.hkl, before.hkl);
  assert.equal(after.isIme, before.isIme);
  assert.equal(after.imeDescription64, before.imeDescription64);
  assert.equal(after.imeOpen, before.imeOpen);
  assert.equal(after.clipboardSequence, before.clipboardSequence);
  assert.equal(after.foregroundPreserved, true);
  console.log(JSON.stringify({ check: 'background-unicode', exactUnicode: true, oneEdit: true,
    hkl: { before: before.hkl, after: after.hkl }, isIme: after.isIme,
    imeDescription: Buffer.from(after.imeDescription64, 'base64').toString('utf8') || null,
    imeOpen: { before: before.imeOpen, after: after.imeOpen },
    clipboardSequence: { before: before.clipboardSequence, after: after.clipboardSequence },
    clipboardSequenceUnchanged: true, foregroundPreserved: true }));
} finally {
  await plugin?.deactivate?.();
  await runPS(String.raw`
$name = [System.IO.Path]::GetFileNameWithoutExtension($env:TANGU_LAUNCH_FIXTURE_NAME)
Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -ceq $env:TANGU_LAUNCH_FIXTURE_EXE
} | Stop-Process -ErrorAction SilentlyContinue
`);
  if (registered) await runPS(registryScript);
  await rm(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
