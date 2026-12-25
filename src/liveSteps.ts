/**
 * Live steps (experimental, off by default, macOS): one act_ui call on a screenshot-only state may carry several actions.
 * The host's model plans them on one screenshot; this module sends them one at a time through the ordinary executor, so
 * the recovery ledger, draft guard, window lock and screen_locked handling all apply to every step.
 *
 * Before each step it compares a frame at most 300 ms old with the screenshot the model saw:
 * - a pointer step needs the picture around its point unchanged;
 * - the first step needs the whole window mostly unchanged;
 * - a step that submits (Return, or typed text with a line break) needs a `check` naming the recipient or title, whose
 *   place on screen still shows the same pixels.
 * A stop, a new user message, or the user's own input on that window voids every step not sent yet. Nothing is resent.
 */
import type { AgentToolResult, ExtensionContext } from './pi-compat.ts';
import type { ToolContext } from '@forsion/tangu-agent';
import { actReason, expectActSteps } from './actOutcome.ts';
import { decodeScreenshot } from './pixelInspection.ts';
import { executeAct, executeObserve, type UiAction } from './vendor/bridge.ts';
import { macosHelper } from './vendor/platform/macos/helper.ts';

export const LIVE_SETTING = 'live_steps';
export const supportsLiveSteps = (platform: NodeJS.Platform = process.platform): boolean => platform === 'darwin';

export interface CheckStep { action: 'check'; x: number; y: number; shown: string }
type LiveStep = UiAction | CheckStep;
const isCheck = (s: LiveStep): s is CheckStep => (s as { action: string }).action === 'check';

const MAX_STEPS = 10;
/** Average brightness of 50 × 34 cells. Limits measured on the prototype: the same page differs by 0–9 cells, a changed one by 267 or more. */
const COLS = 50, ROWS = 34;
const NOISE = 8, PAGE_CHANGED = 80, REPAINTED = 2.5;
/** Pixel box around a recipient name, compared per pixel because two short names can have the same average brightness. */
const NAME = { w: 220, h: 36, delta: 48, pixels: 12 };

/** Injected by the offline check. */
export const liveTiming = { freshMs: 300, freshWaitMs: 2000, pollMs: 100, quietMs: 800, quietWaitMs: 8000 };
export const liveRuntime = {
  observe: (root: string, ctx: ExtensionContext, signal?: AbortSignal) => executeObserve('', { root, mode: 'pixels' }, signal, undefined, ctx),
  act: (stateId: string, action: UiAction, ctx: ExtensionContext, signal?: AbortSignal) => executeAct('', { stateId, actions: [action] }, signal, undefined, ctx),
  /** Is the user giving input to this window right now? Throws when the helper cannot tell. */
  userOnWindow: async (target: { pid: number; windowId: number }) =>
    (await macosHelper.command<{ active: boolean }>('userInput', { ...target }, { timeoutMs: 1000 })).active === true,
  now: () => Date.now(),
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Shot = Parameters<typeof decodeScreenshot>[0];
export interface Frame { width: number; height: number; data: Uint8Array; grid: Float32Array }
export function toFrame(image: Shot): Frame {
  const { data, width, height } = decodeScreenshot(image);
  const grid = new Float32Array(COLS * ROWS), count = new Uint32Array(COLS * ROWS);
  for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) {
    const cell = ((y * ROWS / height) | 0) * COLS + ((x * COLS / width) | 0), i = (y * width + x) * 4;
    grid[cell] += 0.3 * data[i] + 0.59 * data[i + 1] + 0.11 * data[i + 2];
    count[cell]++;
  }
  for (let i = 0; i < grid.length; i++) grid[i] /= count[i] || 1;
  return { width, height, data, grid };
}
export const cellsChanged = (a: Frame, b: Frame, limit: number): number => a.grid.reduce((n, v, i) => n + (Math.abs(v - b.grid[i]) > limit ? 1 : 0), 0);

/** 5 × 3 cells around a point given in `a`'s pixels. */
export function pointChanged(a: Frame, b: Frame, x: number, y: number): boolean {
  const cx = Math.floor(x * COLS / a.width), cy = Math.floor(y * ROWS / a.height);
  for (let row = Math.max(0, cy - 1); row <= Math.min(ROWS - 1, cy + 1); row++) {
    for (let col = Math.max(0, cx - 2); col <= Math.min(COLS - 1, cx + 2); col++) {
      if (Math.abs(a.grid[row * COLS + col] - b.grid[row * COLS + col]) > NOISE) return true;
    }
  }
  return false;
}
/** The recipient's name as drawn. Frames of different sizes cannot be compared pixel by pixel, so they count as changed. */
export function nameChanged(a: Frame, b: Frame, x: number, y: number): boolean {
  if (a.width !== b.width || a.height !== b.height) return true;
  let changed = 0;
  for (let row = Math.max(0, y - NAME.h / 2); row < Math.min(a.height, y + NAME.h / 2); row++) {
    for (let col = Math.max(0, x - NAME.w / 2); col < Math.min(a.width, x + NAME.w / 2); col++) {
      const i = (row * a.width + col) * 4;
      const apart = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
      if (apart > NAME.delta && ++changed > NAME.pixels) return true;
    }
  }
  return false;
}

interface Details {
  pixelsOnly?: boolean;
  root?: { ref?: string };
  target?: { pid?: number; windowId?: number };
  capture?: { stateId?: string; timestamp?: number };
  execution?: { outcome?: string; error?: { code?: string; message?: string }; rootDelta?: Array<{ change?: string; pid?: number }>; performed?: { inputDispatch?: string } };
}
interface Seen { root: string; pid: number; windowId: number; stateId: string; image: Shot }

/** Screenshots shown to the model, by state id. The steps of a call are compared with the exact picture they were planned on. */
const shown = new Map<string, Seen>();
const seenOf = (result: AgentToolResult): Seen | undefined => {
  const d = result.details as Details | undefined;
  const image = result.content.find((c) => c.type === 'image');
  if (!d?.pixelsOnly || image?.type !== 'image' || !d.root?.ref || !d.target?.pid || !d.target.windowId || !d.capture?.stateId) return undefined;
  return { root: d.root.ref, pid: d.target.pid, windowId: d.target.windowId, stateId: d.capture.stateId, image };
};
let enabled = false;
export const setLiveSteps = (on: boolean): void => { enabled = on; if (!on) { shown.clear(); carets.clear(); } };
/** Returns the line to add to the result the model reads. */
export function rememberShown(result: AgentToolResult): string {
  const seen = enabled ? seenOf(result) : undefined;
  if (!seen) return '';
  shown.set(seen.stateId, seen);
  if (shown.size > 6) shown.delete(shown.keys().next().value!);
  return LIVE_STATE_NOTE;
}
export const shownState = (stateId: unknown): Seen | undefined => typeof stateId === 'string' ? shown.get(stateId.trim()) : undefined;

/** Where the last click of a call landed, by the state that call returned. Typing alone in the next call goes there. */
const carets = new Map<string, { x: number; y: number }>();

const submits = (s: LiveStep): boolean => !isCheck(s) && (
  (s.action === 'keypress' && (s.keys ?? []).some((k) => /(?:^|[+])(return|enter)$/i.test(String(k).trim()))) ||
  (s.action === 'typeText' && /[\r\n]/.test(s.text ?? '')));
const pointing = (s: UiAction): boolean => s.action === 'click' || s.action === 'scroll';

/** Calls this module handles. Anything else, such as a drag, keeps the ordinary one-action rule. */
export const isLiveCall = (args: Record<string, unknown>): boolean => args.expect === undefined && Array.isArray(args.actions)
  && args.actions.some((a) => ['check', 'click', 'scroll', 'typeText', 'keypress'].includes(String(a?.action)));

export function parseLiveSteps(actions: unknown): LiveStep[] {
  if (!Array.isArray(actions) || !actions.length || actions.length > MAX_STEPS) throw new Error(`No input sent. Pass 1 to ${MAX_STEPS} actions.`);
  return actions.map((a: Record<string, unknown>, i) => {
    const at = Number.isFinite(a?.x) && Number.isFinite(a?.y);
    if (a?.action === 'check') {
      if (!at || typeof a.shown !== 'string' || !a.shown.trim()) throw new Error('No input sent. A check needs shown (the name exactly as drawn) and the x and y of that name in the screenshot.');
      return a as unknown as CheckStep;
    }
    if (!['click', 'scroll', 'typeText', 'keypress'].includes(String(a?.action))) throw new Error(`No input sent. Action ${i + 1} cannot be part of a sequence. Send it alone.`);
    if ((a.action === 'click' || a.action === 'scroll') && !at) throw new Error(`No input sent. Action ${i + 1} needs x and y from the screenshot.`);
    return a as unknown as UiAction;
  });
}

const label = (s: LiveStep, i: number): string => `${i + 1} (${isCheck(s) ? 'check' : s.action}${'x' in s && s.x !== undefined ? ` at ${s.x},${s.y}` : ''})`;

export interface LiveRun { note: string; result: AgentToolResult }

/** `stop` ends the run. `turn` fires when the user sends another message while this call is running. */
export async function runLiveSteps(seen: Seen, steps: LiveStep[], ctx: ExtensionContext, stop?: AbortSignal, turn?: AbortSignal): Promise<LiveRun> {
  const { now } = liveRuntime;
  const before = toFrame(seen.image);
  const target = { pid: seen.pid, windowId: seen.windowId };
  const signals = [stop, turn].filter((s): s is AbortSignal => !!s);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  let last = undefined as AgentToolResult | undefined, frame = undefined as Frame | undefined, stateId = '', at = 0;
  let touched = false as boolean, blind = false as boolean, watching = true;
  const poll = async () => {
    try { if (await liveRuntime.userOnWindow(target)) touched = true; } catch { blind = true; }
  };
  const take = (result: AgentToolResult, when: number): Frame | undefined => {
    const next = seenOf(result);
    if (!next || next.pid !== seen.pid || next.windowId !== seen.windowId) return undefined;
    last = result; stateId = next.stateId; at = when;
    return frame = toFrame(next.image);
  };
  const observe = async (with_?: AbortSignal) => { const when = now(); return take(await liveRuntime.observe(seen.root, ctx, with_), when); };
  const fresh = async () => {
    const until = now() + liveTiming.freshWaitMs;
    while (!frame || now() - at > liveTiming.freshMs) {
      if (now() > until) return false;
      try { if (!await observe(signal)) return false; } catch (error) { if (signal?.aborted) return true; if (now() > until) throw error; await sleep(liveTiming.pollMs); }
    }
    return true;
  };

  const sent: string[] = [];
  let index = 0, reason = '', uncertain = false, check: CheckStep | undefined;
  let caret = carets.get(seen.stateId);
  const interrupted = () => {
    if (stop?.aborted) return 'the run was stopped';
    if (turn?.aborted) return 'the user sent a new message. Read it before doing anything else';
    if (touched) return 'the user used this window';
    if (blind) return 'the helper could not tell whether the user is using this window';
    return '';
  };
  await poll();
  if (blind) throw new Error('No input sent. This helper cannot tell whether the user is using the window. Restart Forsion to update the helper, or turn off Live steps in Computer Use settings.');
  const watcher = (async () => { for (;;) { await sleep(liveTiming.pollMs); if (!watching) return; await poll(); } })();
  try {
    for (; index < steps.length; index++) {
      const step = steps[index];
      if (isCheck(step)) { check = step; continue; }
      if (reason = interrupted()) break;
      if (submits(step) && !check) { reason = 'a step that submits needs a check of the recipient or title after the last click. Compare the name on screen letter by letter with the one asked for'; break; }
      const settled = frame;
      if (!await fresh()) { reason = 'no fresh screenshot of this window was available to compare with'; break; }
      if (reason = interrupted()) break;
      const scale = frame!.width / before.width;
      if (Math.abs(frame!.height / before.height - scale) > 0.01) { reason = 'the window changed size'; break; }
      // Nothing has been sent since `settled`, so a change of this size came from somewhere else, or a page is still loading.
      if (cellsChanged(settled ?? before, frame!, NOISE) >= PAGE_CHANGED) { reason = 'the window shows something else now'; break; }
      const { x, y } = step;
      if (pointing(step) && pointChanged(before, frame!, x!, y!)) { reason = 'the screen changed at that point'; break; }
      if (submits(step) && nameChanged(before, frame!, check!.x, check!.y)) { reason = `the place that showed "${check!.shown.slice(0, 80)}" changed since the screenshot`; break; }
      if (pointing(step)) { check = undefined; caret = step.action === 'click' ? { x: x!, y: y! } : caret; }
      // Keys go to the point the sequence clicked last. The helper still verifies the window's keyboard focus.
      const point = x !== undefined && y !== undefined ? { x, y } : step.action === 'typeText' || step.action === 'keypress' ? caret : undefined;
      const input: UiAction = { ...step, ...(point ? { x: Math.round(point.x * scale), y: Math.round(point.y * scale) } : {}),
        ...(step.scrollX !== undefined ? { scrollX: Math.round(step.scrollX * scale) } : {}), ...(step.scrollY !== undefined ? { scrollY: Math.round(step.scrollY * scale) } : {}) };
      const picture = frame!;
      let result: AgentToolResult;
      try { result = await liveRuntime.act(stateId, input, ctx, signal); }
      catch (error) {
        if (!signal?.aborted) throw withReport(error, sent, steps, index);
        uncertain = true; reason = interrupted(); break;
      }
      const execution = (result.details as Details | undefined)?.execution;
      if (execution?.performed?.inputDispatch === 'none') { last = result; reason = execution.error?.message ?? 'the helper did not send it'; break; }
      sent.push(label(step, index));
      const captured = take(result, now());
      if (!captured) last = result;
      const rest = steps.slice(index + 1).some((s) => !isCheck(s));
      if (!rest) { index++; break; }
      const failed = execution?.error?.message ?? (execution?.outcome === 'didnt' ? `action ${index + 1} had no effect` : '');
      const opened = execution?.rootDelta?.some((d) => d.pid === seen.pid && d.change === 'appeared');
      // Typed text must be visible before anything can submit it.
      const unseen = step.action === 'typeText' && execution?.outcome !== 'worked' && (!captured || cellsChanged(picture, captured, REPAINTED) < 1);
      const why = failed || (!captured ? 'the window gave no new screenshot' : opened ? 'a new window opened' : unseen ? 'the typed text is not visible' : '');
      if (opened) caret = undefined;
      if (why) { index++; reason = why; break; }
    }
  } finally { watching = false; await watcher; expectActSteps(steps.filter((s) => !isCheck(s)).length); }

  stop?.throwIfAborted();
  const left = steps.map((s, i) => [s, i] as const).slice(uncertain ? index + 1 : index).filter(([s]) => !isCheck(s)).map(([s, i]) => label(s, i));
  const parts = [`Live steps: sent ${sent.length ? sent.join(', ') : 'nothing'}.`];
  if (uncertain) parts.push(`Action ${label(steps[index], index)} was interrupted and may have been sent. Do not repeat it blindly.`);
  if (reason) {
    parts.push(`Stopped because ${reason.replace(/\.\s*$/, '')}.`);
    if (left.length) parts.push(`NOT sent: ${left.join(', ')}.`);
    if (turn?.aborted) actReason('cancelled');
    if (touched && !turn?.aborted) {
      const free = await quiet(target, signal);
      parts.push(free ? 'The user has stopped.' : 'The user is still using this window. Ask them to say when it is free.');
    }
    // The model plans its next steps on this picture, so take it after everything has settled.
    await observe(stop).catch(() => undefined);
    parts.push('The attached screenshot is current. Continue from it and do not repeat a step that was sent.');
  }
  if (!last) await observe(stop);
  const final = last && seenOf(last);
  if (final && frame && caret) {
    const scale = frame.width / before.width;
    carets.set(final.stateId, { x: caret.x * scale, y: caret.y * scale });
    if (carets.size > 6) carets.delete(carets.keys().next().value!);
  }
  return { note: parts.join(' '), result: last! };
}

/** The executor refused or failed. Keep its error, and say what came before it. */
function withReport(error: unknown, sent: string[], steps: LiveStep[], index: number): unknown {
  if (error instanceof Error && steps.filter((s) => !isCheck(s)).length > 1) {
    const left = steps.map((s, i) => [s, i] as const).slice(index + 1).filter(([s]) => !isCheck(s)).map(([s, i]) => label(s, i));
    error.message += ` [Live steps: sent ${sent.length ? sent.join(', ') : 'nothing'}. This error is about action ${label(steps[index], index)}.${left.length ? ` NOT sent: ${left.join(', ')}.` : ''}]`;
  }
  return error;
}

async function quiet(target: { pid: number; windowId: number }, signal?: AbortSignal): Promise<boolean> {
  const until = liveRuntime.now() + liveTiming.quietWaitMs;
  let since = liveRuntime.now();
  while (liveRuntime.now() < until && !signal?.aborted) {
    if (await liveRuntime.userOnWindow(target).catch(() => true)) since = liveRuntime.now();
    else if (liveRuntime.now() - since >= liveTiming.quietMs) return true;
    await sleep(liveTiming.pollMs);
  }
  return false;
}

export const LIVE_RULES = 'When the state says Screenshot only, send 1 to 10 actions planned on that one screenshot. They run in order, and each is compared with the screenshot before it is sent. '
  + 'Chain an action only if its target is already visible and the actions before it will not move or replace that target. An action that opens another page or loads something must be the last one: read the returned screenshot before continuing. '
  + 'typeText and keypress without coordinates go to the point clicked last in the same call. '
  + 'Before every Return, add {action:"check", shown, x, y}: the recipient or title exactly as this screenshot draws it, and the point where it is drawn. Compare it letter by letter with the one asked for, because similar names are different people. If it differs, open the right one instead. One check covers later Returns until the next click. '
  + 'If the user uses the window or sends a message, the remaining actions are dropped and the result says which. ';
const LIVE_STATE_NOTE = '\nLive steps: you may send several actions planned on this screenshot in one act_ui call.';
export const checkAction = { type: 'object', properties: {
  action: { const: 'check' },
  shown: { type: 'string', description: 'Recipient or title exactly as drawn in this screenshot' },
  x: { type: 'number', description: 'Center of that name in the screenshot' }, y: { type: 'number' },
}, required: ['action', 'shown', 'x', 'y'] };
