// Run under the caller's GUI lock with a separate, authorized macOS test helper.
// --expect-timeout checks the old 33 s failure. --preflight puts slow groups in the web-area search.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { runtimeProtocolVersion } from './helper-protocol.mjs'

const { values } = parseArgs({ options: {
  groups: { type: 'string', default: '256' }, 'delay-ms': { type: 'string', default: '160' },
  preflight: { type: 'boolean' }, 'expect-timeout': { type: 'boolean' },
} })
const groups = Number(values.groups), delayMs = Number(values['delay-ms'])
assert.ok(Number.isInteger(groups) && groups > 0 && groups <= 480)
assert.ok(Number.isInteger(delayMs) && delayMs > 0 && delayMs <= 500)
assert.equal(process.platform, 'darwin')
const path = process.env.PI_COMPUTER_USE_HELPER_APP_PATH?.trim()
assert.ok(path, 'Set PI_COMPUTER_USE_HELPER_APP_PATH to the signed test helper')
const app = realpathSync(path)
execFileSync('codesign', ['--verify', '--strict', app])
const executable = realpathSync(app + '/Contents/MacOS/bridge')
const dir = mkdtempSync('/tmp/cu-slow-')
const socket = dir + '/test.sock'
const bin = dir + '/SlowWindow'
const protocolVersion = values['expect-timeout'] ? 26 : runtimeProtocolVersion()
let serial = 0

function request(cmd, args = {}, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const client = connect(socket)
    const id = String(++serial)
    const timer = setTimeout(() => client.destroy(Object.assign(new Error(cmd + ' timed out'), { code: 'timeout' })), timeoutMs)
    client.once('close', () => { clearTimeout(timer); reject(new Error('Incomplete helper response')) })
    client.once('error', reject)
    client.once('connect', () => client.write(JSON.stringify({ ...args, id, cmd, protocolVersion }) + '\n'))
    client.setEncoding('utf8')
    let text = ''
    client.on('data', chunk => {
      text += chunk
      const end = text.indexOf('\n')
      if (end < 0) return
      client.destroy()
      try {
        const reply = JSON.parse(text.slice(0, end))
        assert.equal(reply.id, id)
        if (reply.ok) resolve(reply.result)
        else reject(Object.assign(new Error(cmd + ' failed'), { code: reply.error?.code }))
      } catch { reject(new Error('Invalid helper response')) }
    })
  })
}

async function vendor() {
  const out = dir + '/observe.mjs'
  await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export {executeFind, executeObserve} from './src/vendor/bridge.ts'
      export {currentPlatformBackend as backend} from './src/vendor/platform/index.ts'
      export {macosHelper} from './src/vendor/platform/macos/helper.ts'
    ` },
    outfile: out, bundle: true, platform: 'node', format: 'esm',
    banner: { js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);" },
    define: { 'process.env.TANGU_HOME': JSON.stringify(dir), 'process.env.PI_CU_SOCKET_PATH': JSON.stringify(socket) },
  })
  return import(pathToFileURL(out).href)
}

async function measure({ executeFind, executeObserve, backend, macosHelper }, mode, slow, dense = false) {
  const stage = slow ? values.preflight ? 'preflight' : 'outline' : dense ? 'dense' : 'fast'
  const fixture = spawn(bin, [String(slow ? groups : 0), String(delayMs), stage], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]()
  async function status() {
    const stop = new AbortController()
    try {
      const { value } = await Promise.race([lines.next(), delay(5000, {}, {signal: stop.signal})])
      assert.ok(value, 'Fixture exited or did not respond')
      const state = JSON.parse(value)
      assert.equal(state.pid, fixture.pid)
      assert.ok(state.windowId > 0 && state.layer === -1 && state.visible && !state.active)
      return state
    } finally { stop.abort() }
  }
  try {
    const initial = await status()
    const { pid, windowId, framePoints, scaleFactor } = initial
    const target = { pid, windowId, framePoints, scaleFactor, kind: 'window', appName: 'SlowWindow',
      title: 'Observation fixture', isOnscreen: true, isMinimized: false, isFocused: false, isMain: false, zOrder: 0 }
    // Discovery is local. An AX window ID without a cgwindow: ref exercises the real tree traversal.
    backend.ensureReady = async (_, ready) => ready
    backend.listApps = async () => [target]
    backend.listRoots = async query => { assert.equal(query.pid, pid); return [target] }
    const ctx = { cwd: dir, foregroundAllowed: false }
    const roots = await executeFind('', { pid }, undefined, undefined, ctx)
    const root = roots.details.windows[0].windowRef
    const report = { stage, mode, pid, windowId, protocolVersion, groups: slow ? groups : 0, delayMs: slow ? delayMs : 0 }
    macosHelper.command = async (cmd, args, options) => {
      assert.equal(cmd, 'look')
      assert.equal(args.windowId, windowId)
      assert.ok(!args.windowRef && fixture.exitCode === null && fixture.signalCode === null)
      assert.notEqual(args.flushWeb, false)
      if (protocolVersion >= 27) {
        assert.equal(args.expectedPid, pid)
        assert.equal(!!args.screenshotOnly, mode === 'pixels')
      }
      report.timeoutMs = options.timeoutMs
      report.outlineMs = args.outlineMs
      const look = await request(cmd, { ...args, expectedPid: pid, preserveLiveTarget: true }, options.timeoutMs)
      assert.equal(look.window.windowId, windowId)
      const nodes = [look.outline]
      for (const node of nodes) nodes.push(...(node.children ?? []))
      if (protocolVersion >= 27 && mode === 'pixels') {
        assert.equal(look.window.metadata?.pairing?.confidence, 'exact')
        assert.ok(look.image?.grid)
      }
      report.observation = look.observation
      report.unknown = nodes.filter(n => !n.role || n.role === 'AXUnknown').length
      report.nodes = nodes.length
      report.truncated = nodes.some(n => n.truncated)
      report.marker = nodes.some(n => n.role === 'AXButton' && [n.title, n.description].includes('Probe ready') && n.rect.w > 0 && n.rect.h > 0)
      report.image = !!look.image?.jpegBase64
      report.timings = look.timings
      report.webVisits = look.webFlush?.visits
      return look
    }
    const start = performance.now()
    let failure
    try {
      const result = await executeObserve('', { root, mode }, undefined, undefined, ctx)
      report.elapsedMs = Math.round(performance.now() - start)
      report.attached = result.content.some(block => block.type === 'image' && block.data)
      assert.equal(result.details.target.windowId, windowId)
      assert.equal(result.details.target.pid, pid)
    } catch (error) {
      report.elapsedMs = Math.round(performance.now() - start)
      report.failure = error.code ?? error.name
      failure = error
    }
    fixture.stdin.write('status\n')
    const after = await status()
    report.slowReads = after.reads - initial.reads
    console.log(JSON.stringify(report))
    assert.equal(after.windowId, windowId)
    if (failure) {
      if (slow && values['expect-timeout'] && report.failure === 'timeout' && report.timeoutMs === 33000 &&
          report.elapsedMs >= 32999 && report.slowReads > 0) return
      throw failure
    }
    if (slow && values['expect-timeout']) assert.fail('Expected the old 33 s observation timeout')
    assert.ok(report.elapsedMs <= 5000, 'Observation exceeded 5 seconds')
    assert.equal(report.image, mode !== 'semantic')
    assert.equal(report.attached, mode !== 'semantic')
    assert.equal(report.truncated, slow)
    if (protocolVersion >= 27) {
      assert.equal(report.observation.provider, 'deepseek-harness')
      assert.equal(report.observation.outline, mode === 'pixels' ? 'skipped' : slow ? 'partial' : 'complete')
      if (mode === 'pixels') {
        assert.equal(report.observation.reason, 'pixels')
        assert.equal(report.slowReads, 0)
      } else if (slow) {
        assert.ok(report.slowReads > 0 && report.slowReads < groups, 'Did not exercise the traversal deadline')
        assert.ok(['deadline', 'slow'].includes(report.observation.reason))
        assert.ok(report.marker, 'Keep nodes read before the deadline')
      }
    }
    if (protocolVersion >= 27 && mode === 'semantic' && !values.preflight) {
      const observed = { pid, windowId, expectedPid: pid, preserveLiveTarget: true }
      if (slow) {
        const again = performance.now()
        for (const picture of [false, true, false]) {
          const shot = await request('look', { ...observed, readText: 'never', includeImage: picture }, 3000)
          assert.deepEqual(shot.observation, { provider: 'deepseek-harness', reason: 'slow', outline: 'skipped' })
          assert.equal(!!shot.image?.jpegBase64, picture)
        }
        fixture.stdin.write('status\n')
        assert.equal((await status()).reads, after.reads, 'An immediate retry entered the slow tree')
        const retryMs = Math.round(performance.now() - again)
        console.log(JSON.stringify({ stage: 'four-observations', firstMs: report.elapsedMs, retryMs, totalMs: report.elapsedMs + retryMs }))
        assert.ok(retryMs < 3000)
      } else if (dense) {
        assert.ok(report.nodes >= 400)
      } else {
        await assert.rejects(request('look', { ...observed, readText: 'never', includeImage: false,
          windowRef: 'cgwindow:' + pid + ':' + windowId }), { code: 'root_not_found' })
        // A different live owner and an unavailable PID fail at distinct stages.
        // Use our own runner instead of guessing whether the adjacent PID exists.
        assert.notEqual(pid, process.pid)
        await assert.rejects(request('look', { ...observed, readText: 'never', includeImage: true,
          screenshotOnly: true, expectedPid: process.pid }), { code: 'root_not_found' })
        if (protocolVersion >= 28) {
          await assert.rejects(request('look', { ...observed, readText: 'never', includeImage: true,
            screenshotOnly: true, expectedPid: 0x7fffffff }), { code: 'stale_look' })
        }
        const present = await request('axWaitFor', { ...observed, text: 'Probe ready', timeoutMs: 1000 })
        assert.ok(present.found && present.target?.role === 'AXButton' && present.target.elementRef)
      }
      const absent = await request('axWaitFor', { ...observed, text: 'absent fixture marker', gone: true, timeoutMs: 2200 }, 4000)
      assert.equal(absent.found, !slow)
      if (slow) assert.equal(absent.reason, 'incomplete_observation')
      else assert.equal(absent.gone, true)
    }
    if (!slow) assert.ok(report.marker, 'Fast tree did not return the visible probe button')
  } finally {
    fixture.stdin.end()
    fixture.kill()
  }
}

try {
  const api = await vendor()
  execFileSync('xcrun', ['swiftc', 'scripts/fixtures/SlowWindow.swift', '-o', bin])
  execFileSync('open', ['-n', '-g', app, '--args', 'serve', '--socket', socket])
  for (let i = 0; i < 120 && !existsSync(socket); i++) await delay(50)
  const diag = await request('diagnostics')
  assert.equal(realpathSync(diag.executablePath), executable)
  assert.equal(diag.protocolVersion, protocolVersion)
  assert.ok(diag.accessibility && diag.screenRecording, 'The test helper must already have both permissions')
  await measure(api, 'semantic', false)
  await measure(api, 'semantic', true)
  if (!values['expect-timeout']) {
    await measure(api, 'fused', true)
    await measure(api, 'pixels', true)
    if (!values.preflight) await measure(api, 'semantic', false, true)
  }
  console.log('PASS slow window observations')
} finally {
  if (existsSync(socket)) await request('shutdown').catch(() => {})
  rmSync(dir, { recursive: true, force: true })
}
