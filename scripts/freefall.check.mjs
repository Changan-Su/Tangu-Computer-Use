// No real microphone, global shortcut, user profile or Tangu session.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const addon = JSON.parse(readFileSync('addons/freefall/manifest.json', 'utf8'))
const base = JSON.parse(readFileSync('manifest.json', 'utf8'))
assert.equal(addon.apiVersion, 2)
assert.equal(addon.extends.id, base.id)
assert.equal(addon.extends.minVersion, '0.10.0')
assert.notEqual(addon.id, base.id)
assert(!existsSync('addons/freefall/tangu-plugins'))
new Function('ctx', readFileSync('addons/freefall/main.js', 'utf8'))
const temp = mkdtempSync(join(tmpdir(), 'cu-assist-'))
try {
  const outfile = join(temp, 'assist.mjs')
  await build({ entryPoints: ['src/assist.ts'], outfile, bundle: true, platform: 'node', format: 'esm' })
  const { installAssist, guardAssistTools } = await import(pathToFileURL(outfile))
  let clock = 1000,
    route,
    press,
    releases = 0,
    unblock,
    startReceived,
    finished = false
  const starts = [],
    stops = []
  let revoked = false
  const runs = {
    async start(input) {
      starts.push(input)
      startReceived?.()
      if (startReceived)
        await new Promise((resolve) => {
          unblock = resolve
        })
      return { runId: input.requestId, sessionId: 'session' }
    },
    async status(id, user) {
      assert.equal(user, 'a')
      assert.equal(id, starts.at(-1).requestId)
      return { status: finished ? 'done' : 'running', waiting: ['approval'], summary: 'ok' }
    },
    async stop(id, user) {
      if (revoked) throw new Error('Plugin is disabled')
      stops.push([id, user])
    },
  }
  const hud = []
  const dispose = installAssist(
    {
      sdk: { runs },
      paths: { dataDir: temp, pluginDir: temp },
      log() {},
      registerScopedRoutes: (fn) =>
        fn({
          post(path, handler) {
            assert.equal(path, '/assist')
            route = handler
          },
        }),
    },
    (emit) => {
      press = emit
      emit({ type: 'ready' })
      return Object.assign(() => { releases++ }, { send: (msg) => hud.push(msg) })
    },
    () => clock,
  )
  const post = (op, body, userId = 'a') =>
    route({ user: { userId }, body: { ...body, op } }, { json: (result) => result })
  assert.equal((await post('open', { kind: 'task' }, '')).error, 'unavailable')
  const task = await post('open', { kind: 'task', userId: 'b' })
  assert.equal((await post('open', { kind: 'task' })).error, 'busy')
  assert.equal((await post('close', task, 'b')).error, 'expired')
  for (const text of ['', ' ', 'a'.repeat(4001), null]) {
    assert.equal((await post('start', { ...task, text, model: 'm' })).error, 'invalid')
  }
  const input = { ...task, userId: 'b', text: '  request  ', model: 'm' }
  assert.equal((await post('start', input, 'b')).error, 'expired')
  assert.equal(starts.length, 0)
  assert(!existsSync(join(temp, 'desktop-tasks')))
  const started = new Promise((resolve) => {
    startReceived = resolve
  })
  const first = post('start', input)
  const duplicate = post('start', input)
  await started
  const closing = post('close', task)
  assert.equal((await post('start', input)).error, 'expired')
  startReceived = null
  unblock()
  await Promise.all([first, duplicate, closing])
  assert.equal(starts.length, 1)
  assert.equal(starts[0].prompt, 'request')
  assert.equal(starts[0].userId, 'a')
  assert.deepEqual(stops, [[task.id, 'a']])
  assert.equal((await post('close', task)).error, 'expired')
  console.log('PASS authenticated owner, input validation, double start, late cancellation')
  const next = await post('open', { kind: 'task' })
  assert.equal((await post('start', { ...input, ...next })).session, 'session')
  assert.equal((await post('poll', next)).waiting, true)
  finished = true
  assert.equal((await post('poll', next)).summary, 'ok')
  assert.equal((await post('poll', next)).error, 'expired')
  assert.equal(stops.length, 1)
  console.log('PASS completion releases only this task without aborting it')
  const talk = await post('open', { kind: 'talk' })
  press({ type: 'down', app: 'Notes', bundle: 'example' })
  press({ type: 'up' })
  assert.equal((await post('poll', talk, 'b')).error, 'expired')
  assert.deepEqual(
    (await post('poll', talk)).events.map((e) => e.type),
    ['ready', 'down', 'up'],
  )
  assert.equal((await post('poll', talk)).events.length, 0)
  press({ type: 'scene', turn: 7, image: 'fixture' })
  press({ type: 'cancel', turn: 8 })
  assert.deepEqual((await post('poll', talk)).events.map(e => e.type), ['cancel'])
  press({ type: 'scene', turn: 8, frame: 1, image: 'a' })
  press({ type: 'scene', turn: 8, frame: 2, image: 'b' })
  const suggestion = { ...talk, type: 'proposal', frame: 2, turn: 8, action: 'click', text: 'Click Save', x: 100, y: 200 }
  assert.equal((await post('companion', { ...suggestion, turn: 7 })).error, 'expired')
  assert.equal((await post('companion', suggestion, 'b')).error, 'expired')
  assert.equal((await post('companion', { ...suggestion, type: 'execute' })).error, 'invalid')
  assert.equal((await post('companion', { ...suggestion, frame: 1 })).error, 'expired')
  assert.equal(hud.length, 0)
  assert((await post('companion', { ...suggestion, x: -12 })).sent)
  assert.equal(hud[0].action, undefined)
  assert((await post('companion', suggestion)).sent)
  assert.equal(hud[1].action, 'click')
  console.log('PASS native cancellation purges frames, no execute route or stale suggestions')
  press({ type: 'down' })
  clock += 2000
  assert.equal((await post('poll', talk)).error, 'shortcut')
  assert.equal(releases, 1)
  await new Promise((resolve) => setImmediate(resolve))
  const lost = await post('open', { kind: 'talk' })
  press({ type: 'lost' })
  assert.equal((await post('poll', lost)).error, 'shortcut')
  assert.equal(releases, 2)
  await new Promise((resolve) => setImmediate(resolve))
  const last = await post('open', { kind: 'task' })
  await post('start', { ...input, ...last })
  clock += 13000
  assert.equal((await post('poll', last)).error, 'expired')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(stops.at(-1), [last.id, 'a'])
  await post('open', { kind: 'talk' })
  const active = await post('open', { kind: 'task' })
  await post('start', { ...input, ...active })
  const provider = guardAssistTools({ tools: () => [{ execute: (_, context) => context.signal }] })
  const tool = provider.tools()[0]
  const signal = tool.execute({}, { runId: active.id })
  const sibling = new AbortController().signal
  assert.equal(tool.execute({}, { runId: 'separate', signal: sibling }), sibling)
  assert.equal(signal.aborted, false)
  revoked = true
  const closingParent = dispose()
  assert.equal(signal.aborted, true)
  await closingParent
  assert.throws(() => tool.execute({}, { runId: active.id }), /abort/i)
  assert.equal(sibling.aborted, false)
  revoked = false
  const closeNext = installAssist({
    sdk: { runs },
    paths: { dataDir: temp, pluginDir: temp },
    log() {},
    registerScopedRoutes() {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(stops.at(-1), [active.id, 'a'])
  await closeNext()
  console.log('PASS parent shutdown revokes in-flight and subsequent CU calls, then retries only the owned run')
  assert.equal(releases, 3)
  assert.equal((await post('open', { kind: 'task' })).error, 'unavailable')
  console.log('PASS stale key, loss, expiry and deactivation clean up the child and owned run')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
