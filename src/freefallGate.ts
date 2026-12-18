// Freefall "act" runs: which tool calls a person must confirm (engine `confirmRequired`),
// the live re-check of a confirmed call, the hold while a card is open or the user takes over,
// and the app scope of the run's pre-authorization.
// Inactive (every check answers "no", nothing is recorded) unless a voice run that requested
// pre-authorization is live, so Computer Use without the add-on behaves exactly as before.
import { assessCall, assessScope, assessStep, riskSummary, type RiskReason, type RiskStep, type RiskTarget } from './freefallRisk.ts';

interface Rect { x: number; y: number; w: number; h: number }
interface OutlineNodeView {
  ref: string; role: string; subrole: string; title: string; description: string; focused: boolean;
  rect?: Rect; children: OutlineNodeView[];
}
export interface ObservationView {
  kind: 'desktop' | 'browser';
  target?: { appName: string; bundleId?: string; pid?: number; windowId?: number; windowTitle: string };
  outline: { root: OutlineNodeView };
}
export type ObservationLookup = (stateId: string) => ObservationView | undefined;
/** Reads the saved frame's window again now (refs matched to the saved frame), without replacing
 * the saved state. undefined = it cannot be read. */
export type LiveLookup = (stateId: string, signal?: AbortSignal) => Promise<ObservationView | undefined>;

/** Pseudo app for the managed browser and page tools: outside the spoken-to app, asks once. */
const BROWSER = 'forsion.browser';
const KEYBOARD = new Set(['typetext', 'keypress', 'type', 'key']);
const POINTER = new Set(['press', 'click', 'double_click', 'drag']);
const RECORDS = 64;
/** A card the engine never showed (it rejected the call itself) stops holding after this long. */
export const UNSEEN_MS = 10_000;

type Lite = { role: string; subrole: string; name: string; secure?: boolean };
interface Expect { ref?: string; point?: { x: number; y: number }; focused?: boolean; node?: Lite; hit?: Lite }
interface Ask {
  reason: RiskReason; en: string; zh: string;
  /** App keys this call works in (added to the scope after an approved "other app" call succeeds). */
  apps: string[];
  /** act_ui on a saved frame: re-read live before input. */
  stateId?: string; screen: boolean;
  window?: { pid?: number; windowId?: number; title: string };
  expects: Expect[];
}
interface Entry { seq: number; key: string; byId: boolean; ask: Ask | null; state: 'pending' | 'approved' | 'running' | 'free'; seen: boolean; at: number }
interface Gate {
  runId: string;
  /** Pre-authorization requested: calls are judged and recorded. Otherwise only the user-input hold applies. */
  judge: boolean;
  apps: Set<string>; entries: Entry[]; texts: Map<string, Ask>; seq: number;
  /** The user is using the mouse or keyboard: calls wait, running ones are stopped. */
  userHold?: { release: Promise<void>; resolve: () => void };
  inflight: Set<AbortController>;
}
let gate: Gate | undefined;
const voiceRuns = new Set<string>();

function appKey(bundle: string | undefined, pid?: number): string {
  const b = (bundle ?? '').toLowerCase();
  return b ? `${b}#${Number.isSafeInteger(pid) && (pid as number) > 0 ? pid : '*'}` : '';
}
function inScope(apps: ReadonlySet<string>, key: string): boolean {
  if (!key) return false;
  if (apps.has(key)) return true;
  const [bundle, pid] = key.split('#');
  // Any instance was allowed, or the call names only the bundle (ensure_app).
  return apps.has(`${bundle}#*`) || (pid === '*' && [...apps].some(k => k.startsWith(bundle + '#')));
}

/** Every voice run (pre-authorized or not): `jev_ui` is not offered there. */
export function markVoiceRun(runId: string, on: boolean): void { if (on) voiceRuns.add(runId); else voiceRuns.delete(runId); }
export function isVoiceRun(runId: unknown): boolean { return typeof runId === 'string' && voiceRuns.has(runId); }

/** A voice run that requested pre-authorization begins: only the app (bundle + pid) in front when
 * the user spoke is in scope. A bare bundle id allows any instance (tests, older helpers). */
export function openVoiceGate(runId: string, front: string | { bundle: string; pid?: number } | undefined, judge = true): void {
  const apps = new Set<string>();
  const key = typeof front === 'string' ? appKey(front) : front ? appKey(front.bundle, front.pid) : '';
  if (key) apps.add(key);
  closeAll();
  gate = { runId, judge, apps, entries: [], texts: new Map(), seq: 0, inflight: new Set() };
}
function closeAll() {
  if (!gate) return;
  gate.userHold?.resolve();
  for (const c of gate.inflight) c.abort(new Error('stopped'));
  gate = undefined;
}
export function closeVoiceGate(runId: string): void {
  if (gate?.runId === runId) closeAll();
}
export function voiceGateActive(): boolean { return !!gate; }
/** Cards of this run waiting for an answer, or an approved call still running: no other input is sent. */
export function confirmShowing(runId?: string): boolean {
  return !!gate && runId === gate.runId && gate.entries.some(e => e.ask && e.state !== 'free');
}
/** Native text for an engine card whose reason came from `confirmReason`. */
export function confirmText(detail: string, zh: boolean): { summary: string; label: string; deny: string } | undefined {
  const ask = gate?.texts.get(detail);
  if (!ask) return undefined;
  // [yes zh, yes en, no zh, no en]: the "no" key names the action it skips.
  const labels: Record<RiskReason, [string, string, string, string]> = {
    send: ['发送', 'Send', '不发', 'Don’t send'], delete: ['删除', 'Delete', '不删', 'Don’t delete'],
    pay: ['付款', 'Pay', '不付', 'Don’t pay'], secret: ['输入', 'Type', '不输入', 'Don’t type'],
    unknown: ['允许', 'Allow', '不允许', 'Don’t allow'], 'other-app': ['允许', 'Allow', '不允许', 'Don’t allow'],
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
/** Deepest node under a point; a later sibling is drawn on top. */
function hitAt(node: OutlineNodeView | undefined, p: { x: number; y: number }, depth = 0): OutlineNodeView | undefined {
  if (!node || depth > 64) return undefined;
  const r = node.rect;
  const inside = !!r && p.x >= r.x && p.y >= r.y && p.x < r.x + r.w && p.y < r.y + r.h;
  for (const child of [...(node.children ?? [])].reverse()) {
    const deeper = hitAt(child, p, depth + 1);
    if (deeper) return deeper;
  }
  return inside ? node : undefined;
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
  return { role: node.role, subrole: node.subrole, name: (node.title || node.description || '').slice(0, 200), secure,
    window: obs.target?.windowTitle, app: obs.kind === 'browser' ? 'Browser' : obs.target?.appName, bundleId: obs.kind === 'browser' ? BROWSER : obs.target?.bundleId };
}
function keyOf(obs: ObservationView): string {
  return obs.kind === 'browser' ? `${BROWSER}#*` : appKey(obs.target?.bundleId, obs.target?.pid);
}
/** Keys that can move focus to another control. */
function movesFocus(kind: string, step: any): boolean {
  if (POINTER.has(kind) || kind === 'keypress' || kind === 'key') return true;
  return KEYBOARD.has(kind) && /[\t\r\n]/.test(typeof step?.text === 'string' ? step.text : '');
}

interface Resolved { steps: RiskStep[]; apps: Array<{ key: string; target: RiskTarget } | null>; stateId?: string; screen: boolean;
  window?: Ask['window']; expects: Expect[] }
function resolve(tool: string, args: any, lookup: ObservationLookup): Resolved {
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'ensure_app') {
    const bundle = typeof a.bundleId === 'string' ? a.bundleId.toLowerCase() : '';
    return { steps: [], apps: [bundle ? { key: appKey(bundle), target: { bundleId: bundle, app: bundle } } : null], screen: false, expects: [] };
  }
  if (tool === 'launch_browser' || tool === 'navigate_browser' || tool === 'evaluate_browser') {
    return { steps: [], apps: [{ key: `${BROWSER}#*`, target: { bundleId: BROWSER, app: 'Browser' } }], screen: false, expects: [] };
  }
  const stateId = typeof a.stateId === 'string' ? a.stateId.trim() : undefined;
  const obs = stateId ? lookup(stateId) : undefined;
  const steps: RiskStep[] = [];
  const expects: Expect[] = [];
  const root = obs?.outline.root;
  const actions: any[] = Array.isArray(a.actions) ? a.actions : Array.isArray(a.steps) ? a.steps : [];
  if (Array.isArray(a.click)) steps.push({ kind: 'click', target: null });
  if (Array.isArray(a.hover)) steps.push({ kind: 'hover', target: null });
  let focusMoved = false;
  for (const step of actions) {
    const kind = String(step?.action ?? step?.kind ?? '').toLowerCase();
    let node: OutlineNodeView | undefined;
    const ref = typeof step?.ref === 'string' ? step.ref.replace(/^@/, '') : '';
    const byPoint = Number.isFinite(step?.x) && Number.isFinite(step?.y);
    if (root && ref) {
      node = find(root, n => n.ref === ref || n.ref === '@' + ref);
      const r = node?.rect;
      const center = r ? { x: r.x + r.w / 2, y: r.y + r.h / 2 } : undefined;
      expects.push({ ref, node: lite(node), ...(center ? { point: center, hit: lite(hitAt(root, center)) } : {}) });
    } else if (root && byPoint) {
      const point = { x: Number(step.x), y: Number(step.y) };
      expects.push({ point, hit: lite(hitAt(root, point)) });
    } else if (root && KEYBOARD.has(kind)) {
      // Keys follow the live focus: after a click, Tab or Return earlier in this call it is unknown.
      if (!focusMoved) node = find(root, n => n.focused);
      expects.push({ focused: true, node: lite(node) });
    }
    if (movesFocus(kind, step)) focusMoved = true;
    steps.push({ kind, text: typeof step?.text === 'string' ? step.text : undefined,
      keys: Array.isArray(step?.keys) ? step.keys.map(String) : undefined, target: node && obs ? toTarget(node, obs) : null });
  }
  const app = obs ? { key: keyOf(obs), target: { bundleId: obs.kind === 'browser' ? BROWSER : obs.target?.bundleId, app: obs.kind === 'browser' ? 'Browser' : obs.target?.appName } } : null;
  return { steps, apps: [app], stateId, screen: tool === 'act_ui', expects,
    window: obs?.kind === 'desktop' && obs.target ? { pid: obs.target.pid, windowId: obs.target.windowId, title: obs.target.windowTitle } : undefined };
}
function argsKey(tool: string, args: unknown): string {
  try { return 'args:' + tool + ' ' + JSON.stringify(args); } catch { return 'args:' + tool; }
}
function callId(context: unknown): string | undefined {
  const id = (context as { toolCallId?: unknown } | undefined)?.toolCallId;
  return typeof id === 'string' && id ? 'id:' + id : undefined;
}
/** A call with several steps where one needs a person: that step must be sent alone. */
function splitNeeded(r: Resolved): RiskReason | undefined {
  if (r.steps.length < 2) return undefined;
  for (const step of r.steps) {
    const v = assessStep(step);
    if (v.ask) return v.reason ?? 'unknown';
  }
  return undefined;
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
  let r: Resolved | undefined;
  try { r = resolve(tool, args, lookup); } catch { r = undefined; }
  // A batch with a step to confirm is refused before it runs (see beginCall): no card for it.
  if (r && splitNeeded(r)) return null;
  let ask: Ask | null = null;
  if (!r) {
    ask = { reason: 'unknown', en: riskSummary('unknown', false), zh: riskSummary('unknown', true), apps: [], screen: tool === 'act_ui', expects: [] };
  } else {
    let verdict = assessCall(tool, r.steps);
    let about: RiskTarget | null = r.steps.find(s => assessStep(s).ask)?.target ?? null;
    if (!verdict.ask) {
      for (const app of r.apps) {
        const scope = app && inScope(g.apps, app.key) ? { ask: false } : assessScope(app?.target, new Set());
        if (scope.ask) { verdict = scope; about = app?.target ?? null; break; }
      }
    }
    if (verdict.ask) {
      const reason = verdict.reason ?? 'unknown';
      const target = reason === 'other-app' ? { app: about?.app } : about;
      ask = { reason, en: riskSummary(reason, false, target), zh: riskSummary(reason, true, target),
        apps: r.apps.map(a => a?.key ?? '').filter(Boolean), stateId: r.stateId, screen: r.screen, window: r.window, expects: r.expects };
    }
  }
  const id = callId(call);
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
export function reconcileCards(runId: string, details: readonly string[], now = Date.now()): void {
  const g = gate;
  if (!g || g.runId !== runId) return;
  const open = new Map<string, number>();
  for (const d of details) open.set(d, (open.get(d) ?? 0) + 1);
  for (const e of [...g.entries]) {
    // Approved here but never run (the engine dropped it): stop holding after a minute.
    if (e.ask && e.state === 'approved' && now - e.at > 60_000) { g.entries.splice(g.entries.indexOf(e), 1); continue; }
    if (!e.ask || e.state !== 'pending') continue;
    const left = open.get(e.ask.en) ?? 0;
    if (left > 0) { open.set(e.ask.en, left - 1); e.seen = true; continue; }
    if (e.seen || now - e.at > UNSEEN_MS) g.entries.splice(g.entries.indexOf(e), 1);
  }
}
/** The person answered a card on the native bar. Approved: it holds until that call has run. */
export function markAnswered(runId: string, detail: string, approved: boolean): void {
  const g = gate;
  if (!g || g.runId !== runId) return;
  const e = g.entries.find(x => x.ask && x.state === 'pending' && x.ask.en === detail);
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
  if (!g || context.runId !== g.runId) return undefined;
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
  let r: Resolved | undefined;
  try { r = resolve(tool, args, lookup); } catch { r = undefined; }
  const split = r && splitNeeded(r);
  if (split) {
    throw new Error(`This call has several steps and one of them needs the user's confirmation (${split}). Nothing was sent. Send that step alone in its own call, after the other steps.`);
  }
  const id = callId(context);
  const key = argsKey(tool, args);
  const matches = g.entries.filter(e => e.state !== 'running' && (id && e.byId ? e.key === id : !e.byId && e.key === key));
  // A confirmed call takes an ask verdict first (approved before pending), an unconfirmed one a plain verdict.
  const entry = context.userConfirmedCall
    ? matches.find(e => e.ask && e.state === 'approved') ?? matches.find(e => e.ask) ?? matches.find(e => !e.ask)
    : matches.find(e => !e.ask) ?? matches.find(e => e.ask);
  if (context.userConfirmedCall) {
    // Approved on a card: its own verdict must be here. Missing = we cannot tell what was approved.
    if (!entry) throw new Error('This confirmed step could not be matched to what the user approved, so nothing was sent. Observe the window again and retry.');
  } else if (entry?.ask) {
    // A must-confirm verdict running without an answer: never.
    throw new Error('This step needs the user to confirm it first. Nothing was sent.');
  }
  if (!(context.userConfirmedCall && entry?.ask) && confirmShowing(g.runId)) throw new Error(WAITING);
  if (entry && !entry.ask) g.entries.splice(g.entries.indexOf(entry), 1);
  const ticket: Ticket = { controller: new AbortController(), runId: g.runId, ...(entry?.ask ? { entry } : {}) };
  if (entry?.ask) {
    entry.state = 'running';
    try { await recheck(entry.ask, live, context.signal); } catch (error) { finishCall(ticket, false); throw error; }
  }
  if (gate !== g) throw new Error('The voice task ended. Nothing was sent.');
  g.inflight.add(ticket.controller);
  return ticket;
}
/** After the call: an approved "other app" call that succeeded adds that app to this run's scope. */
export function finishCall(ticket: Ticket | undefined, ok: boolean): void {
  const g = gate;
  if (!ticket || !g || g.runId !== ticket.runId) return;
  g.inflight.delete(ticket.controller);
  const e = ticket.entry;
  if (!e) return;
  const i = g.entries.indexOf(e);
  if (i >= 0) g.entries.splice(i, 1);
  if (ok && e.ask?.reason === 'other-app') for (const app of e.ask.apps) g.apps.add(app);
}

async function recheck(ask: Ask, live: LiveLookup, signal?: AbortSignal): Promise<void> {
  // Only screen input has a target to re-read; app switches and page tools act on their arguments.
  if (!ask.screen) return;
  const changed = 'The window changed since the user approved this step, so nothing was sent. Observe the window again; the step will ask again if it is still needed.';
  if (!ask.stateId || !ask.window) {
    throw new Error('This step could not be checked against the live window, so nothing was sent. Observe the window again (with refs) and retry.');
  }
  let now: ObservationView | undefined;
  try { now = await live(ask.stateId, signal); } catch { now = undefined; }
  if (!now || now.kind !== 'desktop' || !now.target) {
    throw new Error('Could not read the window again before sending, so nothing was sent. Observe the window again and retry.');
  }
  const w = ask.window;
  if (now.target.pid !== w.pid || (w.windowId && now.target.windowId && now.target.windowId !== w.windowId) || now.target.windowTitle !== w.title) throw new Error(changed);
  const root = now.outline.root;
  for (const x of ask.expects) {
    if (x.ref !== undefined && !same(x.node, lite(find(root, n => n.ref === x.ref || n.ref === '@' + x.ref)))) throw new Error(changed);
    if (x.point && !same(x.hit, lite(hitAt(root, x.point)))) throw new Error(changed);
    if (x.focused && !same(x.node, lite(find(root, n => n.focused)))) throw new Error(changed);
  }
}
