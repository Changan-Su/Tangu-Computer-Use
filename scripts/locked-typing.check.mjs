#!/usr/bin/env node
/**
 * 锁屏时的后台打字(真 helper)。锁屏后 macOS 不再对外报告任何应用的焦点窗口,后台点击仍然能到,打字到不了。
 * helper 必须报 screen_locked 并让用户解锁;报「窗口没有键盘焦点」会让 agent 一直重试。
 *
 * 做法:替身 Chatter 放在所有窗口后面,后台点一个联系人,再后台打字。
 *   锁着屏:点击送达,打字和回车都报 screen_locked,替身没收到任何字。
 *   没锁屏:同样的步骤,字要打进去。
 * 两种状态各跑一次才算验完。负对照:锁着屏换上 0.7.12 的 helper,这里红(keyboard_window_changed)。
 *
 * 跑法:node scripts/locked-typing.check.mjs [--expect locked|unlocked]
 * PI_COMPUTER_USE_HELPER_APP_PATH 可指定 helper;要辅助功能 + 录屏授权。不抢前台,不动真鼠标。
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { connect } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { macScreenLocked } from '../src/macosApp.ts'
import { resolveMacosHelperAppPath } from '../src/vendor/platform/macos/helper-path.mjs'
import { runtimeProtocolVersion } from './helper-protocol.mjs'
import { buildFixture, launchFixture, quitFixture, readState } from './vision-fixtures.mjs'

if (process.platform !== 'darwin') {
  console.log('locked typing check skipped (not macOS)')
  process.exit(0)
}
const exec = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const socket = path.join(os.homedir(), 'Library', 'Caches', `forsion-locked-typing-${process.pid}.sock`)
const ask = (cmd, args = {}) => new Promise((resolve, reject) => {
  const s = connect(socket)
  let text = ''
  const timer = setTimeout(() => { s.destroy(); reject(new Error(`helper timeout: ${cmd}`)) }, 20_000)
  s.on('error', (e) => { clearTimeout(timer); reject(e) })
  s.on('data', (d) => {
    text += d
    if (!text.includes('\n')) return
    clearTimeout(timer)
    s.end()
    resolve(JSON.parse(text.split('\n')[0]))
  })
  s.write(`${JSON.stringify({ id: `lt-${Date.now()}`, cmd, ...args, protocolVersion: runtimeProtocolVersion() })}\n`)
})
const expected = process.argv[process.argv.indexOf('--expect') + 1]
const locked = await macScreenLocked()
if (process.argv.includes('--expect')) assert.equal(locked ? 'locked' : 'unlocked', expected, 'the screen is not in the requested state')

const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cu-locked-typing-')), 'chatter.json')
let chat
try {
  await exec('open', ['-n', '-g', resolveMacosHelperAppPath(), '--args', 'serve', '--socket', socket])
  let diag
  for (let i = 0; i < 75 && !diag; i++) diag = (await ask('diagnostics').catch(() => undefined))?.result ?? (await sleep(200), undefined)
  assert.ok(diag?.accessibility && diag?.screenRecording, 'isolated helper needs Accessibility and Screen Recording')
  chat = await launchFixture(await buildFixture('chatter'), statePath, { frame: { x: 200, y: 120, w: 900, h: 640 }, behind: true })
  await sleep(500)

  const act = async (action, target, params) => {
    const look = (await ask('look', { windowId: chat.windowNumber, maxDimension: 900, includeImage: true })).result
    assert.ok(look?.lookId, 'look failed')
    return ask('act', { lookId: look.lookId, pid: chat.pid, windowId: chat.windowNumber, policy: 'background', action, target, params, cursorOverlay: false })
  }
  const row = readState(statePath).layout.find((item) => item.kind === 'contact')?.rect
  assert.ok(row, 'fixture shows no contact')
  const at = { x: row.x + row.w / 2, y: row.y + row.h / 2 }
  const click = await act('click', at, { clickCount: 1 })
  assert.equal(click.ok, true, JSON.stringify(click.error))
  await sleep(300)
  assert.ok(readState(statePath).contact, 'the background click must reach the fixture')

  const typed = await act('typeText', at, { text: '到了' })
  if (locked) {
    const enter = await act('keypress', at, { keys: ['Return'] })
    for (const [name, reply] of [['typeText', typed], ['keypress', enter]]) {
      assert.equal(reply.error?.code, 'screen_locked', `${name}: ${JSON.stringify(reply.error ?? reply.result)}`)
      assert.match(reply.error.message, /unlock the Mac/)
    }
  } else assert.equal(typed.ok, true, JSON.stringify(typed.error))
  await sleep(300)
  const state = readState(statePath)
  assert.equal(state.input, locked ? '' : '到了')
  if (locked) assert.deepEqual([state.keys, state.sent.length], [0, 0], 'no key may reach the fixture')
  console.log(locked ? 'PASS locked: click delivered, typing and Return refused with screen_locked, nothing typed' : 'PASS unlocked: background text delivered')
} finally {
  if (chat) await quitFixture(chat).catch(() => {})
  await ask('shutdown').catch(() => {})
  const { stdout } = await exec('pgrep', ['-f', socket]).catch(() => ({ stdout: '' }))
  for (const pid of stdout.split(/\s+/).filter(Boolean)) { try { process.kill(Number(pid)) } catch { /* 已退出 */ } }
  fs.rmSync(socket, { force: true })
  fs.rmSync(path.dirname(statePath), { recursive: true, force: true })
}
