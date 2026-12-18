// Freefall "act" runs: which tool calls a person must confirm (engine `confirmRequired`),
// the re-check of a confirmed call, and the app scope of the run's pre-authorization.
// Inactive (every check answers "no", nothing is recorded) unless a voice run is live,
// so Computer Use without the add-on behaves exactly as before.
import { assessCall, assessScope, assessStep, riskSummary, type RiskReason, type RiskStep, type RiskTarget } from './freefallRisk.ts';

interface OutlineNodeView {
  ref: string; role: string; subrole: string; title: string; description: string; focused: boolean;
  children: OutlineNodeView[];
}
export interface ObservationView {
  kind: 'desktop' | 'browser';
  target?: { appName: string; bundleId?: string; windowTitle: string };
  outline: { root: OutlineNodeView };
}
export type ObservationLookup = (stateId: string) => ObservationView | undefined;

/** Pseudo app for the managed browser and page tools: outside the spoken-to app, asks once. */
const BROWSER = 'forsion.browser';
const KEYBOARD = new Set(['typetext', 'keypress', 'type', 'key']);
const POINTER = new Set(['press', 'click', 'double_click', 'settext', 'fill', 'scroll']);

interface Ask { reason: RiskReason; fingerprint: string; bundles: string[]; zh: string; en: string }
interface Gate { runId: string; bundles: Set<string>; asks: Map<string, Ask>; texts: Map<string, Ask> }
let gate: Gate | undefined;
let showing = false;

/** A voice run begins: only the app in front when the user spoke is in scope. */
export function openVoiceGate(runId: string, frontBundle: string | undefined): void {
  const bundles = new Set<string>();
  if (frontBundle) bundles.add(frontBundle.toLowerCase());
  gate = { runId, bundles, asks: new Map(), texts: new Map() };
  showing = false;
}
export function closeVoiceGate(runId: string): void {
  if (gate?.runId !== runId) return;
  gate = undefined;
  showing = false;
}
export function voiceGateActive(): boolean { return !!gate; }
/** The native confirmation bar is up: the voice run's Computer Use calls send no input meanwhile. */
export function setConfirmShowing(on: boolean): void { showing = on && !!gate; }
export function confirmShowing(runId?: string): boolean { return showing && !!runId && runId === gate?.runId; }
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
function toTarget(node: OutlineNodeView, obs: ObservationView): RiskTarget {
  const secure = node.role === 'AXSecureTextField' || node.subrole === 'AXSecureTextField';
  return { role: node.role, subrole: node.subrole, name: (node.title || node.description || '').slice(0, 200), secure,
    window: obs.target?.windowTitle, app: obs.kind === 'browser' ? 'Browser' : obs.target?.appName, bundleId: appOf(obs) };
}
function appOf(obs: ObservationView): string | undefined {
  return obs.kind === 'browser' ? BROWSER : obs.target?.bundleId?.toLowerCase();
}

interface Resolved { steps: RiskStep[]; apps: Array<RiskTarget | null>; fingerprint: string }
function resolve(tool: string, args: any, lookup: ObservationLookup): Resolved {
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'ensure_app') {
    const bundle = typeof a.bundleId === 'string' ? a.bundleId.toLowerCase() : '';
    return { steps: [], apps: [bundle ? { bundleId: bundle, app: bundle } : null], fingerprint: bundle };
  }
  if (tool === 'launch_browser' || tool === 'navigate_browser' || tool === 'evaluate_browser') {
    return { steps: [], apps: [{ bundleId: BROWSER, app: 'Browser' }], fingerprint: BROWSER };
  }
  const obs = typeof a.stateId === 'string' ? lookup(a.stateId) : undefined;
  const steps: RiskStep[] = [];
  let last: OutlineNodeView | undefined;
  const actions: any[] = Array.isArray(a.actions) ? a.actions : Array.isArray(a.steps) ? a.steps : [];
  if (Array.isArray(a.click)) steps.push({ kind: 'click', target: null });
  if (Array.isArray(a.hover)) steps.push({ kind: 'hover', target: null });
  for (const step of actions) {
    const kind = String(step?.action ?? step?.kind ?? '').toLowerCase();
    let node: OutlineNodeView | undefined;
    const ref = typeof step?.ref === 'string' ? step.ref.replace(/^@/, '') : '';
    const byPoint = Number.isFinite(step?.x) || Number.isFinite(step?.y);
    if (obs && ref) node = find(obs.outline.root, n => n.ref === ref || n.ref === '@' + ref);
    else if (obs && !byPoint && KEYBOARD.has(kind)) node = last ?? find(obs.outline.root, n => n.focused);
    if (node && POINTER.has(kind)) last = node;
    steps.push({ kind, text: typeof step?.text === 'string' ? step.text : undefined,
      keys: Array.isArray(step?.keys) ? step.keys.map(String) : undefined, target: node && obs ? toTarget(node, obs) : null });
  }
  const app: RiskTarget | null = obs ? { bundleId: appOf(obs), app: obs.kind === 'browser' ? 'Browser' : obs.target?.appName } : null;
  const fingerprint = JSON.stringify([appOf(obs ?? ({} as ObservationView)) ?? '', obs?.target?.windowTitle ?? '',
    steps.map(s => [s.kind, s.target?.role ?? '', s.target?.subrole ?? '', s.target?.name ?? '', s.target?.secure ?? false])]);
  return { steps, apps: [app], fingerprint };
}
function callKey(tool: string, args: unknown): string {
  try { return tool + ' ' + JSON.stringify(args); } catch { return tool; }
}

/** Engine `confirmRequired`: an English reason when a person must confirm this call, else null.
 * Only calls of the live voice run are judged; any other run, and engines that pass no call
 * context, keep the user's approval setting unchanged. */
export function confirmReason(tool: string, args: unknown, lookup: ObservationLookup, call?: { runId?: unknown }): string | null {
  const g = gate;
  if (!g || typeof call?.runId !== 'string' || call.runId !== g.runId) return null;
  let r: Resolved;
  try { r = resolve(tool, args, lookup); } catch { return riskSummary('unknown', false); }
  let verdict = assessCall(tool, r.steps);
  let about = r.steps.find(s => assessStep(s).ask)?.target ?? null;
  if (!verdict.ask) {
    for (const app of r.apps) {
      const scope = assessScope(app, g.bundles);
      if (scope.ask) { verdict = scope; about = app; break; }
    }
  }
  if (!verdict.ask) return null;
  const reason = verdict.reason ?? 'unknown';
  const target = reason === 'other-app' ? { app: about?.app } : about;
  const ask: Ask = { reason, fingerprint: r.fingerprint, en: riskSummary(reason, false, target), zh: riskSummary(reason, true, target),
    bundles: r.apps.map(a => a?.bundleId ?? '').filter(Boolean) };
  g.asks.set(callKey(tool, args), ask);
  g.texts.set(ask.en, ask);
  for (const map of [g.asks, g.texts]) for (const key of map.keys()) if (map.size > 32) map.delete(key);
  return ask.en;
}

/** Right before a confirmed call acts: its saved frame must still resolve to what the person approved
 * (an evicted frame does not). Frames are immutable, so a live change on screen is left to the bridge's
 * stale-state and stale-ref checks. An approved "other app" ask adds that app to this run's scope only. */
export function confirmedCall(tool: string, args: unknown, lookup: ObservationLookup, runId?: string): void {
  const g = gate;
  if (!g || runId !== g.runId) return;
  const key = callKey(tool, args);
  const ask = g.asks.get(key);
  if (!ask) return;
  g.asks.delete(key);
  let now: string | undefined;
  try { now = resolve(tool, args, lookup).fingerprint; } catch { now = undefined; }
  if (now !== ask.fingerprint) {
    throw new Error('The target changed while waiting for confirmation, so nothing was sent. Observe the window again and ask before retrying.');
  }
  if (ask.reason === 'other-app') for (const bundle of ask.bundles) g.bundles.add(bundle);
}
