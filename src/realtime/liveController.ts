import type { RealtimeActionCandidate, RealtimeActionContext, RealtimeActionResult, RealtimeExecutionReceipt, RealtimeFrame, RealtimeRuntime, RealtimeSuccessor, RealtimeTask, StopReason } from './realtimeTypes.ts'

const now = () => performance.now()

/**
 * Native real-time action coordinator. It borrows MiniSkydive's short-action
 * and successor-frame ideas while keeping Forsion's executor, approval gate,
 * user takeover and Freefall fallback outside this class.
 */
export class RealtimeLiveController {
  private generation = 0
  private current?: RealtimeTask
  private active?: AbortController
  private lastSequence = -1
  private closed = false

  constructor(private readonly runtime: RealtimeRuntime) {}

  start(task: RealtimeTask): void {
    this.cancel('task_replaced')
    this.closed = false
    this.current = { ...task, frame: { ...task.frame } }
    this.lastSequence = -1
  }

  /** Stop wins over every pending action, including a promise that ignores AbortSignal. */
  cancel(reason: StopReason): void {
    this.generation++
    this.active?.abort(new Error(reason))
    this.active = undefined
    if (reason === 'closed') this.closed = true
    if (reason !== 'task_replaced') this.current = undefined
    this.lastSequence = -1
  }

  stop(): void { this.cancel('stop') }
  rephrase(): void { this.cancel('rephrase') }
  userTakeover(): void { this.cancel('user_takeover') }
  close(): void { this.cancel('closed') }

  get frame(): RealtimeFrame | undefined { return this.current?.frame && { ...this.current.frame } }

  async dispatch(candidate: RealtimeActionCandidate): Promise<RealtimeActionResult> {
    const started = now()
    const rejected = (reason: string): RealtimeActionResult => ({ status: 'rejected', sequence: candidate.sequence, reason, elapsedMs: Math.round(now() - started) })
    if (this.closed || !this.current) return rejected('no active task')
    if (candidate.taskId !== this.current.taskId || candidate.windowKey !== this.current.windowKey) return rejected('task or window identity changed')
    if (candidate.stateId !== this.current.frame.stateId) return rejected('candidate state is stale')
    if (candidate.sequence <= this.lastSequence) return rejected('candidate sequence is stale')
    if (this.active) return rejected('another action is still running')

    const generation = this.generation
    const abort = new AbortController()
    this.active = abort
    this.lastSequence = candidate.sequence
    const contextBase = { taskId: candidate.taskId, windowKey: candidate.windowKey, stateId: candidate.stateId, sequence: candidate.sequence }
    try {
      const fast = await this.runtime.isFastPathAllowed(candidate, this.current.frame)
      this.assertCurrent(generation, abort.signal)
      const path = fast ? 'fast' : 'fallback'
      const context = this.context(contextBase, path, generation, abort.signal, true)
      const receipt = fast ? await this.runtime.executeFast(candidate, context) : await this.runtime.executeFallback(candidate, context)
      this.assertCurrent(generation, abort.signal)
      if (!receipt.inputSent || receipt.status === 'didnt') {
        return { status: 'failed', path, sequence: candidate.sequence, receipt, reason: 'executor did not send input', elapsedMs: Math.round(now() - started) }
      }

      let successor: RealtimeSuccessor
      try {
        successor = await this.runtime.observeSuccessor(this.current.frame, context)
        this.assertCurrent(generation, abort.signal)
      } catch (error) {
        // Input may have gone out, but the state after it is unknown. Give the
        // ordinary path one review opportunity without permitting a replay, then
        // invalidate the old state so no later candidate can reuse it.
        const review = await this.reviewAfterUnknown(candidate, contextBase, generation, abort.signal, error)
        this.invalidate('window_changed')
        return { status: 'failed', path: 'fallback', sequence: candidate.sequence, receipt: review.receipt, reason: review.reason, elapsedMs: Math.round(now() - started) }
      }
      if (!this.validSuccessor(successor) || successor.frame.windowKey !== this.current.windowKey) {
        this.invalidate('window_changed')
        return { status: 'rejected', path, sequence: candidate.sequence, successor, receipt, reason: 'successor belongs to another window', elapsedMs: Math.round(now() - started) }
      }
      this.current = { ...this.current, frame: { ...successor.frame } }
      if (successor.status !== 'changed' && path === 'fast') {
        const reviewed = await this.runtime.reviewFallback(candidate, this.context({ ...contextBase, stateId: successor.frame.stateId }, 'fallback', generation, abort.signal, false))
        this.assertCurrent(generation, abort.signal)
        if (reviewed.inputSent) {
          this.invalidate('window_changed')
          return { status: 'failed', path: 'fallback', sequence: candidate.sequence, successor, receipt: { ...reviewed, status: 'didnt', inputSent: false, detail: 'reviewFallback attempted to replay input' }, reason: 'fallback review attempted to replay the action', elapsedMs: Math.round(now() - started) }
        }
        return { status: 'failed', path: 'fallback', sequence: candidate.sequence, successor, receipt: reviewed, reason: 'successor frame was not changed; Freefall review required', elapsedMs: Math.round(now() - started) }
      }
      return { status: 'dispatched', path, sequence: candidate.sequence, successor, receipt, elapsedMs: Math.round(now() - started) }
    } catch (error) {
      if (!this.isCurrent(generation, abort.signal)) return { status: 'stopped', sequence: candidate.sequence, reason: String((error as Error)?.message ?? 'cancelled'), elapsedMs: Math.round(now() - started) }
      return { status: 'failed', sequence: candidate.sequence, reason: String((error as Error)?.message ?? error), elapsedMs: Math.round(now() - started) }
    } finally {
      if (this.active === abort) this.active = undefined
    }
  }

  private context(base: Omit<RealtimeActionContext, 'path' | 'signal' | 'allowInput' | 'assertCanDispatch'>, path: RealtimeActionContext['path'], generation: number, signal: AbortSignal, allowInput: boolean): RealtimeActionContext {
    return {
      ...base,
      path,
      signal,
      allowInput,
      assertCanDispatch: () => {
        if (!allowInput) throw new Error('realtime review cannot dispatch input')
        this.assertCurrent(generation, signal)
      },
    }
  }

  private async reviewAfterUnknown(candidate: RealtimeActionCandidate, base: Omit<RealtimeActionContext, 'path' | 'signal' | 'allowInput' | 'assertCanDispatch'>, generation: number, signal: AbortSignal, error: unknown): Promise<{ receipt?: RealtimeExecutionReceipt; reason: string }> {
    if (!this.isCurrent(generation, signal)) return { reason: 'successor observation cancelled' }
    try {
      const review = await this.runtime.reviewFallback(candidate, this.context(base, 'fallback', generation, signal, false))
      if (review.inputSent) return { receipt: { ...review, status: 'didnt', inputSent: false, detail: 'reviewFallback attempted to replay input' }, reason: 'successor observation failed and fallback review attempted to replay the action' }
      return { receipt: review, reason: `successor observation failed; Freefall review required (${String((error as Error)?.message ?? error)})` }
    } catch (reviewError) {
      return { reason: `successor observation failed and Freefall review failed (${String((reviewError as Error)?.message ?? reviewError)})` }
    }
  }

  private validSuccessor(successor: RealtimeSuccessor): boolean {
    return !!successor && !!successor.frame && typeof successor.frame.stateId === 'string' && successor.frame.stateId.length > 0
      && typeof successor.frame.windowKey === 'string' && successor.frame.windowKey.length > 0
  }

  private invalidate(reason: StopReason): void {
    this.generation++
    this.active?.abort(new Error(reason))
    this.active = undefined
    this.current = undefined
    this.lastSequence = -1
  }

  private isCurrent(generation: number, signal: AbortSignal): boolean {
    return !this.closed && generation === this.generation && this.active?.signal === signal && !signal.aborted && !!this.current
  }

  private assertCurrent(generation: number, signal: AbortSignal): void {
    if (!this.isCurrent(generation, signal)) throw new Error('realtime action cancelled')
  }
}
