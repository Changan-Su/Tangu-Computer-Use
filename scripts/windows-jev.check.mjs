// Opt-in Windows test of the registered Jev tool. Runs only a synthetic
// nonactivating fixture and hosts the vision endpoint on loopback.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';

assert.equal(process.platform, 'win32', 'This check requires a Windows user desktop.');
const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'cu-jev-win-'));
const statePath = path.join(temp, 'fixture.json');
const title = `Tangu Jev Fixture ${process.pid}`;
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const fixtureScript = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
  '$refs = @([System.Windows.Forms.Form].Assembly.Location, [System.Drawing.Bitmap].Assembly.Location)',
  `Add-Type -TypeDefinition (Get-Content -LiteralPath ${quote(path.join(root, 'scripts/vision-fixture/windows-jev.cs'))} -Raw) -ReferencedAssemblies $refs`,
  `[WindowsJevFixture]::Run(${quote(statePath)}, ${quote(title)})`,
].join('\r\n');
const windowsPowerShell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const fixture = spawn(windowsPowerShell, [
  '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(fixtureScript, 'utf16le').toString('base64'),
], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
const fixtureExit = once(fixture, 'close');
let stderr = '';
fixture.stderr.setEncoding('utf8');
fixture.stderr.on('data', text => { stderr += text; });

const blue = [29, 169, 239], green = [54, 198, 94];
const calls = [];
let boot;
let endpointError;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/systemone');
    assert.equal(req.headers.authorization, 'Bearer fixture-key');
    assert.equal(req.headers['typesafe-danger-zone-images'], 'true');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, 'jev-1.14.0');
    const answer = body.questions.done ? 'until' : 'locate';
    const asset = body.assets[body.state.screenshot ?? body.state.after];
    assert.equal(asset.format, 'png');
    const png = PNG.sync.read(Buffer.from(asset.data_base64, 'base64'));
    assert.equal(png.width, Math.max(280, boot.width));
    assert.equal(png.height, Math.max(280, boot.height));
    assert.deepEqual([...png.data.subarray(0, 4)], [255, 255, 255, 255], 'fixture PNG was padded');
    if (answer === 'locate') {
      calls.push('locate');
      assert(hasColor(png, blue));
      assert.equal(body.state.target, 'Jev fixture list');
      const x = Math.floor((png.width - boot.width) / 2) + boot.x;
      const y = Math.floor((png.height - boot.height) / 2) + boot.y;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: body.model, answers: {
        visible: { type: 'noul', noul: 0.99 },
        target: { type: 'box', confidence: 0.99, box: {
          left: (x - 7) / png.width, right: (x + 7) / png.width,
          top: (y - 7) / png.height, bottom: (y + 7) / png.height,
        } },
      } }));
      return;
    }
    assert.equal(body.state.item, 'the green scroll marker');
    const seen = hasColor(png, green);
    assert(seen || hasColor(png, blue), 'The oracle receives only the expected fixture pixels');
    calls.push(seen ? 'until-after' : 'until-before');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ model: body.model, answers: {
      done: { type: 'noul', noul: seen ? 0.99 : 0.01 },
      near: { type: 'noul', noul: 0.01 },
    } }));
  } catch (error) {
    endpointError = error;
    res.writeHead(400).end('fixture assertion failed');
  }
});
function hasColor(image, color) {
  let count = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    if (color.every((channel, i) => image.data[offset + i] === channel)) count++;
  }
  return count > 1000;
}
async function fixtureState() {
  for (let i = 0; i < 200; i++) {
    if (fixture.exitCode !== null) throw new Error(`Jev fixture exited: ${stderr}`);
    try { return JSON.parse(await readFile(statePath, 'utf8')); } catch {}
    await delay(50);
  }
  throw new Error(`Jev fixture did not start: ${stderr}`);
}

let plugin;
let context;
try {
  boot = await fixtureState();
  assert.equal(boot.foregroundPreserved, true);
  delete process.env.TANGU_JEV_EVIDENCE_DIR;
  process.env.PI_COMPUTER_USE_WINDOWS_HELPER_PATH = path.join(temp, 'windows-bridge.exe');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const stored = { jev_enabled: false, jev_api_key: 'fixture-key', jev_api_url: `http://127.0.0.1:${server.address().port}/v1` };
  let meta;
  plugin = (await import('../tangu-plugins/computer-use/dist/index.js')).default;
  context = { registerPlugin(info) { meta = info; }, registerCommand() {}, log() {},
    sdk: { pluginStore: { isPluginEnabledSync: () => true, getScopeSettings: () => stored } } };
  plugin.activate(context);
  const tools = new Map(meta.toolProvider.tools().map(tool => [tool.name, tool]));
  const jev = tools.get('jev_ui');
  const host = { capabilities: { hostExec: true } };
  assert.equal(jev.isEnabledFor(host), false);
  stored.jev_enabled = true;
  assert.equal(jev.isEnabledFor(host), true);
  assert.match(meta.promptSection({ execMode: 'host' }), /Jev experimental acceleration is enabled/);
  const tcx = { runId: title, sessionId: title, cwd: root, execMode: 'host',
    collectImage: image => image.url.startsWith('data:image/png;') };
  const discovered = await tools.get('find_roots').execute({ pid: fixture.pid }, tcx);
  const selected = discovered.split('\n').find(line => line.includes(title) && /@r\d+/.test(line));
  const rootRef = selected?.match(/@r\d+/)?.[0];
  assert(rootRef, 'The synthetic fixture root did not appear. ' + discovered.slice(0, 500));
  const args = { root: rootRef, mode: 'vision', steps: [
    { action: 'scroll', target: 'Jev fixture list', until: 'the green scroll marker', maxScrolls: 1 },
  ] };
  const run = async options => {
    const text = await jev.execute({ ...args, ...options }, tcx);
    if (endpointError) throw endpointError;
    return JSON.parse(text.split('\n')[0]);
  };
  const preview = await run({ preview: true });
  assert.equal(preview.status, 'preview', JSON.stringify(preview));
  assert.equal((await fixtureState()).scrolls, 0);
  const actual = await run({});
  const after = await fixtureState();
  assert.equal(actual.status, 'completed', JSON.stringify({ report: actual, fixture: after }));
  assert.equal(actual.confirmedSteps, 1);
  assert.equal(actual.steps[0].execution.outcome, 'worked');
  assert.equal(after.scrolls, 1);
  assert.equal(after.top, 1);
  assert.equal(after.foregroundPreserved, true);
  assert.equal(actual.foregroundTaken, false, JSON.stringify(actual));
  assert.deepEqual(calls, ['locate', 'locate', 'until-before', 'until-after']);
  stored.jev_enabled = false;
  assert.equal(jev.isEnabledFor(host), false);
  console.log('Windows Jev: registered tool preview, padded PNG targeting, one background scroll, fresh visual confirmation, foreground preserved.');
} finally {
  await plugin?.deactivate?.(context);
  await new Promise(resolve => server.close(resolve));
  fixture.kill();
  await fixtureExit.catch(() => {});
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
