// The dedicated runner owns foreground input. Chrome is isolated from existing profiles.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.CU_PARITY_DEDICATED_DESKTOP !== 'true') {
  throw new Error('This Chrome test requires a dedicated GitHub Actions Windows desktop');
}
const helper = process.argv[2];
const output = path.resolve('outputs/windows-chrome-address');
fs.mkdirSync(output, { recursive: true });
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-windows-chrome-address-'));
const counts = new Map();
const steps = [];
const server = http.createServer((request, response) => {
  const route = new URL(request.url, 'http://127.0.0.1').pathname;
  counts.set(route, (counts.get(route) ?? 0) + 1);
  if (route === '/empty') {
    response.writeHead(204).end();
    return;
  }
  const send = () => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end('<title>Tangu Address Fixture</title><main>Controlled local address fixture</main>');
  };
  if (route === '/slow') setTimeout(send, 500);
  else send();
});
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
let chrome;
let meta;
let runtimePlugin;
const writeResult = () => fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ steps, requests: Object.fromEntries(counts) }, null, 2));
try {
  assert.ok(helper && fs.existsSync(helper), 'Pass the candidate helper executable');
  assert.equal(hash(path.resolve('prebuilt/windows/windows-bridge.exe')), hash(helper), 'The normal plugin installer must copy the candidate helper');
  const chromePath = [
    process.env.CU_WINDOWS_CHROME,
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
  ].find(candidate => candidate && fs.existsSync(candidate));
  assert.ok(chromePath, 'Chrome must be installed on the dedicated runner');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const helperCache = path.join(directory, 'helper/windows-bridge.exe');
  process.env.PI_COMPUTER_USE_WINDOWS_HELPER_PATH = helperCache;
  chrome = spawn(chromePath, [
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking',
    '--disable-component-update', '--disable-search-engine-choice-screen', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--force-renderer-accessibility', '--window-size=920,660', '--window-position=36,48',
    `--user-data-dir=${path.join(directory, 'profile')}`, `${origin}/start`,
  ], { stdio: 'ignore' });
  await once(chrome, 'spawn');
  const { default: plugin } = await import('../tangu-plugins/computer-use/dist/index.js');
  runtimePlugin = plugin;
  plugin.activate({
    registerPlugin(value) { meta = value; }, registerCommand() {}, log() {},
    sdk: { pluginStore: { isPluginEnabledSync: () => true, getScopeSettings: () => ({}) } },
  });
  const tools = new Map(meta.toolProvider.tools().map(tool => [tool.name, tool]));
  const context = { runId: `address-${chrome.pid}`, sessionId: `address-${chrome.pid}`, cwd: directory, execMode: 'host', collectImage() { return true; } };
  const call = (name, args) => tools.get(name).execute(args, context);
  let root;
  for (let i = 0; i < 35 && !root; i++) {
    assert.equal(chrome.exitCode, null, 'Disposable Chrome exited before publishing a window');
    const list = await call('find_roots', { pid: chrome.pid, kind: 'window' });
    root = list.split('\n').find(line => line.includes(`pid ${chrome.pid} `) && line.includes('Tangu Address Fixture'))?.match(/@r\d+/)?.[0];
    if (!root) await delay(250);
  }
  assert.ok(root, 'No known window for the isolated Chrome process');
  assert.equal(hash(helperCache), hash(helper));
  const raised = await call('ensure_app', { app: 'chrome', foregroundRoot: root, mode: 'roots', launch: false });
  assert.match(raised, /\[foreground\].*Brought/, raised);
  const observe = () => call('observe_ui', { root, mode: 'pixels' });
  let frame = await observe();
  const send = async (label, action) => {
    const stateId = /State ([\da-f-]{36})/i.exec(frame)?.[1];
    assert.ok(stateId, 'No actionable state for the isolated Chrome root');
    frame = await call('act_ui', { stateId, actions: [action] });
    const verification = /"verification":"([^"]+)"/.exec(frame)?.[1];
    const delivery = /"delivery":"([^"]+)"/.exec(frame)?.[1];
    const addressCheck = /"addressCheck":"([^"]+)"/.exec(frame)?.[1];
    steps.push({ label, verification, delivery, addressCheck });
    writeResult();
    return { verification, delivery };
  };
  const focus = () => send('focus', { action: 'keypress', keys: ['Mod+L'] });
  const type = url => send('type', { action: 'typeText', text: url });
  const submit = () => send('submit or read status', { action: 'keypress', keys: ['Return'] });
  const writeAddress = async route => {
    assert.equal((await focus()).verification, 'address_focus');
    assert.equal((await type(origin + route)).verification, 'address_value');
  };
  for (const route of ['/done', '/slow', '/empty']) {
    await writeAddress(route);
    let receipt = await submit();
    if (route !== '/empty') {
      for (let i = 0; i < 8 && receipt.verification === 'address_pending'; i++) {
        await delay(200);
        frame = await observe();
        receipt = await submit();
        assert.equal(receipt.delivery, 'none', 'A follow-up Return must be read-only');
      }
      assert.equal(receipt.verification, 'document_url');
    } else {
      assert.equal(receipt.verification, 'address_pending');
      await delay(300);
    }
    frame = await observe();
    const checkedAgain = await submit();
    assert.equal(checkedAgain.delivery, 'none');
    assert.equal(counts.get(route), 1, 'The fixture must receive exactly one navigation request');
  }

  await writeAddress('/unsent');
  await send('switch isolated Chrome tab', { action: 'keypress', keys: ['Ctrl+T'] });
  frame = await observe();
  await assert.rejects(submit, /original Chrome tab|Chrome did not expose|Chrome address field/i);
  assert.equal(counts.get('/unsent') ?? 0, 0);
  console.log('PASS Windows Chrome address receipts, slow navigation, 204 once-only, and changed-tab refusal');
} catch (error) {
  steps.push({ error: error instanceof Error ? error.message : String(error) });
  throw error;
} finally {
  writeResult();
  try { await runtimePlugin?.deactivate(); } catch {}
  if (chrome?.pid && chrome.exitCode === null) {
    try { execFileSync('taskkill.exe', ['/PID', String(chrome.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
  }
  server.closeAllConnections();
  server.close();
  for (let tryCount = 0; tryCount < 10; tryCount++) {
    try { fs.rmSync(directory, { recursive: true, force: true }); break; } catch { await delay(100); }
  }
}
