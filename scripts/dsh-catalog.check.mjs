// Run under the caller's GUI lock. --baseline records the old helper without certifying it.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { runtimeProtocolVersion } from './helper-protocol.mjs'
import { privateHelper } from './private-helper.mjs'

const { values: { baseline } } = parseArgs({ options: { baseline: { type: 'boolean' } } })
assert.equal(process.platform, 'darwin')
const path = process.env.PI_COMPUTER_USE_HELPER_APP_PATH?.trim()
assert.ok(path, 'Set PI_COMPUTER_USE_HELPER_APP_PATH to the signed test helper')
const app = realpathSync(path)
execFileSync('codesign', ['--verify', '--strict', app])
const executable = realpathSync(app + '/Contents/MacOS/bridge')
const dir = mkdtempSync('/tmp/cu-catalog-')
const bin = dir + '/WindowCatalogFixture'
const helper = privateHelper(dir, 'catalog', app)
let fixture, lines

async function state(command) {
  assert.ok(fixture.pid > 0 && fixture.exitCode === null && fixture.signalCode === null)
  fixture.stdin.write(command + '\n')
  const { value } = await Promise.race([lines.next(), delay(5000, {}, { ref: false })])
  assert.ok(value, 'Fixture exited or did not respond')
  const { pid, active, locked, windows } = JSON.parse(value)
  assert.equal(pid, fixture.pid)
  assert.equal(active, false)
  assert.equal(locked, false, 'The Mac must be unlocked to verify its accessibility window list')
  assert.equal(windows.length, 2)
  assert.ok(windows.every(w => w.id > 0 && w.visible && w.layer === -1))
  assert.notEqual(windows[0].id, windows[1].id)
  return windows
}

function checkCatalog(rows, windows, cmd) {
  assert.equal(rows.length, 3)
  if (cmd === 'listRoots') assert.ok(rows.every(row => row.pid === fixture.pid))
  assert.ok(rows.every(row => row.windowRef && row.rootRef === row.windowRef))
  assert.equal(new Set(rows.map(row => row.rootRef)).size, 3)
  const sheet = rows.find(row => row.kind === 'sheet')
  assert.ok(sheet?.isModal && sheet.role === 'AXSheet')
  for (const [index, win] of windows.entries()) {
    const row = rows.find(r => r.kind === 'window' && r.windowId === win.id)
    assert.equal(row?.title, 'Catalog fixture')
    assert.equal(row.role, 'AXWindow')
    assert.equal(row.metadata.pairing.confidence, 'exact')
    if (!baseline) assert.equal(row.isOnscreen, true, 'An exact visible background window must retain its visibility')
    assert.equal(row.metadata.sheetCount, index)
    assert.equal(row.isModal, index === 1)
    const { x, y, w, h } = row.framePoints
    assert.deepEqual([x, y, w, h], win.frame)
    if (!baseline) assert.equal(win.children, 1, 'Expected one AXChildren read per window')
  }
}

async function measure(cmd, phase, slowId) {
  const before = await state(slowId ? 'slow ' + slowId : 'fast')
  const start = performance.now()
  let result, failure
  try { result = await helper.ask(cmd, { pid: fixture.pid }) } catch (error) { failure = error }
  const elapsedMs = Math.round(performance.now() - start)
  const rows = cmd === 'listRoots' ? result?.roots : result
  const windows = await state('report')
  console.log(JSON.stringify({ cmd, phase, elapsedMs, count: rows?.length, failure: failure?.code ?? failure?.name, windows }))
  assert.deepEqual(windows.map(w => w.id), before.map(w => w.id))
  if (slowId) {
    assert.ok(windows.find(w => w.id === slowId)?.slowRoles > 0, 'Did not reach the slow AXRole')
    if (baseline) return
    assert.equal(failure?.code, 'read_failed', 'An incomplete catalog must fail explicitly')
    assert.ok(elapsedMs < 3000, 'Slow window enumeration exceeded its budget')
    return
  }
  if (failure) throw failure
  checkCatalog(rows, windows, cmd)
  return rows.filter(row => row.kind === 'window').map(row => row.windowId)
}

try {
  execFileSync('xcrun', ['swiftc', 'scripts/fixtures/WindowCatalogFixture.swift', '-o', bin])
  // Only require Accessibility. The full permission probe would also query ScreenCaptureKit.
  const socket = dir + '/catalog/b.sock'
  execFileSync('open', ['-n', '-g', app, '--args', 'serve', '--socket', socket])
  for (let i = 0; i < 80 && !existsSync(socket); i++) await delay(100)
  const diag = await helper.ask('diagnostics')
  assert.equal(realpathSync(diag.executablePath), executable)
  assert.equal(diag.protocolVersion, runtimeProtocolVersion())
  assert.ok(diag.accessibility, 'The test helper must already have Accessibility permission')
  fixture = spawn(bin, [], { stdio: ['pipe', 'pipe', 'inherit'] })
  lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]()
  await delay(300)
  for (const cmd of ['listWindows', 'listRoots']) {
    const ids = await measure(cmd, 'fast')
    // Leave a valid first window in the partial result when the second one stalls.
    await measure(cmd, 'slow', ids[1])
    assert.deepEqual(new Set(await measure(cmd, 'recovery')), new Set(ids))
  }
  console.log(baseline ? 'BASELINE window catalog' : 'PASS window catalog')
} finally {
  fixture?.stdin.end()
  fixture?.kill()
  await helper.stop()
  rmSync(dir, { recursive: true, force: true })
}
