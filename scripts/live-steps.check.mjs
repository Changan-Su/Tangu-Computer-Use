#!/usr/bin/env node
/**
 * Live steps (src/liveSteps.ts) with a fake window: which inputs reach the helper when the screen or the user changes
 * something between two steps. Offline: no helper, no permissions. The verdict is always the list of inputs that went
 * out, never whether the result happened to look right.
 *
 * Usage: node scripts/live-steps.check.mjs [--without-guard]   (--without-guard must fail: it blinds the comparison)
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const { encode } = createRequire(import.meta.url)('jpeg-js');
const temp = mkdtempSync(path.join(os.tmpdir(), 'cu-live-steps-'));
process.env.PI_CU_SOCKET_PATH = path.join(temp, 'no-helper.sock');
let m;
try {
  const entry = path.join(temp, 'entry.ts'), outfile = path.join(temp, 'entry.mjs');
  writeFileSync(entry, `export * from ${JSON.stringify(path.join(root, 'src/liveSteps.ts'))}; export { buildToolProvider } from ${JSON.stringify(path.join(root, 'src/tools.ts'))}; export { SETTINGS } from ${JSON.stringify(path.join(root, 'src/settings.ts'))};`);
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile, logLevel: 'silent',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    alias: { '@earendil-works/pi-coding-agent': path.join(root, 'src/pi-compat.ts') } });
  m = await import(pathToFileURL(outfile).href);
} finally { rmSync(temp, { recursive: true, force: true }); }

const W = 1000, H = 680, blind = process.argv.includes('--without-guard');
/** A page is a background shade with boxes on it. */
const picture = (page) => {
  const data = Buffer.alloc(W * H * 4, blind ? 200 : page.shade);
  for (const [x, y, w, h, v] of blind ? [] : page.boxes) for (let r = y; r < y + h; r++) data.fill(v, (r * W + x) * 4, (r * W + x + w) * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return encode({ data, width: W, height: H }, 90).data.toString('base64');
};
const NAME = [500, 30, 60, 20, 0], OTHER_NAME = [500, 30, 52, 20, 0];
/** Two names with equal average brightness in every 20 px cell: the same strokes, mirrored. */
const glyphs = (x, y, mirrored) => Array.from({ length: 6 }, (_, k) => [x + k * 20 + (mirrored ? 12 : 2), y, 6, 20, 0]);
const chat = (extra = [], name = NAME) => ({ shade: 240, boxes: [name, [20, 200, 200, 40, 120], ...extra] });
const other = { shade: 60, boxes: [] };
let world, n = 0;
const result = (execution) => {
  const stateId = `s${++n}`;
  return { content: [{ type: 'text', text: '' }, { type: 'image', data: picture(world.page), mimeType: 'image/jpeg' }],
    details: { pixelsOnly: true, tool: 'act_ui', root: { ref: '@r1' }, target: { app: 'Chatter', pid: 5, windowId: 7 }, capture: { stateId, width: W, height: H, timestamp: Date.now() }, execution } };
};
m.liveTiming.quietMs = 150; m.liveTiming.pollMs = 20; m.liveTiming.quietWaitMs = 600;
m.liveRuntime.userOnWindow = async () => { if (world.noSignal) throw new Error('unknown command'); return world.busy; };
m.liveRuntime.observe = async () => { world.onObserve?.(); return result(); };
m.liveRuntime.act = async (_state, action, _ctx, signal) => {
  await world.beforeSend?.(action, signal);
  world.sent.push(action);
  await world.onSend?.(action, world.sent.length);
  return result({ outcome: 'worked', ...world.execution });
};
const reset = (over = {}) => { world = { page: chat(), sent: [], busy: false, ...over }; };
const see = () => { m.setLiveSteps(true); const r = result(); assert.match(m.rememberShown(r), /several actions/); return m.takeShown(r.details.capture.stateId); };
const run = (actions, { stop, turn } = {}) => m.runLiveSteps(see(), m.parseLiveSteps(actions), {}, stop, turn);
const click = { action: 'click', x: 100, y: 220 }, type = { action: 'typeText', text: 'hi' }, enter = { action: 'keypress', keys: ['return'] };
const check = { action: 'check', shown: 'Han', x: 530, y: 40 };
const names = () => world.sent.map((a) => a.action).join(' ');
/** Each message adds a small bubble, like a chat does. */
const bubbles = { onSend: (_a, k) => { world.page = chat([[600, 100 + k * 30, 80, 20, 30]]); } };
const failures = [];
const test = async (name, fn) => { try { await fn(); console.log('PASS', name); } catch (e) { failures.push(name); console.log('FAIL', name, '\n ', e.message.split('\n').slice(0, 6).join('\n  ')); } };

await test('a whole sequence goes out in order, keys at the last click', async () => {
  reset(bubbles);
  const { note } = await run([click, type, check, enter, type, enter]);
  assert.equal(names(), 'click typeText keypress typeText keypress');
  assert.deepEqual([world.sent[1].x, world.sent[1].y], [100, 220]);
  assert.doesNotMatch(note, /Stopped/);
});
await test('typing alone in the next call goes to the previous click', async () => {
  reset(bubbles);
  const first = await run([click]);
  m.rememberShown(first.result);
  await m.runLiveSteps(m.takeShown(first.result.details.capture.stateId), m.parseLiveSteps([type]), {});
  assert.deepEqual([world.sent[1].x, world.sent[1].y], [100, 220]);
});
for (let round = 1; round <= 3; round++) {
  await test(`stop (${round}/3)`, async () => {
    const stop = new AbortController();
    reset({ onSend: () => stop.abort() });
    await assert.rejects(run([click, type, check, enter], { stop: stop.signal }));
    assert.equal(names(), 'click');
  });
  await test(`the user sends another message (${round}/3)`, async () => {
    const turn = new AbortController();
    reset({ onSend: () => turn.abort() });
    const { note } = await run([click, type, check, enter], { turn: turn.signal });
    assert.equal(names(), 'click');
    assert.match(note, /new message.*NOT sent: 2 \(typeText\), 4 \(keypress\)/);
  });
  await test(`the user takes over (${round}/3)`, async () => {
    reset({ onSend: async () => { world.busy = true; await new Promise((r) => setTimeout(r, 60)); setTimeout(() => { world.busy = false; }, 100); } });
    const { note } = await run([click, type, check, enter]);
    assert.equal(names(), 'click');
    assert.match(note, /user used this window.*NOT sent.*The user has stopped/);
  });
  await test(`page switched before the first step (${round}/3)`, async () => {
    reset();
    const seen = see();
    world.page = other;
    const { note } = await m.runLiveSteps(seen, m.parseLiveSteps([click, type]), {});
    assert.equal(names(), '');
    assert.match(note, /sent nothing.*something else/);
  });
  await test(`page switched in the middle (${round}/3)`, async () => {
    reset({ onSend: () => { world.page = other; } });
    await run([click, type, { ...click, x: 110 }]);
    assert.equal(names(), 'click', 'nothing planned on the old page may go out');
  });
}
await test('a first step on a blank point is still stopped when the page changed', async () => {
  reset(); const seen = see(); world.page = { shade: 240, boxes: [[0, 300, 1000, 300, 20]] };
  await m.runLiveSteps(seen, m.parseLiveSteps([{ action: 'click', x: 900, y: 150 }]), {});
  assert.equal(names(), '');
});
await test('Return needs a check, and a click cancels it', async () => {
  reset(bubbles); await run([type, enter]); assert.equal(names(), 'typeText');
  reset(); await run([check, click, enter]); assert.equal(names(), 'click');
  reset(); await run([{ action: 'typeText', text: 'hi\n' }]); assert.equal(names(), '');
});
await test('Return is stopped when the recipient on screen is someone else now', async () => {
  reset({ onSend: (_a, k) => { if (k === 2) world.page = chat([], OTHER_NAME); } });
  const { note } = await run([click, type, check, enter]);
  assert.equal(names(), 'click typeText');
  assert.match(note, /"Han" changed/);
});
await test('nothing follows an input the helper refused, or one whose result failed', async () => {
  reset({ execution: { outcome: 'didnt', error: { code: 'user_active', message: 'No input sent.' }, steps: [{ performed: { inputDispatch: 'none' } }] } });
  for (const steps of [[click, type], [click]]) assert.match((await run(steps)).note, /sent nothing.*NOT sent: 1/);
  reset({ execution: { outcome: 'didnt', error: { code: 'x', message: 'failed' } } });
  await run([click, type]); assert.equal(names(), 'click');
});
await test('a click that changes nothing may be followed by typing only', async () => {
  reset({ execution: { outcome: 'didnt' } }); await run([click, click]); assert.equal(names(), 'click');
  reset({ execution: { outcome: 'didnt' } }); await run([click, type, check, enter]); assert.equal(names(), 'click typeText', 'invisible text is never submitted');
  reset({ ...bubbles }); const { onSend } = world; world.onSend = (a, k) => { world.execution = { outcome: a.action === 'click' ? 'didnt' : 'worked' }; if (a.action !== 'click') onSend(a, k); };
  await run([click, type, check, enter]); assert.equal(names(), 'click typeText keypress');
});
await test('an error from the executor keeps its code and is not retried', async () => {
  reset({ beforeSend: () => { throw Object.assign(new Error('locked'), { code: 'screen_locked' }); } });
  await assert.rejects(run([click, type]), (e) => e.code === 'screen_locked' && /NOT sent: 2/.test(e.message));
  assert.equal(world.sent.length, 0);
});
await test('an interrupted input is reported as maybe sent', async () => {
  const turn = new AbortController();
  reset({ beforeSend: () => { turn.abort(); throw new Error('aborted'); } });
  const { note } = await run([click, type], { turn: turn.signal });
  assert.match(note, /sent nothing.*may have been sent.*NOT sent: 2/);
});
await test('the user takes over while a step is still waiting to go out', async () => {
  reset({ beforeSend: async (_a, signal) => { world.busy = true; setTimeout(() => { world.busy = false; }, 80); await new Promise((r) => setTimeout(r, 120)); if (signal.aborted) throw new Error('Operation aborted.'); } });
  const { note } = await run([click]);
  assert.equal(world.sent.length, 0); assert.match(note, /may have been sent.*user used this window/);
});
await test('a check off the picture is refused, a fractional one still compares', async () => {
  reset(); await assert.rejects(run([type, { ...check, x: 5000 }, enter]), /outside/); await assert.rejects(run([type, { ...check, x: -5 }, enter]), /outside/);
  assert.equal(world.sent.length, 0);
  for (const y of [40.3, 40.5]) { reset({ onSend: () => { world.page = chat([], OTHER_NAME); } }); await run([type, { ...check, y }, enter]); assert.equal(names(), 'typeText'); }
});
await test('the end of a long name counts', async () => {
  const long = (tail) => chat([[400, 60, 330, 20, 0], ...glyphs(740, 60, tail)]);
  reset({ page: long(false) }); const seen = see();
  world.onSend = () => { world.page = long(true); };
  await m.runLiveSteps(seen, m.parseLiveSteps([type, { action: 'check', shown: 'Product planning group - Design', x: 580, y: 70 }, enter]), {});
  assert.equal(names(), 'typeText');
});
await test('two rows that swap places are noticed, a blinking caret is not', async () => {
  reset({ page: chat(glyphs(60, 400, false)) }); let seen = see(); world.page = chat(glyphs(60, 400, true));
  await m.runLiveSteps(seen, m.parseLiveSteps([{ action: 'click', x: 100, y: 410 }]), {});
  assert.equal(names(), '');
  reset(); seen = see(); world.page = chat([[100, 210, 2, 20, 0]]);
  await m.runLiveSteps(seen, m.parseLiveSteps([click]), {});
  assert.equal(names(), 'click');
});
await test('text is not typed into a page that came up during the click before it', async () => {
  for (const steps of [[click, type], [click, type, check, enter]]) { reset({ onSend: () => { world.page = other; } }); await run(steps); assert.equal(names(), 'click'); }
});
await test('the same call twice is sent once', async () => {
  reset(bubbles); m.setLiveSteps(true); const r = result(); m.rememberShown(r); const id = r.details.capture.stateId;
  await m.runLiveSteps(m.takeShown(id), m.parseLiveSteps([click]), {});
  assert.throws(() => m.takeShown(id), /already used/);
  assert.equal(m.takeShown('unknown'), undefined, 'other states keep the ordinary rules');
});
await test('a failed screenshot after sent steps still reports them', async () => {
  reset({ onSend: () => { m.liveTiming.freshMs = -1; world.onObserve = () => { throw new Error('capture failed'); }; } });
  m.liveTiming.freshWaitMs = 100;
  const { note } = await run([click, type]).finally(() => { m.liveTiming.freshMs = 300; m.liveTiming.freshWaitMs = 2000; }).catch((e) => ({ note: e.message }));
  assert.match(note, /sent 1 \(click/); assert.doesNotMatch(note, /screenshot is current/);
});
await test('a malformed action stops the call before anything is sent', async () => {
  reset(); assert.throws(() => m.parseLiveSteps([click, { action: 'keypress', keys: 'return' }]), /needs keys/);
});
await test('typing alone does not follow a click that was refused or taken over', async () => {
  reset({ execution: { outcome: 'didnt', error: { message: 'x' }, steps: [{ performed: { inputDispatch: 'none' } }] } });
  const first = await run([click]); m.rememberShown(first.result);
  reset(); await m.runLiveSteps(m.takeShown(first.result.details.capture.stateId), m.parseLiveSteps([type]), {});
  assert.equal(world.sent[0].x, undefined);
});
await test('one lost answer about the user does not end the call', async () => {
  let n_ = 0; reset(bubbles); const real = m.liveRuntime.userOnWindow; m.liveRuntime.userOnWindow = async () => { if (n_++ === 0) throw new Error('timeout'); return false; };
  await run([click, type]).finally(() => { m.liveRuntime.userOnWindow = real; }); assert.equal(names(), 'click typeText');
});
await test('no signal about the user means no input', async () => {
  reset({ noSignal: true }); await assert.rejects(run([click]), /No input sent/); assert.equal(world.sent.length, 0);
});

const store = (settings) => ({ getScopeSettings: () => settings, isPluginEnabledSync: () => true });
const spec = (settings) => JSON.stringify(m.buildToolProvider(store(settings)).tools().map((t) => [t.name, t.definition, t.capabilities]));
await test('off is the default, and off leaves every tool as it was', async () => {
  assert.equal(m.SETTINGS.fields.find((f) => f.key === m.LIVE_SETTING).default, false);
  assert.equal(spec({}), spec({ [m.LIVE_SETTING]: false }));
  assert.match(spec({}), /send exactly ONE action without ref/);
  assert.doesNotMatch(spec({}), /Live steps|"check"|"shown"/);
  m.setLiveSteps(false); reset();
  assert.equal(m.rememberShown(result()), '');
  const names_ = (s) => JSON.parse(s).map((t) => t[0]).join();
  assert.equal(names_(spec({ [m.LIVE_SETTING]: true })), names_(spec({})), 'on adds no tool');
  if (process.platform === 'darwin') assert.match(spec({ [m.LIVE_SETTING]: true }), /1 to 10 actions/);
});
console.log(failures.length ? `\n${failures.length} failed` : '\nlive steps: all passed');
process.exit(failures.length ? 1 : 0);
