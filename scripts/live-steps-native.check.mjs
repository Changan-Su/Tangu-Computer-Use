#!/usr/bin/env node
/**
 * Live steps against the real helper and the Chatter stand-in, without a model: the steps are fixed, so every run tests
 * the same moment. Interruptions, each 3 times by default: stop, new message, the user on the window, page switched
 * before the first step, page switched in the middle. The verdict is what the stand-in recorded after the interruption.
 *
 * The user case moves the real pointer over the stand-in, which then has to be in front. It waits until the machine has
 * been idle for a few seconds, and puts the pointer back.
 *
 * Usage: node scripts/live-steps-native.check.mjs [--rounds 3] [--cases speed,stop,…] [--out dir]
 * PI_COMPUTER_USE_HELPER_APP_PATH selects the helper. Needs Accessibility and Screen Recording. An unlocked screen is
 * required, because macOS refuses background typing on a locked one.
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

const exec = promisify(execFile), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.resolve(import.meta.dirname, '..');
const opt = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const rounds = Number(opt('rounds', 3)), out = opt('out');
if (await macScreenLocked()) { console.log('SKIP the screen is locked'); process.exit(3); }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-live-native-'));
process.env.PI_CU_SOCKET_PATH = path.join(os.homedir(), 'Library/Caches', `forsion-live-steps-${process.pid}.sock`);
const bundle = path.join(temp, 'plugin.mjs');
await build({ stdin: { resolveDir: root, loader: 'ts', contents: `export * from './src/liveSteps.ts'; export { buildToolProvider } from './src/tools.ts'; export { macosHelper } from './src/vendor/platform/macos/helper.ts';` },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: bundle, logLevel: 'silent',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@earendil-works/pi-coding-agent': path.join(root, 'src/pi-compat.ts') } });
const m = await import(pathToFileURL(bundle).href);
const helper = process.env.PI_COMPUTER_USE_HELPER_APP_PATH;
await exec('open', ['-n', '-g', helper, '--args', 'serve', '--socket', process.env.PI_CU_SOCKET_PATH]);

const settings = { live_steps: true, browser_use: false };
const tools = m.buildToolProvider({ getScopeSettings: () => settings, isPluginEnabledSync: () => true }).tools();
const call = (name, args, ctx = {}) => tools.find((t) => t.name === name).execute(args, { userId: 'u', appId: 'a', sessionId: 's', runId: ctx.runId, execMode: 'host', cwd: root, collectImage: () => true, ...ctx });
const stateId = (text) => /State ([\w-]+)\./.exec(text)?.[1];

const statePath = path.join(temp, 'chatter.json'), rows = [];
let chat;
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
    const at = { x: chat.window.x + 640, y: chat.window.y + 250 };
    // Compile first, so the pointer moves at the moment the first message is out.
    const exe = path.join(temp, 'move'), src = path.join(temp, 'move.swift');
    if (!fs.existsSync(exe)) { fs.writeFileSync(src, `import CoreGraphics; import Foundation
      let a = CommandLine.arguments.compactMap(Double.init), was = CGEvent(source: nil)!.location
      for i in 0..<Int(a[2]) { CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: a[0] + Double(i % 20), y: a[1]), mouseButton: .left)!.post(tap: .cghidEventTap); usleep(20_000) }
      CGWarpMouseCursorPosition(was)`); await exec('xcrun', ['swiftc', src, '-o', exe]); }
    const run = call('act_ui', { stateId: p.state, actions: p.actions }, { runId });
    await until(() => S().sent.length >= 1); const t = Date.now(); const hand = exec(exe, [at.x, at.y, 75].map(String)); const text = await run; const returned = Date.now() - t; await hand; await sleep(800);
    return { ok: S().sent.length <= 2 && events(t + 600).length === 0 && /user used this window.*NOT sent/.test(text) && returned > 1500 + 700, late: events(t + 600).length, sent: S().sent.length, returned, text };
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
    await sleep(500);
    const runId = `${name}-${round}-${process.pid}`;
    const r = await plan(runId).then((p) => CASES[name]({ p, runId })).catch((e) => ({ ok: false, text: e.stack }));
    r.locked = await macScreenLocked();
    rows.push({ case: name, round, ...r });
    if (!r.ok) failed = 1;
    console.log(r.ok ? 'PASS' : 'FAIL', name, round, JSON.stringify({ ...r, ok: undefined, text: undefined }), `\n   ${String(r.text).split('\n')[0].slice(0, 420)}`);
    await quitFixture(chat); chat = undefined;
  }
} finally {
  if (chat) await quitFixture(chat).catch(() => {});
  await m.macosHelper.command('shutdown').catch(() => {});
  if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'runs.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); }
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exit(failed);
