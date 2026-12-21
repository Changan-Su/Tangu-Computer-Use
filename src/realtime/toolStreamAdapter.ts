import type {
  AssistRealtimeAdapter,
  AssistRealtimeEvent,
  AssistRealtimeHandle,
} from '../assist.ts'

const MAX_CALL_ID = 256
const MAX_ARGS = 128 * 1024
const MAX_PAGES = 20

type BufferEntry = { name: string; text: string; reserved: boolean }

function boundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CALL_ID && !/[\u0000\r\n]/u.test(value)
}

function parseArgs(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    if (value.length > MAX_ARGS) return undefined
    try { value = JSON.parse(value) } catch { return undefined }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/**
 * Consumes Genesis `tool_stream` / `tool_call` events and reserves a complete
 * `act_ui` call before the ordinary model frame is handled. It does not create
 * a ToolContext or touch a native helper. The host reservation remains the
 * only execution path, and a missing reservation API leaves Freefall alone.
 */
export function createToolStreamReservationAdapter(isAvailable: () => boolean): AssistRealtimeAdapter {
  return {
    enabled: isAvailable,
    async attach(input): Promise<AssistRealtimeHandle | void> {
      if (!input.events || !input.reserveActUi || !isAvailable()) return undefined

      let closed = false
      let cursor = 0
      let unsubscribe: (() => void) | undefined
      let pumping: Promise<void> | undefined
      const buffers = new Map<string, BufferEntry>()
      const pending = new Set<string>()
      const timers = new Set<ReturnType<typeof setTimeout>>()
      const reserveActUi = input.reserveActUi
      let close: () => void = () => {}

      const safeReserve = async (callId: string, args: Record<string, unknown>): Promise<void> => {
        if (closed || input.signal.aborted || pending.has(callId)) return
        const entry = buffers.get(callId)
        if (!entry || entry.reserved) return
        entry.reserved = true
        pending.add(callId)
        try {
          await reserveActUi(callId, args)
        } catch {
          // The ordinary model frame still owns the normal retry/rejection path.
        } finally {
          pending.delete(callId)
        }
      }

      const consume = (event: AssistRealtimeEvent): void => {
        const payload = event.payload || {}
        const id = payload.id
        if (!boundedId(id)) return
        const name = typeof payload.name === 'string' ? payload.name : ''
        if (name && name !== 'act_ui') return
        const current = buffers.get(id) ?? { name, text: '', reserved: false }
        if (name) current.name = name
        if (event.type === 'tool_stream') {
          const delta = payload.delta
          if (typeof delta !== 'string' || current.text.length + delta.length > MAX_ARGS) return
          current.text += delta
        } else if (event.type === 'tool_call') {
          const args = parseArgs(payload.arguments)
          if (!args) return
          current.name = name || current.name
          current.text = JSON.stringify(args)
          buffers.set(id, current)
          if (current.name === 'act_ui') void safeReserve(id, args)
          return
        } else return
        buffers.set(id, current)
        if (current.name !== 'act_ui') return
        const args = parseArgs(current.text)
        if (args) void safeReserve(id, args)
      }

      const pump = async (): Promise<void> => {
        if (closed || input.signal.aborted || pumping) return pumping
        pumping = (async () => {
          for (let page = 0; page < MAX_PAGES && !closed && !input.signal.aborted; page++) {
            const events = await input.events!(cursor)
            let fresh = 0
            for (const event of events) {
              if (!event || !Number.isSafeInteger(event.seq) || event.seq <= cursor) continue
              cursor = event.seq
              fresh++
              consume(event)
            }
            if (!fresh || events.length < 100) break
          }
        })().catch(() => undefined).finally(() => { pumping = undefined })
        return pumping
      }

      const onChange = () => { void pump() }
      if (input.subscribe) {
        try { unsubscribe = await input.subscribe(onChange) } catch { unsubscribe = undefined }
      }
      const poll = () => {
        if (closed || input.signal.aborted) return
        void pump()
        const timer = setTimeout(() => { timers.delete(timer); poll() }, 80)
        timers.add(timer)
      }
      close = (): void => {
        if (closed) return
        closed = true
        input.signal.removeEventListener('abort', close)
        try { unsubscribe?.() } catch { /* a disposed host may already have removed the listener */ }
        unsubscribe = undefined
        for (const timer of timers) clearTimeout(timer)
        timers.clear()
        buffers.clear()
        pending.clear()
      }
      input.signal.addEventListener('abort', close, { once: true })
      if (input.signal.aborted) { close(); return undefined }
      await pump()
      poll()
      return { close, stop: close, rephrase: close, userTakeover: close }
    },
  }
}
