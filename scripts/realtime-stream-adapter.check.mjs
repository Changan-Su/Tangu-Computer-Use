// Isolated tool_stream adapter check. No native helper, microphone or user run.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const dir = mkdtempSync(join(tmpdir(), 'cu-stream-adapter-'))
try {
  const outfile = join(dir, 'adapter.mjs')
  await build({ entryPoints: ['src/realtime/toolStreamAdapter.ts'], outfile, bundle: true, platform: 'node', format: 'esm' })
  const { createToolStreamReservationAdapter } = await import(pathToFileURL(outfile) + `?${Date.now()}`)
  const events = []
  let changed
  let seq = 0
  let calls = 0
  const reserved = []
  const controller = new AbortController()
  const adapter = createToolStreamReservationAdapter(() => true)
  const handle = await adapter.attach({
    runId: 'run-1', userId: 'user-1', sessionId: 'session-1', task: 'play the third song', signal: controller.signal,
    events: async (cursor) => events.filter((event) => event.seq > cursor),
    subscribe: async (onChange) => { changed = onChange; return () => { changed = undefined } },
    reserveActUi: async (callId, args) => {
      calls++
      reserved.push({ callId, args })
      return { callId, status: 'executed', isError: false, result: 'ok' }
    },
    fallback: async () => { throw new Error('stream adapter must not bypass the shared reservation') },
  })
  const add = (type, payload) => { events.push({ seq: ++seq, type, payload }); changed?.() }
  add('tool_stream', { id: 'cu-1', name: 'act_ui', delta: '{"stateId":"screen-1","actions":[{"action":"click"' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(calls, 0, 'partial JSON never executes')
  add('tool_stream', { id: 'cu-1', name: 'act_ui', delta: ',"x":10,"y":20}]}' })
  for (let i = 0; i < 30 && calls === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(calls, 1, 'complete streamed JSON reserves once')
  assert.deepEqual(reserved[0], { callId: 'cu-1', args: { stateId: 'screen-1', actions: [{ action: 'click', x: 10, y: 20 }] } })
  add('tool_call', { id: 'cu-1', name: 'act_ui', arguments: JSON.stringify(reserved[0].args) })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(calls, 1, 'the final model frame does not reserve twice')
  handle.close()
  add('tool_call', { id: 'cu-2', name: 'act_ui', arguments: JSON.stringify(reserved[0].args) })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(calls, 1, 'close blocks late streamed actions')
  assert.equal(createToolStreamReservationAdapter(() => false).enabled(), false, 'missing host seam disables the adapter')
  console.log('PASS tool_stream reassembly, one reservation per call, close cancellation and Freefall capability fallback')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
