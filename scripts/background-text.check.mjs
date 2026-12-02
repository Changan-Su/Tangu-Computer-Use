// Exercise window-bound keyboard delivery against a simulated chat and a separate foreground app.
// Run on macOS with an authorized helper. All input is addressed to the fixture PID and window.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { resolveMacosHelperAppPath } from '../src/vendor/platform/macos/helper-path.mjs';
import { runtimeProtocolVersion } from './helper-protocol.mjs';
import { buildFixture, launchFixture, quitFixture, readState, waitForState } from './vision-fixtures.mjs';

if (process.platform !== 'darwin') {
  console.log('Background text check requires macOS.');
  process.exit(0);
}
const exec = promisify(execFile);
const dir = mkdtempSync('/tmp/cu-background-text-');
const socket = path.join(dir, 'helper.sock');
const coverPath = path.join(dir, 'cover.json');
const chatPath = path.join(dir, 'chat.json');
const protocolVersion = runtimeProtocolVersion();
let serial = 0;
function ask(cmd, params = {}) {
  return new Promise((resolve, reject) => {
    const client = connect(socket);
    const timer = setTimeout(() => client.destroy(new Error(cmd + ' timed out')), 15_000);
    client.on('close', () => clearTimeout(timer));
    client.on('error', reject);
    client.on('connect', () => client.write(JSON.stringify({ id: String(++serial), cmd, protocolVersion, ...params }) + '\n'));
    let buffer = '';
    client.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      client.end();
      const reply = JSON.parse(buffer.split('\n')[0]);
      if (reply.ok) resolve(reply.result);
      else reject(new Error(cmd + ': ' + JSON.stringify(reply.error)));
    });
  });
}

let chatter, cover, native;
try {
  const [chatterApp, coverApp] = await Promise.all(['chatter', 'cover'].map(name => buildFixture(name)));
  await exec('open', ['-n', '-g', resolveMacosHelperAppPath(), '--args', 'serve', '--socket', socket]);
  let diagnostics;
  for (let i = 0; i < 75 && !diagnostics; i++) {
    diagnostics = await ask('diagnostics').catch(() => undefined);
    if (!diagnostics) await delay(200);
  }
  assert.equal(diagnostics?.protocolVersion, protocolVersion, 'isolated helper must implement this client protocol');
  assert.ok(diagnostics.accessibility && diagnostics.screenRecording, 'helper requires Accessibility and Screen Recording');
  const frame = { x: 100, y: 90, w: 900, h: 640 };
  const nativeApp = await buildFixture('firstmouse');
  const nativePath = path.join(dir, 'native.json');
  native = await launchFixture(nativeApp, nativePath, { args: ['--keyboard-sibling'] });
  await exec('open', ['-a', nativeApp]);
  const setup = await ask('focusWindow', {pid: native.pid, windowId: native.siblingId});
  assert.equal(setup.focused, true);
  chatter = await launchFixture(chatterApp, chatPath, { frame, behind: true, page: 'chat:Sakura', args: ['--compose-letter-s'] });
  cover = await launchFixture(coverApp, coverPath, { frame, args: ['--trace'] });
  await exec('open', ['-a', coverApp]);
  await waitForState(coverPath, s => s.active);
  const baseline = readState(coverPath).events.length;
  const run = async (action, item, params, version = protocolVersion) => {
    assert.equal(readState(coverPath).active, true, 'fixture cover must remain frontmost');
    const look = await ask('look', { pid: chatter.pid, windowId: chatter.windowNumber, maxDimension: 900, includeImage: true, readText: 'never' });
    const state = readState(chatPath);
    const rect = state.layout.find(item)?.rect;
    assert.ok(rect && look.image, 'named fixture control must be visible in this capture');
    const target = { x: Math.round((rect.x + rect.w / 2) * look.image.width / state.window.w),
      y: Math.round((rect.y + rect.h / 2) * look.image.height / state.window.h) };
    const result = await ask('act', { pid: chatter.pid, lookId: look.lookId, policy: 'background', action, target,
      params: { ...params, delivery: 'pid' }, cursorOverlay: false, protocolVersion: version });
    assert.equal(result.performed.delivery, 'pid');
  };
  const search = item => item.kind === 'field' && item.label === '搜索';
  const draft = item => item.kind === 'field' && item.label === '输入';
  await run('click', search, { button: 'left', clickCount: 1 });
  await waitForState(chatPath, s => s.focus === 'search');
  // Same daemon, old request. Demonstrate the fixture really consumes a physical S.
  await run('typeText', search, { text: 'S' }, 24);
  await waitForState(chatPath, s => s.events.some(e => e.kind === 'composition'));
  assert.equal(readState(chatPath).search, '');
  await run('typeText', search, { text: 'Sakura' });
  await waitForState(chatPath, s => s.search === 'Sakura');
  console.log('PASS simulated input method consumed a protocol 24 physical S; protocol 25 background search received exact Latin text');
  await run('click', draft, { button: 'left', clickCount: 1 });
  await waitForState(chatPath, s => s.focus === 'input');
  const mixed = 'Test 中文🌸 e\u0301_42!? ' + '长🌈'.repeat(18);
  await run('typeText', draft, { text: mixed });
  await waitForState(chatPath, s => s.input === mixed);
  await assert.rejects(run('typeText', draft, { text: 'prefix\nsuffix' }), /unsafe_text_control/);
  assert.equal(readState(chatPath).input, mixed);
  async function typeNative(windowId, text) {
    assert.equal(readState(coverPath).active, true, 'fixture cover must remain frontmost');
    const look = await ask('look', { pid: native.pid, windowId, includeImage: true, readText: 'never' });
    return ask('act', { pid: native.pid, lookId: look.lookId, policy: 'background', action: 'typeText',
      target: { x: 30, y: 60 }, params: { text, delivery: 'pid' }, cursorOverlay: false });
  }
  await assert.rejects(typeNative(native.windowNumber, 'sibling'), /keyboard_window_changed/);
  const nativeResult = await typeNative(native.siblingId, mixed);
  assert.equal(nativeResult.performed.delivery, 'pid');
  await waitForState(nativePath, s => s.fieldValue === mixed);
  console.log('PASS exact mixed text in background AppKit field; rejected wrong sibling and multiline chat draft');

  const tail = 'x'.repeat(200);
  const interrupted = assert.rejects(typeNative(native.siblingId, tail), /partial_text_input/);
  await waitForState(nativePath, s => s.fieldValue.length > mixed.length);
  await quitFixture(native);
  await interrupted;
  native = undefined;
  const partial = readState(nativePath).fieldValue;
  assert.ok(partial.length > mixed.length && partial.length < mixed.length + tail.length);
  assert.ok((mixed + tail).startsWith(partial));
  console.log('PASS closing a target mid-draft reported partial delivery without replay');
  const observed = readState(coverPath);
  assert.equal(observed.active, true);
  assert.deepEqual(observed.events.slice(baseline).filter(e =>
    e.kind === 'resignActive' || /^seen:(10|11)$/.test(e.kind) ||
    (e.kind === 'appActivated' && e.detail === String(chatter.pid))), []);
  assert.deepEqual(readState(chatPath).sent, []);
  console.log('PASS mixed Chinese, Latin and emoji draft; cover kept focus and received zero key events');
} finally {
  if (native) await quitFixture(native);
  if (chatter) await quitFixture(chatter);
  if (cover) await quitFixture(cover);
  await ask('shutdown').catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
