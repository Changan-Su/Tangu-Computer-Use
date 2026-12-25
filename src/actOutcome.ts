// Tool-call-local delivery evidence for the host. Store only enum values, never arguments, screenshots or errors.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ComputerUseOutcome, ToolContext } from '@forsion/tangu-agent';
import { StaleResourceStateError } from './vendor/runtime.ts';

type Outcome = ComputerUseOutcome['outcome'];
type Reason = NonNullable<ComputerUseOutcome['reason']>;
// Only explicit native refusals before a text write or key event qualify. Generic user_active can follow input.
export function nativeRefusedBeforeInput(code: unknown): boolean {
  return code === 'protected_text_field' || code === 'unwritable_text_field' || code === 'keyboard_selection_changed'
    || code === 'user_active_before_key' || code === 'focus_lost_before_key' || code === 'stale_control';
}
interface Call {
  count: number;
  steps: Outcome[];
  pending?: 'dispatch' | 'window_text' | 'empty_window_text';
  reason?: Reason;
}
const active = new AsyncLocalStorage<Call>();

function reasonFor(code: unknown): Reason | undefined {
  switch (code) {
    case 'focus_lost_before_key': case 'keyboard_window_changed': case 'keyboard_field_changed': case 'keyboard_selection_changed': case 'foreground_required': return 'focus_changed';
    case 'stale_control': case 'stale_look': case 'stale_ref': case 'text_screenshot_changed': return 'stale_state';
    case 'unsafe_text_control': return 'unsafe_text';
    case 'cancelled': return 'cancelled';
  }
}

export function actReason(reason: Reason): void {
  const call = active.getStore();
  if (call) call.reason = reason;
}

export function expectActSteps(count: number): void {
  const call = active.getStore();
  if (call) call.count = count;
}

export function beginActDispatch(kind: NonNullable<Call['pending']> = 'dispatch'): void {
  const call = active.getStore();
  if (call) call.pending = kind;
}

export function finishActStep(outcome: Outcome): void {
  const call = active.getStore();
  if (call) { call.pending = undefined; call.steps.push(outcome); }
}

interface NativeStep {
  strategy?: string;
  outcome?: string;
  error?: { code?: string };
  performed?: { delivery?: string; grounding?: string; verification?: string; inputDispatch?: "none" | "unknown" };
}
export function finishNativeStep(step: NativeStep, macBatch = false): void {
  const call = active.getStore();
  if (!call) return;
  const code = step.error?.code;
  const reason = reasonFor(code);
  if (reason) actReason(reason);
  const performed = step.performed;
  if (performed?.inputDispatch === 'none') return finishActStep('not_sent');
  if (performed?.inputDispatch === 'unknown') return finishActStep('unknown');
  if (!performed && nativeRefusedBeforeInput(code)) return finishActStep('not_sent');
  // The Mac batch helper stops at this item if its cached look or element is missing before input.
  if (macBatch && !performed && step.outcome === 'didnt' && (code === 'stale_look' || code === 'stale_ref')) return finishActStep('not_sent');
  // Empty coordinate-bound text does not dispatch input.
  if (call.pending === 'empty_window_text' && !step.error && performed?.delivery === 'pid' && performed.grounding === 'coordinates') return finishActStep('not_sent');
  if (code === 'partial_text_input') return finishActStep('partial');
  if (step.strategy === 'wait' || performed?.delivery === 'none') return finishActStep('not_sent');
  // A delivery policy alone records intent. A successful executor reply must also describe the action performed.
  const delivered = ['pid', 'hid', 'ax'].includes(performed?.delivery ?? '') && !!(performed?.grounding || performed?.verification);
  if (!delivered) return finishActStep('unknown');
  // foreground_required is also attached to an acknowledged click when the *next* keys cannot follow it.
  if (step.error && code !== 'foreground_required') return finishActStep('unknown');
  finishActStep(step.outcome === 'worked' && !step.error && performed?.verification !== 'pixels' ? 'confirmed' : 'sent_unverified');
}

// A final postcondition may confirm a single acknowledged input or contradict the helper’s initial result.
// A condition on a batch cannot confirm each individual step.
export function reconcileActResult(trace?: { outcome?: string; verification?: { status?: string } }): void {
  const call = active.getStore();
  if (!call || call.count !== 1 || call.steps.length !== 1 || !trace ||
      (call.steps[0] !== 'confirmed' && call.steps[0] !== 'sent_unverified')) return;
  if (trace.verification?.status === 'failed') call.steps[0] = 'sent_unverified';
  else if (trace.verification?.status === 'verified') call.steps[0] = 'confirmed';
}

function receipt(call: Call): ComputerUseOutcome {
  const steps = call.steps;
  const sent = steps.filter(step => step === 'confirmed' || step === 'sent_unverified').length;
  let outcome: Outcome;
  if (steps.includes('partial')) outcome = 'partial';
  else if (call.pending || steps.includes('unknown')) outcome = 'unknown';
  else if (!sent) outcome = 'not_sent';
  else if (steps.length < call.count || sent < steps.length) outcome = 'partial';
  else outcome = steps.every(step => step === 'confirmed') ? 'confirmed' : 'sent_unverified';
  return { version: 1, outcome, ...(call.reason && { reason: call.reason }) };
}

export async function withActOutcome<T>(name: string, context: ToolContext, execute: () => Promise<T>): Promise<T> {
  const report = context.reportComputerUseOutcome;
  if (name !== 'act_ui' || !report) return execute();
  const call: Call = { count: 1, steps: [] };
  const turnCanCancel = context.userConfirmedCall || context.userTurnSignal?.aborted;
  let failed = false;
  try {
    return await active.run(call, execute);
  } catch (error) {
    failed = true;
    const code = (error as { code?: unknown } | null)?.code;
    const reason = reasonFor(code);
    if (reason) call.reason = reason;
    if (error instanceof StaleResourceStateError) call.reason = 'stale_state';
    if (code === 'partial_text_input') call.steps.push('partial');
    if (nativeRefusedBeforeInput(code)) call.pending = undefined;
    // Exact-window text reports partial_text_input if it already posted any text.
    // These pre-dispatch guards prove zero characters only on that particular request.
    if ((call.pending === 'window_text' || call.pending === 'empty_window_text') && ['unsafe_text_control', 'text_screenshot_changed', 'keyboard_field_changed',
      'keyboard_window_changed', 'screen_locked', 'stale_look', 'cancelled'].includes(code as string)) call.pending = undefined;
    throw error;
  } finally {
    if ((failed || !call.steps.length) && (context.signal?.aborted || (turnCanCancel && context.userTurnSignal?.aborted))) call.reason = 'cancelled';
    try { void Promise.resolve(report.call(context, receipt(call))).catch(() => {}); } catch { /* Keep host diagnostics out of the tool result. */ }
  }
}
