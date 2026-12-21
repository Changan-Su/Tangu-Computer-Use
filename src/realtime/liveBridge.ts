import { RealtimeActionStream, type RealtimeStreamEvent } from './actionStream.ts'
import { RealtimeLiveController } from './liveController.ts'
import type { RealtimeActionResult, RealtimeRuntime, RealtimeTask } from './realtimeTypes.ts'

export interface RealtimeLiveBridgeOptions {
  runtime: RealtimeRuntime
  /** Starts the existing Agent/Freefall path after the native path cannot verify a result. */
  fallback: (input: { task: RealtimeTask; text: string; reason: string }) => Promise<void>
}

export type RealtimeBridgeEvent =
  | { type: 'candidate_rejected'; rejection: Extract<RealtimeStreamEvent, { type: 'rejected' }>['rejection'] }
  | { type: 'action'; result: RealtimeActionResult }
  | { type: 'fallback_started'; reason: string }

/**
 * Host-facing bridge. It owns the stream parser and native controller, while
 * the fallback callback remains the existing Freefall Agent path. No model,
 * approval or native-helper dependency is imported here.
 */
export class RealtimeLiveBridge {
  private readonly stream = new RealtimeActionStream()
  private readonly controller: RealtimeLiveController
  private task?: RealtimeTask
  private text = ''
  private fallbacking = false

  constructor(private readonly options: RealtimeLiveBridgeOptions) {
    this.controller = new RealtimeLiveController(options.runtime)
  }

  start(task: RealtimeTask, text: string): void {
    if (typeof text !== 'string' || !text.trim() || text.length > 4_000) throw new Error('realtime task text is required and must be at most 4000 characters')
    this.controller.start(task)
    this.stream.reset()
    this.task = { ...task, frame: { ...task.frame } }
    this.text = text.trim()
    this.fallbacking = false
  }

  async feed(chunk: string): Promise<RealtimeBridgeEvent[]> {
    const events: RealtimeBridgeEvent[] = []
    for (const event of this.stream.feed(chunk)) {
      if (event.type === 'rejected') {
        events.push({ type: 'candidate_rejected', rejection: event.rejection })
        continue
      }
      const result = await this.controller.dispatch(event)
      events.push({ type: 'action', result })
      if (this.needsFallback(result) && this.task && !this.fallbacking) {
        this.fallbacking = true
        const reason = result.reason || 'native realtime action needs ordinary review'
        await this.options.fallback({ task: { ...this.task, frame: this.controller.frame ?? this.task.frame }, text: this.text, reason })
        events.push({ type: 'fallback_started', reason })
      }
    }
    return events
  }

  finish(): RealtimeBridgeEvent[] {
    return this.stream.finish().map(event => event.type === 'rejected'
      ? { type: 'candidate_rejected', rejection: event.rejection } as const
      : { type: 'candidate_rejected', rejection: { code: 'invalid_candidate', detail: 'a complete action was unexpectedly returned while finishing' } } as const)
  }

  stop(): void { this.controller.stop(); this.stream.reset(); this.task = undefined; this.text = ''; this.fallbacking = false }
  rephrase(): void { this.controller.rephrase(); this.stream.reset(); this.task = undefined; this.text = ''; this.fallbacking = false }
  userTakeover(): void { this.controller.userTakeover() }
  close(): void { this.controller.close(); this.stream.reset(); this.task = undefined; this.text = ''; this.fallbacking = false }

  get frame() { return this.controller.frame }
  get activeTask() { return this.task && { ...this.task, frame: this.controller.frame ?? this.task.frame } }

  private needsFallback(result: RealtimeActionResult): boolean {
    return (result.status === 'failed' || result.status === 'rejected') && (
      result.reason?.includes('Freefall review') === true
      || result.reason?.includes('successor observation failed') === true
      || result.reason?.includes('another window') === true
    )
  }
}
