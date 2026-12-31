/**
 * Live steps (experimental, off by default, macOS): one act_ui call on a screenshot-only state may carry several actions.
 * The host's model plans them on one screenshot; this module sends them one at a time through the ordinary executor, so
 * the recovery ledger, draft guard, window lock and screen_locked handling all apply to every step.
 *
 * Before each step it compares a recent frame with the screenshot the model saw:
 * - a pointer step needs the picture around its point unchanged;
 * - the first step, and a pointer step after any other step, need the whole window mostly unchanged;
 * - a step covered by a `check` needs the name in it unchanged. Typing and keys without one need the whole window mostly unchanged;
 * - a step that may submit needs a `check` since the last click: Return, typed text with a line break, and any click while
 *   text typed through this module may still be waiting to be sent, because that click can be a Send button.
 * A stop, a new user message, or the user's own input on that window voids every step not sent yet. So does anyone else's
 * typing, click or scroll in that window since the screenshot the model saw, even when the picture looks the same. The
 * executor refuses such a step too, but only counts from the newest observation, and this module takes one before each step.
 * A screenshot is used by one call only, so repeating a call cannot send its steps twice.
 */
import type { AgentToolResult, ExtensionContext } from './pi-compat.ts';
import type { ToolContext } from '@forsion/tangu-agent';
import { readVoiceScreen } from './voiceScreen.ts';
import { actReason, expectActSteps, nativeRefusedBeforeInput } from './actOutcome.ts';
import { decodeBaseline } from './fastJpeg.ts';
import { decodeScreenshot } from './pixelInspection.ts';
import { currentOverlayRunId } from './overlayState.ts';
import { executeAct, executeObserve, type UiAction } from './vendor/bridge.ts';
import { isMissingBackgroundPoint } from './vendor/actions.ts';
import { nativeCaptureStart } from './vendor/outline.ts';
import { HelperTransportError, macosHelper } from './vendor/platform/macos/helper.ts';

export const secretLabel = /\b(password|passcode|pin|secret|verification code|api key|otp)\b|密码|密钥|验证码|口令/i;
export const LIVE_SETTING = 'live_steps';
export const supportsLiveSteps = (platform: NodeJS.Platform = process.platform): boolean => platform === 'darwin';

export interface CheckStep { action: 'check'; x: number; y: number; shown: string }
export type LiveStep = UiAction | CheckStep;
export const isCheck = (s: LiveStep): s is CheckStep => (s as { action: string }).action === 'check';

const MAX_STEPS = 10;
/** Average brightness of 50 × 34 cells. In the Melody and Chatter stand-ins the same page differs by 0–9 cells, a changed one by 267 or more. */
const COLS = 50, ROWS = 34;
const NOISE = 8, PAGE_CHANGED = 80, REPAINTED = 2.5;
/** Changed text can keep the average brightness of a cell, so points and names are also compared per pixel. */
const PIXEL = { delta: 48, count: 12 };
/** A blinking text caret is this narrow at most, in screenshot pixels. */
const CARET_WIDTH = 6;
/** Half the height and the least half width of the box compared around a name. Longer names get a wider box. */
const NAME = { halfHeight: 18, halfWidth: 110 };

/** Injected by the offline check. */
export const liveTiming = { freshMs: 300, freshWaitMs: 2000, pollMs: 100, quietMs: 800, quietWaitMs: 8000 };
interface Activity { active: boolean; used?: boolean; since?: number; windows?: number[] }
const validWindows = (ids: unknown): ids is number[] =>
  Array.isArray(ids) && ids.every(id => Number.isSafeInteger(id) && id > 0);
export const liveRuntime = {
  readVoiceScreen,
  observe: (root: string, ctx: ExtensionContext, signal?: AbortSignal) => executeObserve('', { root, mode: 'pixels' }, signal, undefined, ctx),
  act: (stateId: string, action: UiAction, ctx: ExtensionContext, signal?: AbortSignal) => executeAct('', { stateId, actions: [action] }, signal, undefined, ctx),
  /**
   * `active`: is the user giving input to this window right now? `used`: did anyone but this run use it since then?
   * `since` is the id of an observation, or the time an earlier answer gave for it: the helper keeps only the last few
   * observations. Throws when the helper cannot tell.
   */
  userOnWindow: async (target: { pid: number; windowId: number }, since?: string | number, withWindows = false): Promise<Activity> => {
    const answer = await macosHelper.command<Activity>('userInput', { ...target, runId: currentOverlayRunId(),
      ...(withWindows ? { windows: true, voiceSession: true } : {}),
      ...(typeof since === 'string' ? { lookId: since } : { since }) }, { timeoutMs: 1000 });
    if (typeof answer.active !== 'boolean' || (since !== undefined && (typeof answer.used !== 'boolean' || !Number.isFinite(answer.since) ||
        (typeof since === 'number' && answer.since !== since)))) throw new Error('The helper cannot tell whether this window was used.');
    return answer;
  },
  /** Ids of the app's windows on screen, without menus and small panels. undefined = the helper cannot tell. */
  windows: async (target: { pid: number; windowId: number }, voice?: true | string): Promise<number[] | undefined> => {
    const { windows } = await macosHelper.command<{ windows?: number[] }>('userInput', {
      ...target, runId: currentOverlayRunId(), windows: true,
      ...(voice ? { voiceSession: true, voiceLookId: typeof voice === 'string' ? voice : undefined } : {}),
    }, { timeoutMs: 1000 });
    if (!voice) return windows;
    return validWindows(windows) ? windows : undefined;
  },
  now: () => Date.now(),
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Shot = Parameters<typeof decodeScreenshot>[0];
export interface Frame { width: number; height: number; data: Uint8Array; grid: Float32Array }
export function toFrame(image: Shot): Frame {
  const { data, width, height } = (image.mimeType === 'image/jpeg' ? decodeBaseline(Buffer.from(image.data, 'base64')) : undefined) ?? decodeScreenshot(image);
  const grid = new Float32Array(COLS * ROWS), count = new Uint32Array(COLS * ROWS);
  const column = Uint8Array.from({ length: width }, (_, x) => x * COLS / width);
  for (let y = 0; y < height; y += 2) {
    const row = ((y * ROWS / height) | 0) * COLS;
    for (let x = 0, i = y * width * 4; x < width; x += 2, i += 8) {
      const cell = row + column[x];
      grid[cell] += 0.3 * data[i] + 0.59 * data[i + 1] + 0.11 * data[i + 2];
      count[cell]++;
    }
  }
  for (let i = 0; i < grid.length; i++) grid[i] /= count[i] || 1;
  return { width, height, data, grid };
}
export const cellsChanged = (a: Frame, b: Frame, limit: number): number => a.grid.reduce((n, v, i) => n + (Math.abs(v - b.grid[i]) > limit ? 1 : 0), 0);

const sameSize = (a: Frame, b: Frame): boolean => a.width === b.width && a.height === b.height;
function compatibleSize(a: Frame, b: Frame): boolean {
  if (sameSize(a, b)) return true;
  if (Math.abs(b.width / a.width - b.height / a.height) > 0.01) return false;
  // A change of resolution scales both axes. The helper truncates the short edge, so allow less
  // than one pixel of error when projecting it onto the smaller screenshot.
  if ((a.width - b.width) * (a.height - b.height) <= 0) return false;
  return Math.abs(a.width * b.height - b.width * a.height) < Math.max(a.width, a.height, b.width, b.height);
}
function pixel(value: number, from: number, to: number): number {
  const rounded = Math.round(value * to / from);
  return value < from && rounded === to ? to - 1 : rounded;
}
const mapPoint = (p: { x: number; y: number }, from: Frame, to: Frame) => ({
  x: pixel(p.x, from.width, to.width), y: pixel(p.y, from.height, to.height),
});

/** Keep a field position across resolutions only while both images describe the same layout. */
export function carriedPoint(point: { x: number; y: number }, from: Frame, to: Frame) {
  return compatibleSize(from, to) ? mapPoint(point, from, to) : undefined;
}

/** Per pixel. Returns the width of the area that differs, 0 when too few pixels differ to matter. */
function changedWidth(a: Frame, b: Frame, left: number, top: number, right: number, bottom: number): number {
  const scaled = !sameSize(a, b);
  let count = 0, min = Infinity, max = -1;
  for (let row = Math.max(0, Math.floor(top)); row < Math.min(a.height, bottom); row++) {
    const targetRow = scaled ? pixel(row, a.height, b.height) * b.width : 0;
    for (let col = Math.max(0, Math.floor(left)); col < Math.min(a.width, right); col++) {
      const i = (row * a.width + col) * 4;
      const j = scaled ? (targetRow + pixel(col, a.width, b.width)) * 4 : i;
      if (Math.max(Math.abs(a.data[i] - b.data[j]), Math.abs(a.data[i + 1] - b.data[j + 1]), Math.abs(a.data[i + 2] - b.data[j + 2])) <= PIXEL.delta) continue;
      count++;
      if (col < min) min = col;
      if (col > max) max = col;
    }
  }
  return count > PIXEL.count ? max - min + 1 : 0;
}

/** Compare 5 × 3 cells around a point in `a`'s pixels. Sample at the lower resolution to avoid counting a pixel twice. */
export function pointChanged(a: Frame, b: Frame, x: number, y: number): boolean {
  if (!compatibleSize(a, b)) return true;
  const cx = Math.floor(x * COLS / a.width), cy = Math.floor(y * ROWS / a.height);
  const [small, large] = a.width <= b.width ? [a, b] : [b, a];
  const w = small.width / COLS, h = small.height / ROWS;
  const width = changedWidth(small, large, (cx - 2) * w, (cy - 1) * h, (cx + 3) * w, (cy + 2) * h);
  if (width) return !sameSize(a, b) || width > CARET_WIDTH;
  for (let row = Math.max(0, cy - 1); row <= Math.min(ROWS - 1, cy + 1); row++) {
    for (let col = Math.max(0, cx - 2); col <= Math.min(COLS - 1, cx + 2); col++) {
      if (Math.abs(a.grid[row * COLS + col] - b.grid[row * COLS + col]) > NOISE) return true;
    }
  }
  return false;
}
/** The recipient's name as drawn. The box is wide enough for the whole name at 36 px, even when the point is at one end of it. */
export function nameChanged(a: Frame, b: Frame, check: Pick<CheckStep, 'x' | 'y' | 'shown'>): boolean {
  if (!sameSize(a, b)) return true;
  const em = [...check.shown].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e7f ? 1 : 0.62), 0);
  const half = Math.max(NAME.halfWidth, em * NAME.halfHeight * 2);
  return changedWidth(a, b, check.x - half, check.y - NAME.halfHeight, check.x + half, check.y + NAME.halfHeight) > 0;
}

interface Details {
  pixelsOnly?: boolean;
  root?: { ref?: string };
  target?: { pid?: number; windowId?: number; bundleId?: string };
  capture?: { stateId?: string; timestamp?: number; [nativeCaptureStart]?: number };
  lookId?: string;
  execution?: Execution;
}
interface Execution {
  outcome?: string;
  frameChange?: string;
  error?: { code?: string; message?: string };
  rootDelta?: Array<{ change?: string; pid?: number }>;
  performed?: { inputDispatch?: string; verification?: string; delivery?: string };
  steps?: Execution[];
}
/** The ordinary path reports the receipt on the step, a headless batch also on the whole call. */
function dispatched(e?: Execution): string | undefined {
  const batch = e?.performed?.inputDispatch;
  return batch === 'unknown' ? batch : e?.steps?.[0]?.performed?.inputDispatch ?? batch;
}
export interface Seen { root: string; pid: number; windowId: number; stateId: string; lookId: string; image: Shot }

/** Screenshots shown to the model, by state id. The steps of a call are compared with the exact picture they were planned on. */
const shown = new Map<string, Seen>();
/** Ids handed out with a Live steps offer, kept after the picture is used or dropped. */
const offered = new Set<string>();
const cap = (box: { size: number; keys(): IterableIterator<string>; delete(key: string): boolean }, max: number) => { if (box.size > max) box.delete(box.keys().next().value!); };
export const seenOf = (result: AgentToolResult): Seen | undefined => {
  const d = result.details as Details | undefined;
  const image = result.content.find((c) => c.type === 'image');
  if (!d?.pixelsOnly || image?.type !== 'image' || !d.root?.ref || !d.target?.pid || !d.target.windowId || !d.capture?.stateId || !d.lookId) return undefined;
  // Native Chrome takes keys only through a click in the same call, which single-action steps cannot give it.
  if (d.target.bundleId === 'com.google.Chrome') return undefined;
  return { root: d.root.ref, pid: d.target.pid, windowId: d.target.windowId, stateId: d.capture.stateId, lookId: d.lookId, image };
};
let enabled = false, offer = '';
/** `extra` is what a result offers besides Live steps. */
export const setLiveSteps = (on: boolean, extra = ''): void => { enabled = on; offer = extra; if (!on) { shown.clear(); carets.clear(); offered.clear(); drafts.clear(); submitted.clear(); } };
/** Returns the line to add to the result the model reads. */
export function rememberShown(result: AgentToolResult): string {
  const seen = enabled ? seenOf(result) : undefined;
  if (!seen) return '';
  shown.set(seen.stateId, seen);
  offered.add(seen.stateId);
  cap(shown, 24); cap(offered, 2000);
  return LIVE_STATE_NOTE + offer;
}
const used = (): Error => { actReason('stale_state'); return new Error('No input sent. This screenshot was already used by another call or is too old. Observe the window again and plan on the new screenshot.'); };
/** The picture a call was planned on. undefined = not a Live steps state, so the ordinary rules apply. `runLiveSteps` uses it up. */
export function shownFor(stateId: unknown): Seen | undefined {
  const id = typeof stateId === 'string' ? stateId.trim() : '';
  const seen = shown.get(id);
  if (!seen && offered.has(id)) throw used();
  return seen;
}

/** Where the last click of a call landed, by the state that call returned. Typing alone in the next call goes there. */
const carets = new Map<string, { x: number; y: number }>();
/** Windows where a call typed text and nothing has submitted it since. Kept by window, because the model may observe it again in between. */
// Identify the writer so a late refusal cannot remove another call's draft.
const drafts = new Map<string, symbol>();

/** Until another edit, a second Return or a click at the same point could repeat the submission. */
const submitted = new Map<string, { name: string; x?: number; y?: number }>();
const chord = (key: string) => key.split('+').map(k => k.trim().toLowerCase()).filter(Boolean).join('+');
const submissionCount = (s: UiAction) => s.action === 'keypress'
  ? (s.keys ?? []).filter(k => /(?:^|\+)(?:return|enter)$/.test(chord(k))).length
  : s.action === 'typeText' ? (s.text?.match(/\r\n?|\n/g)?.length ?? 0) : 0;
const submits = (s: UiAction) => submissionCount(s) > 0;
const repeated = (s: UiAction, check: CheckStep | undefined, last: ReturnType<typeof submitted.get>) =>
  !!last && (submits(s) || s.action === 'click' && (
    (last.x !== undefined && Math.hypot(last.x - s.x!, last.y! - s.y!) < 16) ||
    check && (last.name === check.shown || /^(send|submit|发送|提交)$/i.test(check.shown))));
const NEW_TEXT = 'a second submit requires newly typed text and a new check';
/** Leaves text that a later Return or click could send. */
const writes = (s: UiAction): boolean => (s.action === 'typeText' && !!s.text && !/[\r\n]$/.test(s.text ?? '')) ||
  (s.action === 'keypress' && (s.keys ?? []).some((k) => /^.$|[+]v$/iu.test(chord(k))));
/** Why a step may not go out without a `check`, or ''. */
const lacksCheck = (s: UiAction, draft: boolean): string => !submits(s) && !(s.action === 'click' && draft) ? ''
  : `${s.action === 'click' ? 'a click after typing can send the text, so it' : 'a step that submits'} needs a check of the recipient or title after the last click. Compare the name on screen letter by letter with the one asked for`;
/** The executor's answer to keys without a point when the window has no known caret. It comes before any input. */
export const NO_FOCUS = 'has no focus to follow. No input sent.';
const REUSABLE = 'Nothing was sent, so this screenshot and its stateId still work.';
const pointing = (s: UiAction): boolean => s.action === 'click' || s.action === 'scroll';

/** Calls this module handles. Anything else, such as a drag, keeps the ordinary one-action rule. */
export const isLiveCall = (args: Record<string, unknown>): boolean => args.expect === undefined && Array.isArray(args.actions)
  && args.actions.some((a) => ['check', 'click', 'scroll', 'typeText', 'keypress'].includes(String(a?.action)));

/** The ordinary path does not know `check`, so a call that has one must not reach it. */
export function refuseCheck(args: Record<string, unknown>): void {
  if (!Array.isArray(args.actions) || !args.actions.some((a) => a?.action === 'check')) return;
  throw new Error('No input sent. ' + (args.expect !== undefined ? 'A check cannot be combined with expect. Omit expect.'
    : 'A check works only on a stateId whose result offered Live steps. Observe the window with mode "pixels" and plan on that screenshot. If that result does not offer Live steps either, send one action without check.'));
}

export function parseLiveSteps(actions: unknown): LiveStep[] {
  if (!Array.isArray(actions) || !actions.length || actions.length > 20 || actions.filter(a => a?.action !== 'check').length > MAX_STEPS) throw new Error(`No input sent. Pass 1 to ${MAX_STEPS} actions and at most 20 entries including checks.`);
  if (!actions.some((a) => a?.action !== 'check')) throw new Error(`No input sent. A check sends nothing by itself. Put it in the same call, before the action it protects. ${REUSABLE}`);
  return actions.map((a: Record<string, unknown>, i) => {
    const at = Number.isFinite(a?.x) && Number.isFinite(a?.y);
    if (a?.action === 'check') {
      if (!at || typeof a.shown !== 'string' || !a.shown.trim()) throw new Error('No input sent. A check needs shown (the name exactly as drawn) and the x and y of that name in the screenshot.');
      return a as unknown as CheckStep;
    }
    if (!['click', 'scroll', 'typeText', 'keypress'].includes(String(a?.action))) throw new Error(`No input sent. Action ${i + 1} cannot be part of a sequence. Send it alone.`);
    if (a.action === 'typeText' && typeof a.text !== 'string') throw new Error(`No input sent. Action ${i + 1} needs text.`);
    if (a.action === 'keypress' && !(Array.isArray(a.keys) && a.keys.length && a.keys.every((k) => typeof k === 'string'))) throw new Error(`No input sent. Action ${i + 1} needs keys, a list such as ["return"].`);
    if ((a.action === 'click' || a.action === 'scroll') && !at) throw new Error(`No input sent. Action ${i + 1} needs x and y from the screenshot.`);
    if (submissionCount(a as unknown as UiAction) > 1) throw new Error('No input sent. Only one submit per action is allowed. Each needs a new check.');
    return a as unknown as UiAction;
  });
}

const label = (s: LiveStep, i: number): string => `${i + 1} (${isCheck(s) ? 'check' : s.action}${'x' in s && s.x !== undefined ? ` at ${s.x},${s.y}` : ''})`;

/** `reason`: why the rest was dropped. `uncertain`: a step may have been sent. `opened`: a step opened another window. `taken`: wait for the user before continuing. */
export interface LiveRun {
  note: string; result: AgentToolResult; reason: string; uncertain: boolean; taken: boolean; touched: boolean;
  opened: boolean; canFinish: boolean; unconfirmedSubmit: boolean;
  quietClick?: { x: number; y: number };
  targetMoved?: boolean;
  pictureUnavailable?: boolean;
}
export interface LiveFeed {
  voice?: boolean;
  deadline?: number;
  more: () => Promise<LiveStep | undefined>;
  /** Read notes and a terminal line only. A replacement page invalidates every pending input. */
  tail: () => Promise<void>;
  sent: (index: number) => void;
  dispatch?: (at: number) => void;
  /** Timings only. These describe the most recent pre-input read when optional live tracing is enabled. */
  pictureTiming?: { reads: number; beforeCaptureMs?: number; atReadMs?: number; finalPollMs?: number; atCheckMs?: number };
  sameWindows?: (current: number[]) => Promise<boolean>;
  requestedTrackPress?: (step: LiveStep) => boolean;
  requireSameStart?: boolean;
  recheck?: Promise<{ started: number; result: AgentToolResult } | undefined>;
  uncertain?: (index: number) => void;
  cancel: () => void;
  frameOf: (image: Shot) => Frame;
}

/** `stop` ends the run. `turn` fires when the user sends another message while this call is running. */
export async function runLiveSteps(seen: Seen, steps: LiveStep[], ctx: ExtensionContext, stop?: AbortSignal, turn?: AbortSignal, feed?: LiveFeed): Promise<LiveRun> {
  const { now } = liveRuntime;
  const decode = feed?.frameOf ?? toFrame;
  const before = decode(seen.image);
  for (const [i, s] of steps.entries()) {
    if ('x' in s && s.x !== undefined && !(s.x >= 0 && s.x < before.width && s.y! >= 0 && s.y! < before.height)) throw new Error(`No input sent. The point of action ${i + 1} is outside the ${before.width}x${before.height} screenshot.`);
  }
  const target = { pid: seen.pid, windowId: seen.windowId }, windowKey = `${seen.pid}:${seen.windowId}`;
  // Also ends a step that is still waiting to be sent when the user takes over.
  const halt = new AbortController();
  if (feed) halt.signal.addEventListener('abort', feed.cancel, { once: true });
  const signal = AbortSignal.any([halt.signal, ...[stop, turn].filter((s): s is AbortSignal => !!s)]);
  let decoded = { data: seen.image.data, frame: before };
  let last = undefined as AgentToolResult | undefined, frame = undefined as Frame | undefined, stateId = '', at = 0;
  let touched = false as boolean, others = false as boolean, misses = 0 as number, watching = true;
  let since: string | number = seen.lookId;
  const poll = async (withWindows = false): Promise<Activity | undefined> => {
    try {
      const answer = await liveRuntime.userOnWindow(target, since, withWindows);
      misses = 0;
      since = answer.since!;
      if (answer.active) touched = true;
      if (answer.used) others = true;
      if (touched || others) halt.abort(new Error('Someone else is using this window.'));
      return answer;
    } catch { misses++; return undefined; }
  };
  // Resolving the window and waiting in the helper's queue precede the capture. Only the native
  // voice path can identify that boundary. A receipt time or parsed fallback cannot refresh pixels.
  const startedAt = (result: AgentToolResult, began: number): number => {
    const stamp = feed?.voice ? (result.details as Details | undefined)?.capture?.[nativeCaptureStart] : undefined;
    const end = now(), start = stamp !== undefined && stamp >= began && stamp <= end ? stamp : began;
    if (feed?.pictureTiming) {
      feed.pictureTiming.reads++;
      feed.pictureTiming.beforeCaptureMs = start - began;
      feed.pictureTiming.atReadMs = end - start;
    }
    return start;
  };
  const recent = (when: number) => { const age = now() - when; return age >= 0 && age <= liveTiming.freshMs; };
  const take = (result: AgentToolResult, when: number): Frame | undefined => {
    const next = seenOf(result);
    if (!next || next.pid !== seen.pid || next.windowId !== seen.windowId) return undefined;
    // A small new draft can be below the page-change threshold. A replacement needs the exact empty editor.
    if (feed?.requireSameStart && !sent.length &&
        (next.image.data !== seen.image.data || next.image.mimeType !== seen.image.mimeType)) return undefined;
    last = result; stateId = next.stateId; at = when;
    // A window that did not change gives the same file again. Decoding it a second time would only make it older.
    if (next.image.data !== decoded.data) decoded = next.image.data === seen.image.data ? { data: seen.image.data, frame: before } : { data: next.image.data, frame: decode(next.image) };
    return frame = decoded.frame;
  };
  const observe = async (cancel?: AbortSignal) => {
    const began = now(), result = await liveRuntime.observe(seen.root, ctx, cancel);
    return take(result, startedAt(result, began));
  };
  let lookMs = 0, recheck = feed?.recheck;
  const fresh = async (until: number) => {
    if (recheck) {
      const early = await recheck;
      recheck = undefined;
      // The usual comparisons below still run. A slow or failed read gets no special trust.
      if (early) {
        const when = startedAt(early.result, early.started);
        if (recent(when) && !take(early.result, when)) return false;
      }
    }
    while (!frame || !recent(at)) {
      if (now() > until || signal.aborted) return signal.aborted;
      try {
        const began = now();
        const read = feed?.sameWindows ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(until - began)))]) : signal;
        const next = await observe(read);
        if (!next) return false;
        lookMs = now() - began;
      }
      catch (error) {
        if (signal.aborted) return true;
        if ((error as { code?: string })?.code === 'computer_use_recovery_exhausted') throw error;
        await sleep(Math.min(liveTiming.pollMs, Math.max(0, until - now())));
      }
    }
    return now() <= until;
  };

  const sent: string[] = [];
  let index = 0, reason = '', uncertain = false, newWindow = false, canFinish = false, check: CheckStep | undefined;
  let quietClick: LiveRun['quietClick'];
  let targetMoved = false, pictureUnavailable = false;
  // A stable header can anchor more typing after a send scrolls the chat. It cannot authorize a submit.
  const anchors: CheckStep[] = [];
  let header: CheckStep | undefined;
  let unconfirmedSubmit = false;
  let draft = drafts.has(windowKey);
  let caret = carets.get(seen.stateId);
  const interrupted = () => {
    if (feed?.deadline !== undefined && now() >= feed.deadline) return 'the goal ran out of time';
    if (stop?.aborted) return 'the run was stopped';
    if (turn?.aborted) return 'the user sent a new message. Read it before doing anything else';
    if (touched) return 'the user used this window';
    if (others) return 'the user or another program used this window after your screenshot';
    if (misses > 1) return 'the helper could not tell whether the user is using this window';
    return '';
  };
  /** The check that covers a typing step: the latest one, or the next one before another pointer step. */
  const covering = () => {
    if (check) return check;
    for (const s of steps.slice(index + 1)) { if (isCheck(s)) return s; if (pointing(s)) return undefined; }
    return undefined;
  };
  if (!await poll() && !await poll()) throw new Error('No input sent. The Computer Use helper could not say whether anyone used this window after this screenshot. Observe the window again. If this repeats, restart Forsion to update the helper, or turn off Several steps per turn in Computer Use settings.');
  // A plan that lacks a check is refused as a whole. The caret stays known too, because `carets` still has this state.
  if (!interrupted()) {
    let checked: CheckStep | undefined, writing = draft, prior = submitted.get(windowKey), justSubmitted = false;
    for (const [i, s] of steps.entries()) {
      if (isCheck(s)) { checked = s; continue; }
      const duplicate = (s.action === 'click' && (justSubmitted || (writing && (s.clickCount ?? 1) > 1))) || repeated(s, checked, prior);
      const lacking = (!checked && lacksCheck(s, writing)) || (duplicate ? NEW_TEXT : '');
      if (lacking) throw new Error(`No input sent, because ${lacking}. This is about action ${label(s, i)}. ${REUSABLE}`);
      if (submits(s) || (writing && s.action === 'click')) prior = { name: checked!.shown, x: s.x, y: s.y };
      if (submits(s)) justSubmitted = true;
      if (writes(s)) justSubmitted = false;
      if (pointing(s) || submits(s)) checked = undefined;
      if (writes(s)) { writing = true; prior = undefined; } else if (submits(s)) writing = false;
    }
  }
  // Used up only now that a step can go out: after a malformed call, a corrected one may still use the same screenshot.
  if (shown.get(seen.stateId) !== seen) throw used();
  shown.delete(seen.stateId);
  // Cancel an idle timer, but keep the answer to any question already in flight.
  let timer: ReturnType<typeof setTimeout>, inFlight = Promise.resolve();
  const watch = () => {
    timer = setTimeout(() => { inFlight = poll().then(() => { if (watching) watch(); }); }, liveTiming.pollMs);
  };
  watch();
  try {
    for (; index < steps.length; index++) {
      const step = steps[index];
      if (isCheck(step)) { check = step; if (feed?.sameWindows) anchors.push(step); continue; }
      if (reason = interrupted()) break;
      // Another call may have typed in this window since the plan was looked at.
      if (!check && (reason = lacksCheck(step, draft || drafts.has(windowKey)))) break;
      if ((step.action === 'click' && (header || (draft && (step.clickCount ?? 1) > 1))) || repeated(step, check, submitted.get(windowKey))) { reason = NEW_TEXT; break; }
      const settled = frame;
      // The executor refuses a step when someone used the window after `frame`. Asked after `frame`, `poll` covers the time before it.
      // A slow answer can make `frame` too old, so then both are done again.
      const until = now() + liveTiming.freshWaitMs;
      do {
        if (!await fresh(until)) {
          pictureUnavailable = true;
          reason = `no fresh screenshot of this window was available to compare with (the last look took ${Math.round(lookMs)} ms)`;
          break;
        }
        if (signal.aborted) break;
        const withWindows = !!feed?.sameWindows, polled = now();
        const answer = await poll(withWindows) ?? (now() <= until && !signal.aborted ? await poll(withWindows) : undefined);
        if (feed?.pictureTiming) {
          feed.pictureTiming.finalPollMs = now() - polled;
          feed.pictureTiming.atCheckMs = now() - at;
        }
        if (signal.aborted) break;
        if (!answer) { reason = 'the helper could not tell whether someone else used this window'; break; }
        if (feed?.sameWindows && (!validWindows(answer.windows) || !await feed.sameWindows(answer.windows))) {
          newWindow = true;
          reason = 'the app opened another window or its windows could not be verified';
          break;
        }
      } while (!signal.aborted && !recent(at));
      if (reason) break;
      if (reason = interrupted()) break;
      if (!compatibleSize(before, frame!)) { targetMoved = true; reason = 'the window changed size'; break; }
      // Nothing has been sent since `settled`, so a change of this size came from somewhere else, or a page is still loading.
      if (cellsChanged(settled ?? before, frame!, NOISE) >= PAGE_CHANGED) { targetMoved = true; reason = 'the window shows something else now'; break; }
      const { x, y } = step;
      const typing = step.action === 'typeText' || step.action === 'keypress';
      const name = typing ? covering() ?? header : check;
      // The spot can look the same on the page that an earlier step opened.
      if (pointing(step) && sent.length && cellsChanged(before, frame!, NOISE) >= PAGE_CHANGED) { reason = 'an earlier action changed the window'; break; }
      if (pointing(step) && pointChanged(before, frame!, x!, y!)) { targetMoved = true; reason = 'the screen changed at that point'; break; }
      // A Send label does not replace the recipient check that precedes it.
      if (anchors.some(anchor => anchor !== name && nameChanged(before, frame!, anchor))) { reason = 'a checked label changed since the screenshot'; break; }
      if (name && nameChanged(before, frame!, name)) { reason = `the place that showed "${name.shown.slice(0, 80)}" changed since the screenshot`; break; }
      if (typing && !name && cellsChanged(before, frame!, NOISE) >= PAGE_CHANGED) { reason = 'an earlier action opened something else'; break; }
      // Keys go to the point clicked last. The helper still verifies the window's keyboard focus.
      const point = x !== undefined && y !== undefined ? { x, y } : typing ? caret : undefined;
      const picture = frame!;
      const input: UiAction = { ...step, ...(point ? mapPoint(point, before, picture) : {}),
        ...(step.scrollX !== undefined ? { scrollX: Math.round(step.scrollX * picture.width / before.width) } : {}),
        ...(step.scrollY !== undefined ? { scrollY: Math.round(step.scrollY * picture.height / before.height) } : {}) };
      if (now() > until || (feed?.sameWindows && !recent(at))) {
        pictureUnavailable = true;
        reason = 'no fresh screenshot was available at the time of input';
        break;
      }
      const drafted = [draft, drafts.has(windowKey)] as const;
      const writer = writes(step) ? Symbol() : undefined;
      if (writer) { draft = true; drafts.set(windowKey, writer); cap(drafts, 200); }
      const undoWrite = () => {
        if (writer && !drafted[1] && drafts.get(windowKey) === writer) drafts.delete(windowKey);
      };
      const dispatchedAt = feed?.voice ? now() : 0;
      if (feed?.voice) feed.dispatch?.(dispatchedAt);
      let result: AgentToolResult;
      try { result = await liveRuntime.act(stateId, input, ctx, signal); }
      catch (error) {
        // Voice will observe again and must still click the field. No old screenshot is restored.
        if (feed?.sameWindows && !point && !sent.length && step.action === 'typeText' && isMissingBackgroundPoint(error)) undoWrite();
        // Refused before any input, because the call named no point for the keys: the corrected call may use this screenshot.
        if (!sent.length && error instanceof Error && error.message.includes(NO_FOCUS)) {
          await poll();
          if (!signal.aborted && !misses) {
            undoWrite();
            shown.set(seen.stateId, seen);
            error.message += ` ${REUSABLE}`;
          }
        }
        if (!signal.aborted && !(error instanceof HelperTransportError)) throw withReport(error, sent, steps, index);
        uncertain = true;
        reason = interrupted() || 'the helper did not return a receipt';
        break;
      }
      const details = result.details as Details | undefined, execution = details?.execution;
      const single = execution?.steps?.[0] ?? execution;
      const error = single?.error ?? execution?.error;
      const refused = !single?.performed && (nativeRefusedBeforeInput(error?.code) ||
        (single?.outcome === 'didnt' && (error?.code === 'stale_ref' || error?.code === 'stale_look')));
      const receipt = dispatched(execution) ?? (refused ? 'none' : undefined);
      if (receipt === 'none') {
        if (feed?.sameWindows && error?.code === 'user_active') newWindow = true;
        if (writes(step)) {
          draft = drafted[0];
          undoWrite();
        }
        last = result;
        reason = error?.message ?? error?.code ?? 'the helper did not send it';
        break;
      }
      const missingReceipt = !single?.performed && single?.outcome !== 'worked' && (feed?.voice || !!execution?.steps || (!feed && single?.outcome !== 'didnt'));
      if (receipt === 'unknown' || missingReceipt || error?.code === 'partial_text_input') {
        last = result; uncertain = true; reason = 'the helper could not tell whether the last action went out'; break;
      }
      sent.push(label(step, index));
      feed?.sent(index);
      if (pointing(step) || submits(step)) anchors.length = 0;
      const sendClick = step.action === 'click' && draft;
      if (writes(step)) { submitted.delete(windowKey); header = undefined; }
      if (submits(step) || sendClick) {
        submitted.set(windowKey, { name: check!.shown, ...(sendClick ? { x, y } : {}) });
        cap(submitted, 200);
        header = check;
        draft = false;
        check = undefined;
      }
      if (!draft) drafts.delete(windowKey);
      if (pointing(step)) {
        header = check = undefined;
        if (step.action === 'click') caret = sendClick ? undefined : { x: x!, y: y! };
      } else if (x !== undefined && y !== undefined) caret = { x, y };
      // A stale post-action picture cannot confirm the input or anchor another step.
      let timestamp = details?.capture?.timestamp;
      if (feed?.voice && !(timestamp && timestamp >= dispatchedAt) && !signal.aborted) {
        result = await liveRuntime.observe(seen.root, ctx, stop);
        timestamp = (result.details as Details | undefined)?.capture?.timestamp;
        if (!timestamp || timestamp < dispatchedAt) throw new Error('No fresh picture after input. Do not repeat the action.');
      }
      const captured = take(result, timestamp ?? now());
      if (!captured) last = result;
      // A meter ticking elsewhere is no evidence that a navigation click took effect.
      // Remember the original location even if the new screenshot used a different scale.
      quietClick = undefined;
      if (feed?.sameWindows && step.action === 'click' && !sendClick && captured &&
          (single?.outcome !== 'worked' || single.performed?.verification === 'pixels') &&
          compatibleSize(picture, captured) && cellsChanged(picture, captured, NOISE) < PAGE_CHANGED) {
        const px = input.x!, py = input.y!;
        // The caller can request two presses of Next Track. Playback can change away from that button.
        // Each press still needs its own reviewed step, a dispatch receipt and a fresh changed frame.
        const counted = feed.requestedTrackPress?.(step) && single?.performed?.delivery === 'pid' &&
          !error && !execution?.rootDelta?.length && execution?.frameChange === 'changed' &&
          single.outcome !== 'didnt' && execution.outcome !== 'didnt' && cellsChanged(picture, captured, REPAINTED) > 0;
        if (!counted && changedWidth(picture, captured, px - 24, py - 16, px + 24, py + 16) <= CARET_WIDTH) {
          quietClick = { x: step.x!, y: step.y! };
        }
      }
      if ((submits(step) || sendClick) && (!captured || cellsChanged(picture, captured, REPAINTED) === 0)) unconfirmedSubmit = true;
      let next = steps.slice(index + 1).find((s) => !isCheck(s));
      if (!next && feed && !signal.aborted && captured && execution && execution.outcome !== 'didnt' && !execution.error && !execution.steps?.[0]?.error && !execution.rootDelta?.length) {
        // A voice reply uses the title and editor read before the send. Replan any further input on the returned picture.
        if (feed.sameWindows && (submits(step) || sendClick)) await feed.tail();
        else if (cellsChanged(before, captured, NOISE) < PAGE_CHANGED || name && !nameChanged(before, captured, name)) {
          for (let added = await feed.more(); added; added = await feed.more()) { steps.push(added); if (!isCheck(added)) { next = added; break; } }
        } else await feed.tail();
        // A repaint permits a handoff for verification. It cannot confirm delivery to the recipient.
        canFinish = !unconfirmedSubmit && !next && execution.frameChange !== 'similar' && (execution.outcome === 'worked' || execution.frameChange === 'changed')
          && cellsChanged(picture, captured, REPAINTED) > 0;
      }
      // Clicking a field that already has the caret changes nothing on screen. The typed text is looked for before any Return.
      const focusing = step.action === 'click' && (step.clickCount ?? 1) === 1 && (step.button ?? 'left') === 'left' && next?.action === 'typeText';
      if (quietClick && next && !focusing) {
        reason = 'the click had no visible confirmation. Inspect the current picture before continuing';
        index++;
        break;
      }
      const failed = error?.message ?? error?.code ?? (execution?.outcome === 'didnt' && !focusing ? `action ${index + 1} had no effect` : '');
      const opened = execution?.rootDelta?.some((d) => d.pid === seen.pid && d.change === 'appeared');
      if (failed || opened) caret = undefined;
      if (opened) newWindow = true;
      if (!next) { reason = failed; index++; break; }
      // Typed text must be visible before anything can submit it.
      const unseen = step.action === 'typeText' && execution?.outcome !== 'worked' && (!captured || cellsChanged(picture, captured, REPAINTED) < 1);
      const why = failed || (!captured ? 'the window gave no new screenshot' : opened ? 'a new window opened' : unseen ? 'the typed text is not visible' : '');
      if (why) { index++; reason = why; break; }
    }
  } catch (error) { throw sent.length ? withReport(error, sent, steps, index) : error; }
  finally { watching = false; clearTimeout(timer!); await inFlight; expectActSteps(steps.filter((s) => !isCheck(s)).length); }

  // Keep the missing receipt across corrections, even if the next observation fails.
  if (uncertain) feed?.uncertain?.(index);
  // Fast steps can finish between two watcher polls.
  if (feed && !signal.aborted && !await poll()) await poll();
  if (feed && !reason) reason = interrupted();
  if (stop?.aborted) throw withReport(new Error(uncertain ? 'The run was stopped. The action below may have been sent.' : 'The run was stopped.'), sent, steps, Math.min(index, steps.length - 1));
  const left = steps.map((s, i) => [s, i] as const).slice(uncertain ? index + 1 : index).filter(([s]) => !isCheck(s)).map(([s, i]) => label(s, i));
  const parts = [`Live steps: sent ${sent.length ? sent.join(', ') : 'nothing'}.`];
  if (uncertain) parts.push(`Action ${label(steps[index], index)} may have been sent. Do not repeat it.`);
  // The last step can go out just as the user starts to use the window.
  if (!reason && (touched || others)) reason = interrupted();
  let taken = false;
  if (reason) {
    caret = undefined;
    parts.push(`Stopped because ${reason.replace(/\.\s*$/, '')}.`);
    if (left.length) parts.push(`NOT sent: ${left.join(', ')}.`);
    if (turn?.aborted) actReason('cancelled');
    if (feed && (touched || others)) {
      taken = true;
      parts.push('Wait for instructions before continuing in this window.');
    } else if ((touched || others) && !turn?.aborted) {
      const free = await quiet(target, [stop, turn]);
      taken = !free;
      parts.push(free ? touched ? 'The user has stopped.' : 'Nobody is using it now.' : 'The user is still using this window. Ask them to say when it is free.');
    }
    // No plan follows a voice capture timeout. Do not start another unbounded read to explain the stop.
    if (pictureUnavailable && feed?.sameWindows && !taken && !turn?.aborted) {
      if (!last) throw new PictureUnavailable(parts.join(' '));
    } else {
      const current = await observe(stop).catch(() => undefined);
      if (!taken) parts.push(current ? 'The attached screenshot is current. Continue from it and do not repeat a step that was sent.'
        : 'No current screenshot could be taken. Observe the window before anything else, and do not repeat a step that was sent.');
    }
  }
  if (!last && feed && (touched || others)) throw new WindowTouched(parts.join(' '));
  if (!last) throw new Error(parts.join(' '));
  const final = seenOf(last);
  const carried = frame && caret && carriedPoint(caret, before, frame);
  if (final && carried) {
    carets.set(final.stateId, carried);
    cap(carets, 24);
  }
  return { note: parts.join(' '), result: last, reason, uncertain, taken, touched: touched || others, opened: newWindow,
    canFinish: canFinish && !quietClick, unconfirmedSubmit, quietClick, pictureUnavailable, targetMoved: targetMoved && !sent.length };
}

export class WindowTouched extends Error {}
export class PictureUnavailable extends Error {}

/** Keep the error and say what came before it. */
function withReport(error: unknown, sent: string[], steps: LiveStep[], index: number): unknown {
  if (error instanceof Error && !/\[Live steps:/.test(error.message) && steps.filter((s) => !isCheck(s)).length > 1) {
    const left = steps.map((s, i) => [s, i] as const).slice(index + 1).filter(([s]) => !isCheck(s)).map(([s, i]) => label(s, i));
    error.message += ` [Live steps: sent ${sent.length ? sent.join(', ') : 'nothing'}. This error is about action ${label(steps[index], index)}.${left.length ? ` NOT sent: ${left.join(', ')}.` : ''}]`;
  }
  return error;
}

async function quiet(target: { pid: number; windowId: number }, signals: Array<AbortSignal | undefined>): Promise<boolean> {
  const until = liveRuntime.now() + liveTiming.quietWaitMs;
  let since = liveRuntime.now();
  while (liveRuntime.now() < until && !signals.some((s) => s?.aborted)) {
    if (await liveRuntime.userOnWindow(target).then((a) => a.active, () => true)) since = liveRuntime.now();
    else if (liveRuntime.now() - since >= liveTiming.quietMs) return true;
    await sleep(liveTiming.pollMs);
  }
  return false;
}

const planRules = 'When the state offers Live steps, send 1 to 10 actions planned on that one screenshot. This replaces the one-action rule here and in the computer-use skill. They run in order, and each is compared with the screenshot before it is sent. '
  + 'Chain an action only if its target is already visible and the actions before it will not move or replace that target. An action that opens another page or loads something must be the last one: read the returned screenshot before continuing. '
  + 'typeText and keypress without coordinates go to the point clicked last. '
  + 'Before every Return, and before every click after typing such as a Send button, add {action:"check", shown, x, y}: the recipient or title exactly as this screenshot draws it, and the point where it is drawn. Compare it letter by letter with the one asked for, because similar names are different people. If it differs, open the right one instead. ';
const submitRule = 'Each check covers one submit. Before another submit, type new text and add a fresh check. Include at most 20 entries counting checks. ';
const endRules = 'If the user uses the window or sends a message, the remaining actions are dropped and the result says which. For any other Screenshot only state, ';
export const LIVE_RULES = planRules + submitRule + endRules;
// The standalone tool definition is fixed. The instructions on each offered state take precedence.
export const STEPS_ONLY_RULES = planRules + 'One check covers later Returns until the next click, and that click. ' + endRules;
/** What `buildToolResult` in vendor/bridge.ts says about a screenshot-only state, and what it has to say when the state offers Live steps. */
export const LIVE_WORDING = [
  ['Use one action with the image coordinates.', 'Send all actions you can already plan on this image in one act_ui call, with the image coordinates.'],
  ['send typeText alone with this stateId.', 'typeText needs no coordinates.'],
] as const;
export const liveWording = (text: string): string => LIVE_WORDING.reduce((t, [one, several]) => t.replaceAll(one, several), text);
const LIVE_STATE_NOTE = '\nLive steps: you may send several actions planned on this screenshot in one act_ui call. This state overrides any rule about reusing checks. ' + submitRule.trim();
export const checkAction = { type: 'object', properties: {
  action: { const: 'check' },
  shown: { type: 'string', description: 'Recipient or title exactly as drawn in this screenshot' },
  x: { type: 'number', description: 'Center of that name in the screenshot' }, y: { type: 'number' },
}, required: ['action', 'shown', 'x', 'y'] };
