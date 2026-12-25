#!/usr/bin/env node
/**
 * 「看过之后窗口被别人动过」的真机仪器:动作 × 改动,逐格记下助手是发出去了还是没发,发出去的落在哪一行。
 *
 * 做法:被测助手看一眼替身窗口 → 第二份助手(另一个进程)用真鼠标真键盘扮演用户改这扇窗 → 停手 0.45 秒 →
 * 被测助手拿原来那次观察去动手。判据只看替身自己写的状态文件:落点是「标签-行号」,落错行一眼可见。
 *
 * 跑法:node scripts/window-touched.check.mjs [--helper=<被测助手 .app>] [--user=<扮演用户的助手 .app>]
 *         [--only=<改动,逗号分隔>] [--actions=<动作,逗号分隔>] [--full] [--json=<路径>] [--record]
 *   --user 要用 0.7.12 或更新的构建。更早的版本在没人碰键鼠时也会拒绝前台操作。
 *   --record 只记不判(给没有这层保护的旧助手记改前的表)。
 * 会动真鼠标、把替身窗口带到前面:先占 devlock,锁屏或有人在用电脑时不跑。鼠标不在上一步留下的位置 = 有人回来了,当场停。
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveMacosHelperAppPath } from '../src/vendor/platform/macos/helper-path.mjs'
import { privateHelper } from './private-helper.mjs'
import { DEFAULT_FIXTURE_DIR, buildFixture, launchFixture, quitFixture, readState } from './vision-fixtures.mjs'

if (process.platform !== 'darwin') { console.log('window-touched check skipped (not macOS)'); process.exit(0) }

const execFileP = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const list = (name) => option(name)?.split(',').filter(Boolean)
const record = process.argv.includes('--record')
const idleSeconds = Number(option('idle') ?? 60)
const dir = fs.mkdtempSync(path.join(os.homedir(), 'Library/Caches/forsion-touched-'))

const locked = async () => /"IOConsoleLocked" = Yes/.test((await execFileP('ioreg', ['-n', 'Root', '-d1'])).stdout)
const idle = async () => Number((await execFileP('ioreg', ['-c', 'IOHIDSystem', '-r', '-d1'], { maxBuffer: 1e8 })).stdout.match(/"HIDIdleTime" = (\d+)/)?.[1] ?? 0) / 1e9

const agent = privateHelper(dir, 'agent', option('helper') ?? resolveMacosHelperAppPath())
const user = privateHelper(dir, 'user', option('user') ?? resolveMacosHelperAppPath())
const frame = [260, 160, 600, 500]
let target, cover, statePath, coverPath

const look = (who, state) => who.ask('look', { windowId: state.windowNumber, readText: 'never', maxDimension: 1600 })
const nodes = (node, out = []) => { out.push(node); for (const child of node.children ?? []) nodes(child, out); return out }
const refOf = (seen, test) => nodes(seen.outline).find(test)?.ref
/** 窗口里的点(左上角原点)→ 那次截图的像素。 */
const at = (seen, x, y) => { const scale = seen.image.width / seen.window.framePoints.w; return { x: x * scale, y: y * scale } }
const send = async (who, state, seen, action, targetPoint, params = {}, policy = 'background', extra = {}) =>
  who.ask('act', { lookId: seen.lookId, pid: state.pid, expectedWindowId: state.windowNumber, action, target: targetPoint, policy,
    params: { ...params, delivery: policy === 'foreground' ? 'hid' : 'pid' }, cursorOverlay: false, runId: 'agent-run', ...extra })
const title = 28
const resetOffset = 400 // 与 vision-fixture/touched.swift 的 reset() 一致
const rowY = (row) => title + 40 + row * 40 + 20
const asUser = async (state, action, x, y, params) => {
  const seen = await look(user, state)
  const reply = await send(user, state, seen, action, at(seen, x, y),
    params?.path ? { path: params.path.map(([px, py]) => at(seen, px, py)) } : params, 'foreground', { runId: 'user' })
  if (reply.performed?.inputDispatch === 'none') throw new Error(`the stand-in user could not ${action}: ${reply.error?.message}`)
}
const click = { button: 'left', clickCount: 1 }

// 改动。touched = 该拦住依赖旧画面的动作;moves = 不拦,但内容确实挪了,落点跟着变是预期的。
const changes = {
  none: { run: async () => {} },
  scroll: { touched: true, scrolls: true, run: () => asUser(target, 'scroll', 150, rowY(3), { scrollX: 0, scrollY: 120 }) },
  tab: { touched: true, run: () => asUser(target, 'click', 150, title + 20, click) },
  move: { touched: true, run: () => asUser(target, 'drag', 300, 12, { path: [[300, 12], [320, 32], [350, 60], [360, 72]] }) },
  // 窗口管理工具挪窗:没有任何键鼠事件
  resize: { geometry: true, run: () => user.ask('setWindowFrame', { pid: target.pid, windowId: target.windowNumber, x: frame[0] + 40, y: frame[1] + 60, width: 560, height: 460 }) },
  content: { touched: true, controlChanged: true, run: () => asUser(target, 'click', 490, title + 126, click) },
  typed: { touched: true, run: async () => { await asUser(target, 'click', 490, title + 294, click); await asUser(target, 'keypress', 490, title + 294, { keys: ['x'] }) } },
  // 只按键,没有点击
  keys: { touched: true, run: () => asUser(target, 'keypress', 150, rowY(1), { keys: ['x'] }) },
  // 切去别的窗口再切回来,没碰这扇窗
  away: { run: async () => { await asUser(cover, 'click', 100, 100, click); await user.ask('focusWindow', { pid: target.pid, windowId: target.windowNumber }) } },
  other: { run: async () => {
    const count = () => readState(coverPath).events.length
    const before = count()
    await asUser(cover, 'click', 100, 100, click)
    await sleep(200)
    if (count() === before) throw new Error('the input did not reach the other window')
  } },
  // 内容自己变了,没有人动
  self: { moves: true, run: async () => process.kill(target.pid, 'SIGUSR1') },
  // 另一个 agent 经同一份助手在后台动了这扇窗
  agent: { touched: true, scrolls: true, run: async () => { const seen = await look(agent, target); await send(agent, target, seen, 'scroll', at(seen, 150, rowY(3)), { scrollX: 0, scrollY: 120 }, 'background', { runId: 'another-run' }) } },
  // 同一个 agent 自己动过:不算外部操作
  'own-fg': { moves: true, scrolls: true, run: (seen) => send(agent, target, seen, 'scroll', at(seen, 150, rowY(3)), { scrollX: 0, scrollY: 120 }, 'foreground') },
  own: { moves: true, scrolls: true, run: async (seen) => { await send(agent, target, seen, 'scroll', at(seen, 150, rowY(3)), { scrollX: 0, scrollY: 120 }) } },
}

// 动作。want = 画面没变时应该落在哪;stale = 依赖旧画面。
const point = (seen) => at(seen, 150, rowY(4))
const path2 = (seen) => ({ path: [at(seen, 150, rowY(4)), at(seen, 150, rowY(5)), at(seen, 150, rowY(6))] })
const button = (name) => (node) => /button/i.test(node.role) && node.title === name
const actions = {
  'click-bg': { pointer: true, want: 'click Alpha-14', run: (s) => send(agent, target, s, 'click', point(s), click) },
  'double-bg': { pointer: true, want: 'double Alpha-14', run: (s) => send(agent, target, s, 'click', point(s), { button: 'left', clickCount: 2 }) },
  'drag-bg': { pointer: true, want: 'drag Alpha-14>Alpha-16', run: (s) => send(agent, target, s, 'drag', point(s), path2(s)) },
  'scroll-bg': { pointer: true, want: /^scroll Alpha:/, run: (s) => send(agent, target, s, 'scroll', point(s), { scrollX: 0, scrollY: 40 }) },
  'key-bg': { want: 'key 125@Alpha:1', run: (s) => send(agent, target, s, 'keypress', point(s), { keys: ['down'] }) },
  'type-bg': { want: /^key \d+@Alpha:1$/, run: (s) => send(agent, target, s, 'typeText', point(s), { text: 'x' }, 'background', { verifyTextScreenshot: true }) },
  'click-fg': { pointer: true, want: 'click Alpha-14', run: (s) => send(agent, target, s, 'click', point(s), click, 'foreground') },
  'drag-fg': { pointer: true, want: 'drag Alpha-14>Alpha-16', run: (s) => send(agent, target, s, 'drag', point(s), path2(s), 'foreground') },
  'key-fg': { want: 'key 125@Alpha:1', run: (s) => send(agent, target, s, 'keypress', point(s), { keys: ['down'] }, 'foreground') },
  'press-ref': { control: true, want: 'button Approve', run: (s) => send(agent, target, s, 'press', { ref: refOf(s, button('Approve')) ?? refOf(s, button('Reject')) }, click) },
  // 两个同名按钮:看画面分得清,单看控件分不清
  'press-twin': { control: true, twin: true, want: 'button Open-2', run: (s) => send(agent, target, s, 'press', { ref: nodes(s.outline).filter(button('Open')).at(-1).ref }, click) },
  'set-ref': { control: true, field: true, want: 'text hello', run: (s) => send(agent, target, s, 'setText', { ref: refOf(s, (n) => /textfield/i.test(n.role)) }, { text: 'hello' }) },
}

/** 有这层保护以后每一格应该怎样:true = 不发。 */
function mustRefuse(changeName, actionName) {
  const change = changes[changeName], action = actions[actionName]
  if (change.geometry) return action.pointer === true
  if (!change.touched) return false
  if (!action.control) return true
  if (action.twin) return true
  if (actionName === 'press-ref') return change.controlChanged === true
  return actionName === 'set-ref' && changeName === 'typed'
}

/** 缺省只跑能说明问题的格子,约两分钟;--full 跑满整张表。 */
const everywhere = ['click-bg', 'key-bg', 'click-fg', 'press-ref']
const extra = { none: Object.keys(actions), scroll: Object.keys(actions), tab: ['drag-bg'], content: ['press-twin', 'set-ref'], typed: ['set-ref'] }
const cells = (changeName) => list('actions') ?? (process.argv.includes('--full') ? Object.keys(actions) : [...new Set([...everywhere, ...extra[changeName] ?? []])])

const rows = []
const mouse = async () => { const { x, y } = await user.ask('getMousePosition'); return `${Math.round(x)},${Math.round(y)}` }
try {
  if (await locked()) throw new Error('the screen is locked')
  for (let waited = 0; await idle() < idleSeconds; waited += 5) {
    if (waited > 1200) throw new Error('someone kept using this Mac')
    await sleep(5000)
  }
  const app = await buildFixture('touched')
  const coverApp = await buildFixture('cover')
  await agent.start()
  await user.start()
  statePath = path.join(DEFAULT_FIXTURE_DIR, `touched-${process.pid}.json`)
  coverPath = path.join(DEFAULT_FIXTURE_DIR, `touched-cover-${process.pid}.json`)
  cover = await launchFixture(coverApp, coverPath, { frame: [940, 160, 400, 300] })
  target = await launchFixture(app, statePath, { frame })
  let resting = await mouse()
  for (const changeName of list('only') ?? Object.keys(changes)) {
    for (const actionName of cells(changeName)) {
      if (await mouse() !== resting) throw new Error('the pointer moved between steps: someone is back at this Mac')
      process.kill(target.pid, 'SIGUSR2')
      await sleep(400) // 上一格的前台输入过 0.35 秒才不算「有人在操作」
      const row = { change: changeName, action: actionName }
      try {
        const seen = await look(agent, target)
        await changes[changeName].run(seen)
        await sleep(450)
        // 开着平滑滚动工具时,一扇窗收到的第一次滚轮会被吞掉,再滚一次
        if (changes[changeName].scrolls && readState(statePath).offset === resetOffset) { await changes[changeName].run(seen); await sleep(450) }
        const { offset, events: { length: before } } = readState(statePath)
        if (changes[changeName].scrolls && offset === resetOffset) throw new Error('the change did not scroll the list')
        try {
          const reply = await actions[actionName].run(seen)
          row.sent = reply.performed?.inputDispatch !== 'none'
          row.code = reply.error?.code
          row.message = reply.error?.message
        } catch (error) { row.sent = false; row.code = error.code ?? 'error'; row.message = error.message }
        await sleep(actionName === 'scroll-bg' ? 900 : 300) // 后台滚动落得慢
        // 一扇窗收到的第一次滚轮可能被平滑滚动工具吞掉
        if (actionName === 'scroll-bg' && row.sent && readState(statePath).events.length === before) { await actions[actionName].run(seen); await sleep(900) }
        const events = readState(statePath).events.slice(before).map((event) => `${event.kind} ${event.detail}`)
        const want = actions[actionName].want
        // 拖拽先记按下、双击先记第一下;取词类软件会在拖选后补一个复制键。有一条对上就算对,否则记同类里的最后一条
        const right = events.find((event) => want instanceof RegExp ? want.test(event) : want === event)
        const kind = (want instanceof RegExp ? want.source.replace('^', '') : want).split(' ')[0]
        row.landed = right ?? events.findLast((event) => event.startsWith(kind)) ?? events.at(-1)
        row.right = right !== undefined
        row.result = !row.sent ? (events.length ? 'refused-after-input' : 'refused') : row.landed === undefined ? 'sent, nothing landed' : row.right ? 'sent, right place' : 'sent, WRONG place'
        if (row.result === 'refused') {
          // 重新看一眼之后,同一个动作不该再被同一次改动拦住
          const again = await look(agent, target)
          try { const reply = await actions[actionName].run(again); row.afterLook = reply.performed?.inputDispatch === 'none' ? reply.error?.code : 'sent' }
          catch (error) { row.afterLook = error.code ?? error.message }
        }
      } catch (error) { row.result = 'not measured'; row.message = error.message }
      resting = await mouse()
      row.expected = mustRefuse(changeName, actionName) ? 'refused' : 'sent'
      rows.push(row)
      console.log(`${changeName.padEnd(8)} ${actionName.padEnd(11)} ${row.result.padEnd(22)} ${row.landed ?? ''} ${row.code ?? ''}${row.afterLook ? ` → after look: ${row.afterLook}` : ''}${row.result === 'not measured' ? row.message : ''}`)
    }
  }
} finally {
  if (option('json')) fs.writeFileSync(option('json'), JSON.stringify(rows, null, 1))
  await quitFixture(target).catch(() => {})
  await quitFixture(cover).catch(() => {})
  await agent.stop()
  await user.stop()
  fs.rmSync(dir, { recursive: true, force: true })
}
if (!record) {
  const wrong = rows.filter((row) => row.result === 'not measured' || row.result === 'refused-after-input' || row.result === 'sent, nothing landed'
    || (row.result === 'sent, WRONG place' && !changes[row.change].moves)
    || (row.expected === 'refused') !== (row.result === 'refused') || (row.result === 'refused' && row.afterLook !== 'sent'))
  for (const row of wrong) console.log('FAIL', JSON.stringify(row))
  console.log(wrong.length ? `${wrong.length} of ${rows.length} cells failed` : `PASS ${rows.length} cells`)
  process.exit(wrong.length ? 1 : 0)
}
