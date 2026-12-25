#!/usr/bin/env node
/**
 * Live steps against the real helper and the Chatter stand-in, without a model: the steps are fixed, so every run tests
 * the same moment. Interruptions, each 3 times by default: stop, new message, the user on the window, page switched
 * before the first step, page switched in the middle. The verdict is what the stand-in recorded after the interruption.
 *
 * For the user, a second helper process moves the real pointer: the helper under test only knows its own events, so these
 * count as someone else's. A test program without Accessibility permission cannot do it, macOS drops its events. The run
 * fails if the pointer did not move. `elsewhere` moves it over another window, which must not stop anything.
 *
 * Usage: node scripts/live-steps-native.check.mjs [--rounds 3] [--cases speed,stop,message,user,elsewhere,page-first,page-middle] [--out dir]
 * PI_COMPUTER_USE_HELPER_APP_PATH selects the helper. Needs Accessibility and Screen Recording. An unlocked screen is
 * required, because macOS refuses background typing on a locked one.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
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
const handSocket = process.env.PI_CU_SOCKET_PATH.replace('.sock', '-hand.sock');
const bundle = path.join(temp, 'plugin.mjs');
await build({ stdin: { resolveDir: root, loader: 'ts', contents: `export * from './src/liveSteps.ts'; export { buildToolProvider } from './src/tools.ts'; export { macosHelper } from './src/vendor/platform/macos/helper.ts';` },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: bundle, logLevel: 'silent',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@earendil-works/pi-coding-agent': path.join(root, 'src/pi-compat.ts') } });
const m = await import(pathToFileURL(bundle).href);
const helper = process.env.PI_COMPUTER_USE_HELPER_APP_PATH;
for (const socket of [process.env.PI_CU_SOCKET_PATH, handSocket]) await exec('open', ['-n', '-g', helper, '--args', 'serve', '--socket', socket]);

const settings = { live_steps: true, browser_use: false };
const tools = m.buildToolProvider({ getScopeSettings: () => settings, isPluginEnabledSync: () => true }).tools();
const call = (name, args, ctx = {}) => tools.find((t) => t.name === name).execute(args, { userId: 'u', appId: 'a', sessionId: 's', runId: ctx.runId, execMode: 'host', cwd: root, collectImage: () => true, ...ctx });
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
const pointerAt = async () => { const p = await hand('getMousePosition'); return `${Math.round(p.x)},${Math.round(p.y)}`; };
/**
 * Move the real pointer over a window for `ms`. The times are when the pointer was seen in a new place, read every 15 ms
 * through the other helper: a move command returns a few hundred milliseconds after the pointer moved.
 */
async function wave(window, ms) {
  const from = await pointerAt(), look = await hand('look', { windowId: window.windowNumber, maxDimension: 900, includeImage: true });
  let first, last, seen = from, sent = 0, watching = true;
  const times = [];
  const watcher = (async () => {
    while (watching) {
      const p = await m.macosHelper.command('getMousePosition', {}), at = `${Math.round(p.x)},${Math.round(p.y)}`;
      if (at !== seen) { seen = at; times.push(Date.now()); first ??= times[0]; }
      await sleep(15);
    }
  })();
  for (const end = Date.now() + ms + 3000; Date.now() < end && !(first && Date.now() - first > ms);) {
    await hand('act', { lookId: look.lookId, pid: window.pid, windowId: window.windowNumber, policy: 'foreground', action: 'moveMouse', target: { x: 120 + (sent++ % 8) * 6, y: 250 }, params: {}, cursorOverlay: false, clickAfterArrival: false }).catch((e) => { last = e; });
  }
  await sleep(60); watching = false; await watcher;
  if (!first) throw new Error(`the real pointer never moved: ${last?.message}`);
  return { first, times, moves: times.length };
}

const statePath = path.join(temp, 'chatter.json'), rows = [];
let chat, beside;
const S = () => { for (;;) try { return readState(statePath); } catch { /* being replaced */ } };
const rect = (kind, label) => S().layout.find((i) => i.kind === kind && i.label === label)?.rect;
const mid = (r, k) => ({ x: Math.round((r.x + r.w / 2) * k), y: Math.round((r.y + r.h / 2) * k) });
const until = async (test, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (test()) return true; await sleep(10); } return false; };
/** Someone else switches the chat, straight through the helper. */
const switchTo = async (name) => {
  const look = await m.macosHelper.command('look', { windowId: chat.windowNumber, maxDimension: 900, includeImage: true });
  await m.macosHelper.command('act', { lookId: look.lookId, pid: chat.pid, windowId: chat.windowNumber, policy: 'background', action: 'click', target: mid(rect('contact', name), look.image.width / 900), params: { clickCount: 1 }, cursorOverlay: false });
};

/** Open Sam's chat, then plan three messages on that one screenshot. */
async function plan(runId) {
  const first = await call('ensure_app', { app: 'ChatterFixture', bundleId: 'com.forsion.cu-fixture.chatter', mode: 'pixels' }, { runId });
  const k = Number(/screenshot is (\d+)x/.exec(first)?.[1]) / 900;
  if (!stateId(first) || !k) throw new Error('no screenshot: ' + first.slice(0, 300));
  const opened = await call('act_ui', { stateId: stateId(first), actions: [{ action: 'click', ...mid(rect('contact', 'Sam'), k) }] }, { runId });
  if (!await until(() => S().contact === 'Sam' && rect('text', 'Sam') && rect('field', '输入'), 3000)) throw new Error('Sam did not open: ' + opened.slice(0, 400));
  const field = mid(rect('field', '输入'), k), title = mid(rect('text', 'Sam'), k);
  return { k, state: stateId(opened), field, title, actions: [{ action: 'click', ...field }, { action: 'check', shown: 'Sam', ...title },
    ...['one', 'two', 'three'].flatMap((text) => [{ action: 'typeText', text }, { action: 'keypress', keys: ['return'] }])] };
}
const events = (t) => S().events.filter((e) => e.t > t && ['key', 'text', 'click', 'send'].includes(e.kind));
const CASES = {
  async speed({ p, runId }) {
    const t = Date.now(), text = await call('act_ui', { stateId: p.state, actions: p.actions }, { runId });
    return { ok: JSON.stringify(S().sent.map((x) => `${x.to}:${x.text}`)) === '["Sam:one","Sam:two","Sam:three"]', ms: Date.now() - t, text };
  },
  async stop({ p, runId }) {
    const stop = new AbortController(), run = call('act_ui', { stateId: p.state, actions: p.actions }, { runId, signal: stop.signal }).catch((e) => e.message);
    await until(() => S().sent.length >= 1); stop.abort(); const t = Date.now(), text = await run; await sleep(1200);
    return { ok: S().sent.length === 1 && events(t + 150).length === 0, late: events(t + 150).length, sent: S().sent.length, text };
  },
  async message({ p, runId }) {
    const turn = new AbortController(), run = call('act_ui', { stateId: p.state, actions: p.actions }, { runId, userTurnSignal: turn.signal });
    await until(() => S().sent.length >= 1); turn.abort(); const t = Date.now(), text = await run; await sleep(1200);
    return { ok: S().sent.length === 1 && events(t + 150).length === 0 && /new message.*NOT sent/.test(text), late: events(t + 150).length, sent: S().sent.length, text };
  },
  async user({ p, runId }) {
    let returned;
    const run = call('act_ui', { stateId: p.state, actions: p.actions }, { runId }).finally(() => { returned = Date.now(); });
    await until(() => S().sent.length >= 1);
    const { first, times, moves } = await wave(chat, 1500), text = await run;
    // The pointer may pause longer than the quiet time between two moves. What counts is the pause before the call returned.
    const quietMs = returned - times.findLast((t) => t <= returned);
    await sleep(800);
    // One step may already be on its way when the pointer first moves.
    return { ok: S().sent.length < 3 && moves > 0 && events(first + 500).length === 0 && /user used this window.*NOT sent.*The user has stopped/.test(text) && quietMs >= 800,
      late: events(first + 500).length, sent: S().sent.length, moves: times.map((t) => t - first).join(), returned: returned - first, quietMs, text };
  },
  async elsewhere({ p, runId }) {
    const run = call('act_ui', { stateId: p.state, actions: p.actions }, { runId });
    await until(() => S().sent.length >= 1);
    const { first, moves } = await wave(beside, 1200), during = S().sent.length, text = await run;
    return { ok: S().sent.length === 3 && !/Stopped/.test(text) && S().sent.at(-1).t > first, moves, during, sent: S().sent.length, text };
  },
  async 'page-first'({ p, runId }) {
    await switchTo('Saku'); await until(() => S().contact === 'Saku'); await sleep(150); const t = Date.now();
    const text = await call('act_ui', { stateId: p.state, actions: p.actions }, { runId }); await sleep(500);
    return { ok: S().sent.length === 0 && events(t).length === 0, late: events(t).length, sent: S().sent.length, text };
  },
  async 'page-middle'({ p, runId }) {
    const run = call('act_ui', { stateId: p.state, actions: p.actions }, { runId });
    await until(() => S().sent.length >= 1); await switchTo('Saku'); const text = await run; await sleep(500);
    const at = S().events.findLast((e) => e.kind === 'contact' && e.detail === 'Saku')?.t, stray = events(at).filter((e) => e.kind !== 'click');
    return { ok: S().contact === 'Saku' && stray.length === 0 && S().sent.every((x) => x.to === 'Sam') && /NOT sent/.test(text), late: stray.length, stray: stray.map((e) => `${e.kind}:${e.detail}+${e.t - at}ms`).join(), text };
  },
};
let failed = 0;
try {
  for (let i = 0; i < 75; i++) { if (await m.macosHelper.command('diagnostics').then((d) => d.screenRecording && d.accessibility, () => false)) break; await sleep(200); }
  const app = await buildFixture('chatter');
  for (const name of opt('cases', Object.keys(CASES).join()).split(',')) for (let round = 1; round <= rounds; round++) {
    if (await macScreenLocked()) { console.log('SKIP the screen was locked'); failed ||= 3; break; }
    chat = await launchFixture(app, statePath, { frame: { x: 200, y: 120, w: 900, h: 640 }, behind: name !== 'user', foreground: name === 'user' });
    if (name === 'elsewhere') beside = await launchFixture(await buildFixture('cover'), path.join(temp, 'cover.json'), { frame: { x: 1120, y: 120, w: 600, h: 400 } });
    await sleep(500);
    const runId = `${name}-${round}-${process.pid}`;
    const r = await plan(runId).then((p) => CASES[name]({ p, runId })).catch((e) => ({ ok: false, text: e.stack }));
    r.locked = await macScreenLocked();
    rows.push({ case: name, round, ...r });
    if (!r.ok) failed = 1;
    console.log(r.ok ? 'PASS' : 'FAIL', name, round, JSON.stringify({ ...r, ok: undefined, text: undefined }), `\n   ${String(r.text).split('\n')[0].slice(0, 420)}`);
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
