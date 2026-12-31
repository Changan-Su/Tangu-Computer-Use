// Track the last unresolved pointer action for each run and exact window. A fresh observation can change resolution, so compare
// window-relative coordinates. A different window has its own independent history.
import { paintedControlBounds } from './controlBounds.ts';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { PictureGrid, LookImage, LookResponse, OutlineRect } from './vendor/outline.ts';
import type { HelperActResult, PlatformActRequest } from './vendor/platform/types.ts';
import { currentOverlayRunId, directVoiceTurn } from './overlayState.ts';
import { pictureChangedNear } from './vendor/view.ts';
import { actReason, finishNativeStep, nativeRefusedBeforeInput } from './actOutcome.ts';

interface WindowIdentity { pid: number; windowId: number }
interface Point { x: number; y: number }
interface Receipt extends WindowIdentity { point: Point; picture?: PictureGrid; frameHash?: string; verifiedWindow: boolean; freshCapture?: { stateId: string; timestamp: number }; retries: number; repeatRefused?: boolean; phase: 'background' | 'raising' | 'foreground' | 'sent' | 'blocked'; expires: number }
const receipts = new Map<string, Receipt>();
const voiceClicks = new WeakMap<AbortSignal, Receipt[]>();

/** Keep unresolved voice clicks across re-observations and tool boundaries, including a request to raise the window. */
export function guardVoiceClick(window: WindowIdentity, point?: Point, image?: LookImage): void {
  const turn = directVoiceTurn();
  if (!turn) return;
  const attempts = voiceClicks.get(turn);
  if (!attempts) return;
  const live = attempts.filter(prior => prior.expires > Date.now() && (
    prior.pid !== window.pid || prior.windowId !== window.windowId || !image ||
    !pictureChangedNear(prior.picture, image.grid, { x: prior.point.x * image.width, y: prior.point.y * image.height, w: 1, h: 1 })
  ));
  voiceClicks.set(turn, live);
  const pending = live.filter(item => item.pid === window.pid && item.windowId === window.windowId);
  if (pending.length && (!point || !image || pending.length >= 2 || pending.some(item =>
    Math.hypot((item.point.x - point.x) * image.width, (item.point.y - point.y) * image.height) <=
      Math.min(28, Math.max(10, 0.02 * Math.max(image.width, image.height)))))) {
    throw recoveryExhausted('No further input sent. The earlier click in this window is unconfirmed. Report the last confirmed step and ask the caller before trying again.');
  }
}

function receiptKey(window: WindowIdentity): string | undefined {
  const run = currentOverlayRunId();
  return run && window.windowId ? JSON.stringify([run, window.pid, window.windowId]) : undefined;
}

export function clickReceipt(window: WindowIdentity): Receipt | undefined {
  const id = receiptKey(window);
  const receipt = id ? receipts.get(id) : undefined;
  if (receipt && receipt.expires > Date.now() && receipt.pid === window.pid && receipt.windowId === window.windowId) return receipt;
}

export function sameClick(a: Point, b: Point): boolean {
  return Math.abs(a.x - b.x) <= 0.006 && Math.abs(a.y - b.y) <= 0.006;
}

/** An already exhausted window was requested again. The host can finish this blocked turn. */
export function recoveryExhausted(message: string): Error {
  return Object.assign(new Error(message), { code: 'computer_use_recovery_exhausted' });
}

/** Refused before any input because the user was active. The window stays usable after a new observation. */
const pausedForUser = <T extends Error>(error: T): T => Object.assign(error, { pausedForUser: true });
export const isPausedForUser = (error: unknown): boolean => (error as { pausedForUser?: boolean } | null)?.pausedForUser === true;

/** An input that may have submitted. `controls` is absent when any of them has no stable identity. */
type Submission = { lookId: string; controls?: string[] };
// Retain no text or screenshots. A changed frame, new coordinates or a new
// approval in the same run cannot establish delivery to the recipient.
type InputStop = {
  expires: number;
  refusedLook?: string;
  focusMiss?: string;
  blocked?: boolean;
  submission?: Submission;
  edit?: string;
  partial?: boolean;
  /** Steps refused before dispatch because the user was active. They never count as failed targets. */
  pausedLook?: string;
  pauses?: number;
};
const inputStops = new Map<string, InputStop>();
const editKey = randomBytes(32);
const editTag = (text: string) => createHmac('sha256', editKey).update(text).digest('hex');
const blocked = 'No further input sent. The target was unavailable twice. Stop and ask the user to check the original window and restore focus.';
const maxPauses = 5;
const userBusy = 'No input sent. The user kept using this computer, so input was paused every time. Stop and ask the user to say when the computer is free.';
const uncertain = 'No repeat input was sent. The previous input may have reached the application. Check the original window or recipient for confirmation. If still unclear, report the last confirmed step and ask the user to take over.';

function inputStop(id: string) {
  const stop = inputStops.get(id);
  if (stop && stop.expires > Date.now()) return stop;
  inputStops.delete(id);
}

function retainStop(id: string, stop: Omit<InputStop, 'expires'>) {
  inputStops.delete(id);
  inputStops.set(id, { ...stop, expires: Date.now() + draftLifetime });
  if (inputStops.size > 128) inputStops.delete(inputStops.keys().next().value!);
}

// Missing foreground focus can be detected before dispatch. Keep the original
// screenshot usable for a corrected background action, but bound focus retries.
export function noteMissingFocus(window: WindowIdentity, lookId: string) {
  actReason('focus_changed');
  const id = receiptKey(window);
  if (!id) return;
  const stop = inputStop(id);
  if (stop?.submission) throw recoveryExhausted(uncertain);
  if (stop?.blocked || stop?.focusMiss || stop?.refusedLook) {
    retainStop(id, { ...stop, blocked: true });
    throw recoveryExhausted(blocked);
  }
  retainStop(id, { ...stop, focusMiss: lookId });
}

const enters = (r: PlatformActRequest) => r.action === 'keypress' && r.params.keys.some(k => /(?:^|[+])(return|enter)$/i.test(k.trim()));
const maySubmit = (r: PlatformActRequest) => r.action === 'press' || r.action === 'click' || enters(r);
const submitSequence = (r: PlatformActRequest) => r.action === 'keypress' && r.params.keys.length > 1 && enters(r);

const controlOf = (look: LookResponse | undefined, input: PlatformActRequest) =>
  (input.action === 'press' || input.action === 'click') && look?.lookId === input.lookId
    ? resolveDraftTarget(look, input.target, true).controlId : undefined;

/** After a possible submission, a moved or repainted button looks like a new one, so only a stable control
 *  identity proves a different target. Typed keys, including a space, can press the still focused button. */
function mayRepeat(sent: Submission, input: PlatformActRequest, look?: LookResponse): boolean {
  if (input.action === 'setText') return /[\r\n]/.test(input.params.text);
  const control = controlOf(look, input);
  return !control || !sent.controls || sent.controls.includes(control);
}

function addSubmission(prior: Submission | undefined, inputs: PlatformActRequest[], look?: LookResponse): Submission {
  const controls = [...(prior ? prior.controls ?? [undefined] : []), ...inputs.map(r => controlOf(look, r))];
  return { lookId: inputs[0].lookId, controls: controls.every(c => c !== undefined) ? controls as string[] : undefined };
}

/** The lock is checked before the first character or key, so only a lone text or single-key request proves nothing was sent. */
const refusedByLock = (requests: PlatformActRequest[], code: unknown): boolean => code === 'screen_locked' && requests.length === 1 &&
  (requests[0].action === 'typeText' || (requests[0].action === 'keypress' && requests[0].params.keys.length === 1));

/** Called under the native window lock. Observations and hover never clear a failure. */
export async function guardNativeRecovery(window: WindowIdentity, requests: PlatformActRequest[],
  dispatch: () => Promise<HelperActResult>, look?: LookResponse): Promise<HelperActResult> {
  const id = receiptKey(window);
  if (!id) return dispatch();
  const stop = inputStop(id);
  const mutating = requests.filter(r => r.action !== 'moveMouse' && r.action !== 'scroll');
  if (!mutating.length) return dispatch();
  if (stop?.blocked) throw recoveryExhausted(blocked);
  const sent = stop?.submission;
  if ((sent && mutating.some(r => mayRepeat(sent, r, look))) || (stop?.partial && mutating.some(maySubmit)) || (stop?.edit && mutating.some(r => 'text' in r.params && editTag(r.params.text) === stop.edit))) {
    throw recoveryExhausted(uncertain);
  }
  const request = mutating[0];
  if (sent?.lookId === request.lookId) throw new Error('No input sent. The previous input may have reached the application. Observe this window again before a different action.');
  if (stop?.pausedLook === request.lookId) throw pausedForUser(new Error('No input sent. The user was using this computer. Observe this window again before continuing.'));
  if (stop?.refusedLook === request.lookId || (stop?.focusMiss === request.lookId && 'focus' in request.target)) throw new Error('No input sent. Observe this window again before relocating the target once.');
  const refuse = (code: string, thrown = false) => {
    const exhausted = !!(stop?.refusedLook || stop?.focusMiss);
    retainStop(id, { ...stop, refusedLook: request.lookId, blocked: exhausted });
    if (thrown || exhausted) finishNativeStep({ outcome: 'didnt', performed: { inputDispatch: 'none' }, error: { code } });
    if (exhausted) throw recoveryExhausted(blocked);
  };
  const pause = (code: string, thrown = false) => {
    const pauses = (stop?.pauses ?? 0) + 1;
    const exhausted = pauses >= maxPauses;
    // Nothing was sent, so the window stays usable once the user is done. Only this attempt stops.
    retainStop(id, { ...inputStop(id), pausedLook: request.lookId, pauses: exhausted ? 0 : pauses });
    if (thrown || exhausted) finishNativeStep({ outcome: 'didnt', performed: { inputDispatch: 'none' }, error: { code } });
    if (exhausted) throw pausedForUser(recoveryExhausted(userBusy));
  };
  const rememberUncertain = (inputs: PlatformActRequest[], code?: string) => {
    const edit = inputs.find(r => r.action === 'typeText' || r.action === 'setText');
    if (edit && 'text' in edit.params && edit.params.text) retainStop(id, { ...inputStop(id), edit: editTag(edit.params.text), partial: code === 'partial_text_input' });
    // A sequence can submit and then leave the field before the failing key.
    // Only a single submission can rely on the draft's per-field receipt.
    if (inputs.some(submitSequence) || (!hasLiveDraft(window) && inputs.some(maySubmit))) {
      const current = inputStop(id);
      retainStop(id, { ...current, submission: addSubmission(current?.submission, inputs.filter(maySubmit), look) });
    }
  };
  let result: HelperActResult;
  try { result = await dispatch(); }
  catch (error) {
    const code = (error as {code?: string} | null)?.code;
    if (requests.length === 1 && code === 'user_active_before_key') pause(code, true);
    // A multi-key sequence may already have posted a prefix when focus changes.
    else if (requests.length === 1 && code && (['stale_ref','stale_look','focus_lost_before_key','stale_control'].includes(code) ||
      (request.action === 'typeText' && ['keyboard_field_changed','keyboard_window_changed'].includes(code)))) refuse(code, true);
    // Keep no failure, so the window works again after the user unlocks.
    else if (refusedByLock(requests, code)) finishNativeStep({ outcome: 'didnt', performed: { inputDispatch: 'none' }, error: { code } });
    // Windows rejects background raw keys with foreground_required before sending any key.
    else if (!code || (code !== 'foreground_required' && mutating.some(submitSequence)) ||
      ['transport_lost','press_delivery_uncertain','partial_text_input','text_delivery_uncertain','user_active'].includes(code)) {
      rememberUncertain(mutating, code);
    }
    throw error;
  }
  const steps = result?.steps ?? [result];
  for (const [index, input] of requests.entries()) {
    const step = steps[index];
    if (!step && result?.stoppedAt !== undefined && index > result.stoppedAt) break;
    const code = step?.error?.code;
    // Windows reports an already posted foreground click as unknown + hid, without inputDispatch.
    const unverifiedHid = step?.outcome === 'unknown' && step.performed?.delivery === 'hid' && maySubmit(input);
    if (stop?.pausedLook && step?.performed && step.performed.inputDispatch !== 'none') {
      delete stop.pauses;
      delete stop.pausedLook;
    }
    if (step?.performed?.inputDispatch === 'none') {
      if (code === 'user_active') pause(code);
      else if (requests.length === 1 && code) refuse(code);
    } else if (!step || step.performed?.inputDispatch === 'unknown' || unverifiedHid ||
      (code && submitSequence(input)) || code === 'press_delivery_uncertain' || code === 'partial_text_input' ||
      (!step.performed && !code)) {
      rememberUncertain([input], code);
    } else if (requests.length === 1 && stop && !step.error && step.performed?.delivery &&
      ['pid','ax','hid'].includes(step.performed.delivery)) {
      const confirmed = step.outcome === 'worked' && step.performed.verification !== 'pixels' && !!step.performed.grounding;
      // A different action that worked says nothing about the earlier possible submission.
      if (confirmed && (!stop.edit || 'text' in input.params)) {
        if (sent) retainStop(id, { submission: sent });
        else inputStops.delete(id);
      } else if (stop.focusMiss && (step.performed.grounding || step.performed.verification)) retainStop(id, { ...stop, focusMiss: undefined });
    }
  }
  return result;
}

export function forgetClick(window: WindowIdentity): void {
  const id = receiptKey(window);
  if (id) receipts.delete(id);
}

// Identical encoded screenshots are a conservative match. A codec/geometry change suppresses visual guidance.
export function frameFingerprint(image: LookImage): string {
  return createHash('sha256').update(image.width + 'x' + image.height + ':' + image.mimeType + ':').update(image.jpegBase64).digest('base64');
}

export function rememberClick(window: WindowIdentity, point: Point, picture: PictureGrid | undefined, verifiedWindow: boolean, frameHash?: string): void {
  const id = receiptKey(window);
  if (!id) return;
  const prior = clickReceipt(window);
  const retries = prior?.phase === 'background' && sameClick(prior.point, point) ? prior.retries + 1 : 1;
  receipts.delete(id);
  const receipt: Receipt = { pid: window.pid, windowId: window.windowId, point, picture, frameHash, verifiedWindow, retries, phase: 'background', expires: Date.now() + 120_000 };
  receipts.set(id, receipt);
  const turn = directVoiceTurn();
  if (turn) voiceClicks.set(turn, [...(voiceClicks.get(turn) ?? []).slice(-7), receipt]);
  if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
}


interface Draft {
  caret: Point;
  /** The edited text input, as window fractions, when the native target exposed one. */
  field?: OutlineRect;
  /** A keyed digest, so the same text can be recognized without keeping it. */
  tag?: string;
  /** Coarse brightness grids of the window before and after the text went in. */
  typed?: { before: PictureGrid; after: PictureGrid };
  /** The submit point of the attempt this draft replaced. Text without coordinates is still sent there. */
  sentAt?: Point;
  attempt?: { button?: Point; bounds?: OutlineRect; controlId?: string; acknowledged: boolean; otherField?: Point };
  /** A click at `caret` itself after the text appeared elsewhere (textElsewhere). It can be a submit, so it is not repeated. */
  atCaret?: { acknowledged: boolean };
  /** The text is so short that it can change as little of the picture as a blinking caret. */
  short?: boolean;
  /** Attempts that this text ends unless the picture shows that it did not appear (settleEnds). */
  ends?: Draft[];
  /** The picture showed that the text meant to end this attempt did not appear. */
  textMissing?: boolean;
  /** The window before a text whose reply was lost. The next look shows whether it appeared. */
  unanswered?: PictureGrid;
  expires: number;
}
const drafts = new Map<string, Draft[]>();
const draftLifetime = 30 * 60_000;

function activeDrafts(id: string): Draft[] {
  const live = drafts.get(id)?.filter(draft => draft.expires > Date.now()) ?? [];
  if (!live.length) drafts.delete(id);
  return live;
}

// Fractions of the window keep the same regions after a capture-scale change. On an opaque canvas,
// a separate control along the editing row is a possible submit. The first attempt is always allowed.
function sameRow(a: Point, b: Point): boolean { return Math.abs(a.y - b.y) <= 0.08; }
function besideCaret(caret: Point, click: Point): boolean { return sameRow(caret, click) && Math.abs(click.x - caret.x) >= 0.12; }
function nearButton(a: Point, b: Point): boolean { return Math.abs(a.x - b.x) <= 0.02 && Math.abs(a.y - b.y) <= 0.025; }

function contains(rect: OutlineRect, point: Point): boolean {
  return point.x >= rect.x && point.x < rect.x + rect.w && point.y >= rect.y && point.y < rect.y + rect.h;
}
function covers(outer: OutlineRect, inner: OutlineRect): boolean {
  return outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h;
}
// Chips and tokens can be drawn just outside the input's own AX rect, mostly beside it on its row.
const fieldPadX = 0.04, fieldPadY = 0.02;
function nearField(field: OutlineRect, point: Point): boolean {
  return contains({x: field.x - fieldPadX, y: field.y - fieldPadY, w: field.w + 2*fieldPadX, h: field.h + 2*fieldPadY}, point);
}

function replayedClick(draft: Draft, click?: Point, controlId?: string, bounds?: OutlineRect): boolean {
  if (draft.attempt?.controlId && controlId) return draft.attempt.controlId === controlId;
  if (!click) return false;
  if (draft.attempt?.bounds) return contains(draft.attempt.bounds,click);
  const first = draft.attempt?.button;
  if (!first) return besideCaret(draft.caret, click);
  if (bounds) return contains(bounds,first);
  if (nearButton(first, click)) return true;
  // With no visible control boundaries, a second ungrounded click in the same submit
  // area cannot distinguish a different command. A separately identified control, an
  // action on another row or a new draft remains available.
  return !controlId && sameRow(draft.caret,first) && sameRow(first,click) &&
    Math.sign(first.x-draft.caret.x) === Math.sign(click.x-draft.caret.x) &&
    Math.abs(click.x-first.x) < Math.abs(click.x-draft.caret.x);
}
export function hasLiveDraft(window: WindowIdentity): boolean {
  const id = receiptKey(window);
  return !!id && activeDrafts(id).length > 0;
}

/** Model-visible context for a click already covered by the draft replay guard. */
export function hasUnconfirmedSubmitAt(window: WindowIdentity, point: Point): boolean {
  const id = receiptKey(window);
  return !!id && activeDrafts(id).some(draft => (draft.attempt?.button && replayedClick(draft, point)) || (draft.atCaret && nearButton(draft.caret, point)));
}

// Cells of the coarse picture. A blinking caret changes several, but only one or two columns of them.
const cellDelta = 12, textCells = 6, textColumns = 3;
// Below this width a text can change no more columns than a caret. Characters up to U+00FF count once, others twice.
const shortText = 4;
const isShort = (text: string) => [...text.replace(/\s/g, '')].reduce((width, char) => width + (char < '\u0100' ? 1 : 2), 0) < shortText;
// Glyphs of one text lie at most this many cells apart. A change over more of the window than this share is not typing.
const glyphGap = 2, typedShare = 0.1;
// How far right of the earlier text a text that appears late is looked for.
const lateColumns = 12;

type Cells = Set<number>;
const looksLikeText = (cells: number[], cols: number) => cells.length > textCells && new Set(cells.map(i => i % cols)).size >= textColumns;

/** The separate places that changed, each a group of cells close to each other. */
function changedPlaces(cells: Cells, cols: number): number[][] {
  const left = new Set(cells), places: number[][] = [];
  for (const first of cells) {
    if (!left.delete(first)) continue;
    const place = [first];
    for (const i of place) {
      for (let dy = -glyphGap; dy <= glyphGap; dy++) for (let dx = -glyphGap; dx <= glyphGap; dx++) {
        const col = i % cols + dx, near = (Math.floor(i / cols) + dy) * cols + col;
        if (col >= 0 && col < cols && left.delete(near)) place.push(near);
      }
    }
    places.push(place);
  }
  return places;
}

/** The pictures as bytes, or nothing when one is missing or they differ in size. */
function readGrids(grids: (PictureGrid | undefined)[]): { cols: number; rows: number; pictures: Buffer[] } | undefined {
  const [first] = grids;
  if (!first || grids.some(g => !g || g.cols !== first.cols || g.rows !== first.rows || g.cell !== first.cell)) return;
  const pictures = grids.map(g => Buffer.from(g!.data, 'base64'));
  if (pictures.some(p => p.length !== first.cols * first.rows)) return;
  return {cols: first.cols, rows: first.rows, pictures};
}
function changedCells(a: Buffer, b: Buffer, counts: (cell: number) => boolean = () => true): Cells {
  const cells: Cells = new Set();
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > cellDelta && counts(i)) cells.add(i);
  return cells;
}
const cellPoint = (i: number, cols: number, rows: number): Point => ({x: (i % cols + 0.5) / cols, y: (Math.floor(i / cols) + 0.5) / rows});
const columnCount = (cells: Iterable<number>, cols: number) => new Set([...cells].map(i => i % cols)).size;
function onButton(point: Point, button?: Point, bounds?: OutlineRect): boolean {
  return !!(bounds && nearField(bounds, point)) || !!(button && Math.abs(point.x - button.x) <= 0.08 && Math.abs(point.y - button.y) <= 0.04);
}

/**
 * Whether `next` was typed into the emptied field of an earlier draft with an acknowledged submit. All must hold:
 * the text differs; every place that changed with the earlier text looks again as it did before that text; the new
 * text changed each of these places; and the result is not the earlier picture. The submit button is left out, because
 * it often repaints with its field. If anything else in the window changed with the earlier text, the answer is no.
 */
function replacesSubmitted(earlier: Draft, next: Draft): boolean {
  const {attempt, typed: old} = earlier, now = next.typed;
  if (!attempt?.acknowledged || !old || !now || !earlier.tag || earlier.tag === next.tag) return false;
  const read = readGrids([old.before, old.after, now.before, now.after]);
  if (!read) return false;
  const {cols, rows, pictures: [empty, sent, emptied, shown]} = read;
  const changed = (a: Buffer, b: Buffer) => changedCells(a, b, i => !onButton(cellPoint(i, cols, rows), attempt.button, attempt.bounds));
  const oldText = changed(empty, sent), newText = changed(emptied, shown);
  if (Math.max(oldText.size, newText.size) > empty.length * typedShare) return false;
  const notEmptied = changed(empty, emptied), different = changed(sent, shown);
  const places = changedPlaces(oldText, cols);
  return places.length > 0 &&
    places.every(place => columnCount(place.filter(i => notEmptied.has(i)), cols) < textColumns && looksLikeText(place.filter(i => newText.has(i)), cols)) &&
    looksLikeText([...different].filter(i => oldText.has(i) || newText.has(i)), cols);
}

/**
 * Whether the picture shows that `next` is not in the field of `earlier`: its place changed by no more than a blinking
 * caret, or looks as it did before `earlier`. Without comparable pictures, after a repaint of much of the window, or for
 * a text as small as a caret when anything changed, the answer is no.
 * `late` checks a later look after the text was already found missing. Then only a change where the earlier text
 * started counts as the text, because a focus ring, a repaint or another field can change the rest.
 */
function textMissing(earlier: Draft, next: Draft, now: PictureGrid | undefined, late = false): boolean {
  const read = readGrids([next.typed?.before, now]);
  if (!read) return late;
  const {cols, rows, pictures: [before, after]} = read;
  if (!late && changedCells(before, after).size > before.length * typedShare) return false;
  const old = readGrids([now, earlier.typed?.before, earlier.typed?.after]);
  const oldText = [...old ? changedCells(old.pictures[1], old.pictures[2]) : []];
  const oldRows = new Set(oldText.map(i => Math.floor(i / cols)));
  const button = earlier.atCaret ? earlier.caret : earlier.attempt?.button, bounds = earlier.attempt?.bounds;
  const samePlace = sameRow(next.caret, earlier.caret) && Math.abs(next.caret.x - earlier.caret.x) < 0.12;
  // The point of an earlier click can be a second field, unless the earlier text already appeared elsewhere (atCaret).
  const typedAtButton = !earlier.atCaret && samePlace && onButton(next.caret, button, bounds);
  const textCols = oldText.filter(i => !onButton(cellPoint(i, cols, rows), button, bounds)).map(i => i % cols);
  const left = Math.min(...textCols) - 1, right = Math.max(...textCols) + lateColumns;
  const inField = (i: number) => {
    if (late) return oldRows.has(Math.floor(i / cols)) && i % cols >= left && i % cols <= right;
    if (typedAtButton) return true;
    const point = cellPoint(i, cols, rows);
    return !onButton(point, button, bounds) && (!oldRows.size || (samePlace && sameRow(point, next.caret)) ||
      [...oldRows].some(row => Math.abs((row + 0.5) / rows - point.y) <= 0.04));
  };
  const visible = (cells: Cells) => next.short && !late ? cells.size > 0 : columnCount(cells, cols) >= textColumns;
  return !visible(changedCells(before, after, inField)) || (!!old && !visible(changedCells(old.pictures[1], after, inField)));
}

/** Whether a place turned into an evenly filled block, as a button does when its field gets text. Glyphs vary from cell to cell. */
function filledBlock(place: number[], after: Buffer, cols: number): boolean {
  const columns = place.map(i => i % cols), rows = place.map(i => Math.floor(i / cols));
  const area = (Math.max(...columns) - Math.min(...columns) + 1) * (Math.max(...rows) - Math.min(...rows) + 1);
  const levels = place.map(i => after[i]).sort((a, b) => a - b), middle = levels[levels.length >> 1];
  return place.length >= area * 0.9 && levels.filter(level => Math.abs(level - middle) <= 8).length >= levels.length / 2;
}

/**
 * Whether the text of a draft appeared somewhere other than the point it was sent to, in the picture after it or in the
 * current one. `box` is a painted shape around that point: a button that repaints with its field, or the field itself
 * with the text inside. Without a shape, the text must be clearly away from the point, where only a filled block may change.
 */
function textElsewhere(draft: Draft, box: OutlineRect | undefined, now: PictureGrid | undefined): boolean {
  return [draft.typed?.after, now].some(picture => {
    const read = readGrids([draft.typed?.before, picture]);
    if (!read) return false;
    const {cols, rows, pictures: [before, after]} = read;
    const at = (i: number) => cellPoint(i, cols, rows);
    const changed = changedCells(before, after), inside = [...changed].filter(i => box && contains(box, at(i)));
    if (box && looksLikeText(inside, cols) && inside.length < box.w * cols * box.h * rows / 2) return false;
    const places = changedPlaces(changed, cols).map(place => place.filter(i => !box || !nearField(box, at(i)))).filter(place => looksLikeText(place, cols));
    if (box) return places.length > 0;
    const away = places.filter(place => place.every(i => Math.abs(at(i).x - draft.caret.x) >= 0.12 || Math.abs(at(i).y - draft.caret.y) > 0.04));
    return away.length > 0 && places.every(place => away.includes(place) || filledBlock(place, after, cols));
  });
}

// A field that loses the focus can change its background by this many brightness levels of 255.
const fieldShade = 40;
// A click counts as one on a search result only when the search changed text in at least this many places, one below another.
const listPlaces = 5;

/**
 * Whether the text that turned `empty` into `typed` over `cells` is gone from `look`. The background can have changed by
 * one shade, which is read right beside the text. A placeholder keeps its color, so its cells change by less than that
 * shade. A caret is left out.
 */
function textGone(empty: Buffer, typed: Buffer, look: Buffer, cells: number[], cols: number): boolean {
  const text = new Set(cells), beside = new Set<number>();
  for (const i of cells) for (let dx = -glyphGap; dx <= glyphGap; dx++) {
    const col = i % cols + dx;
    if (col >= 0 && col < cols && !text.has(i + dx)) beside.add(i + dx);
  }
  if (!beside.size) return false;
  const shade = [...beside].map(i => look[i] - empty[i]).sort((a, b) => a - b)[beside.size >> 1];
  const looksAs = (known: Buffer) => columnCount(cells.filter(i => look[i] - known[i] < Math.min(0, shade) - cellDelta ||
    look[i] - known[i] > Math.max(0, shade) + cellDelta), cols) < textColumns;
  return Math.abs(shade) <= fieldShade && looksAs(empty) && !looksAs(typed);
}

/**
 * The point in the text of `next` that is closest to `point`, when the pictures show that Return at `point` sends only
 * that text. This covers a search result that opens a page with its own field: text without coordinates is recorded at
 * the result, so its point does not show that it is in the other field. All must hold:
 * - The text of `earlier` was a search. The click after it was acknowledged and was on another row, on a list whose text
 *   changed with it. Submit buttons can change with their field too, but hardly so many in one column.
 * - The searched text appeared on the row it was sent to and is gone from there.
 * - The text of `next` differs and was recorded at the result. It is the only new text in the window, is near `point`, is
 *   away from everything that changed with the search, and is still there. Its place, the place right before it and the
 *   one right above it were empty, so the field did not hold the searched text. A placeholder counts as text.
 */
function opensOwnField(earlier: Draft, next: Draft, point: Point, now: PictureGrid | undefined): Point | undefined {
  const clicked = earlier.attempt?.acknowledged ? earlier.attempt.button : undefined;
  if (!clicked || sameRow(clicked, earlier.caret) || !nearButton(clicked, next.caret) || next.atCaret || !earlier.tag || earlier.tag === next.tag) return;
  const read = readGrids([earlier.typed?.before, earlier.typed?.after, next.typed?.before, next.typed?.after, now]);
  if (!read) return;
  const {cols, rows, pictures: [empty, typed, before, after, current]} = read;
  const at = (i: number) => cellPoint(i, cols, rows);
  const extent = (cells: number[]) => {
    const columns = cells.map(i => i % cols), lines = cells.map(i => Math.floor(i / cols));
    return {left: Math.min(...columns), right: Math.max(...columns), top: Math.min(...lines), bottom: Math.max(...lines)};
  };
  const old = changedCells(empty, typed), oldText = [...old].filter(i => Math.abs(at(i).y - earlier.caret.y) <= 0.04);
  if (!looksLikeText(oldText, cols) || ![before, current].every(look => textGone(empty, typed, look, oldText, cols))) return;
  const atClick = (i: number) => Math.abs(i % cols + 0.5 - clicked.x * cols) <= textColumns && Math.abs(Math.floor(i / cols) + 0.5 - clicked.y * rows) <= textColumns;
  // An entry that the search removed leaves an even background, so only the clicked one must still be text.
  const results = changedPlaces(old, cols).filter(cells => looksLikeText(cells, cols) && !(filledBlock(cells, empty, cols) && filledBlock(cells, typed, cols)));
  const result = results.find(cells => cells.some(atClick) && !filledBlock(cells, typed, cols));
  if (!result) return;
  const list = extent(result), below = results.map(extent).filter(e => e.left <= list.right && e.right >= list.left && !sameRow({x: 0, y: (e.top + 0.5) / rows}, earlier.caret));
  if (below.length < listPlaces) return;
  const changed = changedCells(before, after);
  if (changed.size > before.length * typedShare) return;
  const places = changedPlaces(changed, cols).filter(cells => looksLikeText(cells, cols) && !filledBlock(cells, after, cols));
  const place = places[0];
  if (places.length !== 1 || columnCount([...changedCells(after, current)].filter(i => place.includes(i)), cols) >= textColumns) return;
  const {left, right, top, bottom} = extent(place), row = {x: 0, y: (top + bottom + 1) / 2 / rows};
  const inText = {x: Math.min(Math.max(point.x, (left + 0.5) / cols), (right + 0.5) / cols), y: point.y};
  if (!sameRow(row, point) || Math.abs(point.x - inText.x) >= 0.12 || sameRow(row, earlier.caret)) return;
  if (changedPlaces(new Set([...place, ...old]), cols).some(cells => cells.includes(place[0]) && cells.some(i => old.has(i)))) return;
  // A border and a caret take fewer columns than text.
  const inked = (fromRow: number, toRow: number, fromCol: number, toCol: number) => {
    const cells: number[] = [];
    for (let line = Math.max(0, fromRow); line <= toRow; line++) for (let col = Math.max(0, fromCol); col <= toCol; col++) cells.push(line * cols + col);
    const shade = cells.map(i => before[i]).sort((a, b) => a - b)[cells.length >> 1];
    return columnCount(cells.filter(i => Math.abs(before[i] - shade) > cellDelta), cols) >= textColumns;
  };
  const start = left - 2 * textColumns;
  if (inked(top, bottom, left, right) || inked(top, bottom, start, left - 1) || inked(top - 2, top - 1, start, right)) return;
  return inText;
}

/** Bring back the attempts that `latest` was to end when the picture shows that its text did not appear. */
function settleEnds(records: Draft[], latest: Draft, before: PictureGrid, after: PictureGrid): Draft[] {
  latest.typed = {before, after};
  const missing = (latest.ends ?? []).filter(draft => textMissing(draft, latest, after)).map(draft => ({...draft, textMissing: true}));
  delete latest.ends;
  return missing.length ? [...records.filter(draft => draft !== latest), ...missing, latest] : records;
}

/**
 * The window before and after a text input that was sent. Attempts that the text ends come back when it did not appear,
 * so a submit cannot send the earlier text again. Text without coordinates is recorded at the last clicked
 * point, which can be the submit button, so the point cannot show that a new message was started. When the pictures
 * show it (replacesSubmitted), the earlier attempt ends and the next submit is a new one. Otherwise nothing changes.
 */
export function noteTextShown(window: WindowIdentity, before: PictureGrid | undefined, after: PictureGrid | undefined): void {
  const id = receiptKey(window);
  const live = id ? activeDrafts(id) : [];
  const latest = live.at(-1);
  if (!id || !latest || latest.attempt || !before || !after) return;
  const records = settleEnds(live, latest, before, after);
  drafts.set(id, records);
  const replaced = records.filter(draft => replacesSubmitted(draft, latest));
  const last = replaced.at(-1), button = last?.attempt?.button;
  if (!last) return;
  if (button && nearButton(button, latest.caret)) {
    // The text is in the field, not in the button. A click at the button must count as a submit of this draft.
    latest.caret = last.caret;
    latest.field = last.field;
    latest.sentAt = button;
  }
  drafts.set(id, records.filter(draft => !replaced.includes(draft)));
}

function duplicateDraftAttempt(attempt: Draft['attempt'] | Draft['atCaret']): Error {
  const receipt = attempt?.acknowledged
    ? 'The previous possible submission was dispatched and remains unconfirmed.'
    : 'The previous possible submission reached the helper and its delivery is uncertain.';
  // The host ends the turn without tools after this error, so do not ask for another observation.
  return recoveryExhausted(receipt + ' No repeat input was sent. The earlier action may or may not have submitted, so do not repeat it. ' +
    'Tell the user what was attempted and ask them to check this window for the result, for example whether the item was sent or a confirmation appeared.');
}

export function checkDraftRecovery(window: WindowIdentity, pointer?: Point): void {
  const id = receiptKey(window);
  const stop = id && inputStop(id);
  if (stop && (stop.blocked || stop.submission || stop.partial)) throw recoveryExhausted(stop.blocked ? blocked : uncertain);
  const pending = id && activeDrafts(id).find(d => d.attempt && (!pointer || replayedClick(d, pointer) || nearButton(d.caret, pointer)));
  if (pending) throw duplicateDraftAttempt(pending.attempt);
}

// The presentation may change between fused, visual, semantic and pixels. Use the
// native target in its own observed coordinate space and a unique AX identifier when available.
function resolveDraftTarget(look: LookResponse, target: PlatformActRequest['target'], inspectBounds: boolean, draft?: Pick<Draft, 'caret' | 'field'>) {
  type Node = NonNullable<LookResponse['parsedOutline']>['nodes'][number];
  const nodes = look.parsedOutline?.nodes ?? [];
  const raw = 'x' in target ? target : undefined;
  const ref = 'ref' in target ? target.ref : undefined;
  const byRef = ref ? nodes.find(n => n.wireRef === ref) : undefined;
  const width = look.image?.width ?? look.window.framePoints.w;
  const height = look.image?.height ?? look.window.framePoints.h;
  const scaled = (r: OutlineRect) => width > 0 && height > 0 ? {x:r.x/width, y:r.y/height, w:r.w/width, h:r.h/height} : undefined;
  const area = (n: Node) => n.rect!.w*n.rect!.h;
  const smallest = (list: Node[]) => list.reduce<Node | undefined>((best, n) => !best || area(n) <= area(best) ? n : best, undefined);
  const hits = raw ? nodes.filter(n => !n.pictureOnly && !n.offscreen && n.rect && contains(n.rect,raw)) : [];
  const hitNodes = inspectBounds ? hits : [];
  // Chromium exposes AXPress on a page-wide group and on its text fields. A pressable container that holds the
  // edited field (or, without its rect, the caret) is not a control, and a text input never submits.
  const holdsEdit = (n: Node) => {
    const rect = scaled(n.rect!);
    return !!rect && (draft?.field ? covers(rect, draft.field) : !!draft && contains(rect, draft.caret));
  };
  const isControl = (n: Node) => !!n.canPress && !n.isTextInput && !!n.rect && !holdsEdit(n);
  // Any other pressable node under the click is the control, even over a text input whose rect reaches under it.
  const control = byRef ? (isControl(byRef) ? byRef : undefined) : smallest(hitNodes.filter(isControl));
  const rect = (byRef ?? control)?.rect;
  const xy = raw ?? (rect ? {x:rect.x+rect.w/2, y:rect.y+rect.h/2} : undefined);
  const point = xy && width > 0 && height > 0 ? {x:xy.x/width, y:xy.y/height} : undefined;
  const controlId = control?.identifier &&
    nodes.filter(other => other.role === control.role && other.identifier === control.identifier).length === 1
    ? JSON.stringify([control.role,control.identifier]) : undefined;
  // Without a control, a click in or just beside the edited field, or in any text input, places the caret; it does not submit.
  const editing = inspectBounds && !control && !!point && !!draft?.field && nearField(draft.field, point);
  const textField = !control && (editing || (byRef ? !!byRef.isTextInput : hitNodes.some(n => n.isTextInput)));
  const painted = !byRef && !control && !textField && inspectBounds && raw && look.image ? paintedControlBounds(look.image,raw) : undefined;
  const box = control?.rect ?? painted;
  let bounds = box ? scaled(box) : undefined;
  if (painted && bounds && draft && contains(bounds,draft.caret)) bounds = undefined; // The painted editor itself.
  // The input that receives literal text, for later clicks on its chips and tokens.
  const fieldNode = byRef ? (byRef.isTextInput ? byRef : undefined) : smallest(hits.filter(n => n.isTextInput));
  const field = fieldNode?.rect ? scaled(fieldNode.rect) : undefined;
  return {point, controlId, bounds, textField, field, painted: painted && scaled(painted)};
}

/** Immediately before native dispatch, under the window write lock. Retain points, receipt flags, coarse brightness grids and a keyed digest of the text. */
export async function guardDraftSubmission(window: WindowIdentity, look: LookResponse,
  requests: PlatformActRequest[], dispatch: () => Promise<HelperActResult>): Promise<HelperActResult> {
  const id = receiptKey(window);
  if (!id) return dispatch();
  let records = activeDrafts(id);
  const latest = records.at(-1);
  const picture = look.image?.grid;
  if (latest?.unanswered && picture) {
    records = settleEnds(records, latest, latest.unanswered, picture);
    delete latest.unanswered;
  }
  // The text can be drawn after the first screenshot. The one this input was chosen from may show it.
  if (latest && records.some(draft => draft.textMissing)) records = records.filter(draft => !draft.textMissing || textMissing(draft, latest, picture, true));
  if (records.length) drafts.set(id, records);
  let candidate: Draft['attempt'];
  let atCaret: Draft['atCaret'];
  let outsideEditingRow = false;
  let typedAt: Point | undefined;
  let typedField: OutlineRect | undefined;
  let typedTag: string | undefined;
  let typedShort = false;
  let clickedAt: Point | undefined;
  let ownField: Point | undefined;
  let recordedAt: Point | undefined;
  for (const input of requests) {
    const click = (input.action === 'click' || input.action === 'press') && (!input.params.button || input.params.button === 'left');
    const {point, controlId, bounds, textField, field, painted} = resolveDraftTarget(look,input.target,click && !!latest,latest);
    const enter = enters(input);
    for (const draft of records) {
      if (click && draft.atCaret && point && (nearButton(draft.caret, point) || (painted && contains(painted, draft.caret)))) throw duplicateDraftAttempt(draft.atCaret);
      if (!draft.attempt) continue;
      if (click && replayedClick(draft, point, controlId, bounds)) throw duplicateDraftAttempt(draft.attempt);
      if (enter) {
        // Coordinates bind keys to a window, not a field. Require a focus receipt or a newer
        // literal edit in the other input area; neither a click nor a repaint proves a focus change.
        // Only a message typed after opening a search result is decided from the pictures (opensOwnField).
        const focused = draft.attempt.otherField;
        const otherEdit = latest && latest !== draft && !latest.attempt && !draft.textMissing;
        const newEditPoint = otherEdit && (!point || (sameRow(latest.caret, draft.caret)
          ? nearButton(latest.caret, point) : sameRow(latest.caret, point)));
        if ((focused && (!point || nearButton(focused, point))) || newEditPoint) continue;
        // The pictures can show it too, when the earlier text was only a search.
        if (!otherEdit || !point || requests.length !== 1 || submitSequence(input)) throw duplicateDraftAttempt(draft.attempt);
        ownField = opensOwnField(draft, latest, point, picture);
        if (!ownField) throw duplicateDraftAttempt(draft.attempt);
      }
    }
    if (click && requests.length === 1) clickedAt = point;
    // The strict native executor also batches consecutive literal edits of the same field.
    if ((input.action === 'typeText' || (input.action === 'setText' && textField)) &&
      input.params.delivery === 'pid' && input.params.text.length && point) { typedAt = point; typedField = field; typedTag = editTag(input.params.text); typedShort = isShort(input.params.text); }
    if (requests.length !== 1) continue;
    // An opaque button above or below a composer may also submit it. Reserve its own
    // location across a lost reply. A verified focus or ordinary navigation releases it below.
    outsideEditingRow = !!(latest && click && point && !sameRow(latest.caret, point));
    if (latest && !latest.attempt && (enter || (click && !textField && (input.params.clickCount ?? 1) === 1 &&
      (controlId || bounds || (point && (point.x !== latest.caret.x || point.y !== latest.caret.y)))))) {
      candidate = {button: click ? point : undefined, controlId: click ? controlId : undefined, bounds: click ? bounds : undefined, acknowledged: false};
      latest.attempt = candidate; // Keep the attempt if the reply is lost after dispatch, including focused HID Return.
      latest.expires = Date.now() + draftLifetime;
      if (ownField && point) {
        // From here on, as if the text had been sent to its place. A Return beside it can be aimed at Send, so a click there is a repeat.
        recordedAt = latest.caret;
        latest.caret = ownField;
        if (!nearButton(ownField, point)) candidate.button = point;
      }
    }
    // Text without coordinates goes to the last clicked point. When it appeared elsewhere, that point can be the submit button.
    if (latest && click && !textField && !controlId && !bounds && point && (input.params.clickCount ?? 1) === 1 &&
      nearButton(latest.caret, point) && textElsewhere(latest, painted, picture)) {
      latest.atCaret = atCaret = {acknowledged: false};
      latest.expires = Date.now() + draftLifetime;
    }
  }
  if (clickedAt) for (const draft of records) { if (draft.attempt) delete draft.attempt.otherField; }
  // Input can already be visible when the transport loses the reply. Roll back only after a proven refusal.
  if (typedAt) {
    const point = typedAt;
    const near = (d: Draft) => sameRow(d.caret, point) && Math.abs(d.caret.x - point.x) < 0.12;
    const kept = records.filter(d => d.attempt && !d.textMissing && !near(d));
    const others = kept.map(d => d.atCaret ? {...d, atCaret: undefined} : d);
    const ends = records.filter(d => d.atCaret || (d.attempt && !kept.includes(d))).slice(-7)
      .map(d => ({...d, ends: undefined, attempt: kept.includes(d) ? undefined : d.attempt}));
    // More text for a draft that was already seen in the field, sent to the submit point again.
    const more = latest && !latest.attempt && latest.sentAt && !typedField && nearButton(latest.sentAt, point) ? latest : undefined;
    const draft: Draft = {caret: more?.caret ?? point, field: more?.field ?? typedField, sentAt: more?.sentAt, tag: typedTag, short: typedShort, ends, expires: Date.now() + draftLifetime};
    drafts.delete(id);
    drafts.set(id, [...others.slice(-7), draft]);
    if (drafts.size > 128) drafts.delete(drafts.keys().next().value!);
  }
  const rejectedBeforeInput = (code: unknown) => nativeRefusedBeforeInput(code) || refusedByLock(requests, code) || ['stale_look','stale_ref','keyboard_window_changed','keyboard_window_unavailable',
    ...(typedAt ? ['unsafe_text_control','keyboard_field_changed','text_screenshot_changed','cancelled','foreground_required'] : [])].includes(String(code));
  const restore = () => {
    if (typedAt) { if (records.length) drafts.set(id, records); else drafts.delete(id); }
    if (candidate && latest) delete latest.attempt;
    if (recordedAt && latest) latest.caret = recordedAt;
    if (atCaret && latest) delete latest.atCaret;
  };
  let result: HelperActResult;
  try { result = await dispatch(); }
  catch (error) {
    if (rejectedBeforeInput((error as {code?: unknown} | null)?.code)) restore();
    else if (typedAt) { const draft = drafts.get(id)?.at(-1); if (draft) draft.unanswered = picture; }
    throw error;
  }
  const step = result?.steps ? result.steps[0] : result;
  const performed = step?.performed;
  const delivery: string | undefined = performed?.delivery;
  if (performed?.inputDispatch === 'none' || (delivery === 'none' && performed?.inputDispatch !== 'unknown') || (!performed && rejectedBeforeInput(step?.error?.code))) restore();
  else {
    const acknowledged = (delivery === 'pid' || delivery === 'hid' || delivery === 'ax') && !!(performed?.grounding || performed?.verification);
    if (candidate) candidate.acknowledged = acknowledged;
    if (atCaret) atCaret.acknowledged = acknowledged;
  }
  if (atCaret && latest && performed?.focused && !step?.error) delete latest.atCaret; // The point is a text field.
  if (candidate && latest && !step?.error && ((!candidate.bounds && !candidate.controlId && performed?.focused) ||
    (outsideEditingRow && !candidate.bounds && step?.outcome === 'worked' && performed?.grounding === 'coordinates' &&
      (delivery === 'pid' || delivery === 'hid') && performed.verification !== 'pixels'))) {
    delete latest.attempt;
  }
  // Selecting a search result can open another page in the same window. A confirmed click
  // outside the editing row ends the unsubmitted edit; an existing possible send survives.
  if (latest && !latest.attempt && clickedAt && !sameRow(latest.caret, clickedAt) && step?.outcome === 'worked' &&
    !step.error && performed?.grounding === 'coordinates' && (delivery === 'pid' || delivery === 'hid') &&
    !performed.focused && performed.verification !== 'pixels') {
    const pending = records.filter(draft => draft.attempt);
    if (pending.length) drafts.set(id, pending); else drafts.delete(id);
  }
  if (clickedAt && performed?.focused && !step?.error) {
    for (const draft of records) {
      if (draft.attempt && !sameRow(draft.caret, clickedAt)) draft.attempt.otherField = clickedAt;
    }
  }
  if (result?.rootDelta?.some(delta => delta.change === 'closed' && delta.pid === window.pid && delta.ref === 'cgwindow:' + window.pid + ':' + window.windowId)) drafts.delete(id);
  return result;
}
