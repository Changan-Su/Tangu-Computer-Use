import type { UiAction } from '../vendor/contract.ts'

/** The identity captured with a native frame. It is deliberately narrower than a screenshot. */
export interface RealtimeFrame {
  stateId: string
  windowKey: string
  sequence: number
  capturedAt: number
}

/** One complete, single-action candidate emitted by the streaming model. */
export interface RealtimeActionCandidate {
  type: 'action'
  taskId: string
  windowKey: string
  stateId: string
  sequence: number
  action: UiAction
  complete: true
}

export type StopReason = 'stop' | 'rephrase' | 'user_takeover' | 'window_changed' | 'task_replaced' | 'closed'

export type RealtimeDispatchPath = 'fast' | 'fallback'
export type RealtimeDispatchStatus = 'dispatched' | 'stopped' | 'rejected' | 'failed'

export interface RealtimeActionContext {
  taskId: string
  windowKey: string
  stateId: string
  sequence: number
  path: RealtimeDispatchPath
  signal: AbortSignal
  /** Must be called immediately before any native input. It fails after stop/rephrase/takeover. */
  assertCanDispatch(): void
  /** Review callbacks receive false and must never send the original action again. */
  allowInput: boolean
}

export interface RealtimeExecutionReceipt {
  status: 'worked' | 'sent' | 'unknown' | 'didnt'
  /** `true` means the executor actually sent input. `false` proves it did not. */
  inputSent: boolean
  detail?: string
}

export interface RealtimeSuccessor {
  frame: RealtimeFrame
  status: 'changed' | 'similar' | 'unavailable'
}

export interface RealtimeActionResult {
  status: RealtimeDispatchStatus
  path?: RealtimeDispatchPath
  sequence: number
  successor?: RealtimeSuccessor
  receipt?: RealtimeExecutionReceipt
  reason?: string
  elapsedMs: number
}

export interface RealtimeRuntime {
  /** Fast path must still use the existing native executor and its safety checks. */
  executeFast(action: RealtimeActionCandidate, context: RealtimeActionContext): Promise<RealtimeExecutionReceipt>
  /** Freefall/ordinary act_ui path for candidates that are not eligible for fast dispatch. */
  executeFallback(action: RealtimeActionCandidate, context: RealtimeActionContext): Promise<RealtimeExecutionReceipt>
  /** Review an uncertain fast result. This callback must not blindly replay the action. */
  reviewFallback(action: RealtimeActionCandidate, context: RealtimeActionContext): Promise<RealtimeExecutionReceipt>
  /** Capture a successor after an input. It must identify the same native window. */
  observeSuccessor(previous: RealtimeFrame, context: RealtimeActionContext): Promise<RealtimeSuccessor>
  /** The caller owns the policy decision. A false result always uses the fallback. */
  isFastPathAllowed(action: RealtimeActionCandidate, frame: RealtimeFrame): boolean | Promise<boolean>
}

export interface RealtimeTask {
  taskId: string
  windowKey: string
  frame: RealtimeFrame
}
