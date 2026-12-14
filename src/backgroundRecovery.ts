// Track the last unresolved pointer action for each run and exact window. A fresh observation can change resolution, so compare
// window-relative coordinates. A different window has its own independent history.
import { paintedControlBounds } from './controlBounds.ts';
import { createHash } from 'node:crypto';
import type { PictureGrid, LookImage, LookResponse, OutlineRect } from './vendor/outline.ts';
import type { HelperActResult, PlatformActRequest } from './vendor/platform/types.ts';
import { currentOverlayRunId } from './overlayState.ts';
import { nativeRefusedBeforeInput } from './actOutcome.ts';

interface WindowIdentity { pid: number; windowId: number }
interface Point { x: number; y: number }
interface Receipt extends WindowIdentity { point: Point; picture?: PictureGrid; frameHash?: string; verifiedWindow: boolean; freshCapture?: { stateId: string; timestamp: number }; retries: number; repeatRefused?: boolean; phase: 'background' | 'raising' | 'foreground' | 'sent' | 'blocked'; expires: number }
const receipts = new Map<string, Receipt>();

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
  receipts.set(id, { pid: window.pid, windowId: window.windowId, point, picture, frameHash, verifiedWindow, retries, phase: 'background', expires: Date.now() + 120_000 });
  if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
}


interface Draft {
  caret: Point;
  /** The edited text input, as window fractions, when the native target exposed one. */
  field?: OutlineRect;
  attempt?: { button?: Point; bounds?: OutlineRect; controlId?: string; acknowledged: boolean; otherField?: Point };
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
  return !!id && activeDrafts(id).some(draft => draft.attempt?.button && replayedClick(draft, point));
}

function duplicateDraftAttempt(draft: Draft): Error {
  const receipt = draft.attempt?.acknowledged
    ? 'The previous possible submission was dispatched and remains unconfirmed.'
    : 'The previous possible submission reached the helper and its delivery is uncertain.';
  // The host ends the turn without tools after this error, so do not ask for another observation.
  return recoveryExhausted(receipt + ' No repeat input was sent. The earlier action may or may not have submitted, so do not repeat it. ' +
    'Tell the user what was attempted and ask them to check this window for the result, for example whether the item was sent or a confirmation appeared.');
}

export function checkDraftRecovery(window: WindowIdentity, pointer?: Point): void {
  const id = receiptKey(window);
  const pending = id && activeDrafts(id).find(d => d.attempt && (!pointer || replayedClick(d, pointer) || nearButton(d.caret, pointer)));
  if (pending) throw duplicateDraftAttempt(pending);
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
  return {point, controlId, bounds, textField, field};
}

/** Immediately before native dispatch, under the window write lock. Retain only points and receipt flags. */
export async function guardDraftSubmission(window: WindowIdentity, look: LookResponse,
  requests: PlatformActRequest[], dispatch: () => Promise<HelperActResult>): Promise<HelperActResult> {
  const id = receiptKey(window);
  if (!id) return dispatch();
  const records = activeDrafts(id);
  const latest = records.at(-1);
  let candidate: Draft['attempt'];
  let outsideEditingRow = false;
  let typedAt: Point | undefined;
  let typedField: OutlineRect | undefined;
  let clickedAt: Point | undefined;
  for (const input of requests) {
    const click = (input.action === 'click' || input.action === 'press') && (!input.params.button || input.params.button === 'left');
    const {point, controlId, bounds, textField, field} = resolveDraftTarget(look,input.target,click && !!latest,latest);
    const enter = input.action === 'keypress' && input.params.keys.length === 1 && /^(return|enter)$/i.test(input.params.keys[0].trim());
    for (const draft of records) {
      if (!draft.attempt) continue;
      if (click && replayedClick(draft, point, controlId, bounds)) throw duplicateDraftAttempt(draft);
      if (enter) {
        // Coordinates bind keys to a window, not a field. Require a focus receipt or a newer
        // literal edit in the other input area; neither a click nor a repaint proves a focus change.
        const focused = draft.attempt.otherField;
        const otherEdit = latest && latest !== draft && !latest.attempt;
        const newEditPoint = otherEdit && (!point || (sameRow(latest.caret, draft.caret)
          ? nearButton(latest.caret, point) : sameRow(latest.caret, point)));
        if (!(focused && (!point || nearButton(focused, point))) && !newEditPoint) throw duplicateDraftAttempt(draft);
      }
    }
    if (click && requests.length === 1) clickedAt = point;
    // The strict native executor also batches consecutive literal edits of the same field.
    if ((input.action === 'typeText' || (input.action === 'setText' && textField)) &&
      input.params.delivery === 'pid' && input.params.text.length && point) { typedAt = point; typedField = field; }
    if (requests.length !== 1) continue;
    // An opaque button above or below a composer may also submit it. Reserve its own
    // location across a lost reply. A verified focus or ordinary navigation releases it below.
    outsideEditingRow = !!(latest && click && point && !sameRow(latest.caret, point));
    if (latest && !latest.attempt && (enter || (click && !textField && (input.params.clickCount ?? 1) === 1 &&
      (controlId || bounds || (point && (point.x !== latest.caret.x || point.y !== latest.caret.y)))))) {
      candidate = {button: click ? point : undefined, controlId: click ? controlId : undefined, bounds: click ? bounds : undefined, acknowledged: false};
      latest.attempt = candidate; // Keep the attempt if the reply is lost after dispatch, including focused HID Return.
      latest.expires = Date.now() + draftLifetime;
    }
  }
  if (clickedAt) for (const draft of records) { if (draft.attempt) delete draft.attempt.otherField; }
  // Input can already be visible when the transport loses the reply. Roll back only after a proven refusal.
  if (typedAt) {
    const caret = typedAt;
    const others = records.filter(d => d.attempt && (!sameRow(d.caret, caret) || Math.abs(d.caret.x - caret.x) >= 0.12));
    drafts.delete(id);
    drafts.set(id, [...others.slice(-7), {caret, field: typedField, expires: Date.now() + draftLifetime}]);
    if (drafts.size > 128) drafts.delete(drafts.keys().next().value!);
  }
  const rejectedBeforeInput = (code: unknown) => nativeRefusedBeforeInput(code) || ['stale_look','stale_ref','keyboard_window_changed','keyboard_window_unavailable',
    ...(typedAt ? ['unsafe_text_control','keyboard_field_changed','text_screenshot_changed','cancelled','foreground_required'] : [])].includes(String(code));
  const restore = () => {
    if (typedAt) { if (records.length) drafts.set(id, records); else drafts.delete(id); }
    if (candidate && latest) delete latest.attempt;
  };
  let result: HelperActResult;
  try { result = await dispatch(); }
  catch (error) {
    if (rejectedBeforeInput((error as {code?: unknown} | null)?.code)) restore();
    throw error;
  }
  const step = result?.steps ? result.steps[0] : result;
  const performed = step?.performed;
  const delivery: string | undefined = performed?.delivery;
  if (delivery === 'none' || (!performed && rejectedBeforeInput(step?.error?.code))) restore();
  else if (candidate) candidate.acknowledged = (delivery === 'pid' || delivery === 'hid' || delivery === 'ax') && !!(performed?.grounding || performed?.verification);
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
