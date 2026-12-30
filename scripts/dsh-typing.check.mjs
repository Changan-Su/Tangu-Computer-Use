// Requires a GUI lock and an authorized test helper. Only the private fixture receives background input.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import jpeg from 'jpeg-js'
import { buildFixture, launchFixture, quitFixture, readState, waitForState } from './vision-fixtures.mjs'
import { runtimeProtocolVersion } from './helper-protocol.mjs'

assert.equal(process.platform, 'darwin')
const app = realpathSync(process.env.PI_COMPUTER_USE_HELPER_APP_PATH)
execFileSync('codesign', ['--verify', '--strict', app])
const dir = mkdtempSync('/tmp/cu-typing-')
const socket = dir + '/test.sock', statePath = dir + '/chatter.json'
let fixture, ask
try {
  const outfile = dir + '/helper.mjs'
  await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { macosHelper, HELPER_SOCKET_PATH } from './src/vendor/platform/macos/helper.ts'
      export { macScreenLocked } from './src/macosApp.ts'
    ` },
    outfile, platform: 'node', bundle: true, target: 'node20', format: 'esm',
    define: { 'process.env.PI_CU_SOCKET_PATH': JSON.stringify(socket) },
  })
  const { macosHelper, HELPER_SOCKET_PATH, macScreenLocked } = await import(pathToFileURL(outfile).href)
  assert.equal(HELPER_SOCKET_PATH, socket)
  ask = macosHelper.command.bind(macosHelper)
  assert.equal(await macScreenLocked(), false)
  const chat = await buildFixture('chatter')
  execFileSync('open', ['-n', '-g', app, '--args', 'serve', '--socket', socket])
  const diag = await ask('diagnostics')
  assert.equal(realpathSync(diag.executablePath), realpathSync(app + '/Contents/MacOS/bridge'))
  assert.equal(diag.protocolVersion, runtimeProtocolVersion())
  assert.ok(diag.accessibility && diag.screenRecording)
  fixture = await launchFixture(chat, statePath, { frame: [200, 120, 900, 640], behind: true, args: ['--background'] })
  await delay(500)
  const { pid, windowNumber: windowId } = fixture
  const current = () => {
    const s = readState(statePath)
    assert.ok(s.visible && s.pid === pid && s.windowNumber === windowId)
    assert.deepEqual(s.sent, [])
    return s
  }
  async function look(maxDimension = 1600) {
    current()
    const shot = await ask('look', { pid, expectedPid: pid, windowId, maxDimension,
      voiceSession: true, screenshotOnly: true, readText: 'never', includeImage: true })
    assert.equal(shot.window.windowId, windowId)
    assert.equal(shot.window.metadata?.pairing?.confidence, 'exact')
    assert.equal(shot.observation.provider, 'deepseek-harness')
    assert.ok(shot.image.grid)
    const bytes = Buffer.from(shot.image.jpegBase64, 'base64')
    const { width, height } = jpeg.decode(bytes)
    console.log(JSON.stringify({ maxDimension, width, height, bytes: bytes.length, captureMs: shot.timings.captureMs }))
    assert.deepEqual([shot.image.width, shot.image.height], [width, height])
    assert.ok(Math.max(width, height) <= maxDimension, 'The captured image exceeds the requested size')
    assert.ok(Math.abs(height - width * fixture.window.h / fixture.window.w) < 1)
    return shot
  }
  function action(shot, name, params) {
    const s = current()
    const r = s.layout.find(item => item.kind === 'field' && item.label === '搜索').rect
    const x = Math.round((r.x + r.w / 2) * shot.image.width / s.window.w)
    const y = Math.round((r.y + r.h / 2) * shot.image.height / s.window.h)
    return { action: name, pid, expectedWindowId: windowId, lookId: shot.lookId, policy: 'background',
      cursorOverlay: false, clickAfterArrival: false, livePace: true, runId: 'typing-fixture',
      target: {x, y}, params: { ...params, delivery: 'pid' } }
  }
  // A second limit below the fixture width exercises scaling on standard-density displays too.
  const small = await look(720)
  assert.equal(small.image.width, 720)
  const sample = await ask('windowImage', { windowId, expectedPid: pid, maxDimension: 720 })
  assert.deepEqual([sample.width, sample.height], [small.image.width, small.image.height])
  const click = await ask('act', action(await look(), 'click', {button: 'left', clickCount: 1}))
  assert.equal(click.performed?.delivery, 'pid', click.error?.code)
  assert.equal(click.performed?.inputProvider, 'deepseek-harness')
  await waitForState(statePath, s => s.focus === 'search')
  await delay(200)
  assert.equal(current().search, '')
  const before = await look()
  const type = async (shot, text) => {
    assert.equal(current().focus, 'search')
    const batch = await ask('actBatch', { actions: [{ ...action(shot, 'typeText', {text}), verifyTextScreenshot: true }] })
    const [step] = batch.steps
    console.log(JSON.stringify({ outcome: step.outcome, performed: step.performed, error: step.error?.code }))
    return step
  }
  const result = await type(before, 'Sakura')
  assert.ok(result.performed?.textMethod, result.error?.code)
  assert.equal(result.performed.delivery, 'pid')
  assert.equal(result.performed.inputProvider, 'deepseek-harness')
  await waitForState(statePath, s => s.search === 'Sakura')
  await delay(150)
  assert.equal(current().search, 'Sakura')
  const stale = await type(before, 'Blocked')
  assert.equal(stale.error?.code, 'text_screenshot_changed')
  assert.equal(stale.performed?.inputDispatch, 'none')
  await delay(100)
  assert.equal(current().search, 'Sakura')
  console.log('PASS background typing, stale picture refused, nothing sent')
} finally {
  if (fixture) await quitFixture(fixture).catch(() => {})
  if (ask && existsSync(socket)) await ask('shutdown').catch(() => {})
  rmSync(dir, { recursive: true, force: true })
}
