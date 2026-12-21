// Freefall "act" runs: which tool calls a person must confirm (engine `confirmRequired`),
// the live re-check of a confirmed call, and the hold while a card is open or the user takes over.
// Pre-authorization covers the whole screen: any app, only the high-risk steps and unknown targets ask.
// Inactive (every check answers "no", nothing is recorded) unless a voice run that requested
// pre-authorization is live, so Computer Use without the add-on behaves exactly as before.
import { assessCall, assessStep, changesSomething, isButtonLike, isPressable, riskSummary, stepChanges, stepSummary, type RiskReason, type RiskStep, type RiskTarget } from './freefallRisk.ts';

interface Rect { x: number; y: number; w: number; h: number }
interface OutlineNodeView {
  ref: string; role: string; subrole: string; title: string; description: string; focused: boolean;
  rect?: Rect; children: OutlineNodeView[];
  /** Text read off the screenshot (when the observation read text): on the deepest node under it, or a
   * picture-only node of its own. The live re-read never has it. */
  text?: { string: string; rect?: Rect }[]; pictureOnly?: boolean;
}
export interface ObservationView {
  kind: 'desktop' | 'browser';
  target?: { appName: string; bundleId?: string; pid?: number; windowId?: number; windowTitle: string };
  /** Browser pages: the page address when the frame was taken. */
  url?: string;
  /** Desktop windows: the window frame on screen (points) the tree's rects are placed by — saved: when the screenshot
   * was taken (a click is sent through it); live: now. */
  frame?: Rect;
  /** The saved screenshot's size in pixels (coordinates outside it are refused by the executor). */
  image?: { w: number; h: number };
  /** Live: the tree's units per screen point (1 = window points). */
  scale?: number;
  outline: { root: OutlineNodeView };
}
export type ObservationLookup = (stateId: string) => ObservationView | undefined;
/** Reads the saved frame's window again now (refs matched to the saved frame), without replacing
 * the saved state. undefined = it cannot be read. */
export type LiveLookup = (stateId: string, signal?: AbortSignal) => Promise<ObservationView | undefined>;

/** Pseudo app for the managed browser and page tools. */
const BROWSER = 'forsion.browser';
const KEYBOARD = new Set(['typetext', 'keypress', 'type', 'key']);
const POINTER = new Set(['press', 'click', 'double_click', 'drag']);
const RECORDS = 64;
/** A card the engine never showed (it rejected the call itself) stops holding after this long. */
export const UNSEEN_MS = 10_000;

type Lite = { role: string; subrole: string; name: string; secure?: boolean };
interface Expect { ref?: string; point?: { x: number; y: number }; focused?: boolean; node?: Lite; hit?: Lite }
let clock: () => number = Date.now;
/** Checks only: the gate's clock. */
export function setGateClock(now: (() => number) | undefined): void { clock = now ?? Date.now; }
/** The system's secure keyboard input and the app in front, as the native helper last reported them (and when). */
let secure: { on: boolean; front?: number; at: number } | undefined;
/** The helper reports every 100 ms: an "off" older than this is not used to let typing through. */
export const SECURE_FRESH_MS = 300;
/** The native helper reports the system's secure keyboard input and the frontmost app's pid
 * (undefined: the helper is gone, nothing is known). */
export function setSecureInput(on: boolean | undefined, front?: number): void {
  secure = typeof on === 'boolean' ? { on, front: Number.isSafeInteger(front) ? front : undefined, at: clock() } : undefined;
}
/** What the helper last reported (checks). */
export function secureInputState(): { on: boolean; front?: number } | undefined { return secure && { on: secure.on, front: secure.front }; }
/** Secure input for keys sent to this app now: on anywhere = a password field may have them; off counts only for the
 * app in front (an app in the background turns its secure input off) and only from a fresh sample; else not known. */
function secureFor(pid: number | undefined): boolean | undefined {
  if (!secure) return undefined;
  if (secure.on) return true;
  if (clock() - secure.at > SECURE_FRESH_MS) return undefined;
  return pid !== undefined && secure.front === pid ? false : undefined;
}
/** `freefall_approval`: every = each step that changes something asks; risky = only the four kinds and unknown
 * targets; none = nothing asks, but only once the user's all-level consent is on record (until then: risky). */
export type ApprovalLevel = 'every' | 'risky' | 'none';
const STRICTNESS: Record<ApprovalLevel, number> = { none: 0, risky: 1, every: 2 };
/** The setting as read now. Never set = 'risky' (the default is not written); unreadable or an unknown value = 'every'. */
export function approvalLevel(read: (() => unknown) | undefined): ApprovalLevel {
  return approvalChoice(read) ?? 'every';
}
/** What the user chose, or undefined when it cannot be told (unreadable store, unknown value): never a reason to
 * write anything back, such as withdrawing a consent. */
export function approvalChoice(read: (() => unknown) | undefined): ApprovalLevel | undefined {
  let settings: unknown;
  try { settings = read ? read() : {}; } catch { return undefined; }
  if (!settings || typeof settings !== 'object') return undefined;
  const value = (settings as Record<string, unknown>).freefall_approval;
  if (value === undefined) return 'risky';
  return value === 'every' || value === 'risky' || value === 'none' ? value : undefined;
}
/** 'step' = asked only because the level is "every step" (not one of the risky kinds). */
type AskReason = RiskReason | 'step';
interface Ask {
  reason: AskReason; en: string; zh: string;
  /** act_ui on a saved frame: re-read live before input. */
  stateId?: string; screen: boolean;
  /** evaluate_browser: the page must still be the one it was judged on. */
  page: boolean;
  window?: { pid?: number; windowId?: number; title: string };
  /** The saved screenshot's window frame on screen and its size: a point is placed on screen the way the native
   * click places it, then on the live tree (window points, or the live capture's pixels). */
  /** The saved screenshot's frame on screen (points), its size (pixels), and the window's own rect on it (pixels). */
  frame?: { screen: Rect; image: { w: number; h: number }; root?: Rect };
  /** Managed-browser frame: the page address it was judged on. */
  browser?: { url: string };
  expects: Expect[];
}
interface Entry {
  seq: number; key: string; byId: boolean; ask: Ask | null; state: 'pending' | 'approved' | 'running' | 'free'; seen: boolean; at: number;
  /** The engine approval shown for this ask (bound when the native bar shows it). */
  card?: string;
}
interface Gate {
  runId: string;
  /** Pre-authorization requested: calls are judged and recorded. Otherwise only the user-input hold applies. */
  judge: boolean;
  /** Fixed when the run starts; a later change of the setting can only make it stricter. 'none' only for a run that
   * requested the 'all' level from an engine that has it. */
  level: ApprovalLevel;
  /** 'none': the user's all-level consent is on record right now (read from the engine every time it matters). */
  allNow?: () => Promise<boolean>;
  /** The level as set right now (read when a call is judged and when it runs; only a stricter one applies). */
  levelNow?: () => ApprovalLevel;
  entries: Entry[]; texts: Map<string, Ask>; seq: number;
  /** The user is using the mouse or keyboard: calls wait, running ones are stopped. */
  userHold?: { release: Promise<void>; resolve: () => void };
  inflight: Set<AbortController>;
}
let gate: Gate | undefined;
const voiceRuns = new Set<string>();
// A delayed dispatch may arrive after the engine already reported the run terminal.
const closedRuns = new Set<string>();


/** Every voice run (pre-authorized or not): `jev_ui` is not offered there. */
export function markVoiceRun(runId: string, on: boolean): void { if (on) voiceRuns.add(runId); else voiceRuns.delete(runId); }
export function isVoiceRun(runId: unknown): boolean { return typeof runId === 'string' && voiceRuns.has(runId); }

/** A voice run begins. With pre-authorization requested (`judge`) every acting call is judged,
 * in any app on the screen; otherwise only the user-input hold applies. */
export function openVoiceGate(runId: string, judge = true,
  opts: { level?: ApprovalLevel; allNow?: () => Promise<boolean>; levelNow?: () => ApprovalLevel } = {}): void {
  closeAll();
  // "Never ask" without a way to read the all-level consent is judged as "risky".
  const level = opts.level === 'none' && !opts.allNow ? 'risky' : opts.level ?? 'risky';
  gate = { runId, judge, level, ...(level === 'none' ? { allNow: opts.allNow } : {}), ...(opts.levelNow ? { levelNow: opts.levelNow } : {}),
    entries: [], texts: new Map(), seq: 0, inflight: new Set() };
}
function tighten(g: Gate, level: ApprovalLevel): void {
  if (STRICTNESS[level] <= STRICTNESS[g.level]) return;
  g.level = level;
  if (level !== 'none') g.allNow = undefined;
}
/** The level read now (an unreadable one is "every"): only a stricter one applies. */
function tightenNow(g: Gate): void {
  if (!g.levelNow) return;
  let level: ApprovalLevel = 'every';
  try { level = g.levelNow(); } catch { level = 'every'; }
  tighten(g, STRICTNESS[level] === undefined ? 'every' : level);
}
/** The setting changed while the run is going: only a stricter level takes effect. */
export function tightenVoiceGate(runId: string, level: ApprovalLevel): void {
  if (gate?.runId === runId) tighten(gate, level);
}
/** The live gate's level (checks). */
export function voiceGateLevel(): ApprovalLevel | undefined { return gate?.level; }
function closeAll() {
  if (!gate) return;
  const g = gate;
  gate = undefined;
  closedRuns.add(g.runId);
  g.userHold?.resolve();
  for (const c of g.inflight) c.abort(new Error('stopped'));
}
export function closeVoiceGate(runId: string): void {
  if (gate?.runId === runId) closeAll();
}
export function voiceGateActive(): boolean { return !!gate; }
/** A pre-authorized voice task is live: browser frames then carry their fields' input types. */
export function voiceGateJudging(): boolean { return !!gate?.judge; }
/** An approved step of this run has not finished yet: the next card waits until it has (one card at a time). */
export function approvedRunning(runId?: string): boolean {
  return !!gate && runId === gate.runId && gate.entries.some(e => e.ask && (e.state === 'approved' || e.state === 'running'));
}
/** Cards of this run waiting for an answer, or an approved call still running: no other input is sent. */
export function confirmShowing(runId?: string): boolean {
  return !!gate && runId === gate.runId && gate.entries.some(e => e.ask && e.state !== 'free');
}
/** Native text for an engine card whose reason came from `confirmReason`. */
export function confirmText(detail: string, zh: boolean): { summary: string; label: string; deny: string } | undefined {
  const ask = gate?.texts.get(detail);
  if (!ask) return undefined;
  // [yes zh, yes en, no zh, no en]: the "no" key names the action it skips.
  const labels: Record<AskReason, [string, string, string, string]> = {
    send: ['发送', 'Send', '不发', 'Don’t send'], delete: ['删除', 'Delete', '不删', 'Don’t delete'],
    pay: ['付款', 'Pay', '不付', 'Don’t pay'], secret: ['输入', 'Type', '不输入', 'Don’t type'],
    unknown: ['允许', 'Allow', '不允许', 'Don’t allow'], step: ['允许', 'Allow', '不允许', 'Don’t allow'],
  };
  const [yz, ye, nz, ne] = labels[ask.reason];
  return { summary: zh ? ask.zh : ask.en, label: zh ? yz : ye, deny: zh ? nz : ne };
}

function find(node: OutlineNodeView | undefined, test: (n: OutlineNodeView) => boolean, depth = 0): OutlineNodeView | undefined {
  if (!node || depth > 64) return undefined;
  if (test(node)) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, test, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}
/** The nodes from the root down to the deepest accessibility node under a point (text read off the picture is not
 * one); a later sibling is drawn on top. */
function hitPath(node: OutlineNodeView | undefined, p: { x: number; y: number }, depth = 0): OutlineNodeView[] | undefined {
  if (!node || depth > 64 || node.pictureOnly) return undefined;
  const r = node.rect;
  const inside = !!r && p.x >= r.x && p.y >= r.y && p.x < r.x + r.w && p.y < r.y + r.h;
  for (const child of [...(node.children ?? [])].reverse()) {
    const deeper = hitPath(child, p, depth + 1);
    if (deeper) return [node, ...deeper];
  }
  return inside ? [node] : undefined;
}
function hitAt(node: OutlineNodeView | undefined, p: { x: number; y: number }): OutlineNodeView | undefined {
  return hitPath(node, p)?.at(-1);
}
function nameOf(node: OutlineNodeView): string { return node.title || node.description || ownText(node); }
/** A point on the saved screenshot (without its size: within the root's far corner). */
function onImage(obs: ObservationView, root: OutlineNodeView, p: { x: number; y: number }): boolean {
  const w = obs.image?.w ?? (root.rect ? root.rect.x + root.rect.w : 0);
  const h = obs.image?.h ?? (root.rect ? root.rect.y + root.rect.h : 0);
  return p.x >= 0 && p.y >= 0 && p.x < w && p.y < h;
}
function inside(r: Rect | undefined, p: { x: number; y: number }, pad = 0): boolean {
  return !!r && p.x >= r.x - pad && p.y >= r.y - pad && p.x < r.x + r.w + pad && p.y < r.y + r.h + pad;
}
/** Text read off the screenshot at a point (boxes on any node, picture-only nodes), in reading order. */
function textAt(root: OutlineNodeView | undefined, p: { x: number; y: number }): string {
  const out: string[] = [];
  const walk = (n: OutlineNodeView | undefined, depth: number) => {
    if (!n || depth > 64) return;
    for (const t of n.text ?? []) if (typeof t?.string === 'string' && inside(t.rect, p, 4)) out.push(t.string);
    if (n.pictureOnly && inside(n.rect, p, 4)) out.push(n.title || n.description || '');
    for (const c of n.children ?? []) walk(c, depth + 1);
  };
  walk(root, 0);
  return out.filter(Boolean).join(' ').slice(0, 200);
}
/** Text read off the screenshot on the node itself. */
function ownText(node: OutlineNodeView): string {
  return (node.text ?? []).map(t => t?.string).filter((t): t is string => typeof t === 'string' && !!t).join(' ').slice(0, 200);
}
// Nodes that only hold other controls: a click on one is judged by what is drawn at the point.
const HOLDERS = new Set(['axwindow', 'axsheet', 'axdrawer', 'axgroup', 'axscrollarea', 'axsplitgroup', 'axlayoutarea', 'axlayoutitem',
  'axunknown', 'axtoolbar', 'axtabgroup', 'axlist', 'axoutline', 'axtable', 'axbrowser', 'axwebarea', 'axapplication']);
function holder(node: OutlineNodeView): boolean {
  return HOLDERS.has((node.role ?? '').toLowerCase()) && !(node.title || node.description);
}
/** Window titles: the saved frame writes "(untitled)" where the live list has "". */
function sameTitle(a: string | undefined, b: string | undefined): boolean {
  const norm = (t: string | undefined) => { const v = (t ?? '').trim(); return v === '(untitled)' ? '' : v; };
  return norm(a) === norm(b);
}
function lite(node: OutlineNodeView | undefined): Lite | undefined {
  if (!node) return undefined;
  return { role: node.role ?? '', subrole: node.subrole ?? '', name: (node.title || node.description || '').slice(0, 200),
    secure: node.role === 'AXSecureTextField' || node.subrole === 'AXSecureTextField' };
}
function same(a: Lite | undefined, b: Lite | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.role === b.role && a.subrole === b.subrole && a.name === b.name && !!a.secure === !!b.secure;
}
function toTarget(node: OutlineNodeView, obs: ObservationView): RiskTarget {
  const secure = node.role === 'AXSecureTextField' || node.subrole === 'AXSecureTextField';
  // An unnamed control is named by the text read off the screenshot on it, when there is some.
  return { role: node.role, subrole: node.subrole, name: (node.title || node.description || ownText(node)).slice(0, 200), secure, ...where(obs) };
}
function where(obs: ObservationView): Pick<RiskTarget, 'window' | 'app' | 'bundleId'> {
  const title = obs.target?.windowTitle;
  return { window: title === '(untitled)' ? '' : title, app: obs.kind === 'browser' ? 'Browser' : obs.target?.appName,
    bundleId: obs.kind === 'browser' ? BROWSER : obs.target?.bundleId };
}
/** Keys that can move focus to another control. */
function movesFocus(kind: string, step: any): boolean {
  if (POINTER.has(kind) || kind === 'keypress' || kind === 'key') return true;
  return KEYBOARD.has(kind) && /[\t\r\n]/.test(typeof step?.text === 'string' ? step.text : '');
}

interface Resolved { steps: RiskStep[]; /** The app (or browser page) the call acts in can be told. */ appKnown: boolean;
  stateId?: string; screen: boolean; page: boolean; window?: Ask['window']; frame?: Ask['frame']; browser?: Ask['browser']; expects: Expect[] }
function resolve(tool: string, args: any, lookup: ObservationLookup): Resolved {
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'ensure_app') {
    // By bundle id, or by name: ensure_app itself refuses a name that matches more than one running or
    // installed app, so a name it acts on is one app.
    const named = (typeof a.bundleId === 'string' && a.bundleId.trim()) || (typeof a.app === 'string' && a.app.trim());
    return { steps: [], appKnown: !!named, screen: false, page: false, expects: [] };
  }
  const stateId = typeof a.stateId === 'string' ? a.stateId.trim() : undefined;
  if (tool === 'launch_browser' || tool === 'navigate_browser' || tool === 'evaluate_browser') {
    const obs = tool === 'evaluate_browser' && stateId ? lookup(stateId) : undefined;
    return { steps: [], appKnown: true, stateId, screen: false, page: tool === 'evaluate_browser', expects: [],
      browser: obs?.kind === 'browser' && typeof obs.url === 'string' ? { url: obs.url } : undefined };
  }
  const obs = stateId ? lookup(stateId) : undefined;
  const steps: RiskStep[] = [];
  const expects: Expect[] = [];
  const root = obs?.outline.root;
  const actions: any[] = Array.isArray(a.actions) ? a.actions : Array.isArray(a.steps) ? a.steps : [];
  if (Array.isArray(a.click)) {
    if (obs?.kind === 'desktop' && a.actions === undefined && a.steps === undefined) {
      actions.push({ action: 'click', x: a.click[0], y: a.click[1] });
    } else steps.push({ kind: 'click', target: null });
  }
  if (Array.isArray(a.hover)) steps.push({ kind: 'hover', target: null });
  let focusMoved = false;
  for (const step of actions) {
    const kind = String(step?.action ?? step?.kind ?? '').toLowerCase();
    let node: OutlineNodeView | undefined;
    let target: RiskTarget | null = null;
    // The executor trims the ref before it looks it up: so does the check.
    const ref = typeof step?.ref === 'string' ? step.ref.trim().replace(/^@/, '') : '';
    const byPoint = Number.isFinite(step?.x) && Number.isFinite(step?.y);
    if (root && ref) {
      node = find(root, n => n.ref === ref || n.ref === '@' + ref);
      const r = node?.rect;
      // Browser frames have no geometry: their controls are checked by ref only.
      const center = r && r.w > 0 && r.h > 0 ? { x: r.x + r.w / 2, y: r.y + r.h / 2 } : undefined;
      expects.push({ ref, node: lite(node), ...(center ? { point: center, hit: lite(hitAt(root, center)) } : {}) });
    } else if (root && KEYBOARD.has(kind)) {
      // Keys follow the live focus (coordinates only send them to the window, they never click or focus a field):
      // after a click, Tab or Return earlier in this call it is unknown.
      if (!focusMoved) node = find(root, n => n.focused);
      expects.push({ focused: true, node: lite(node) });
      // No focus in the frame (and none moved in this call): judged by its window, app and the system's secure input.
      if (!node && !focusMoved && obs?.kind === 'desktop') target = { role: '', name: '', unresolved: 'focus', secureInput: secureFor(obs.target?.pid), ...where(obs) };
    } else if (root && byPoint) {
      // Coordinates are screenshot pixels, the same as the saved frame's rects.
      const point = { x: Number(step.x), y: Number(step.y) };
      const path = hitPath(root, point);
      const under = path?.at(-1);
      expects.push({ point, hit: lite(under) });
      if (under && !holder(under)) {
        // Text or a picture inside a button: the button is pressed, judged by its name and what is written on it.
        const press = isPressable(under.role) ? undefined : path!.slice(0, -1).reverse().find(n => isButtonLike(n.role));
        if (press && obs) target = { ...toTarget(press, obs), name: [nameOf(press), nameOf(under)].filter(Boolean).join(' ').slice(0, 200) };
        else node = under;
      } else if (obs && (under || onImage(obs, root, point))) {
        // No control to judge there (a holder, a window drawn as one picture, a spot on the screenshot outside every
        // accessibility rect): the text read there, else the window title. Off the screenshot: cannot be told.
        target = { role: '', name: textAt(root, point), unresolved: 'point', ...where(obs) };
      }
    }
    if (movesFocus(kind, step)) focusMoved = true;
    const count = Number(step?.clickCount ?? step?.count);
    steps.push({ kind, text: typeof step?.text === 'string' ? step.text : undefined,
      keys: Array.isArray(step?.keys) ? step.keys.map(String) : undefined, target: node && obs ? toTarget(node, obs) : target,
      ...(Number.isFinite(count) && count > 1 ? { count } : {}) });
  }
  return { steps, appKnown: !!obs && (obs.kind === 'browser' || !!obs.target?.bundleId), stateId, screen: tool === 'act_ui', page: false, expects,
    frame: obs?.kind === 'desktop' && obs.frame && obs.image ? { screen: obs.frame, image: obs.image, ...(root?.rect ? { root: root.rect } : {}) } : undefined,
    window: obs?.kind === 'desktop' && obs.target ? { pid: obs.target.pid, windowId: obs.target.windowId, title: obs.target.windowTitle } : undefined,
    browser: obs?.kind === 'browser' && typeof obs.url === 'string' ? { url: obs.url } : undefined };
}
function argsKey(tool: string, args: unknown): string {
  try { return 'args:' + tool + ' ' + JSON.stringify(args); } catch { return 'args:' + tool; }
}
function callId(context: unknown): string | undefined {
  const id = (context as { toolCallId?: unknown } | undefined)?.toolCallId;
  return typeof id === 'string' && id ? 'id:' + id : undefined;
}
/** A call with several steps where one needs a person: that step must be sent alone ("every step": each step
 * that changes something). */
function splitNeeded(r: Resolved, level: ApprovalLevel): AskReason | undefined {
  if (r.steps.length < 2) return undefined;
  for (const step of r.steps) {
    const v = assessStep(step);
    if (v.ask) return v.reason ?? 'unknown';
  }
  if (level === 'every' && r.steps.filter(stepChanges).length > 0) return 'step';
  return undefined;
}

/** The verdict for one call: the card text when a person must confirm it, or the reason a batch must be split. */
function judge(tool: string, args: unknown, lookup: ObservationLookup, level: ApprovalLevel): { ask: Ask | null; split?: AskReason } {
  let r: Resolved | undefined;
  try { r = resolve(tool, args, lookup); } catch { r = undefined; }
  if (!r) return { ask: { reason: 'unknown', en: riskSummary('unknown', false), zh: riskSummary('unknown', true), screen: tool === 'act_ui', page: false, expects: [] } };
  const split = splitNeeded(r, level);
  if (split) return { ask: null, split };
  let verdict = assessCall(tool, r.steps);
  let about: RiskTarget | null = r.steps.find(s => assessStep(s).ask)?.target ?? null;
  // Any app on the screen is covered; a call whose app cannot be told still asks.
  if (!verdict.ask && !r.appKnown) { verdict = { ask: true, reason: 'unknown' }; about = null; }
  // "Every step": a call that changes something asks with a short line of what it does.
  if (!verdict.ask && level === 'every' && changesSomething(tool, r.steps)) {
    const step = r.steps.find(stepChanges);
    const a = args && typeof args === 'object' ? args as Record<string, unknown> : {};
    const url = typeof a.url === 'string' ? a.url : undefined;
    const page = tool === 'navigate_browser' ? { url } : tool === 'launch_browser' ? { url, browser: true }
      : tool === 'ensure_app' ? { app: String((typeof a.app === 'string' && a.app.trim()) || (typeof a.bundleId === 'string' && a.bundleId.trim()) || '') } : undefined;
    return { ask: { reason: 'step', en: stepSummary(step, false, page), zh: stepSummary(step, true, page),
      stateId: r.stateId, screen: r.screen, page: r.page, window: r.window, frame: r.frame, browser: r.browser, expects: r.expects } };
  }
  if (!verdict.ask) return { ask: null };
  const reason = verdict.reason ?? 'unknown';
  return { ask: { reason, en: riskSummary(reason, false, about), zh: riskSummary(reason, true, about),
    stateId: r.stateId, screen: r.screen, page: r.page, window: r.window, frame: r.frame, browser: r.browser, expects: r.expects } };
}

let contextless = false;
/** The engine's last confirmRequired call came without its call context (an engine that cannot tell runs
 * apart): voice tasks then stop requesting pre-authorization. */
export function engineLacksCallContext(): boolean { return contextless; }

/** Engine `confirmRequired`: an English reason when a person must confirm this call, else null.
 * Only calls of the live gated voice run are judged; any other run keeps the user's approval setting.
 * Without a call context the run is unknown: while a voice task is judged the call is judged as its own
 * (fail closed). Every judged call is recorded once (by its call id when the engine gives one, else in
 * order) so the call that runs is matched to its own verdict. */
export function confirmReason(tool: string, args: unknown, lookup: ObservationLookup, call?: { runId?: unknown; toolCallId?: unknown }): string | null {
  const g = gate;
  contextless = typeof call?.runId !== 'string';
  if (!g || !g.judge || (!contextless && call!.runId !== g.runId)) return null;
  tightenNow(g);
  // "Never ask" is judged as "risky": the engine itself skips the card only while the all-level consent is on record.
  const { ask, split } = judge(tool, args, lookup, g.level);
  // A batch with a step to confirm is refused before it runs (see beginCall): no card for it.
  if (split) return null;
  const id = callId(call);
  // The engine judges a call again after its consent card: the newer verdict replaces the one not yet on a card.
  if (id) for (const e of [...g.entries]) if (e.byId && e.key === id && !e.card && (e.state === 'pending' || e.state === 'free')) g.entries.splice(g.entries.indexOf(e), 1);
  g.entries.push({ seq: ++g.seq, key: id ?? argsKey(tool, args), byId: !!id, ask, state: ask ? 'pending' : 'free', seen: false, at: Date.now() });
  // Old verdicts that never ran: only answered ("free") ones are dropped first; a pending ask is never dropped silently.
  while (g.entries.length > RECORDS) {
    const i = g.entries.findIndex(e => e.state === 'free');
    g.entries.splice(i >= 0 ? i : 0, 1);
  }
  if (ask) {
    g.texts.set(ask.en, ask);
    for (const key of g.texts.keys()) if (g.texts.size > RECORDS) g.texts.delete(key);
  }
  return ask ? ask.en : null;
}

/** The engine's open cards of this run (details of must-confirm cards): a card that was shown and is
 * gone without being approved here was rejected; one never shown for UNSEEN_MS was rejected by the engine. */
export function reconcileCards(runId: string, cards: readonly (string | { id: string; detail: string })[], now = Date.now()): void {
  const g = gate;
  if (!g || g.runId !== runId) return;
  const ids = new Set<string>();
  const open = new Map<string, number>();
  for (const c of cards) {
    const card = typeof c === 'string' ? { id: '', detail: c } : c;
    if (card.id) ids.add(card.id);
    // Cards already bound to an entry are matched by their id below, not counted by text.
    if (card.id && g.entries.some(e => e.card === card.id)) continue;
    open.set(card.detail, (open.get(card.detail) ?? 0) + 1);
  }
  for (const e of [...g.entries]) {
    // Approved here but never run (the engine dropped it): stop holding after a minute.
    if (e.ask && e.state === 'approved' && now - e.at > 60_000) { g.entries.splice(g.entries.indexOf(e), 1); continue; }
    if (!e.ask || e.state !== 'pending') continue;
    if (e.card) {
      if (ids.has(e.card)) e.seen = true;
      else g.entries.splice(g.entries.indexOf(e), 1);
      continue;
    }
    const left = open.get(e.ask.en) ?? 0;
    if (left > 0) { open.set(e.ask.en, left - 1); e.seen = true; continue; }
    if (e.seen || now - e.at > UNSEEN_MS) g.entries.splice(g.entries.indexOf(e), 1);
  }
}
/** The native bar shows the engine card `approvalId` with this text: it belongs to the oldest unbound ask with
 * that text. Only a bound card can be answered. */
export function bindCard(runId: string, approvalId: string, detail: string): void {
  const g = gate;
  if (!g || g.runId !== runId || !approvalId || g.entries.some(e => e.card === approvalId)) return;
  const e = g.entries.find(x => x.ask && x.state === 'pending' && !x.card && x.ask.en === detail);
  if (e) { e.card = approvalId; e.seen = true; }
}
/** The person answered the card `approvalId` on the native bar. Approved: it holds until that call has run. */
export function markAnswered(runId: string, approvalId: string, approved: boolean): void {
  const g = gate;
  if (!g || g.runId !== runId || !approvalId) return;
  const e = g.entries.find(x => x.ask && x.state === 'pending' && x.card === approvalId);
  if (!e) return;
  if (approved) { e.state = 'approved'; e.at = Date.now(); } else g.entries.splice(g.entries.indexOf(e), 1);
}

/** The user is using the mouse or keyboard during the run: stop the running step, hold the next ones. */
export function holdForUser(runId: string): boolean {
  const g = gate;
  if (!g || g.runId !== runId) return false;
  if (!g.userHold) {
    let resolve!: () => void;
    const release = new Promise<void>(r => { resolve = r; });
    g.userHold = { release, resolve };
  }
  for (const c of g.inflight) c.abort(new Error('The user started using the mouse or keyboard, so this step was stopped. Wait for the user before acting again.'));
  return true;
}
export function resumeUser(runId: string): void {
  const g = gate;
  if (!g || g.runId !== runId || !g.userHold) return;
  g.userHold.resolve();
  g.userHold = undefined;
}
export function userHolding(runId?: string): boolean { return !!gate?.userHold && runId === gate.runId; }

export interface Ticket { entry?: Entry; controller: AbortController; runId: string }
const WAITING = 'Waiting for the user to answer a confirmation. No input is sent until they do; try this step again after.';
/** Right before an acting tool of the gated run executes. Throws (nothing sent) when the call must not run. */
export async function beginCall(tool: string, args: unknown, lookup: ObservationLookup, live: LiveLookup,
  context: { runId?: string; toolCallId?: unknown; userConfirmedCall?: boolean; signal?: AbortSignal }): Promise<Ticket | undefined> {
  const g = gate;
  context.signal?.throwIfAborted();
  if (!g || context.runId !== g.runId) {
    if (context.runId && (closedRuns.has(context.runId) || isVoiceRun(context.runId))) throw Error('The voice task ended. Nothing was sent.');
    return undefined;
  }
  while (g.userHold && gate === g) {
    // Held while the user works; the run's own stop aborts the wait.
    await Promise.race([g.userHold.release, new Promise((_, reject) => {
      if (context.signal?.aborted) reject(context.signal.reason);
      context.signal?.addEventListener('abort', () => reject(context.signal!.reason), { once: true });
    })]);
  }
  if (gate !== g) throw new Error('The voice task ended. Nothing was sent.');
  if (!g.judge) {
    const plain: Ticket = { controller: new AbortController(), runId: g.runId };
    g.inflight.add(plain.controller);
    return plain;
  }
  // Judged again now, at the level set now: a call that needs a person runs only on its own approved record (fail
  // closed when the engine skipped the check or the call id does not match).
  tightenNow(g);
  let verdict = judge(tool, args, lookup, g.level);
  const id = callId(context);
  const key = argsKey(tool, args);
  const matches = g.entries.filter(e => e.state !== 'running' && (id && e.byId ? e.key === id : !e.byId && e.key === key));
  // A confirmed call takes only an ask the person approved (else a plain verdict); an unconfirmed one a plain verdict.
  const entry = context.userConfirmedCall
    ? matches.find(e => e.ask && e.state === 'approved') ?? matches.find(e => !e.ask)
    : matches.find(e => !e.ask) ?? matches.find(e => e.ask);
  // "Never ask": a call the engine let through without a card runs only while the user's all-level consent is on
  // record, read now (unreadable, an error or any other answer = refused below, as at the "risky" level).
  if (!context.userConfirmedCall && g.level === 'none' && g.allNow && (verdict.split || verdict.ask || entry?.ask)) {
    const granted = await allGranted(g.allNow, context.signal);
    if (gate !== g) throw new Error('The voice task ended. Nothing was sent.');
    context.signal?.throwIfAborted();
    // The level may have become stricter while the consent was read: then it is judged at that level.
    tightenNow(g);
    if (g.level !== 'none') verdict = judge(tool, args, lookup, g.level);
    else if (granted) {
      // Its own record and asks never shown (the engine skips them at this level) no longer hold the run.
      for (const e of [...g.entries]) if (e === entry || (e.ask && e.state === 'pending' && !e.card && !e.seen)) g.entries.splice(g.entries.indexOf(e), 1);
      if (g.userHold) throw new Error(TAKEN_OVER);
      const free: Ticket = { controller: new AbortController(), runId: g.runId };
      g.inflight.add(free.controller);
      return free;
    }
  }
  if (verdict.split) {
    throw new Error(verdict.split === 'step'
      ? 'In this task every step that changes something needs the user\'s confirmation, so nothing was sent. Send one such step per call.'
      : `This call has several steps and one of them needs the user's confirmation (${verdict.split}). Nothing was sent. Send that step alone in its own call, after the other steps.`);
  }
  if (context.userConfirmedCall) {
    // Approved on a card: its own verdict must be here. Missing = we cannot tell what was approved.
    if (!entry) throw new Error('This confirmed step could not be matched to what the user approved, so nothing was sent. Observe the window again and retry.');
  } else if (entry?.ask) {
    // A must-confirm verdict running without an answer: never.
    throw new Error('This step needs the user to confirm it first. Nothing was sent.');
  }
  const approved = !!(context.userConfirmedCall && entry?.ask && entry.state === 'approved');
  if (verdict.ask && !approved) throw new Error(NO_RECORD);
  if (!approved && confirmShowing(g.runId)) throw new Error(WAITING);
  if (entry && !entry.ask) g.entries.splice(g.entries.indexOf(entry), 1);
  const ticket: Ticket = { controller: new AbortController(), runId: g.runId, ...(approved ? { entry } : {}) };
  if (approved && entry?.ask) {
    entry.state = 'running';
    try { await recheck(entry.ask, live, context.signal); context.signal?.throwIfAborted(); } catch (error) { finishCall(ticket, false); throw error; }
  }
  if (gate !== g) throw new Error('The voice task ended. Nothing was sent.');
  // The user took over while this step waited or was re-read: it is not sent.
  if (g.userHold) { finishCall(ticket, false); throw new Error(TAKEN_OVER); }
  g.inflight.add(ticket.controller);
  return ticket;
}
/** The all-level consent read for one call: true only for a yes within five seconds. */
async function allGranted(read: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read().then(v => v === true, () => false), new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), 5_000);
      if (signal?.aborted) resolve(false);
      signal?.addEventListener('abort', () => resolve(false), { once: true });
    })]);
  } catch { return false; } finally { clearTimeout(timer); }
}
const NO_RECORD = 'This step needs the user\'s confirmation and no approval for it was recorded, so nothing was sent. Observe again and retry; it will ask the user.';
const TAKEN_OVER = 'The user started using the mouse or keyboard, so this step was not sent. Wait for the user before acting again.';
/** After the call: its verdict is used up. */
export function finishCall(ticket: Ticket | undefined, _ok?: boolean): void {
  const g = gate;
  if (!ticket || !g || g.runId !== ticket.runId) return;
  g.inflight.delete(ticket.controller);
  const e = ticket.entry;
  if (!e) return;
  const i = g.entries.indexOf(e);
  if (i >= 0) g.entries.splice(i, 1);
}

async function recheck(ask: Ask, live: LiveLookup, signal?: AbortSignal): Promise<void> {
  // Screen input re-reads its target; evaluate_browser checks that the page is still the same one.
  // App switches and browser navigation act on their arguments.
  if (!ask.screen && !ask.page) return;
  const changed = 'The window changed since the user approved this step, so nothing was sent. Observe the window again; the step will ask again if it is still needed.';
  if (!ask.stateId || !(ask.window || ask.browser)) {
    throw new Error('This step could not be checked against the live window, so nothing was sent. Observe the window again (with refs) and retry.');
  }
  let now: ObservationView | undefined;
  try { now = await live(ask.stateId, signal); } catch { now = undefined; }
  if (ask.browser) {
    if (!now || now.kind !== 'browser' || typeof now.url !== 'string') {
      throw new Error('Could not read the page again before sending, so nothing was sent. Observe the page again and retry.');
    }
    if (now.url !== ask.browser.url) {
      throw new Error('The page changed since the user approved this step (its address is different), so nothing was sent. Observe the page again; the step will ask again if it is still needed.');
    }
    if (!ask.screen) return;
  } else {
    if (!now || now.kind !== 'desktop' || !now.target || !ask.window) {
      throw new Error('Could not read the window again before sending, so nothing was sent. Observe the window again and retry.');
    }
    const w = ask.window;
    if (now.target.pid !== w.pid || (w.windowId && now.target.windowId && now.target.windowId !== w.windowId) || !sameTitle(now.target.windowTitle, w.title)) throw new Error(changed);
  }
  const root = now.outline.root;
  // A point of the saved screenshot, placed on screen as the native click places it (through the saved window frame),
  // then on the live tree. A window that moved or was resized gets the click somewhere else: changed.
  const fresh = now;
  const onLive = (p: { x: number; y: number }): { x: number; y: number } => {
    const a = ask.frame, b = fresh.frame;
    // Frames without geometry on either side (hand-made states): the same units.
    if (!a && !b) return p;
    if (!a || !b || !(a.image.w > 0 && a.image.h > 0)) throw new Error(changed);
    const k = fresh.scale && fresh.scale > 0 ? fresh.scale : 1;
    // The window itself on screen, both times: the screenshot's frame can be wider than the window, and a live read
    // without a screenshot reports the window's own frame, so compare the window's rect, not the two frames.
    const sx = a.screen.w > 0 ? a.image.w / a.screen.w : 0, sy = a.screen.h > 0 ? a.image.h / a.screen.h : 0;
    if (!(sx > 0 && sy > 0)) throw new Error(changed);
    const ar = a.root, br = root?.rect;
    const was = ar ? { x: a.screen.x + ar.x / sx, y: a.screen.y + ar.y / sy, w: ar.w / sx, h: ar.h / sy } : a.screen;
    const is = br ? { x: b.x + br.x / k, y: b.y + br.y / k, w: br.w / k, h: br.h / k } : b;
    const tol = Math.max(1, 1 / Math.min(sx, sy, k)) + 0.5;
    const off = (u: number, v: number) => !(Math.abs(u - v) <= tol);
    if (off(was.x, is.x) || off(was.y, is.y) || off(was.w, is.w) || off(was.h, is.h)) throw new Error(changed);
    const rx = Math.min(Math.max(p.x / a.image.w, 0), 1), ry = Math.min(Math.max(p.y / a.image.h, 0), 1);
    return { x: (a.screen.x + a.screen.w * rx - b.x) * k, y: (a.screen.y + a.screen.h * ry - b.y) * k };
  };
  for (const x of ask.expects) {
    if (x.ref !== undefined && !same(x.node, lite(find(root, n => n.ref === x.ref || n.ref === '@' + x.ref)))) throw new Error(changed);
    if (x.point && !same(x.hit, lite(hitAt(root, onLive(x.point))))) throw new Error(changed);
    if (x.focused && !same(x.node, lite(find(root, n => n.focused)))) throw new Error(changed);
  }
}
