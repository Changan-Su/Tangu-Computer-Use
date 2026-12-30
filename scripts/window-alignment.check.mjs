// Real macOS overlay, window-relative click and popup tests. Only this fixture receives background events.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveMacosHelperAppPath } from '../src/vendor/platform/macos/helper-path.mjs'
import { runtimeProtocolVersion } from './helper-protocol.mjs'

if (process.platform !== 'darwin') {
  console.log('Window alignment requires macOS.')
  process.exit(0)
}

const app = resolveMacosHelperAppPath()
const dir = mkdtempSync('/tmp/cu-alignment-')
const socket = dir + '/test.sock'
const protocolVersion = runtimeProtocolVersion()
const pixels = process.argv.includes('--pixels')
let serial = 0
function ask(cmd, args = {}) {
  return new Promise((resolve, reject) => {
    const client = connect(socket)
    client.setTimeout(15_000, () => client.destroy(new Error(cmd + ' timeout')))
    client.on('error', reject)
    client.on('connect', () => client.write(JSON.stringify({ id: String(++serial), cmd, protocolVersion, ...args }) + '\n'))
    let buffer = ''
    client.on('data', chunk => {
      buffer += chunk
      if (!buffer.includes('\n')) return
      client.end()
      const reply = JSON.parse(buffer.split('\n')[0])
      if (reply.ok) resolve(reply.result)
      else reject(Object.assign(new Error(cmd + ': ' + reply.error?.message), reply.error))
    })
  })
}

const failures = []
function check(condition, test, detail) {
  console.log(condition ? 'PASS' : 'FAIL', test, JSON.stringify(detail))
  if (!condition) failures.push(test)
}

let fixture, helper
try {
  const bin = dir + '/AlignmentFixture'
  execFileSync('xcrun', ['swiftc', 'scripts/vision-fixture/alignment.swift', '-o', bin])
  execFileSync('open', ['-n', '-g', app, '--args', 'serve', '--socket', socket])
  for (let i = 0; i < 100 && !existsSync(socket); i++) await delay(50)
  const diag = await ask('diagnostics')
  assert.equal(realpathSync(diag.executablePath), realpathSync(app + '/Contents/MacOS/bridge'))
  helper = diag.pid
  assert.ok(diag.accessibility && diag.screenRecording, 'Use an already authorized test helper')
  assert.equal(diag.protocolVersion, protocolVersion)
  fixture = spawn(bin, [String(helper)], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({input: fixture.stdout})[Symbol.asyncIterator]()
  async function state(command = 'read') {
    fixture.stdin.write(command + '\n')
    let timer
    try {
      const {value} = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('No reply from the fixture')), 5000)
      })])
      const s = JSON.parse(value)
      assert.ok(!s.locked && !s.active && s.windows.every(w => w.layer < 0), 'Need unlocked desktop and background-only test windows')
      return s
    } finally { clearTimeout(timer) }
  }
  // Wait only for this fixture's first on-screen frame. A cold launch can take longer than 500 ms.
  const pid = fixture.pid
  let first = await state()
  const windowId = first.id
  const target = s => s.windows.find(w => w.pid === pid && w.id === windowId)
  for (let i = 0; i < 60 && !target(first); i++) {
    await delay(50)
    first = await state()
    assert.equal(first.id, windowId)
  }
  assert.ok(target(first), 'The fixture did not appear in the window list')
  const look = async () => {
    const shot = await ask('look', { pid, windowId, expectedPid: pid, includeImage: true, maxDimension: 1600, readText: 'never', screenshotOnly: pixels })
    assert.equal(shot.window.windowId, windowId)
    if (pixels) {
      assert.deepEqual(shot.observation, {provider: 'deepseek-harness', outline: 'skipped', reason: 'pixels'})
      assert.equal(shot.window.metadata?.pairing?.confidence, 'exact')
      assert.ok(shot.image?.grid)
    }
    return shot
  }
  async function click(shot) {
    const s = await state()
    assert.ok(target(s))
    const result = await ask('act', {pid, expectedWindowId: windowId, policy: 'background', action: 'click',
      lookId: shot.lookId, livePace: true, cursorOverlay: true, clickAfterArrival: false, deferRootDelta: true,
      target: {x: shot.image.width / 2, y: shot.image.height / 2}, params: {button: 'left', clickCount: 1, delivery: 'pid'}})
    if (result.error) throw Object.assign(new Error(result.error.message), result.error, {inputDispatch: result.performed?.inputDispatch})
    assert.equal(result.performed?.delivery, 'pid')
    assert.equal(result.performed.inputProvider, 'deepseek-harness')
    return result
  }
  const live = async () => {
    const view = await ask('liveView', {maxDimension: 800})
    assert.equal(view.windowId, windowId)
    return [view.cursor?.x, view.cursor?.y, view.lastAction?.x, view.lastAction?.y]
  }
  const shot = await look()
  // AppKit can animate the NSWindow itself. A single sample at rest misses the offset during that animation.
  const history = new Map()
  async function watch(ms) {
    const end = Date.now() + ms
    do {
      const s = await state()
      for (const w of s.windows.filter(w => w.pid === helper)) {
        if (!history.has(w.id)) history.set(w.id, new Set())
        history.get(w.id).add(w.frame.join(','))
      }
      await delay(16)
    } while (Date.now() < end)
  }
  await Promise.all([click(shot), watch(850)])
  const atRest = await state()
  const {x,y,id} = atRest.clicks.at(-1) ?? {}
  const middle = await live()
  check(id === windowId && x === 400 && y === 260 && middle.every(v => v === 0.5), 'Center click and preview agree', {x,y,middle})
  const glow = s => s.windows.find(w => w.pid === helper && w.frame[2] === 824 && w.frame[3] === 544)
  function aligned(s) {
    const b = target(s).frame, g = glow(s)?.frame
    return g && g[0] + 12 === b[0] && g[1] + 12 === b[1]
  }
  check(aligned(atRest), 'Window border matches the target', glow(atRest)?.frame)
  const cursor = atRest.windows.find(w => w.pid === helper && w.id !== glow(atRest)?.id && w.frame[2] >= 800)
  assert.ok(cursor, 'A visible cursor must precede the move')
  const framesOf = w => [...(history.get(w?.id) ?? [])]
  check(framesOf(glow(atRest)).length === 1, 'The border window does not zoom while appearing', framesOf(glow(atRest)))
  await state('move')
  await watch(450)
  const moved = await state()
  const afterMove = await live()
  check(aligned(moved), 'Window border follows the move', glow(moved)?.frame)
  check(afterMove.every(v => v === 0.5), 'Moving does not change the preview click', afterMove)
  check(framesOf(cursor).length === 1, 'The cursor canvas never zooms in or out', framesOf(cursor))
  check(!moved.windows.some(w => w.id === cursor.id), 'No cursor at the old screen point', cursor.frame)
  await state('resize')
  await delay(250)
  const afterResize = await live()
  check(afterResize.every(v => v == null), 'Resizing discards old preview coordinates', afterResize)
  await state('reset')
  await delay(200)
  async function changed(command) {
    const before = await state()
    const picture = await look()
    if (command !== 'show') assert.equal(picture.image.overlays, 1, 'The popup must be in the picture')
    await state(command)
    await delay(150)
    const error = await click(picture).then(() => null, e => e)
    await delay(150)
    const after = await state()
    check(error?.code === 'user_active' && error?.inputDispatch === 'none' && after.clicks.length === before.clicks.length,
      'No delivery after popup ' + command, {error: error?.code, dispatch: error?.inputDispatch, delivered: after.clicks.length - before.clicks.length})
  }
  await changed('show')
  const withPopup = await look()
  assert.equal(withPopup.image.overlays, 1)
  await click(withPopup)
  await delay(200)
  const last = (await state()).clicks.at(-1)
  check(last?.id === first.popup && last.x === 120 && last.y === 30, 'The visible popup gets its own local point', {x:last?.x, y:last?.y})
  await changed('shift')
  await changed('hide')
  assert.deepEqual(failures, [])
} finally {
  if (fixture) fixture.stdin.end()
  if (helper) {
    try {
      const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(helper)], {encoding: 'utf8'})
      if (cmd.includes(socket)) process.kill(helper, 'SIGTERM')
    } catch { /* Already stopped. */ }
  }
  rmSync(dir, {recursive:true, force:true})
}
