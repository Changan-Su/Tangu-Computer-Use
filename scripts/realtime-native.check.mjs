// Isolated native AppKit bench for the MiniSkydive-inspired real-time mechanism.
// It compiles a background accessory app, sends only stdin commands to that app,
// and never reads the user's screen, microphone, or input queue.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

if (process.platform !== 'darwin') {
  console.log('SKIP native realtime AppKit bench (macOS only)')
  process.exit(0)
}

const root = fileURLToPath(new URL('..', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'tangu-native-realtime-'))
const exec = promisify(execFile)
const triple = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx14.0`
const swift = join(root, 'scripts/realtime-fixture/RealtimeFixture.swift')
const fixture = join(tmp, 'RealtimeFixture')
const module = join(tmp, 'realtime.mjs')
const fixtureLines = []
let fixtureWaiters = []
let child

const nextFixture = (predicate = () => true, timeoutMs = 2500) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('fixture response timeout')), timeoutMs)
  const waiter = value => {
    if (!predicate(value)) return false
    clearTimeout(timer)
    resolve(value)
    return true
  }
  fixtureWaiters.push(waiter)
})
const sendFixture = command => { child.stdin.write(command + '\n') }

try {
  execFileSync('xcrun', ['swiftc', '-target', triple, '-O', swift, '-o', fixture], { stdio: 'inherit', timeout: 180000 })
  await build({ entryPoints: [join(root, 'src/realtime/index.ts')], outfile: module, bundle: true, platform: 'node', format: 'esm', write: true })
  const { RealtimeActionStream, RealtimeLiveController, RealtimeLiveBridge } = await import(pathToFileURL(module).href + `?${Date.now()}`)

  child = execFile(fixture, [], { stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdout.setEncoding('utf8')
  let pending = ''
  child.stdout.on('data', text => {
    pending += text
    for (;;) {
      const i = pending.indexOf('\n')
      if (i < 0) break
      const line = pending.slice(0, i).trim()
      pending = pending.slice(i + 1)
      if (!line) continue
      const value = JSON.parse(line)
      fixtureLines.push(value)
      const waiters = fixtureWaiters
      fixtureWaiters = []
      for (const waiter of waiters) if (!waiter(value)) fixtureWaiters.push(waiter)
    }
  })
  child.stderr.on('data', data => process.stderr.write(`[fixture] ${data}`))
  await nextFixture(v => v.event === 'ready')

  const stream = new RealtimeActionStream()
  const line = candidate => JSON.stringify(candidate) + '\n'
  const complete = (sequence, stateId = 'fixture-0') => line({ type: 'action', complete: true, taskId: 'task-1', windowKey: 'fixture-window', stateId, sequence, actions: [{ action: 'click', x: 60, y: 60 }] })
  assert.equal(stream.feed('{"type":"action","complete":true,"taskId":"task-1"').length, 0, 'partial JSON never dispatches')
  assert.equal(stream.finish()[0].type, 'rejected', 'unfinished stream is rejected')
  stream.reset()
  const rejectedPartial = stream.feed(JSON.stringify({ type: 'action', complete: false, taskId: 'task-1', windowKey: 'fixture-window', stateId: 'fixture-0', sequence: 0, actions: [{ action: 'click', x: 1, y: 1 }] }) + '\n')[0]
  assert.equal(rejectedPartial.type, 'rejected')
  const parsed = new RealtimeActionStream()
  const event = parsed.feed(complete(0))[0]
  assert.equal(event.type, 'action')
  const stale = parsed.feed(complete(0))[0]
  assert.equal(stale.type, 'rejected')
  assert.equal(stale.rejection.code, 'stale_sequence')
  const malformed = new RealtimeActionStream().feed(JSON.stringify({ type: 'action', complete: true, taskId: 42, windowKey: 'fixture-window', stateId: 'fixture-0', sequence: 0, actions: [{ action: 'click', x: 1, y: 1 }] }) + '\n')[0]
  assert.equal(malformed.type, 'rejected')
  const batched = new RealtimeActionStream().feed(JSON.stringify({ type: 'action', complete: true, taskId: 'task-1', windowKey: 'fixture-window', stateId: 'fixture-0', sequence: 0, actions: [{ action: 'click', x: 1, y: 1 }, { action: 'click', x: 2, y: 2 }] }) + '\n')[0]
  assert.equal(batched.type, 'rejected')
  console.log('PASS stream buffers partial JSON and rejects incomplete/duplicate/non-string/multi-action candidates')

  let sent = 0
  let fast = 0
  let fallback = 0
  let review = 0
  const runtime = {
    async isFastPathAllowed(action) { return action.action.action === 'click' && action.action.x === 60 },
    async executeFast(action, context) {
      fast++
      context.assertCanDispatch()
      sendFixture('click')
      sent++
      return { status: 'worked', inputSent: true }
    },
    async executeFallback(action, context) {
      fallback++
      context.assertCanDispatch()
      sendFixture('click')
      sent++
      return { status: 'worked', inputSent: true }
    },
    async reviewFallback(action, context) {
      review++
      assert.equal(context.allowInput, false)
      assert.throws(() => context.assertCanDispatch(), /cannot dispatch/)
      return { status: 'unknown', inputSent: false, detail: 'reviewed without replay' }
    },
    async observeSuccessor(previous, context) {
      const value = await nextFixture(v => v.event === 'successor' || v.event === 'error')
      return { frame: { stateId: value.stateId, windowKey: value.windowKey, sequence: previous.sequence + 1, capturedAt: Date.now() }, status: value.status }
    },
  }
  const controller = new RealtimeLiveController(runtime)
  controller.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } })
  const first = await controller.dispatch(event)
  assert.equal(first.status, 'dispatched')
  assert.equal(first.path, 'fast')
  assert.equal(first.successor.status, 'changed')
  assert.equal(fast, 1)
  console.log('PASS complete candidate uses one fast native dispatch and returns successor frame')

  const wrongState = { ...event, sequence: 1, stateId: 'fixture-old' }
  const wrong = await controller.dispatch(wrongState)
  assert.equal(wrong.status, 'rejected')
  assert.equal(sent, 1)
  console.log('PASS stale state is rejected without input')

  const sameStream = new RealtimeActionStream()
  const sameCandidate = sameStream.feed(complete(1, 'fixture-1'))[0]
  assert.equal(sameCandidate.type, 'action')
  // Reuse the same controller frame and ask the fixture for an unchanged successor.
  const sameController = new RealtimeLiveController({ ...runtime,
    async executeFast(_, context) { context.assertCanDispatch(); sendFixture('same'); return { status: 'worked', inputSent: true } },
    async observeSuccessor(previous) { const value = await nextFixture(v => v.event === 'successor'); return { frame: { stateId: value.stateId, windowKey: value.windowKey, sequence: previous.sequence + 1, capturedAt: Date.now() }, status: value.status } },
  })
  sameController.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-1', windowKey: 'fixture-window', sequence: 1, capturedAt: Date.now() } })
  const same = await sameController.dispatch(sameCandidate)
  assert.equal(same.status, 'failed')
  assert.equal(same.path, 'fallback')
  assert.equal(review, 1)
  assert.equal(sent, 1, 'uncertain successor did not replay the click')
  console.log('PASS similar successor enters Freefall review without blind replay')

  const unknownController = new RealtimeLiveController({ ...runtime,
    async executeFast(_, context) { context.assertCanDispatch(); return { status: 'worked', inputSent: true } },
    async observeSuccessor() { throw new Error('capture unavailable') },
    async reviewFallback(_, context) { assert.equal(context.allowInput, false); assert.throws(() => context.assertCanDispatch(), /cannot dispatch/); return { status: 'unknown', inputSent: false } },
  })
  unknownController.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } })
  const unknown = await unknownController.dispatch(event)
  assert.equal(unknown.status, 'failed')
  assert.match(unknown.reason, /observation failed/)
  assert.equal(unknownController.frame, undefined)
  assert.equal((await unknownController.dispatch(event)).status, 'rejected')
  console.log('PASS unavailable successor invalidates the old state and reviews without replay')

  const windowStream = new RealtimeActionStream()
  const windowCandidate = windowStream.feed(complete(0))[0]
  assert.equal(windowCandidate.type, 'action')
  const changedWindow = new RealtimeLiveController({ ...runtime,
    async executeFast(_, context) { context.assertCanDispatch(); sendFixture('window-change'); return { status: 'worked', inputSent: true } },
  })
  changedWindow.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } })
  const otherWindow = await changedWindow.dispatch(windowCandidate)
  assert.equal(otherWindow.status, 'rejected')
  assert.match(otherWindow.reason, /another window/)
  console.log('PASS successor window identity change stops the task')

  const delayedStream = new RealtimeActionStream()
  const delayedCandidate = delayedStream.feed(complete(0))[0]
  assert.equal(delayedCandidate.type, 'action')
  let delayedCalls = 0
  const delayed = new RealtimeLiveController({ ...runtime,
    async executeFast(_, context) { delayedCalls++; await new Promise(resolve => setTimeout(resolve, 350)); context.assertCanDispatch(); sendFixture('delayed-click'); return { status: 'worked', inputSent: true } },
    async observeSuccessor() { throw new Error('must not observe after stop') },
  })
  delayed.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } })
  const late = delayed.dispatch(delayedCandidate)
  await new Promise(resolve => setTimeout(resolve, 40))
  delayed.rephrase()
  const lateResult = await late
  assert.equal(lateResult.status, 'stopped')
  assert.equal(delayedCalls, 1)
  assert.equal(sent, 1, 'the guarded executor did not send a late native input')
  console.log('PASS rephrase aborts an in-flight action and prevents late successor work')

  const takeover = new RealtimeLiveController({ ...runtime,
    async executeFast(_, context) { await new Promise(resolve => setTimeout(resolve, 80)); context.assertCanDispatch(); sendFixture('click'); return { status: 'worked', inputSent: true } },
    async observeSuccessor() { throw new Error('must not observe after user takeover') },
  })
  takeover.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } })
  const held = takeover.dispatch(delayedCandidate)
  await new Promise(resolve => setTimeout(resolve, 20))
  takeover.userTakeover()
  assert.equal((await held).status, 'stopped')
  assert.equal(sent, 1, 'user takeover blocks a late native input')
  console.log('PASS user takeover aborts the same guarded action')

  const stop = new RealtimeLiveController(runtime)
  stop.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } })
  stop.stop()
  const afterStop = await stop.dispatch(delayedCandidate)
  assert.equal(afterStop.status, 'rejected')
  assert.equal(sent, 1)
  console.log('PASS stop clears the task and blocks later candidates')

  const fallbackStream = new RealtimeActionStream()
  const fallbackCandidate = fallbackStream.feed(JSON.stringify({ type: 'action', complete: true, taskId: 'task-1', windowKey: 'fixture-window', stateId: 'fixture-0', sequence: 0, actions: [{ action: 'keypress', keys: ['return'] }] }) + '\n')[0]
  assert.equal(fallbackCandidate.type, 'action')
  const ordinary = new RealtimeLiveController(runtime)
  ordinary.start({ taskId: 'task-1', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } })
  const ordinaryResult = await ordinary.dispatch(fallbackCandidate)
  assert.equal(ordinaryResult.path, 'fallback')
  assert.equal(fallback, 1)
  console.log('PASS policy-ineligible action stays on ordinary Freefall fallback')

  let bridgeFallbacks = 0
  const bridgeRuntime = {
    ...runtime,
    async isFastPathAllowed(action) { return action.action.action === 'click' && action.action.x === 60 },
    async executeFast(_, context) { context.assertCanDispatch(); sent++; return { status: 'worked', inputSent: true } },
    async observeSuccessor(previous) { return { frame: { ...previous, stateId: 'fixture-similar', sequence: previous.sequence + 1, capturedAt: Date.now() }, status: 'similar' } },
    async reviewFallback(_, context) { assert.equal(context.allowInput, false); assert.throws(() => context.assertCanDispatch(), /cannot dispatch/); return { status: 'unknown', inputSent: false } },
  }
  const bridge = new RealtimeLiveBridge({
    runtime: bridgeRuntime,
    fallback: async ({ task, text, reason }) => {
      bridgeFallbacks++
      assert.equal(task.taskId, 'bridge-task')
      assert.equal(text, 'play the third item')
      assert.match(reason, /Freefall review/)
    },
  })
  bridge.start({ taskId: 'bridge-task', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } }, 'play the third item')
  const bridgeSent = sent
  const bridgeLine = JSON.stringify({ type: 'action', complete: true, taskId: 'bridge-task', windowKey: 'fixture-window', stateId: 'fixture-0', sequence: 0, actions: [{ action: 'click', x: 60, y: 60 }] }) + '\n'
  const bridgeEvents = await bridge.feed(bridgeLine)
  assert.equal(bridgeEvents.filter(e => e.type === 'fallback_started').length, 1)
  assert.equal(bridgeFallbacks, 1)
  assert.equal(sent, bridgeSent + 1, 'bridge review never sends a second input')
  await bridge.feed(bridgeLine)
  assert.equal(bridgeFallbacks, 1, 'one uncertain successor starts one Freefall fallback only')
  bridge.stop()
  await bridge.feed(bridgeLine)
  assert.equal(bridgeFallbacks, 1, 'stop clears the bridge before a later candidate')
  console.log('PASS bridge routes one uncertain successor to Freefall once and blocks duplicate/late input')

  let cancelledFallbacks = 0
  const cancelledBridge = new RealtimeLiveBridge({
    runtime: { ...bridgeRuntime, async executeFast(_, context) { await new Promise(resolve => setTimeout(resolve, 50)); context.assertCanDispatch(); return { status: 'worked', inputSent: true } } },
    fallback: async () => { cancelledFallbacks++ },
  })
  cancelledBridge.start({ taskId: 'bridge-task', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } }, 'play')
  const pendingBridge = cancelledBridge.feed(bridgeLine)
  await new Promise(resolve => setTimeout(resolve, 10))
  cancelledBridge.rephrase()
  await pendingBridge
  assert.equal(cancelledFallbacks, 0)
  cancelledBridge.userTakeover()
  await cancelledBridge.feed(bridgeLine)
  assert.equal(cancelledFallbacks, 0)
  console.log('PASS bridge rephrase and user takeover cancel fallback work without reviving the old task')

  let windowFallbacks = 0
  const windowBridge = new RealtimeLiveBridge({
    runtime: { ...bridgeRuntime, async observeSuccessor(previous) { return { frame: { ...previous, windowKey: 'other-window', stateId: 'other-state' }, status: 'changed' } } },
    fallback: async ({ reason }) => { windowFallbacks++; assert.match(reason, /another window/) },
  })
  windowBridge.start({ taskId: 'bridge-task', windowKey: 'fixture-window', frame: { stateId: 'fixture-0', windowKey: 'fixture-window', sequence: 0, capturedAt: Date.now() } }, 'window changed')
  const windowEvents = await windowBridge.feed(bridgeLine)
  assert.equal(windowEvents.filter(e => e.type === 'fallback_started').length, 1)
  assert.equal(windowFallbacks, 1, 'a successor from another window goes to ordinary review once')
  console.log('PASS bridge treats a successor from another window as a single Freefall review')

  console.log(JSON.stringify({ cases: 13, fastDispatches: fast, ordinaryDispatches: fallback, reviews: review, bridgeFallbacks, windowFallbacks, fixtureLines: fixtureLines.length, inputSent: sent }))
} finally {
  try { child?.stdin.end('quit\n') } catch {}
  try { child?.kill() } catch {}
  rmSync(tmp, { recursive: true, force: true })
}
