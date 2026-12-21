import { classifyActArgs, type ActionFormatCode } from '../actionFormat.ts'
import type { RealtimeActionCandidate } from './realtimeTypes.ts'

export interface RealtimeStreamRejection {
  code: ActionFormatCode | 'invalid_candidate' | 'stale_sequence'
  detail: string
}

export type RealtimeStreamEvent =
  | RealtimeActionCandidate
  | { type: 'rejected'; rejection: RealtimeStreamRejection }

const ID = /^[^\u0000\r\n]{1,256}$/u
const MAX_LINE = 64 * 1024
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

/**
 * Parses newline-delimited model output. A partial JSON object stays buffered and
 * cannot reach the executor. Every accepted line contains exactly one complete
 * action and the state identity that owns it.
 */
export class RealtimeActionStream {
  private buffer = ''
  private lastSequence = -1
  private closed = false

  feed(chunk: string): RealtimeStreamEvent[] {
    if (this.closed) return []
    if (typeof chunk !== 'string' || chunk.length > MAX_LINE * 4) {
      return [this.reject('invalid_candidate', 'stream chunk is not a bounded text value')]
    }
    this.buffer += chunk
    if (this.buffer.length > MAX_LINE * 2) {
      this.buffer = ''
      return [this.reject('invalid_candidate', 'stream line exceeded 64 KiB')]
    }
    const events: RealtimeStreamEvent[] = []
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      events.push(this.parseLine(line))
    }
    return events
  }

  /** Finishing a stream with a non-empty tail is intentionally a rejection. */
  finish(): RealtimeStreamEvent[] {
    if (this.closed) return []
    this.closed = true
    const tail = this.buffer.trim()
    this.buffer = ''
    return tail ? [this.reject('invalid_candidate', 'stream ended with an incomplete action')] : []
  }

  reset(): void {
    this.buffer = ''
    this.lastSequence = -1
    this.closed = false
  }

  private parseLine(line: string): RealtimeStreamEvent {
    if (line.length > MAX_LINE) return this.reject('invalid_candidate', 'action line exceeded 64 KiB')
    let raw: unknown
    try { raw = JSON.parse(line) } catch { return this.reject('invalid_candidate', 'action line is not complete JSON') }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return this.reject('invalid_candidate', 'action candidate must be an object')
    const value = raw as Record<string, unknown>
    if (value.type !== 'action' || value.complete !== true) {
      return this.reject('invalid_candidate', 'only complete action candidates are executable')
    }
    if (!isId(value.taskId) || !isId(value.windowKey) || !isId(value.stateId)) {
      return this.reject('invalid_candidate', 'taskId, windowKey and stateId are required')
    }
    if (!Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0) {
      return this.reject('invalid_candidate', 'sequence must be a non-negative integer')
    }
    if (Number(value.sequence) <= this.lastSequence) return this.reject('stale_sequence', 'sequence is not newer than the last candidate')
    const args = { stateId: String(value.stateId), actions: value.actions }
    const error = classifyActArgs(args)
    if (error) return this.reject(error.code, error.detail)
    if (!Array.isArray(value.actions) || value.actions.length !== 1) {
      return this.reject('multiple_actions', 'realtime candidates contain exactly one short action')
    }
    this.lastSequence = Number(value.sequence)
    return {
      type: 'action',
      taskId: value.taskId,
      windowKey: value.windowKey,
      stateId: value.stateId,
      sequence: Number(value.sequence),
      action: value.actions[0] as RealtimeActionCandidate['action'],
      complete: true,
    }
  }

  private reject(code: RealtimeStreamRejection['code'], detail: string): RealtimeStreamEvent {
    return { type: 'rejected', rejection: { code, detail } }
  }
}
