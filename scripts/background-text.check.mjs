// Exercise window-bound keyboard delivery against a simulated chat and a separate foreground app.
// Run on macOS with an authorized helper. All input is addressed to the fixture PID and window.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { resolveMacosHelperAppPath } from '../src/vendor/platform/macos/helper-path.mjs';
import { runtimeProtocolVersion } from './helper-protocol.mjs';
import { buildFixture, fixtureExecutable, launchFixture, quitFixture, readState, waitForState } from './vision-fixtures.mjs';

if (process.platform !== 'darwin') {
  console.log('Background text check requires macOS.');
  process.exit(0);
}
const exec = promisify(execFile);
const dir = mkdtempSync('/tmp/cu-background-text-');
const socket = path.join(dir, 'helper.sock');
const coverPath = path.join(dir, 'cover.json');
const chatPath = path.join(dir, 'chat.json');
// Use an archived protocol-25 bundle explicitly when reproducing the former per-scalar delivery.
const baseline = process.argv.includes('--baseline-v25');
const protocolVersion = baseline ? 25 : runtimeProtocolVersion();
let serial = 0;
function ask(cmd, params = {}, signal) {
  return new Promise((resolve, reject) => {
    const client = connect(socket);
    const timer = setTimeout(() => client.destroy(new Error(cmd + ' timed out')), 15_000);
    const abort = () => client.destroy(new Error('test client cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    client.on('close', () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); });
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

async function startHelper() {
  await exec('open', ['-n', '-g', resolveMacosHelperAppPath(), '--args', 'serve', '--socket', socket]);
  let diagnostics;
  for (let i = 0; i < 75 && !diagnostics; i++) {
    diagnostics = await ask('diagnostics').catch(() => undefined);
    if (!diagnostics) await delay(200);
  }
  assert.equal(diagnostics?.protocolVersion, protocolVersion, 'isolated helper must implement this client protocol');
  assert.ok(diagnostics.accessibility && diagnostics.screenRecording, 'helper requires Accessibility and Screen Recording');
  return diagnostics.pid;
}

let chatter, cover, native;
try {
  const [chatterApp, coverApp] = await Promise.all(['chatter', 'composition'].map(name => buildFixture(name)));
  const session = await exec(fixtureExecutable(coverApp), ['--session-state']);
  assert.equal(session.stdout.trim(), 'unlocked', 'background integration checks require an unlocked graphical session');
  const initialDaemon = await startHelper();
  const frame = { x: 100, y: 90, w: 900, h: 640 };
  const nativeApp = await buildFixture('firstmouse');
  const nativePath = path.join(dir, 'native.json');
  native = await launchFixture(nativeApp, nativePath, { args: ['--keyboard-sibling', '--switch-field', '--selected-draft'] });
  await exec('open', ['-a', nativeApp]);
  const setup = await ask('focusWindow', {pid: native.pid, windowId: native.siblingId});
  assert.equal(setup.focused, true);
  const prefix = 'A🌸前', replaced = '替换🧪', suffix = '尾Z';
  writeFileSync(nativePath + '.focus', 'primary');
  await waitForState(nativePath, s => s.fieldValue === prefix + replaced + suffix && s.selection?.[1] === replaced.length);
  chatter = await launchFixture(chatterApp, chatPath, { frame, behind: true, page: 'chat:Sakura', args: ['--compose-letter-s'] });
  cover = await launchFixture(coverApp, coverPath, { frame, foreground: true });
  await waitForState(coverPath, s => s.active && s.editorFocused);
  writeFileSync(coverPath + '.command', 'begin');
  await waitForState(coverPath, s => s.phase === 'composing' && s.panelOnScreen && s.samples >= 3);
  function checkCover() {
    const state = readState(coverPath);
    assert.ok(state.active && state.editorFocused && state.panelOnScreen, 'simulated IME editor must stay frontmost: ' + JSON.stringify(state));
    assert.equal(state.focusLosses, 0);
    assert.equal(state.keyEvents, 0);
    assert.equal(state.violations, 0, 'marked range, selection and selected candidate must stay intact');
    assert.ok(state.pasteboardUnchanged, 'the general pasteboard generation changed during this run');
    return state;
  }
  const observeChat = () => ask('look', { pid: chatter.pid, windowId: chatter.windowNumber, maxDimension: 900, includeImage: true, readText: 'never' });
  const firstLook = await observeChat();
  const blocked = (lookId, extra = {}) => ask('act', { pid: chatter.pid, expectedWindowId: chatter.windowNumber, lookId,
    action: 'typeText', policy: 'background', target: {x: 200, y: 100}, params: {delivery: 'pid', text: 'wrong'}, verifyTextScreenshot: true, ...extra });
  await assert.rejects(blocked(firstLook.lookId, {pid: native.pid}), /stale_look/);
  await assert.rejects(blocked(firstLook.lookId, {expectedWindowId: native.siblingId}), /stale_look/);
  function chatAction(look, action, item, params, policy = 'background') {
    const state = readState(chatPath);
    const rect = state.layout.find(item)?.rect;
    assert.ok(rect && look.image, 'named fixture control must be visible in this capture');
    const target = { x: Math.round((rect.x + rect.w / 2) * look.image.width / state.window.w),
      y: Math.round((rect.y + rect.h / 2) * look.image.height / state.window.h) };
    return { pid: chatter.pid, expectedWindowId: chatter.windowNumber, lookId: look.lookId, policy, action, target,
      verifyTextScreenshot: action === 'typeText', params: { ...params, delivery: policy === 'background' ? 'pid' : 'hid' },
      cursorOverlay: false };
  }
  const run = async (action, item, params, version = protocolVersion, policy = 'background') => {
    checkCover();
    const request = chatAction(await observeChat(), action, item, params, policy);
    const result = await ask('act', { ...request, protocolVersion: version });
    assert.equal(result.performed.delivery, 'pid');
    return result.performed;
  };
  const search = item => item.kind === 'field' && item.label === '搜索';
  const draft = item => item.kind === 'field' && item.label === '输入';
  const otherContact = item => item.kind === 'contact' && item.label !== 'Sakura';
  await run('click', otherContact, { button: 'left', clickCount: 1 });
  await waitForState(chatPath, s => s.contact && s.contact !== 'Sakura');
  if (protocolVersion >= 27) {
    const refused = await blocked(firstLook.lookId);
    assert.equal(refused.error?.code, 'text_screenshot_changed');
    assert.equal(refused.performed?.inputDispatch, 'none');
  } else {
    await assert.rejects(blocked(firstLook.lookId), /text_screenshot_changed/);
  }
  assert.equal(readState(chatPath).input, '');
  console.log('PASS wrong PID/window and stale screenshot after switching chats refused');
  await run('click', search, { button: 'left', clickCount: 1 });
  await waitForState(chatPath, s => s.focus === 'search');
  // Same daemon, old request. Demonstrate the fixture really consumes a physical S.
  await run('typeText', search, { text: 'S' }, 24);
  await waitForState(chatPath, s => s.events.some(e => e.kind === 'composition'));
  assert.equal(readState(chatPath).search, '');
  await run('typeText', search, { text: 'Sakura' });
  await waitForState(chatPath, s => s.search === 'Sakura');
  console.log('PASS simulated input method consumed a protocol 24 physical S; literal background search received exact Latin text');
  await run('click', draft, { button: 'left', clickCount: 1 });
  await waitForState(chatPath, s => s.focus === 'input');
  const short = '你好🌸';
  const beforeChat = readState(chatPath).keys;
  const chatFocus = await ask('focusedElement', { pid: chatter.pid, windowId: chatter.windowNumber });
  let chatMethod;
  if (baseline) {
    chatMethod = await run('typeText', draft, { text: short });
  } else {
    const look = await observeChat();
    const batch = await ask('actBatch', { actions: [
      chatAction(look, 'typeText', draft, { text: short }),
      chatAction(look, 'keypress', draft, { keys: ['Return'] }),
    ] });
    assert.equal(batch.stoppedAt, 0, 'an opaque edit needs visual confirmation before Return');
    assert.equal(batch.steps.length, 1);
    assert.equal(batch.steps[0].outcome, 'unknown');
    chatMethod = batch.steps[0].performed;
    assert.deepEqual(readState(chatPath).sent, []);
    await assert.rejects(run('typeText', draft, { text: 'wrong focus' }, protocolVersion, 'foreground'), /foreground_unavailable/);
    checkCover();
  }
  const shortChat = await waitForState(chatPath, s => s.input === short);
  const shortEvents = shortChat.keys - beforeChat;
  assert.equal(shortEvents, baseline ? [...short].length : 1);
  if (!baseline) assert.equal(chatMethod.textMethod, 'window-unicode');

  // Include more than one event's UTF-16 capacity, a ZWJ emoji and a long combining sequence.
  const mixed = 'Test 中文🌸 e\u0301_42!? 👩‍💻' + '长🌈'.repeat(35) + 'a' + '\u0301'.repeat(35);
  await run('typeText', draft, { text: mixed });
  const longChat = await waitForState(chatPath, s => s.input === short + mixed);
  const longEvents = longChat.keys - shortChat.keys;
  if (!baseline) {
    assert.ok(longEvents > 0 && longEvents < [...mixed].length / 2, 'batched literal Unicode events');
    assert.ok(longChat.maxKeyPayloadUTF16 > 1 && longChat.maxKeyPayloadUTF16 <= 32, 'bounded event size, including oversized graphemes');
  }
  await assert.rejects(run('typeText', draft, { text: 'prefix\nsuffix' }), /unsafe_text_control/);
  assert.equal(readState(chatPath).input, short + mixed);

  async function typeNative(windowId, text, signal, version = protocolVersion, pointKey = 'fieldTarget') {
    checkCover();
    const look = await ask('look', { pid: native.pid, windowId, includeImage: true, readText: 'never' });
    const point = readState(nativePath)[pointKey];
    const target = { x: Math.round(point.x * look.image.width), y: Math.round(point.y * look.image.height) };
    return ask('act', { pid: native.pid, lookId: look.lookId, policy: 'background', action: 'typeText', expectedWindowId: windowId,
      target, params: { text, delivery: 'pid' }, cursorOverlay: false, protocolVersion: version,
      verifyTextScreenshot: version === protocolVersion }, signal);
  }
  await assert.rejects(typeNative(native.windowNumber, 'sibling'), /keyboard_window_changed/);
  const countEvents = (state, kind) => state.events.filter(event => event.kind.startsWith(kind + '-')).length;
  if (!baseline) {
    const nativeLook = () => ask('look', { pid: native.pid, windowId: native.siblingId, includeImage: true, readText: 'never' });
    function fieldRef(node, id) {
      if (node.identifier === id) return node.ref;
      for (const child of node.children ?? []) {
        const found = fieldRef(child, id);
        if (found) return found;
      }
    }
    function typeRef(look, id, text, verifyTextScreenshot = true) {
      checkCover();
      const ref = fieldRef(look.outline, id);
      assert.ok(ref, 'missing native fixture ref ' + id);
      return ask('act', { pid: native.pid, lookId: look.lookId, expectedWindowId: native.siblingId,
        policy: 'background', action: 'typeText', target: { ref }, params: { text, delivery: 'pid' },
        cursorOverlay: false, verifyTextScreenshot });
    }
    const beforeRefs = readState(nativePath);
    const first = await nativeLook();
    await assert.rejects(typeRef(first, 'fixture-multiline', 'wrong'), /keyboard_field_changed/);
    writeFileSync(nativePath + '.focus', 'move-caret');
    await waitForState(nativePath, s => s.selection?.[0] === 0 && s.selection[1] === 0);
    // Match the captured selection even when the caller is using a semantic ref without a pixel check.
    await assert.rejects(typeRef(first, 'fixture-primary', 'stale selection', false), /keyboard_selection_changed/);
    assert.equal(readState(nativePath).fieldValue, beforeRefs.fieldValue);
    writeFileSync(nativePath + '.focus', 'multiline');
    await waitForState(nativePath, s => s.multiFocused);
    await assert.rejects(typeRef(first, 'fixture-primary', 'stale'), /keyboard_field_changed/);
    for (const text of ['第一行🌸', '\n第二行\t末']) {
      const reply = await typeRef(await nativeLook(), 'fixture-multiline', text);
      assert.equal(reply.performed.textMethod, 'ax-selected-text');
    }
    const coordinateReply = await typeNative(native.siblingId, '\n坐标段落', undefined, protocolVersion, 'multiTarget');
    assert.equal(coordinateReply.performed.textMethod, 'ax-selected-text');
    const afterRefs = await waitForState(nativePath, s => s.multiValue === '第一行🌸\n第二行\t末\n坐标段落');
    assert.equal(afterRefs.fieldValue, beforeRefs.fieldValue);
    assert.equal(countEvents(afterRefs, 'keyDown'), countEvents(beforeRefs, 'keyDown'));
    assert.equal(countEvents(afterRefs, 'keyUp'), countEvents(beforeRefs, 'keyUp'));
    writeFileSync(nativePath + '.focus', 'primary');
    await waitForState(nativePath, s => !s.multiFocused && s.selection?.[1] === replaced.length);
    console.log('PASS focused native refs accepted single-line and multiline content, refused conflicting refs, changed focus and changed selection');
  }
  const beforeNative = readState(nativePath);
  assert.deepEqual(beforeNative.selection, [prefix.length, replaced.length]);
  const nativeResult = await typeNative(native.siblingId, mixed);
  const expected = prefix + mixed + suffix;
  const afterNative = await waitForState(nativePath, s => s.fieldValue === expected);
  assert.deepEqual(afterNative.selection, [prefix.length + mixed.length, 0]);
  assert.equal(afterNative.secondValue, '');
  const nativeEvents = countEvents(afterNative, 'keyDown') - countEvents(beforeNative, 'keyDown');
  const nativeKeyUps = countEvents(afterNative, 'keyUp') - countEvents(beforeNative, 'keyUp');
  if (baseline) {
    assert.equal(nativeResult.performed.delivery, 'pid');
    assert.ok(nativeEvents > 1, 'old helper passed each scalar through the keyboard queue');
  } else {
    assert.equal(nativeResult.performed.delivery, 'ax');
    assert.equal(nativeResult.performed.textMethod, 'ax-selected-text');
    assert.equal(nativeResult.performed.verification, 'selected-text');
    assert.equal(nativeResult.outcome, 'worked');
    assert.equal(nativeEvents, 0, 'direct insertion must bypass the destination keyboard queue');
    assert.equal(nativeKeyUps, 0);
  }
  const foreground = checkCover();
  const report = { protocolVersion, inputSource: foreground.source, simulatedCandidate: true,
    shortChatKeys: shortEvents, longChatKeys: longEvents, maxChatPayloadUtf16: longChat.maxKeyPayloadUTF16, nativeKeys: nativeEvents, nativeKeyUps,
    nativeDelivery: nativeResult.performed, selectedBefore: beforeNative.selection, selectedAfter: afterNative.selection,
    expectedTextMatched: true, chatFocusedRole: chatFocus.role ?? null, chatFocusReason: chatFocus.reason ?? null,
    batchStoppedBeforeReturn: !baseline, nativeOutcome: nativeResult.outcome, namedRefChecks: !baseline, pasteboardUnchanged: foreground.pasteboardUnchanged };
  console.log('PASS exact background chat and AppKit text, preserved UTF-16 prefix, suffix and caret');

  // The previous wire version remains interruptible and guards each individual keyboard event.
  const tail = 'x'.repeat(200);
  const controller = new AbortController();
  const cancelled = assert.rejects(typeNative(native.siblingId, tail, controller.signal, 25), /test client cancelled/);
  await waitForState(nativePath, s => s.fieldValue.length > expected.length);
  controller.abort();
  await cancelled;
  await delay(150);
  const partialValue = readState(nativePath).fieldValue;
  await delay(250);
  assert.equal(readState(nativePath).fieldValue, partialValue);
  assert.ok(partialValue.length < expected.length + tail.length);
  console.log('PASS closing the command socket stopped the native typing loop');

  await assert.rejects(typeNative(native.siblingId, '§' + tail, undefined, 25), /partial_text_input/);
  assert.equal(readState(nativePath).fieldValue, partialValue.slice(0, -suffix.length) + '§' + suffix);
  assert.equal(readState(nativePath).secondValue, '');
  console.log('PASS same-window field switch stopped input before the sibling field received text');

  const interrupted = assert.rejects(typeNative(native.siblingId, tail, undefined, 25), /partial_text_input/);
  await waitForState(nativePath, s => s.secondValue.length > 0);
  await quitFixture(native);
  await interrupted;
  native = undefined;
  const partial = readState(nativePath).secondValue;
  assert.ok(partial.length > 0 && partial.length < tail.length && tail.startsWith(partial));
  console.log('PASS closing a target mid-draft reported partial delivery without replay');
  await ask('shutdown');
  let stopped = false;
  for (let i = 0; i < 50; i++) {
    try { process.kill(initialDaemon, 0); } catch { stopped = true; break; }
    await delay(100);
  }
  assert.ok(stopped, 'isolated daemon stopped before relaunch');
  assert.notEqual(await startHelper(), initialDaemon);
  const newLook = await observeChat();
  assert.notEqual(firstLook.lookId, newLook.lookId);
  await assert.rejects(blocked(firstLook.lookId), /stale_look/);
  console.log('PASS restarted helper rejected previous daemon’s first observation');
  if (!baseline) {
    // Close the opaque receiver after the first v26 chunk and check exactly how much was delivered.
    const append = '続🌸'.repeat(2048);
    const original = readState(chatPath).input;
    const interrupted = assert.rejects(run('typeText', draft, { text: append }), /partial_text_input/);
    await waitForState(chatPath, s => s.input.length > original.length, { intervalMs: 10 });
    await quitFixture(chatter);
    chatter = undefined;
    await interrupted;
    const partial = readState(chatPath).input;
    assert.ok(partial.length > original.length && partial.length < original.length + append.length);
    assert.ok((original + append).startsWith(partial));
    report.partialChatUtf16 = partial.length - original.length;
    console.log('PASS closing the v26 opaque target stopped the remaining chunks and reported partial text');
  }
  checkCover();
  writeFileSync(coverPath + '.command', 'commit');
  const committed = await waitForState(coverPath, s => s.phase === 'done' && s.committed);
  assert.ok(committed.active && committed.editorFocused && committed.pasteboardUnchanged);
  assert.equal(committed.violations, 0);
  assert.equal(committed.focusLosses, 0);
  assert.equal(committed.keyEvents, 0);
  assert.equal(committed.currentSource, foreground.source);
  console.log('PASS foreground simulated candidate remained selected and committed to its original editor');
  assert.deepEqual(readState(chatPath).sent, []);
  Object.assign(report, { inputSourceAfter: committed.currentSource, simulatedCommit: committed.committed, frontKeyEvents: committed.keyEvents,
    focusLosses: committed.focusLosses, compositionSamples: committed.samples, compositionViolations: committed.violations,
    syntheticMessagesSent: readState(chatPath).sent.length });
  console.log(JSON.stringify(report));
  const reportArg = process.argv.indexOf('--report');
  if (reportArg > 0) writeFileSync(process.argv[reportArg + 1], JSON.stringify(report, null, 2) + '\n');
  console.log('PASS mixed Chinese, Latin and emoji draft; cover kept focus and received zero key events');
} finally {
  if (native) await quitFixture(native);
  if (chatter) await quitFixture(chatter);
  if (cover) await quitFixture(cover);
  await ask('shutdown').catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
