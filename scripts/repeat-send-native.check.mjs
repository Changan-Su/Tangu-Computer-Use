#!/usr/bin/env node
/**
 * Several messages through the same Send button, against the real helper and the Chatter stand-in, without a model:
 * click, type without coordinates, click Send, type, click Send.
 *
 *   contact, field   three messages after a click on the contact only, or in the text field. All three go out. Then Send
 *                    is clicked again without new text, also 30 pixels away, and Return is pressed there. All refused.
 *   lost-text        the second text is reported as sent but never reaches the window. Send stays closed.
 *   lost-twice       the same, then the text field is clicked and the text is lost once more.
 *   same-text        the first text is typed again after it went out. Send stays closed.
 *   addressed        three messages typed at the text field's coordinates, one of them a single character. All go out.
 *   addressed-lost   the second text is typed at the text field's coordinates and lost. Send and Return stay closed.
 *   send-first       Send is clicked while the field is empty, then one message is typed and sent. Send stays closed.
 *   send-first-three the same with three messages. All three go out, then Send stays closed.
 *   search           a contact is searched and opened from the results, then one message is typed without coordinates and
 *                    sent with Return in the text field. It goes out once, then Return stays closed.
 *   search-lost      the same, but the message never reaches the window. Return stays closed.
 *   lost-receipt     the first click on Send lands, but its reply is lost. Send stays closed.
 *
 * The verdict is what the stand-in recorded: a refused step must leave no event there, because a click on an empty
 * composer sends nothing and the messages alone would not show it.
 *
 * Usage: node scripts/repeat-send-native.check.mjs [--rounds 2] [--cases contact,field,lost-text,lost-twice,same-text,lost-receipt,addressed,addressed-lost,send-first,send-first-three,search,search-lost] [--plugin <other checkout>] [--out dir]
 * PI_COMPUTER_USE_HELPER_APP_PATH selects the helper. Needs Accessibility, Screen Recording and an unlocked screen.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { macScreenLocked } from '../src/macosApp.ts';
import { buildFixture, launchFixture, quitFixture, readState } from './vision-fixtures.mjs';

const exec = promisify(execFile), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const opt = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const root = path.resolve(opt('plugin', path.resolve(import.meta.dirname, '..')));
const rounds = Number(opt('rounds', 2)), out = opt('out'), helper = process.env.PI_COMPUTER_USE_HELPER_APP_PATH;
if (!helper) { console.error('Set PI_COMPUTER_USE_HELPER_APP_PATH to a helper app that has its permissions.'); process.exit(2); }
if (await macScreenLocked()) { console.log('SKIP the screen is locked'); process.exit(3); }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-repeat-send-')), statePath = path.join(temp, 'state.json');
const socket = process.env.PI_CU_SOCKET_PATH = path.join(os.homedir(), 'Library/Caches', `forsion-repeat-send-${process.pid}.sock`);
const bundle = path.join(temp, 'plugin.mjs');
await build({ stdin: { resolveDir: root, loader: 'ts', contents: `export { buildToolProvider } from './src/tools.ts'; export { macosHelper } from './src/vendor/platform/macos/helper.ts';` },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: bundle, logLevel: 'silent',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@earendil-works/pi-coding-agent': path.join(root, 'src/pi-compat.ts') } });
const { buildToolProvider, macosHelper } = await import(pathToFileURL(bundle).href);

const tools = buildToolProvider({ getScopeSettings: () => ({ browser_use: false }), isPluginEnabledSync: () => true }).tools();
const call = (runId, name, args) => tools.find((tool) => tool.name === name).execute(args, { userId: 'u', appId: 'a', sessionId: 's', runId, execMode: 'host', cwd: root, collectImage: () => true });
const stateOf = (text) => /State ([\w-]+)\./.exec(text)?.[1];
const S = () => { for (;;) try { return readState(statePath); } catch { /* being replaced */ } };
const inputs = () => S().events.filter((event) => ['click', 'key', 'text', 'send'].includes(event.kind)).length;
const sent = () => S().sent.map((message) => `${message.to}:${message.text}`);

// Every input that the plugin sends to the helper. `fault` stands in for a delivery that fails without the plugin's knowledge.
const command = macosHelper.command.bind(macosHelper);
let fault, acts = [];
macosHelper.command = async (cmd, args, ...rest) => {
  if (['focusWindow', 'beginInputSuppression', 'restoreUserFocus'].includes(cmd)) {
    throw new Error('The background fixture must not take over the desktop');
  }
  const actions = cmd === 'actBatch' ? args.actions : cmd === 'act' ? [args] : [];
  for (const action of actions) {
    if (!chat || action.pid !== chat.pid || action.expectedWindowId !== chat.windowNumber || action.params?.delivery !== 'pid') {
      throw new Error('Refusing input outside the background chat fixture');
    }
    action.cursorOverlay = false;
  }
  if (cmd !== 'act') return command(cmd, args, ...rest);
  acts.push({ action: args.action, target: args.target });
  const apply = fault;
  fault = undefined;
  if (apply === 'lost-text') return { outcome: 'unknown', performed: { delivery: 'pid', grounding: 'coordinates', textMethod: 'window-unicode' } };
  const result = await command(cmd, args, ...rest);
  if (apply === 'lost-receipt') throw Object.assign(new Error('no acknowledgement'), { code: 'transport_lost' });
  return result;
};

async function scene(name, runId) {
  const first = await call(runId, 'ensure_app', { app: 'ChatterFixture', bundleId: 'com.forsion.cu-fixture.chatter', mode: 'pixels' });
  const width = Number(/screenshot is (\d+)x/.exec(first)?.[1]);
  if (!stateOf(first) || !width) throw new Error('no screenshot: ' + first.slice(0, 300));
  const at = (kind, label) => {
    const r = S().layout.find((item) => item.kind === kind && item.label === label)?.rect;
    if (!r) throw new Error(`the stand-in shows no ${kind} ${label}`);
    return { x: Math.round((r.x + r.w / 2) * width / 900), y: Math.round((r.y + r.h / 2) * width / 900) };
  };
  let state = stateOf(first);
  const step = async (action) => {
    const text = await call(runId, 'act_ui', { stateId: state, actions: [action] });
    state = stateOf(text) ?? state;
    return text;
  };
  const refused = [];
  const refuse = async (...actions) => {
    for (const action of actions) {
      const root = /@r\d+/.exec(first)[0];
      state = stateOf(await call(runId, 'observe_ui', { root, mode: 'pixels' }));
      const before = inputs(), sentBefore = acts.length;
      const reply = await step(action).catch((error) => error.message);
      await sleep(300);
      refused.push({ action: action.action, x: action.x, ok: /No repeat input was sent/.test(reply) && inputs() === before && acts.length === sentBefore, reply: reply.slice(0, 160) });
    }
  };
  const search = name.startsWith('search');
  if (search) {
    await step({ action: 'click', ...at('field', '搜索') });
    await step({ action: 'typeText', text: 'Sam' });
  }
  const contact = at('contact', 'Sam');
  await step({ action: 'click', ...contact });
  if (S().contact !== 'Sam') throw new Error('Sam did not open');
  const field = at('field', '输入');
  if (name === 'field' || name.startsWith('addressed')) await step({ action: 'click', ...field });
  const send = at('button', '发送(S)');
  const again = [{ action: 'click', ...send }, { action: 'click', x: send.x - 30, y: send.y }, { action: 'keypress', keys: ['Return'], ...send }];
  const messages = ['到了', name === 'addressed' ? '好' : '在楼下', '你慢慢来'];
  if (name.startsWith('send-first')) {
    await step({ action: 'click', ...send });
    if (sent().length) throw new Error('the empty field sent something');
  }
  const type = (text) => step({ action: 'typeText', text, ...(name.startsWith('addressed') ? field : {}) });
  let expected = messages, error;
  try {
    if (search) {
      // Return goes to the line of the text. The field is much taller, and its center counts as another row.
      const line = { x: Math.round(680 * width / 1600), y: Math.round(925 * width / 1600) };
      const enter = { action: 'keypress', keys: ['ENTER'], ...line }, lost = name === 'search-lost';
      expected = lost ? [] : messages.slice(0, 1);
      if (lost) fault = 'lost-text';
      await type(messages[0]);
      if (!lost) await step(enter);
      await refuse(enter, ...(lost ? [] : [{ ...enter, ...send }]));
    } else if (!['contact', 'field', 'addressed', 'send-first-three'].includes(name)) {
      expected = messages.slice(0, 1);
      await type(messages[0]);
      if (name === 'lost-receipt') fault = name;
      await step({ action: 'click', ...send }).catch((e) => { if (name !== 'lost-receipt') throw e; });
      if (name.startsWith('lost-t')) { fault = 'lost-text'; await step({ action: 'typeText', text: messages[1] }); }
      if (name === 'lost-twice') {
        await step({ action: 'click', ...at('field', '输入') });
        fault = 'lost-text';
        await step({ action: 'typeText', text: messages[1] });
      }
      if (name === 'addressed-lost') { fault = 'lost-text'; await type(messages[1]); }
      if (name === 'same-text') await step({ action: 'typeText', text: messages[0] });
    } else for (const text of messages) { await type(text); await step({ action: 'click', ...send }); }
    // Return after newer text at another point is decided without the picture, so only the sent messages close it here.
    // In the send-first cases the text is recorded at Send, and only repeated clicks there are refused, not Return.
    const clicksOnly = name.startsWith('lost-t') || name === 'same-text' || name.startsWith('send-first');
    if (!search) await refuse(...(clicksOnly ? again.slice(0, 2) : again), ...(name === 'addressed-lost' ? [{ action: 'keypress', keys: ['Return'], ...field }] : []));
  } catch (e) { error = e.message.slice(0, 200); }
  await sleep(300);
  const typedAt = acts.filter((a) => a.action === 'typeText').map((a) => a.target), near = (a, b) => Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2;
  if (name.startsWith('addressed') && !typedAt.every((p) => near(p, field))) error ??= 'text did not go to the field';
  if (search && !near(typedAt.at(-1), contact)) error ??= 'the message was not recorded at the search result';
  if (name.startsWith('send-first') && !typedAt.every((p) => near(p, send))) error ??= 'text did not go to Send';
  const ok = !error && JSON.stringify(sent()) === JSON.stringify(expected.map((text) => `Sam:${text}`)) && refused.length > 0 && refused.every((r) => r.ok);
  return { ok, sent: sent(), refused, typedAt, send, error };
}

const rows = [];
let failed = 0, chat;
await exec('open', ['-n', '-g', helper, '--args', 'serve', '--socket', socket]);
try {
  for (let i = 0; i < 75; i++) { if (await command('diagnostics').then((d) => d.screenRecording && d.accessibility, () => false)) break; await sleep(200); }
  const app = await buildFixture('chatter');
  scenes: for (let round = 1; round <= rounds; round++) for (const name of opt('cases', 'contact,field,lost-text,lost-twice,same-text,lost-receipt,addressed,addressed-lost,send-first,send-first-three,search,search-lost').split(',')) {
    if (await macScreenLocked()) { console.log('SKIP the screen was locked'); failed ||= 3; break scenes; }
    chat = await launchFixture(app, statePath, { frame: { x: 200, y: 120, w: 900, h: 640 }, args: ['--background'] });
    await sleep(500);
    acts = []; fault = undefined;
    const started = Date.now();
    const row = await scene(name, `${name}-${round}-${process.pid}`).catch((error) => ({ ok: false, error: error.stack }));
    rows.push({ case: name, round, ms: Date.now() - started, locked: await macScreenLocked(), ...row });
    if (!row.ok) failed = 1;
    console.log(row.ok ? 'PASS' : 'FAIL', name, round, JSON.stringify(rows.at(-1)));
    await quitFixture(chat); chat = undefined;
  }
} finally {
  if (chat) await quitFixture(chat).catch(() => {});
  await command('shutdown').catch(() => {});
  await sleep(300);
  const { stdout } = await exec('pgrep', ['-f', socket]).catch(() => ({ stdout: '' }));
  for (const pid of stdout.split(/\s+/).filter((id) => id && Number(id) !== process.pid)) { try { process.kill(Number(pid)); } catch { /* already gone */ } }
  for (const file of [socket, `${socket}.lock`]) fs.rmSync(file, { force: true });
  if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'runs.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n'); }
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exit(failed);
