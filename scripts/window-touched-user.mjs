#!/usr/bin/env node
/**
 * 真模型台架旁边的「用户」:等被测助手看过替身窗口,就用另一份助手把窗口里的列表滚一段然后停手;
 * 替身翻了页(模型点中了)再滚一次。每次滚动的时刻写进 --log。配 Genesis live 台架的 cuvision 用。
 *
 * 跑法:node scripts/window-touched-user.mjs --agent-socket=<被测助手的 socket> --state=<替身状态文件> --log=<输出> [--user=<助手 .app，0.7.12 以后的构建>]
 * 会动真鼠标。替身退出就结束,最多等 6 分钟。
 */
import fs from 'node:fs'
import { connect } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { resolveMacosHelperAppPath } from '../src/vendor/platform/macos/helper-path.mjs'
import { runtimeProtocolVersion } from './helper-protocol.mjs'
import { privateHelper } from './private-helper.mjs'

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const dir = fs.mkdtempSync(path.join(os.homedir(), 'Library/Caches/forsion-touched-user-'))
const user = privateHelper(dir, 'user', option('user') ?? resolveMacosHelperAppPath())
const state = () => { try { return JSON.parse(fs.readFileSync(option('state'), 'utf8')) } catch { return undefined } }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
/** 被测助手眼下盯着的窗口。socket 还没起来时是 undefined。 */
const watched = () => new Promise((resolve) => {
  const s = connect(option('agent-socket'))
  let text = ''
  const done = (value) => { s.destroy(); resolve(value) }
  s.setTimeout(3000, () => done(undefined))
  s.on('error', () => done(undefined))
  s.on('data', (chunk) => { text += chunk; if (text.includes('\n')) done(JSON.parse(text.split('\n')[0]).result) })
  s.write(`${JSON.stringify({ id: 'user', cmd: 'liveView', maxDimension: 64, protocolVersion: runtimeProtocolVersion() })}\n`)
})

const touches = []
async function touch(why) {
  const { pid, offset: from } = state()
  const windowId = (await user.ask('listWindows', { pid })).find((window) => window.windowId > 0).windowId
  let error
  // 被测助手刚操作过前台时，这一步会被拒绝，所以要重试。滚轮方向随系统设置变，列表没动就换方向
  for (const scrollY of [90, -90, 90, -90, 90, -90]) {
    try {
      const seen = await user.ask('look', { windowId, readText: 'never' })
      const reply = await user.ask('act', { lookId: seen.lookId, pid, expectedWindowId: windowId, action: 'scroll', policy: 'foreground', cursorOverlay: false, runId: 'user',
        target: { x: seen.image.width * 0.6, y: seen.image.height * 0.5 }, params: { scrollX: 0, scrollY, delivery: 'hid' } })
      error = reply.error?.message
    } catch (failure) { error = failure.message }
    await sleep(600)
    if (state()?.offset !== from) break
  }
  touches.push({ at: new Date().toISOString(), why, from, offset: state()?.offset, moved: state()?.offset !== from, error })
  fs.writeFileSync(option('log'), JSON.stringify(touches, null, 1))
  console.log(JSON.stringify(touches.at(-1)))
}

try {
  await user.start()
  const deadline = Date.now() + 360_000
  while (Date.now() < deadline && touches.length < 2) {
    await sleep(300)
    const now = state()
    if (!now) continue
    if (!alive(now.pid)) break
    if (touches.length === 0) {
      const view = await watched()
      if (view?.pid === now.pid) await touch('after the first observation')
    } else if (now.page > 0) { await sleep(700); await touch('after the page changed') }
  }
} finally {
  await user.stop()
  fs.rmSync(dir, { recursive: true, force: true })
}
if (touches.length === 0 || touches.some((touch) => !touch.moved)) process.exitCode = 1
