// Run under the caller's macOS GUI lock. --baseline records protocol 27 gaps without retrying.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual as equal, parseArgs } from 'node:util'
import { runtimeProtocolVersion } from './helper-protocol.mjs'

const { values: { baseline } } = parseArgs({ options: { baseline: { type: 'boolean' } } })
assert.equal(process.platform, 'darwin')
const path = process.env.PI_COMPUTER_USE_HELPER_APP_PATH?.trim()
assert.ok(path, 'Set PI_COMPUTER_USE_HELPER_APP_PATH to the signed test helper')
const app = realpathSync(path)
execFileSync('codesign', ['--verify', '--strict', app])
const executable = realpathSync(app + '/Contents/MacOS/bridge')
const protocolVersion = baseline ? 27 : runtimeProtocolVersion()
const dir = mkdtempSync('/tmp/cu-dsh-input-')
const socket = dir + '/test.sock', bin = dir + '/DSHInputFixture'
let serial = 0, fixture, lines, windowId, siblingId

// The shared private-helper client always sends the current protocol, even to an archived app.
function ask(cmd, params = {}) {
  return new Promise((resolve, reject) => {
    const id = String(++serial)
    const client = connect(socket)
    client.setTimeout(15000, () => client.destroy(new Error(cmd + ' timed out')))
    client.once('error', reject)
    client.once('close', () => reject(new Error('Incomplete reply to ' + cmd)))
    client.once('connect', () => client.write(JSON.stringify({ id, cmd, protocolVersion, ...params }) + '\n'))
    client.setEncoding('utf8')
    let data = ''
    client.on('data', chunk => {
      data += chunk
      if (!data.includes('\n')) return
      client.destroy()
      try {
        const reply = JSON.parse(data.split('\n')[0])
        assert.equal(reply.id, id)
        if (reply.ok) resolve(reply.result)
        else if (cmd === 'act') resolve({ error: reply.error })
        else reject(new Error(cmd + ' failed ' + reply.error?.code))
      } catch (error) { reject(error) }
    })
  })
}

async function state(command = 'read') {
  assert.ok(fixture.pid > 0 && fixture.exitCode === null && fixture.signalCode === null,
    'Input fixture exited with ' + (fixture.signalCode ?? fixture.exitCode))
  fixture.stdin.write(command + '\n')
  const { value } = await Promise.race([lines.next(), delay(5000, {}, { ref: false })])
  assert.ok(value, 'Fixture exited or did not respond')
  const { pid, active, locked, target, sibling, rawKeys } = JSON.parse(value)
  assert.equal(pid, fixture.pid)
  assert.ok(!active && !locked, 'Need an unlocked Mac and an inactive fixture')
  assert.ok([target, sibling].every(w => w.visible && w.layer === -1 && w.id > 0))
  windowId ??= target.id
  siblingId ??= sibling.id
  assert.ok(target.id === windowId && sibling.id === siblingId && windowId !== siblingId)
  if (command === 'overlap') assert.deepEqual(sibling.frame, target.frame)
  assert.ok(!sibling.received && !sibling.presses && !sibling.pad.length && !sibling.keys.length && sibling.text.every(t => t === ''),
    'An event or edit reached the other window')
  assert.ok(rawKeys.every(([id]) => id !== siblingId), 'Key addressed to the other window')
  return { ...target, rawKeys }
}

async function checkFocus(win, index) {
  assert.equal(win.focus, index)
  const focus = await ask('focusedElement', { pid: fixture.pid, windowId })
  assert.ok(focus.exists && focus.isTextInput && !focus.isSecure && focus.elementRef,
    'AX did not see the focused editor (' + (focus.reason ?? focus.role ?? 'absent') + ')')
  const prefix = await ask('axReadText', { elementRef: focus.elementRef, limit: 1 })
  assert.equal(prefix.text, index === 0 ? 'A' : 'B')
}

const gaps = []
let firstWheel
const refused = {
  move: ['user_active', 'stale_look'], keyboard: ['keyboard_field_changed', 'focus_lost_before_key', 'stale_look'],
  select: ['keyboard_selection_changed'], unsafe: ['unsafe_text_control'],
}
function route(receipt, delivery) {
  return receipt?.delivery === delivery && receipt.inputProvider === (baseline ? undefined : 'deepseek-harness')
}

async function step(name, action, params, field = -1, change) {
  const batch = action === 'clickType'
  const reference = action === 'press' ? 'fixture-count' :
    action === 'setText' || name === 'focus-ref-return' ? 'native-editor' : undefined
  const initial = batch ? 0 : field
  const observed = await state(initial < 0 ? 'read' : initial === 0 ? 'native' : 'keyboard')
  if (initial >= 0) await checkFocus(observed, initial)
  const pid = fixture.pid
  const shot = await ask('look', { pid, expectedPid: pid, windowId, includeImage: true,
    screenshotOnly: !reference, readText: 'never', maxDimension: 700, preserveLiveTarget: true })
  assert.equal(shot.window.windowId, windowId)
  assert.equal(shot.window.metadata.pairing.confidence, 'exact')
  const { x, y, w, h } = shot.window.framePoints
  assert.deepEqual([x, y, w, h], observed.frame)
  const [px, py] = observed.targets[field + 1]
  let target = { x: Math.round(px * shot.image.width / w), y: Math.round(py * shot.image.height / h) }
  if (reference) {
    const nodes = [shot.outline]
    for (const node of nodes) nodes.push(...node.children)
    const control = nodes.find(n => n.identifier === reference)
    assert.ok(control?.ref, 'Missing ' + reference)
    if (action === 'press') assert.ok(control.role === 'AXButton' && control.canPress)
    target = { ref: control.ref }
  }
  const request = { pid, expectedWindowId: windowId, lookId: shot.lookId, target, policy: 'background',
    cursorOverlay: false, livePace: true, deferRootDelta: true, action: batch ? 'typeText' : action,
    params: { ...params, delivery: 'pid' } }
  // Mirror the vendor wheel primer without inspecting the user's mouse settings.
  if (action === 'scroll') {
    const primer = await ask('act', { ...request, params: { scrollY: 0, scrollX: 0, delivery: 'pid' } })
    assert.equal(primer.performed?.delivery, 'pid')
    await delay(100)
  }
  const before = await state(change === 'unsafe' ? 'read' : change)
  if (action === 'scroll') assert.ok(before.pad.slice(observed.pad.length).every(e => e.kind === 'wheel' && !e.value))
  if (change === 'move') assert.notDeepEqual(before.frame, observed.frame)
  if (change === 'keyboard') await checkFocus(before, 1)
  if (change === 'select') {
    await checkFocus(before, 1)
    assert.deepEqual(observed.selection, [observed.text[1].length, 0])
    assert.deepEqual(before.selection, [1, 1])
  }
  const start = performance.now()
  const steps = batch ? (await ask('actBatch', { actions: [
    { ...request, action: 'click', params: { button: 'left', clickCount: 1, delivery: 'pid' } }, request,
  ] })).steps : [await ask('act', request)]
  const { performed = {}, outcome, error } = steps.at(-1)
  const elapsedMs = Math.round(performance.now() - start)
  await delay(action === 'scroll' ? 650 : 180)
  const after = await state()
  const rawKeys = after.rawKeys.slice(before.rawKeys.length)
  const keys = after.keys.slice(before.keys.length)
  const pad = after.pad.slice(before.pad.length)
  const wheel = action === 'scroll' ? pad.reduce((sum, e) => sum + e.value, 0) : undefined
  const received = after.received - before.received
  const { inputProvider, textMethod, delivery, inputDispatch } = performed
  const presses = after.presses - before.presses
  const clicks = after.clicks.map((n, i) => n - before.clicks[i])
  const expected = [...before.text]
  if (action === 'setText') expected[field] = params.text
  else if (!change && field >= 0) expected[field] += params.text ?? '\n'
  const exact = equal(after.text, expected)
  const checks = { exact, bound: equal(keys, rawKeys) && keys.every(([id]) => id === windowId),
    presses: presses === (action === 'press' ? 1 : 0), clicks: equal(clicks, [0, batch ? 1 : 0]) }
  if (change) {
    checks.refused = refused[change].includes(error?.code) && (!delivery || inputDispatch === 'none')
    checks.noInput = !received && !pad.length && !keys.length && before.focus === after.focus
  } else if (action === 'press') {
    checks.axPress = !error && route(performed, 'ax') && !received && !pad.length
  } else {
    checks.route = !error && route(performed, field === 0 ? 'ax' : 'pid')
    if (batch) checks.batch = steps.length === 2 && !steps[0].error && route(steps[0].performed, 'pid')
    if (field < 0) {
      checks.point = pad.every(e => e.id === windowId && Math.abs(e.x - px) <= 1 && Math.abs(e.y - py) <= 1)
      if (action === 'scroll') {
        checks.scroll = !keys.length && wheel !== 0 && pad.every(e => e.kind === 'wheel' && e.value * wheel >= 0)
        if (firstWheel !== undefined) checks.opposite = firstWheel * wheel < 0
        firstWheel ??= wheel
      } else {
        checks.pointer = !keys.length && equal(pad.map(e => [e.kind, e.value]),
          [1, 2].slice(0, params.clickCount).flatMap(n => [['down', n], ['up', n]]))
      }
    } else {
      checks.keyboard = !pad.length && after.focus === field
      if (action === 'keypress') checks.returnPair = equal(keys, [[windowId, 1, 36], [windowId, 0, 36]])
      else if (action === 'setText') checks.replaced = outcome === 'worked' && !keys.length
      else if (field === 0) checks.selectedText = textMethod === 'ax-selected-text' && !keys.length
      else checks.pairs = keys.length > 0 && keys.length % 2 === 0 && keys.every(([id, down, code], i) =>
        id === windowId && down === 1 - i % 2 && code === keys[i - i % 2][2])
    }
  }
  const failed = Object.keys(checks).filter(k => !checks[k])
  console.log(JSON.stringify({ protocolVersion, name, elapsedMs, outcome, error: error?.code, inputDispatch, presses, clicks,
    clickProvider: batch ? steps[0]?.performed?.inputProvider : undefined,
    selection: change === 'select' ? [observed.selection, before.selection] : undefined,
    delivery, inputProvider, textMethod, received, pad: wheel === undefined ? pad : pad.slice(0, 1),
    scrollY: params.scrollY, wheel, rawKeys, keys, keyRoute: rawKeys.length ? 'fixture-bound-window' : undefined,
    expectedUnits: expected.map(t => t.length),
    actualUnits: after.text.map(t => t.length), exact, failed }))
  assert.ok(steps.every(s => s.performed?.delivery !== 'hid'))
  if (failed.length) gaps.push(name)
}

try {
  execFileSync('xcrun', ['swiftc', 'scripts/fixtures/DSHInputFixture.swift', '-o', bin])
  execFileSync('open', ['-n', '-g', app, '--args', 'serve', '--socket', socket])
  for (let i = 0; i < 100 && !existsSync(socket); i++) await delay(60)
  const diag = await ask('diagnostics')
  assert.equal(realpathSync(diag.executablePath), executable)
  assert.equal(diag.protocolVersion, protocolVersion)
  assert.ok(diag.accessibility && diag.screenRecording, 'Use an already authorized test helper')
  fixture = spawn(bin, [], { stdio: ['pipe', 'pipe', 'inherit'] })
  lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]()
  await state()
  await delay(450)
  console.log(JSON.stringify({ protocolVersion, windowId, siblingId, pid: fixture.pid }))
  const click = { button: 'left', clickCount: 1 }
  await step('point', 'click', click)
  await step('double', 'click', { ...click, clickCount: 2 })
  await step('wheel', 'scroll', { scrollY: 96 })
  await step('reverse-wheel', 'scroll', { scrollY: -96 })
  await step('moved', 'click', click, -1, 'move')
  await step('fresh', 'click', click)
  await step('button', 'press', {})
  await step('native', 'typeText', { text: '普通编辑 Alpha' }, 0)
  await step('click-type', 'clickType', { text: 'Batch 中文' }, 1)
  await step('mixed', 'typeText', { text: 'Hello 你好 123' }, 1)
  await step('emoji', 'typeText', { text: '🚀👩🏽‍🔧🌸' }, 1)
  await step('combining', 'typeText', { text: 'e\u0301 a\u0308' }, 1)
  await step('long', 'typeText', { text: ('0123456789'.repeat(3) + 'a🎼中文e\u0301').repeat(8) }, 1)
  await step('return', 'keypress', { keys: ['return'] }, 1)
  await step('newline', 'typeText', { text: 'no\nsubmit' }, 1, 'unsafe')
  await step('selection', 'typeText', { text: 'blocked' }, 1, 'select')
  await step('focus-text', 'typeText', { text: 'blocked' }, 0, 'keyboard')
  await step('focus-return', 'keypress', { keys: ['return'] }, 0, 'keyboard')
  await step('focus-ref-return', 'keypress', { keys: ['return'] }, 0, 'keyboard')
  await step('native-replace', 'setText', { text: 'A 替换 Alpha' }, 0)
  await state('overlap')
  await delay(200)
  await step('overlap-point', 'click', click)
  await step('overlap-button', 'press', {})
  if (!baseline) {
    // The same PID, title and frame do not make another window's button valid here.
    const pid = fixture.pid
    const pair = id => ask('look', { pid, expectedPid: pid, windowId: id, readText: 'never',
      includeImage: true, maxDimension: 700, preserveLiveTarget: true })
    const other = await pair(siblingId)
    const current = await pair(windowId)
    for (const [look, id] of [[other, siblingId], [current, windowId]]) {
      assert.equal(look.window.windowId, id)
      assert.equal(look.window.metadata.pairing.confidence, 'exact')
    }
    const nodes = [other.outline]
    for (const item of nodes) nodes.push(...item.children)
    const ref = nodes.find(n => n.identifier === 'fixture-count')?.ref
    assert.ok(ref)
    const before = await state()
    const start = performance.now()
    const result = await ask('act', { pid, expectedWindowId: windowId, lookId: current.lookId, target: { ref },
      action: 'press', params: { delivery: 'pid' }, policy: 'background', cursorOverlay: false, livePace: true, deferRootDelta: true })
    const elapsedMs = Math.round(performance.now() - start)
    await delay(180)
    const after = await state()
    assert.equal(result.error?.code, 'stale_control')
    assert.equal(after.presses, before.presses)
    assert.equal(after.received, before.received)
    assert.deepEqual(after.text, before.text)
    console.log(JSON.stringify({protocolVersion, name: 'other-window-ref', elapsedMs, error: result.error.code,
      presses: after.presses - before.presses, received: after.received - before.received, failed: []}))
  }
  console.log(JSON.stringify({ protocolVersion, status: baseline ? 'baseline' : gaps.length ? 'fail' : 'pass', gaps }))
  if (!baseline) assert.deepEqual(gaps, [])
} finally {
  fixture?.stdin.end()
  fixture?.kill()
  if (existsSync(socket)) await ask('shutdown').catch(() => {})
  rmSync(dir, { recursive: true, force: true })
}
