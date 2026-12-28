#!/usr/bin/env node
/**
 * Live steps against the real helper and the Chatter stand-in, without a model: the steps are fixed, so every run tests
 * the same moment. Interruptions, each 3 times by default: stop, new message, the user on the window, page switched
 * before the first step, page switched in the middle. The verdict is what the stand-in recorded after the interruption.
 *
 * For the user, a second helper process moves the real pointer: the helper under test only knows its own events, so these
 * count as someone else's. A test program without Accessibility permission cannot do it, macOS drops its events. The run
 * fails if the pointer did not move. `elsewhere` moves it over another window, which must not stop anything. In `typed`
 * the user types a letter and deletes it after the model looked, so the picture is the same again and nobody is using the
 * window when the call starts. Nothing may go out.
 *
 * Usage: node scripts/live-steps-native.check.mjs [--rounds 3] [--cases speed,stop,message,user,elsewhere,typed,page-first,page-middle] [--live] [--out dir]
 * --live hands the same steps to live control, one goal and a scripted model that writes them. In `page-first` the page then
 * switches while that model is thinking. `typed` needs a plan that is older than the input, so it is left out.
 * PI_COMPUTER_USE_HELPER_APP_PATH selects the helper. Needs Accessibility and Screen Recording. An unlocked screen is
 * required, because macOS refuses background typing on a locked one.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { macScreenLocked } from '../src/macosApp.ts';
import { runtimeProtocolVersion } from './helper-protocol.mjs';
import { buildFixture, launchFixture, quitFixture, readState } from './vision-fixtures.mjs';

const exec = promisify(execFile), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.resolve(import.meta.dirname, '..');
const opt = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const rounds = Number(opt('rounds', 3)), out = opt('out');
if (await macScreenLocked()) { console.log('SKIP the screen is locked'); process.exit(3); }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-live-native-'));
process.env.PI_CU_SOCKET_PATH = path.join(os.homedir(), 'Library/Caches', `forsion-live-steps-${process.pid}.sock`);
const pointerTool = path.join(temp, 'pointer');
const handSocket = process.env.PI_CU_SOCKET_PATH.replace('.sock', '-hand.sock');
const bundle = path.join(temp, 'plugin.mjs');
await build({ stdin: { resolveDir: root, loader: 'ts', contents: `export * from './src/liveSteps.ts'; export { buildToolProvider } from './src/tools.ts'; export { macosHelper } from './src/vendor/platform/macos/helper.ts';` },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: bundle, logLevel: 'silent',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@earendil-works/pi-coding-agent': path.join(root, 'src/pi-compat.ts') } });
const m = await import(pathToFileURL(bundle).href);
const helper = process.env.PI_COMPUTER_USE_HELPER_APP_PATH;
await exec('xcrun', ['swiftc', '-O', path.join(root, 'scripts/live-steps-pointer.swift'), '-o', pointerTool]);
for (const socket of [process.env.PI_CU_SOCKET_PATH, handSocket]) await exec('open', ['-n', '-g', helper, '--args', 'serve', '--socket', socket]);

const LIVE = process.argv.includes('--live');
const settings = { live_steps: true, live_control: LIVE, browser_use: false };
const tools = m.buildToolProvider({ getScopeSettings: () => settings, isPluginEnabledSync: () => true }).tools();
const call = (name, args, ctx = {}) => tools.find((t) => t.name === name).execute(args, { userId: 'u', appId: 'a', sessionId: 's', runId: ctx.runId, execMode: 'host', cwd: root, collectImage: () => true, ...ctx });
const line = (a) => a.action === 'click' ? `click ${a.x} ${a.y}` : a.action === 'check' ? `check ${a.x} ${a.y} ${a.shown}` : a.action === 'typeText' ? `type ${a.text}` : `key ${a.keys[0]}`;
/** Send the plan: as one call with actions, or as a goal whose model writes them. The answer then also has what that model was told. */
const send = async (p, ctx, thinking) => {
  if (!LIVE) return call('act_ui', { stateId: p.state, actions: p.actions }, ctx);
  const told = [];
  const askModel = async ({ text, onText }) => {
    told.push(text);
    if (told.length > 1) { const end = S().sent.length === 3 ? 'done\n' : 'stop interrupted\n'; onText(end); return { text: end }; }
    await thinking?.();
    for (const a of p.actions) { onText(`${line(a)}\n`); await sleep(20); }
    return { text: '' };
  };
  const note = await call('act_ui', { root: p.root, goal: 'Send one, two and three to Sam.' }, { ...ctx, askModel }).catch((e) => e.message);
  return `${note} ${told.slice(1).join(' ')}`.replace(/\n/g, ' ');
};
const stateId = (text) => /State ([\w-]+)\./.exec(text)?.[1];

const hand = (cmd, args = {}) => new Promise((resolve, reject) => {
  const socket = connect(handSocket);
  let text = '';
  socket.on('error', reject);
  socket.on('data', (d) => {
    text += d;
    if (!text.includes('\n')) return;
    socket.end();
    const reply = JSON.parse(text);
    if (reply.ok) resolve(reply.result); else reject(Object.assign(new Error(reply.error?.message), { code: reply.error?.code }));
  });
  socket.write(`${JSON.stringify({ id: 'hand', cmd, ...args, protocolVersion: runtimeProtocolVersion() })}\n`);
});
/**
 * Move the real pointer over a window for `ms`. scripts/live-steps-pointer.swift reports every new place of the pointer and
 * the window on top there: a move command returns a few hundred milliseconds after the pointer moved, and the helper
 * under test must not judge itself.
 *
 * Somebody at this Mac moves the same pointer. Every place the test did not ask for is theirs (`others`).
 * `unnoticed` counts the places on the chat window where the helper said that nobody was using it.
 */
async function wave(window, ms) {
  const look = await hand('look', { windowId: window.windowNumber, maxDimension: 900, includeImage: true });
  const frame = look.window.framePoints, k = frame.w / look.image.width;
  const ours = (p) => Math.abs(p.y - frame.y - 250 * k) < 3 && Array.from({ length: 8 }, (_, i) => frame.x + (120 + i * 6) * k).some((x) => Math.abs(p.x - x) < 3);
  const trace = [], asked = [];
  let now, last, sent = 0;
  const pointer = spawn(pointerTool, [], { stdio: ['ignore', 'pipe', 'inherit'] });
  createInterface({ input: pointer.stdout }).on('line', (line) => {
    const [x, y, top] = line.split(' ').map(Number), begins = !now;
    now = { at: Date.now(), x, y, onChat: top === chat.windowNumber };
    if (begins) return; // where it was before
    const place = { ...now, ours: ours(now) };
    trace.push(place);
    asked.push(m.macosHelper.command('userInput', { pid: chat.pid, windowId: chat.windowNumber }).then((told) => { place.active = told.active; place.stayed = now.onChat === place.onChat; }, () => {}));
  });
  try {
    await until(() => now, 3000);
    for (const end = Date.now() + ms + 3000; Date.now() < end && !(trace[0] && Date.now() - trace[0].at > ms);) {
      await hand('act', { lookId: look.lookId, pid: window.pid, windowId: window.windowNumber, policy: 'foreground', action: 'moveMouse', target: { x: 120 + (sent++ % 8) * 6, y: 250 }, params: {}, cursorOverlay: false, clickAfterArrival: false }).catch((e) => { last = e; });
    }
    await sleep(60);
  } finally { pointer.kill(); }
  await Promise.all(asked);
  if (!trace.length) throw new Error(`the real pointer never moved: ${last?.message}`);
  const first = trace[0].at;
  return { first, times: trace.map((p) => p.at), moves: trace.length, others: trace.filter((p) => !p.ours).length, onChat: trace.filter((p) => p.onChat).length,
    unnoticed: trace.filter((p) => p.onChat && p.stayed && p.active === false).length, trace: trace.map(({ at, ...p }) => ({ t: at - first, ...p })) };
}

const statePath = path.join(temp, 'chatter.json'), rows = [];
let chat, beside;
/** What the helper answered to every input of the scene. */
let acts = [];
const command = m.macosHelper.command.bind(m.macosHelper);
m.macosHelper.command = async (cmd, args, ...rest) => {
  if (cmd !== 'act') return command(cmd, args, ...rest);
  const act = { action: args.action ?? args.actions?.map((a) => a.action).join() };
  acts.push(act);
  try {
    const result = await command(cmd, args, ...rest);
    act.steps = (result.steps ?? [result]).map(({ outcome, performed, error }) => ({ outcome, performed, error }));
    return result;
  } catch (e) { act.threw = `${e.code}: ${e.message}`; throw e; }
};
const S = () => { for (;;) try { return readState(statePath); } catch { /* being replaced */ } };
const rect = (kind, label) => S().layout.find((i) => i.kind === kind && i.label === label)?.rect;
const mid = (r, k) => ({ x: Math.round((r.x + r.w / 2) * k), y: Math.round((r.y + r.h / 2) * k) });
const until = async (test, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (test()) return true; await sleep(10); } return false; };
/** Seconds since the last input from a real mouse or keyboard. Somebody at this Mac would interrupt every scene. */
const idle = async () => Number(/"HIDIdleTime" = (\d+)/.exec((await exec('ioreg', ['-r', '-c', 'IOHIDSystem', '-d', '1'])).stdout)?.[1] ?? NaN) / 1e9;
/** Someone else switches the chat, straight through the helper. */
const switchTo = async (name) => {
  const look = await m.macosHelper.command('look', { windowId: chat.windowNumber, maxDimension: 900, includeImage: true });
  await m.macosHelper.command('act', { lookId: look.lookId, pid: chat.pid, windowId: chat.windowNumber, policy: 'background', action: 'click', target: mid(rect('contact', name), look.image.width / 900), params: { clickCount: 1 }, cursorOverlay: false });
};

let setup;
/** Open Sam's chat, then plan three messages on that one screenshot. */
async function plan(runId) {
  const first = await call('ensure_app', { app: 'ChatterFixture', bundleId: 'com.forsion.cu-fixture.chatter', mode: 'pixels' }, { runId });
  const k = Number(/screenshot is (\d+)x/.exec(first)?.[1]) / 900;
  if (!stateId(first) || !k) throw new Error('no screenshot: ' + first.slice(0, 300));
  const opened = setup = await call('act_ui', { stateId: stateId(first), actions: [{ action: 'click', ...mid(rect('contact', 'Sam'), k) }] }, { runId });
  if (!/Live steps/.test(opened)) throw new Error('This state does not offer Live steps: ' + opened.slice(0, 400));
  if (!await until(() => S().contact === 'Sam' && rect('text', 'Sam') && rect('field', '输入'), 3000)) throw new Error('Sam did not open: ' + opened.slice(0, 400));
  const field = mid(rect('field', '输入'), k), title = mid(rect('text', 'Sam'), k);
  return { k, root: /@r\d+/.exec(first)?.[0], state: stateId(opened), field, title, actions: [{ action: 'click', ...field }, { action: 'check', shown: 'Sam', ...title },
    ...['one', 'two', 'three'].flatMap((text) => [{ action: 'typeText', text }, { action: 'keypress', keys: ['return'] }])] };
}
const events = (t) => S().events.filter((e) => e.t > t && ['key', 'text', 'click', 'send'].includes(e.kind));
const CASES = {
  async speed({ p, runId }) {
    const t = Date.now(), text = await send(p, { runId });
    return { ok: JSON.stringify(S().sent.map((x) => `${x.to}:${x.text}`)) === '["Sam:one","Sam:two","Sam:three"]', ms: Date.now() - t, text };
  },
  async stop({ p, runId }) {
    const stop = new AbortController(), run = send(p, { runId, signal: stop.signal }).catch((e) => e.message);
    await until(() => S().sent.length >= 1); stop.abort(); const t = Date.now(), text = await run; await sleep(1200);
    return { ok: S().sent.length === 1 && events(t + 150).length === 0, late: events(t + 150).length, sent: S().sent.length, text };
  },
  async message({ p, runId }) {
    const turn = new AbortController(), run = send(p, { runId, userTurnSignal: turn.signal }).catch((e) => e.message);
    await until(() => S().sent.length >= 1); turn.abort(); const t = Date.now(), text = await run; await sleep(1200);
    return { ok: S().sent.length === 1 && events(t + 150).length === 0 && (LIVE ? /new message/ : /new message.*NOT sent/).test(text), late: events(t + 150).length, sent: S().sent.length, text };
  },
  async user({ p, runId }) {
    let returned;
    const run = send(p, { runId }).catch((e) => e.message).finally(() => { returned = Date.now(); });
    await until(() => S().sent.length >= 1);
    const { first, times, moves, ...seen } = await wave(chat, 1500), text = await run;
    // The pointer may pause longer than the quiet time between two moves. What counts is the pause before the call returned.
    const quietMs = returned - times.findLast((t) => t <= returned);
    await sleep(800);
    // One step may already be on its way when the pointer first moves.
    return { ok: S().sent.length < 3 && moves > 0 && events(first + 500).length === 0 && (LIVE ? /used this window/ : /user used this window.*NOT sent.*The user has stopped/).test(text) && quietMs >= 800,
      late: events(first + 500).length, sent: S().sent.length, moves: times.map((t) => t - first).join(), returned: returned - first, quietMs, ...seen, text };
  },
  async elsewhere({ p, runId }) {
    const run = send(p, { runId }).catch((e) => e.message);
    await until(() => S().sent.length >= 1);
    const { first, moves, times, ...seen } = await wave(beside, 1200), during = S().sent.length, text = await run;
    return { ok: S().sent.length === 3 && !/Stopped/.test(text) && S().sent.at(-1).t > first, moves, during, sent: S().sent.length, ...seen, text };
  },
  async typed({ p, runId }) {
    const look = await hand('look', { windowId: chat.windowNumber, maxDimension: 900, includeImage: true });
    const type = (action, params) => hand('act', { lookId: look.lookId, pid: chat.pid, windowId: chat.windowNumber, policy: 'foreground', action, target: mid(rect('field', '输入'), look.image.width / 900), params: { ...params, delivery: 'hid' }, cursorOverlay: false, clickAfterArrival: false });
    await type('click', { clickCount: 1 }); await sleep(200);
    await type('typeText', { text: 'a' }); const typed = await until(() => S().events.some((e) => e.kind === 'text' && e.detail === 'input=a'), 2000);
    await type('keypress', { keys: ['backspace'] }); const deleted = await until(() => S().events.at(-1).detail === 'input=', 2000);
    await sleep(600); // `active` covers 0.35 s
    const t = Date.now(), text = await send(p, { runId }); await sleep(500);
    return { ok: typed && deleted && S().sent.length === 0 && events(t).length === 0 && /sent nothing.*used this window after your screenshot.*NOT sent/.test(text), typed, deleted, late: events(t).length, sent: S().sent.length, text };
  },
  async 'page-first'({ p, runId }) {
    let t; const change = async () => { await switchTo('Saku'); await until(() => S().contact === 'Saku'); await sleep(150); t = Date.now(); };
    if (!LIVE) await change();
    const text = await send(p, { runId }, change); await sleep(500);
    return { ok: S().sent.length === 0 && events(t).length === 0, late: events(t).length, sent: S().sent.length, text };
  },
  async 'page-middle'({ p, runId }) {
    const run = send(p, { runId }).catch((e) => e.message);
    await until(() => S().sent.length >= 1); await switchTo('Saku'); const text = await run; await sleep(500);
    const at = S().events.findLast((e) => e.kind === 'contact' && e.detail === 'Saku')?.t, stray = events(at).filter((e) => e.kind !== 'click');
    return { ok: S().contact === 'Saku' && stray.length === 0 && S().sent.every((x) => x.to === 'Sam') && (LIVE || /NOT sent/.test(text)), late: stray.length, stray: stray.map((e) => `${e.kind}:${e.detail}+${e.t - at}ms`).join(), text };
  },
};
let failed = 0;
try {
  for (let i = 0; i < 75; i++) { if (await m.macosHelper.command('diagnostics').then((d) => d.screenRecording && d.accessibility, () => false)) break; await sleep(200); }
  const app = await buildFixture('chatter');
  scenes: for (const name of opt('cases', Object.keys(CASES).filter((c) => !LIVE || c !== 'typed').join()).split(',')) for (let round = 1; round <= rounds; round++) {
    if (await macScreenLocked()) { console.log('SKIP the screen was locked'); failed ||= 3; break scenes; }
    chat = await launchFixture(app, statePath, { frame: { x: 200, y: 120, w: 900, h: 640 }, behind: !['user', 'typed'].includes(name), foreground: ['user', 'typed'].includes(name) });
    if (name === 'elsewhere') beside = await launchFixture(await buildFixture('cover'), path.join(temp, 'cover.json'), { frame: { x: 1120, y: 120, w: 600, h: 400 } });
    await sleep(500);
    for (let i = 0; i < 60 && await idle() < 3; i++) await sleep(1000);
    const before = await idle();
    if (before < 3) { console.log('SKIP somebody is using this Mac'); failed ||= 3; break scenes; }
    setup = undefined; acts = [];
    // The second helper takes the highlight that the first one draws on the window for a cover, and refuses its own real click.
    settings.cursor_overlay = name !== 'typed';
    const runId = `${name}-${round}-${process.pid}`;
    const r = await plan(runId).then((p) => CASES[name]({ p, runId })).catch((e) => ({ ok: false, text: e.stack }));
    r.locked = await macScreenLocked();
    r.idle = [before, await idle()].map((n) => Math.round(n));
    if (!r.ok) Object.assign(r, { setup, acts });
    r.load = Math.round(os.loadavg()[0]);
    rows.push({ case: name, round, ...r });
    const missed = r.unnoticed > 0, disturbed = !missed && r.others > 0;
    if (disturbed) failed ||= 3; else if (!r.ok || missed) failed = 1;
    console.log(disturbed ? 'VOID' : missed ? 'FAIL' : r.ok ? 'PASS' : 'FAIL', name, round, JSON.stringify({ ...r, ok: undefined, text: undefined, moves: undefined, trace: undefined, setup: undefined }), `\n   ${String(r.text).split('\n')[0].slice(0, 420)}`);
    await quitFixture(chat); chat = undefined;
    if (beside) await quitFixture(beside); beside = undefined;
  }
} finally {
  for (const app of [chat, beside]) if (app) await quitFixture(app).catch(() => {});
  await hand('shutdown').catch(() => {});
  await sleep(300);
  const { stdout } = await exec('pgrep', ['-f', process.env.PI_CU_SOCKET_PATH.replace('.sock', '')]).catch(() => ({ stdout: '' }));
  for (const pid of stdout.split(/\s+/).filter((id) => id && Number(id) !== process.pid)) { try { process.kill(Number(pid)); } catch { /* already gone */ } }
  for (const socket of [process.env.PI_CU_SOCKET_PATH, handSocket]) for (const file of [socket, `${socket}.lock`]) fs.rmSync(file, { force: true });
  await m.macosHelper.command('shutdown').catch(() => {});
  if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'runs.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); }
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exit(failed);
