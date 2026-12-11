#!/usr/bin/env node
/**
 * 探针:要抢前台的那一下(没有辅助功能动作的坐标点击、往网页输入框里打字),能不能先把目标窗口挪到一块
 * 看不见的虚拟屏(私有的 CGVirtualDisplay)上做,做完再全部还原。一个登录会话只有一个键盘焦点、一个指针,
 * 用户的焦点照样要借;虚拟屏只是把窗口藏起来。这里量它要花什么、换来什么。结果和说明见 docs/probes/virtual-display/。
 *
 *   --step 1  建 / 拆虚拟屏:能不能建、落在哪、屏上别的窗口(Dock、菜单栏、用户的窗口)挪没挪
 *   --step 2  挪过去再读:park(挪过去读、读完挪回来比位置)/ coverMain(被盖住、留在主屏,对照)/
 *             coverParked(同样盖住,先挪到虚拟屏再首读)
 *   --step 3  窗口停在虚拟屏上时把持屏进程 SIGKILL:窗口落到哪、多久
 *   --step 4  用现有命令借前台:用户替身在主屏前台、输入框有焦点;Electron 替身挪到虚拟屏,act 前台策略点输入框、打字,
 *             再试着把焦点还给替身(restoreUserFocus → focusWindow → open)。10ms 采样前台 pid 和指针。
 *
 *   node scripts/vdisplay.probe.mjs --step <1-4> [--rounds 5] [--variants park,coverMain,coverParked] [--out <json>] [--idle 60] [--idle-timeout 900]
 *
 * 会切前台、会建一块看不见的屏,要走 devlock:
 *   node <Forsion 仓根>/.claude/hooks/devlock.cjs run --vehicle=probe --what="CU virtual display probe" --eta=25 -- node scripts/vdisplay.probe.mjs --step 2
 * 每组开始前等 60 秒没有键鼠输入;一轮里出现真实输入,这一轮记 inconclusive(留在数据里,不计数)。
 *
 * 需要:macOS、已安装且已授权的 helper(/Applications/tangu-computer-use.app,协议 24;这里自己起一个私有实例、
 * 直接说 socket 协议,不走 bridge 的安装 / 修复路径)、Electron(CU_ELECTRON,缺省用 Forsion-Genesis/desktop 装的那份)、xcrun swiftc。
 * 本脚本、虚拟屏持屏进程、采样器都不需要任何隐私权限;用到权限的动作都由 helper 做。
 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildFixture, quitFixture, readState, waitForState } from './vision-fixtures.mjs'

const execFileP = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
const STEP = arg('--step')
assert.ok(['1', '2', '3', '4'].includes(STEP), 'pass --step 1|2|3|4')
const ROUNDS = Number(arg('--rounds') ?? 5)
const IDLE_S = Number(arg('--idle') ?? 60)
const IDLE_TIMEOUT_S = Number(arg('--idle-timeout') ?? 900)
const VARIANTS = (arg('--variants') ?? 'park,coverMain,coverParked').split(',')
const TEXT = 'vdprobe'
const electron = process.env.CU_ELECTRON ?? path.resolve(repo, '../../Forsion-Genesis/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
const helperApp = '/Applications/tangu-computer-use.app'
const HELPER_PROTOCOL = 24
assert.ok(fs.existsSync(electron), `Electron not found (set CU_ELECTRON)`)
assert.ok(fs.existsSync(helperApp), `helper not installed at ${helperApp}`)
const sock = path.join(os.homedir(), 'Library/Caches', `cu-vdprobe-${process.pid}.sock`)
const binDir = path.join(os.tmpdir(), `cu-vdprobe-bin-${createHash('sha1').update(repo).digest('hex').slice(0, 8)}`)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-vdprobe-'))
const outPath = path.resolve(arg('--out') ?? path.join(repo, 'docs/probes/virtual-display', `results-step${STEP}.json`))
const triple = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx14.0`
const src = (f) => path.join(repo, 'scripts/vdisplay', f)

// ---------------------------------------------------------------- 收尾(try/finally 之外,信号也要走到)
const cleanups = []
let cleaning
let aborted = false
const cleanupAll = () => (cleaning ??= (async () => {
  for (const fn of cleanups.splice(0).reverse()) { try { await fn() } catch {} }
})())
// 收到信号后正在跑的那一轮还会往下走:不许它再起新的替身 / 屏,退出时把还活着的子进程和替身同步杀掉
const abortGuard = () => { if (aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' }) }
const liveProcs = new Set() // spawn 出来的子进程(Electron、持屏进程)
const livePids = new Set() // open 起来的替身(cover、stand-in)
process.on('exit', () => {
  for (const p of liveProcs) { try { p.kill('SIGKILL') } catch {} }
  for (const pid of livePids) { try { process.kill(pid, 'SIGTERM') } catch {} }
})
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { aborted = true; console.error(`got ${sig}, cleaning up`); cleanupAll().finally(() => process.exit(130)) })

// ---------------------------------------------------------------- 编译
async function swiftBuild(name, sources, extra = [], deps = []) {
  const out = path.join(binDir, name)
  const newest = Math.max(...[...sources, ...deps].map((s) => fs.statSync(s).mtimeMs))
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= newest) return out
  fs.mkdirSync(binDir, { recursive: true })
  const tmpOut = `${out}.build-${process.pid}`
  try {
    await execFileP('xcrun', ['swiftc', '-O', '-target', triple, ...extra, ...sources, '-o', tmpOut], { timeout: 300_000 })
    fs.renameSync(tmpOut, out)
  } finally { fs.rmSync(tmpOut, { force: true }) }
  return out
}
async function buildApp(name, source, bundleId) {
  const app = path.join(binDir, `${name}.app`)
  const exe = path.join(app, 'Contents/MacOS', name)
  fs.mkdirSync(path.dirname(exe), { recursive: true })
  fs.writeFileSync(path.join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>${name}</string>
<key>CFBundleExecutable</key><string>${name}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppSleepDisabled</key><true/>
<key>NSQuitAlwaysKeepsWindows</key><false/>
</dict></plist>
`)
  const built = await swiftBuild(`${name}.bin`, [source])
  if (!fs.existsSync(exe) || fs.statSync(exe).mtimeMs < fs.statSync(built).mtimeMs) fs.copyFileSync(built, exe)
  return app
}
const ownerBin = await swiftBuild('vdisplay-owner', [src('vdisplay-owner.swift')], ['-import-objc-header', src('CGVirtualDisplayPrivate.h')], [src('CGVirtualDisplayPrivate.h')])
const samplerBin = await swiftBuild('vdisplay-sampler', [src('vdisplay-sampler.swift')])
const standinApp = await buildApp('VDStandInFixture', src('standin.swift'), 'com.forsion.cu-fixture.vdprobe-standin')
const coverApp = await buildFixture('cover')

// ---------------------------------------------------------------- 结果(每轮写盘;写之前去掉本机路径)
const ownPids = new Map() // pid → 标签,diff / 匿名化用
const ownerLabels = new Map()
const SYSTEM_OWNERS = new Set(['Window Server', 'Dock', 'WindowManager', 'Control Centre', 'Control Center', 'SystemUIServer', 'Notification Centre', 'Notification Center', 'Wallpaper', 'loginwindow', 'Spotlight', 'Finder', 'TextInputMenuAgent', 'TextInputSwitcher', 'CursorUIViewService', 'Universal Control', 'AirPlayUIAgent', 'screencaptureui', 'Siri'])
function ownerLabel(w) {
  if (ownPids.has(w.pid)) return ownPids.get(w.pid)
  if (SYSTEM_OWNERS.has(w.owner)) return w.owner
  if (!ownerLabels.has(w.pid)) ownerLabels.set(w.pid, `app${ownerLabels.size + 1}`)
  return ownerLabels.get(w.pid)
}
const result = { probe: 'virtual-display', step: Number(STEP), startedAt: new Date().toISOString(), env: {}, gates: [], displays: [], rows: [] }
function flush() {
  let text = `${JSON.stringify(result, null, 2)}\n`
  text = text.split(os.homedir()).join('~').split(os.userInfo().username).join('<user>')
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, text)
}

// ---------------------------------------------------------------- 采样器(10ms:前台 pid、指针、键鼠空闲、在线屏数、盯着的窗口)
const sampler = (() => {
  const proc = spawn(samplerBin, ['stream', '--interval-ms', '10'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const samples = []; const events = []; const waiters = []
  let last
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let o; try { o = JSON.parse(line) } catch { return }
    if (o.ev) { events.push(o); for (const w of waiters.splice(0)) if (!w(o)) waiters.push(w); return }
    samples.push(o); last = o
    if (samples.length > 40_000) samples.splice(0, 10_000)
  })
  const send = (cmd) => proc.stdin.write(`${cmd}\n`)
  return {
    get last() { return last },
    events,
    between: (t0, t1) => samples.filter((s) => s.t >= t0 && s.t <= t1),
    watch: (id) => send(`watch ${id}`),
    unwatch: () => send('unwatch'),
    warp: (x, y) => send(`warp ${x} ${y}`),
    snap: (tag) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`sampler snap timeout ${tag}`)), 5000)
      waiters.push((o) => { if (o.ev === 'snap' && o.tag === tag) { clearTimeout(timer); resolve(o); return true } return false })
      send(`snap ${tag}`)
    }),
    stop: async () => { try { proc.stdin.end() } catch {} ; await sleep(300); try { proc.kill() } catch {} },
  }
})()
cleanups.push(() => sampler.stop())
for (let i = 0; i < 100 && !sampler.last; i++) await sleep(50)
assert.ok(sampler.last, 'sampler produced no samples')

const waitFor = async (pred, timeoutMs, stepMs = 20) => {
  const s = Date.now()
  while (Date.now() - s < timeoutMs) { if (await pred()) return Date.now() - s; await sleep(stepMs) }
  return (await pred()) ? Date.now() - s : null
}

/** 一轮里的真实输入:每个样本的「上一次输入时刻」= t - ih;落在本轮里、又不在 helper 自己投递输入的那几段里的,算用户动过。 */
function inputsDuring(t0, t1, exclude = []) {
  const outside = new Set(); const inside = new Set()
  for (const s of sampler.between(t0, t1)) {
    const at = Math.round(s.t - s.ih * 1000)
    if (at < t0 || at > t1) continue
    const bucket = Math.round((at - t0) / 20) * 20
    if (exclude.some(([a, b]) => at >= a - 50 && at <= b + 150)) inside.add(bucket); else outside.add(bucket)
  }
  const locked = sampler.between(t0, t1).some((s) => s.lk)
  return { outside: [...outside].sort((a, b) => a - b), inside: [...inside].sort((a, b) => a - b), locked }
}

async function idleGate(label) {
  const t0 = Date.now(); let logged = 0
  while (true) {
    const s = sampler.last
    if (s && s.ih >= IDLE_S && !s.lk) {
      const gate = { label, waitedMs: Date.now() - t0, idleS: s.ih }
      result.gates.push(gate); flush()
      console.log(`[gate ${label}] idle ${s.ih}s after waiting ${Math.round(gate.waitedMs / 1000)}s`)
      return gate
    }
    if (Date.now() - t0 > IDLE_TIMEOUT_S * 1000) {
      result.gates.push({ label, timedOut: true, waitedMs: Date.now() - t0, lockedAtTimeout: !!sampler.last?.lk }); flush()
      throw Object.assign(new Error(`no ${IDLE_S}s idle window within ${IDLE_TIMEOUT_S}s (${label})`), { code: 'idle_timeout' })
    }
    if (Date.now() - logged > 30_000) { console.log(`[gate ${label}] waiting for ${IDLE_S}s without input on an unlocked screen (idle now ${s?.ih}s, locked ${s?.lk})`); logged = Date.now() }
    await sleep(250)
  }
}

// ---------------------------------------------------------------- 窗口 diff
const rect = (b) => b && ({ x: b[0], y: b[1], w: b[2], h: b[3] })
const sameRect = (a, b) => a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
const inside = (b, d) => b && b.x >= d.x && b.y >= d.y && b.x + b.w <= d.x + d.w && b.y + b.h <= d.y + d.h
const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })
const contains = (d, p) => p.x >= d.x && p.x < d.x + d.w && p.y >= d.y && p.y < d.y + d.h
function displayOf(p, displays) { return displays.find((d) => contains(d.bounds, p))?.id ?? null }
function diffWindows(a, b, { skipOwn = true } = {}) {
  const key = (w) => `${w.pid}:${w.n}`
  const A = new Map(a.windows.map((w) => [key(w), w])); const B = new Map(b.windows.map((w) => [key(w), w]))
  const brief = (w) => ({ owner: ownerLabel(w), n: w.n, layer: w.layer, b: w.b })
  const skip = (w) => skipOwn && ownPids.has(w.pid)
  const moved = []; const appeared = []; const disappeared = []
  for (const [k, w] of B) {
    const was = A.get(k)
    if (skip(w)) continue
    if (!was) appeared.push(brief(w))
    else if (was.b.join() !== w.b.join()) moved.push({ owner: ownerLabel(w), n: w.n, layer: w.layer, from: was.b, to: w.b })
  }
  for (const [k, w] of A) if (!B.has(k) && !skip(w)) disappeared.push(brief(w))
  return { moved, appeared, disappeared, frontmost: a.f === b.f ? 'same' : 'changed', pointerSame: a.x === b.x && a.y === b.y }
}
const briefDisplays = (ds) => ds.map((d) => ({ id: d.id, main: d.main, builtin: d.builtin, bounds: d.bounds, scale: d.scale }))
const allWindows = (snap) => snap.windows.map((w) => ({ owner: ownerLabel(w), n: w.n, layer: w.layer, b: w.b }))

// ---------------------------------------------------------------- 虚拟屏持屏进程
async function startDisplay({ ttl, tag }) {
  abortGuard()
  const before = await sampler.snap(`${tag}-before-create`)
  const proc = spawn(ownerBin, ['--ttl', String(ttl), '--place', 'corner', '--serial', '1'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []; let exited = null
  liveProcs.add(proc)
  proc.on('exit', (code, signal) => { exited = { code, signal, at: Date.now() }; liveProcs.delete(proc) })
  readline.createInterface({ input: proc.stdout }).on('line', (l) => { try { lines.push(JSON.parse(l)) } catch {} })
  let stderr = ''; proc.stderr.on('data', (d) => (stderr += d))
  const kill = () => { try { proc.stdin.end() } catch {} ; setTimeout(() => { try { proc.kill('SIGKILL') } catch {} }, 5000).unref() }
  cleanups.push(async () => { if (!exited) { kill(); await waitFor(() => exited, 6000, 50) } })
  const spawnedAt = Date.now()
  await waitFor(() => exited || lines.some((l) => l.event === 'ready' || l.event === 'error'), 10_000, 25)
  const ready = lines.find((l) => l.event === 'ready')
  const life = { tag, spawnedAt, events: lines, beforeDisplays: briefDisplays(before.displays) }
  result.displays.push(life)
  if (!ready) {
    life.failed = { exited, stderr: stderr.slice(0, 400) }
    flush(); kill()
    throw Object.assign(new Error(`virtual display not ready: ${JSON.stringify(lines).slice(0, 400)} ${stderr.slice(0, 200)}`), { code: 'display_failed' })
  }
  life.readyMs = ready.t - spawnedAt
  await sleep(1500)
  const after = await sampler.snap(`${tag}-after-create`)
  life.afterCreateDisplays = briefDisplays(after.displays)
  life.diffCreate = diffWindows(before, after)
  flush()
  const display = ready.display
  return {
    proc, life, before, after, display, bounds: display.bounds,
    get exited() { return exited },
    async stop() {
      const s = Date.now()
      try { proc.stdin.end() } catch {}
      await waitFor(() => exited, 6000, 25)
      if (!exited) { try { proc.kill('SIGKILL') } catch {} ; await waitFor(() => exited, 2000, 25); life.stopFallbackKill = true }
      life.stopMs = Date.now() - s
      life.exit = exited
      await sleep(1500)
      const afterDestroy = await sampler.snap(`${tag}-after-destroy`)
      life.afterDestroyDisplays = briefDisplays(afterDestroy.displays)
      life.diffDestroyVsBefore = diffWindows(before, afterDestroy)
      life.diffDestroyVsCreated = diffWindows(after, afterDestroy)
      flush()
      return afterDestroy
    },
  }
}

// ---------------------------------------------------------------- helper(自己起的私有实例,直接说 socket 协议)
let seq = 0
const ask = (cmd, args = {}, timeoutMs = 15_000) => new Promise((resolve, reject) => {
  const s = net.connect(sock); let t = ''
  const timer = setTimeout(() => { s.destroy(); reject(Object.assign(new Error(`${cmd} timed out`), { code: 'timeout' })) }, timeoutMs)
  s.on('error', (e) => { clearTimeout(timer); reject(e) })
  s.on('connect', () => s.write(`${JSON.stringify({ id: `vdprobe_${++seq}`, cmd, ...args, protocolVersion: HELPER_PROTOCOL })}\n`))
  s.on('data', (d) => {
    t += d; if (!t.includes('\n')) return
    clearTimeout(timer); s.end()
    const m = JSON.parse(t.split('\n')[0])
    m.ok ? resolve(m.result) : reject(Object.assign(new Error(m.error?.message ?? `${cmd} failed`), { code: m.error?.code }))
  })
})
async function startHelper() {
  cleanups.push(async () => {
    await ask('shutdown', {}, 2000).catch(() => {})
    await sleep(500)
    const { stdout } = await execFileP('pgrep', ['-f', sock]).catch(() => ({ stdout: '' }))
    for (const pid of stdout.split('\n').filter(Boolean)) { try { process.kill(Number(pid)) } catch {} }
    for (const file of [sock, `${sock}.lock`]) fs.rmSync(file, { force: true })
  })
  await execFileP('open', ['-n', '-g', helperApp, '--args', 'serve', '--socket', sock])
  let d
  for (let i = 0; i < 75 && !d; i++) { d = await ask('diagnostics', {}, 1000).catch(() => undefined); if (!d) await sleep(200) }
  assert.ok(d, 'helper instance did not answer')
  ownPids.set(d.pid, 'helper')
  const version = (await execFileP('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', path.join(helperApp, 'Contents/Info.plist')])).stdout.trim()
  result.env.helper = { version, protocolVersion: d.protocolVersion, accessibility: d.accessibility, screenRecording: d.screenRecording }
  flush()
  assert.equal(d.protocolVersion, HELPER_PROTOCOL, 'helper protocol mismatch')
  assert.ok(d.accessibility && d.screenRecording, 'helper instance lacks Accessibility / Screen Recording')
}

// ---------------------------------------------------------------- Electron 替身(网页把可见性、点击、焦点、按键、输入报回来)
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>CU VD Probe</title>
<style>body{font:15px -apple-system,sans-serif;margin:16px} input{font-size:15px;width:260px}</style></head><body>
<h1>Draft Desk</h1><p>Grocery list</p><button id="save">Save draft</button>
<p><input id="field" placeholder="Note" aria-label="Note"></p><p id="status">Status: pending</p>
<script>
const post = (o) => fetch('/log', { method: 'POST', body: JSON.stringify({ ...o, vis: document.visibilityState, focus: document.hasFocus(), dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight }), keepalive: true })
const field = document.getElementById('field')
document.getElementById('save').addEventListener('click', (e) => { document.getElementById('status').textContent = 'Status: saved'; post({ type: 'click', id: 'save', trusted: e.isTrusted }) })
for (const type of ['mousedown', 'click', 'focus']) field.addEventListener(type, (e) => post({ type, id: 'field', trusted: e.isTrusted }))
field.addEventListener('keydown', (e) => post({ type: 'keydown', key: e.key, trusted: e.isTrusted }))
field.addEventListener('input', (e) => post({ type: 'input', value: field.value, trusted: e.isTrusted }))
addEventListener('focus', () => post({ type: 'winfocus' }))
addEventListener('blur', () => post({ type: 'winblur' }))
addEventListener('resize', () => post({ type: 'resize' }))
addEventListener('load', () => post({ type: 'load' }))
document.addEventListener('visibilitychange', () => post({ type: 'vis' }))
</script></body></html>`
const MAIN = `const { app, BrowserWindow, screen } = require('electron')
app.setPath('userData', process.env.CU_FIXTURE_DATA)
const post = (o) => fetch(process.env.CU_FIXTURE_URL + 'log', { method: 'POST', body: JSON.stringify({ src: 'main', ...o }) }).catch(() => {})
app.whenReady().then(() => {
  const area = screen.getPrimaryDisplay().workArea
  const pos = (process.env.CU_FIXTURE_POS || '').split(',').filter(Boolean).map(Number)
  const x = pos.length === 2 ? pos[0] : area.x + Math.round((area.width - 520) / 2)
  const y = pos.length === 2 ? pos[1] : area.y + Math.round((area.height - 320) / 2)
  const win = new BrowserWindow({ width: 520, height: 320, x, y, show: false, title: 'CU VD Probe' })
  let timer
  const report = (type) => { const b = win.getBounds(); const d = screen.getDisplayMatching(b); post({ type, bounds: b, displayId: d.id, scale: d.scaleFactor }) }
  win.on('move', () => { clearTimeout(timer); timer = setTimeout(() => report('moved'), 80) })
  win.on('resize', () => report('resized'))
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, (_e, d) => post({ type: ev, displayId: d.id, scale: d.scaleFactor }))
  win.once('ready-to-show', () => { win.showInactive(); console.log(JSON.stringify({ bounds: win.getBounds(), source: win.getMediaSourceId() })) })
  win.loadURL(process.env.CU_FIXTURE_URL)
})`
const pageEvents = []
const server = http.createServer((req, res) => {
  if (req.url === '/log') { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { try { pageEvents.push({ ...JSON.parse(b), at: Date.now() }) } catch {} ; res.end('ok') }); return }
  res.setHeader('content-type', 'text/html'); res.end(PAGE)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
cleanups.push(() => new Promise((r) => server.close(() => r())))
const elDir = path.join(tmp, 'electron-app')
fs.mkdirSync(elDir, { recursive: true })
fs.writeFileSync(path.join(elDir, 'package.json'), '{ "name": "cu-vdprobe", "version": "1.0.0", "main": "main.js" }')
fs.writeFileSync(path.join(elDir, 'main.js'), MAIN)
cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }))
const visNow = () => pageEvents.filter((e) => e.type === 'vis' || e.type === 'load').at(-1)?.vis
let electronCount = 0
async function launchElectron(pos) {
  abortGuard()
  const n = ++electronCount
  const t0 = Date.now()
  const child = spawn(electron, [elDir], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CU_FIXTURE_URL: `http://127.0.0.1:${server.address().port}/`, CU_FIXTURE_DATA: path.join(tmp, `data-${n}`), CU_FIXTURE_POS: pos ? pos.join(',') : '' } })
  ownPids.set(child.pid, 'fixture:electron')
  liveProcs.add(child)
  let exited = false; child.on('exit', () => { exited = true; liveProcs.delete(child) })
  const kill = async () => { if (exited) return; try { child.kill() } catch {} ; if (await waitFor(() => exited, 3000, 50) == null) { try { child.kill('SIGKILL') } catch {} } }
  cleanups.push(kill)
  let out = ''; child.stdout.on('data', (d) => (out += d))
  assert.ok(await waitFor(() => out.includes('\n'), 15_000, 50) != null, 'electron fixture did not show its window')
  const info = JSON.parse(out.trim().split('\n').at(-1))
  const windowId = Number(String(info.source).split(':')[1])
  assert.ok(windowId > 0, `no window id from ${info.source}`)
  assert.ok(await waitFor(() => pageEvents.some((e) => e.type === 'load'), 15_000, 50) != null, 'page did not load')
  return { child, pid: child.pid, windowId, bounds: info.bounds, loadMs: Date.now() - t0, kill }
}
async function cgBounds(windowId) {
  const snap = await sampler.snap(`b${Date.now()}`)
  return rect(snap.windows.find((w) => w.n === windowId)?.b)
}
async function waitForBounds(windowId, pred, timeoutMs) {
  const s = Date.now(); let b
  while (Date.now() - s < timeoutMs) { b = await cgBounds(windowId); if (pred(b)) return { bounds: b, ms: Date.now() - s, ok: true }; await sleep(30) }
  return { bounds: b, ms: Date.now() - s, ok: false }
}
const countNodes = (n) => (n ? 1 + (n.children ?? []).reduce((a, c) => a + countNodes(c), 0) : 0)
const findNode = (n, pred) => { if (!n) return null; if (pred(n)) return n; for (const c of n.children ?? []) { const f = findNode(c, pred); if (f) return f } return null }
async function lookSummary(windowId) {
  const s = Date.now()
  try {
    const r = await ask('look', { windowId, includeImage: true, maxDimension: 1200 }, 20_000)
    const json = JSON.stringify(r.outline ?? {})
    const input = findNode(r.outline, (n) => n.role === 'AXTextField')
    return { ms: Date.now() - s, lookId: r.lookId, hasButton: json.includes('Save draft'), hasWebArea: json.includes('AXWebArea'), nodes: countNodes(r.outline), input: input && { ref: input.ref, rect: input.rect }, image: r.image ? { w: r.image.width, h: r.image.height } : null, frame: r.window?.framePoints, scale: r.window?.scaleFactor }
  } catch (e) { return { ms: Date.now() - s, error: e.code ?? e.message } }
}
const visTimeline = (t0) => pageEvents.filter((e) => e.type === 'vis' || e.type === 'load').map((e) => `${e.at - t0}ms ${e.type}=${e.vis}`)
const mainEvents = (t0) => pageEvents.filter((e) => e.src === 'main').map((e) => ({ dt: e.at - t0, type: e.type, displayId: e.displayId, scale: e.scale, bounds: e.bounds }))
const pageInputs = (t0) => pageEvents.filter((e) => !e.src && !['vis', 'load', 'resize'].includes(e.type)).map((e) => ({ dt: e.at - t0, type: e.type, trusted: e.trusted, vis: e.vis, focus: e.focus, key: e.key, value: e.value }))
async function openCover(frame) {
  abortGuard()
  const state = path.join(tmp, `cover-${Date.now()}.json`)
  await execFileP('open', ['-n', coverApp, '--args', state, '--frame', frame.join(',')])
  const st = await waitForState(state, (s) => s.ready, { timeoutMs: 8000 })
  ownPids.set(st.pid, 'fixture:cover')
  livePids.add(st.pid)
  cleanups.push(() => quitFixture(st.pid).catch(() => {}))
  return st.pid
}

// ---------------------------------------------------------------- 环境
const baseline = await sampler.snap('baseline')
const swVers = (await execFileP('sw_vers', ['-productVersion'])).stdout.trim()
const electronVersion = (await execFileP('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', path.resolve(path.dirname(electron), '../Info.plist')])).stdout.trim()
result.env = { ...result.env, macOS: swVers, arch: process.arch, electron: electronVersion, baselineDisplays: briefDisplays(baseline.displays), samplerIntervalMs: 10, idleGateS: IDLE_S }
flush()
const mainDisplay = baseline.displays.find((d) => d.main).bounds
const displaysPlist = () => {
  const dir = path.join(os.homedir(), 'Library/Preferences/ByHost')
  try { return fs.readdirSync(dir).filter((f) => f.startsWith('com.apple.windowserver.displays')).map((f) => { const s = fs.statSync(path.join(dir, f)); return { size: s.size, mtimeMs: s.mtimeMs } }) } catch { return [] }
}

// ---------------------------------------------------------------- step 1:建 / 拆
async function step1() {
  await idleGate('step1')
  const t0 = Date.now()
  const plistBefore = displaysPlist()
  const disp = await startDisplay({ ttl: 90, tag: 'step1' })
  await sleep(3500)
  const later = await sampler.snap('step1-after-create-5s')
  const destroyed = await disp.stop()
  const row = {
    n: 1,
    created: disp.life.events.find((e) => e.event === 'created'),
    online: disp.life.events.find((e) => e.event === 'online'),
    placement: disp.life.events.find((e) => e.event === 'placement'),
    destroyed: disp.life.events.find((e) => e.event === 'destroyed'),
    windowsBefore: allWindows(disp.before), windowsAfterCreate: allWindows(disp.after), windowsAfterCreate5s: allWindows(later), windowsAfterDestroy: allWindows(destroyed),
    diffCreate: disp.life.diffCreate, diffCreate5s: diffWindows(disp.before, later), diffDestroyVsBefore: disp.life.diffDestroyVsBefore,
    displaysPlistChanged: JSON.stringify(plistBefore) !== JSON.stringify(displaysPlist()),
  }
  const inputs = inputsDuring(t0, Date.now())
  row.realInputMs = inputs.outside
  row.screenLocked = inputs.locked
  row.inconclusive = inputs.outside.length > 0 || inputs.locked
  result.rows.push(row); flush()
  console.log(JSON.stringify({ placement: row.placement, diffCreate: row.diffCreate, diffDestroy: row.diffDestroyVsBefore, inconclusive: row.inconclusive }, null, 1))
}

// ---------------------------------------------------------------- step 2:挪过去再读
async function step2Round(variant, disp, n) {
  pageEvents.length = 0
  const row = { n, variant }
  const t0 = Date.now()
  const front = await ask('getFrontmost', { pidOnly: true }).catch(() => ({}))
  let el; let coverPid
  try {
    el = await launchElectron()
    row.loadMs = el.loadMs
    row.loadVis = pageEvents.find((e) => e.type === 'load')?.vis
    await sleep(800)
    const orig = await cgBounds(el.windowId)
    row.origBounds = orig
    if (variant.startsWith('cover')) {
      coverPid = await openCover([orig.x - 200, orig.y - 200, orig.w + 400, orig.h + 400])
      row.hiddenAfterCoverMs = await waitFor(() => visNow() === 'hidden', 5000)
      row.coverFrontInSampler = await waitFor(() => sampler.last.f === coverPid, 1500)
      await sleep(300)
    }
    row.visBeforePark = visNow()
    const parks = variant === 'park' || variant === 'coverParked'
    if (parks) {
      const V = disp.bounds
      const p0 = Date.now()
      const r = await ask('setWindowFrame', { pid: el.pid, windowId: el.windowId, x: V.x + 60, y: V.y + 80 })
      row.park = { callMs: Date.now() - p0, ok: r.ok, positionStatus: r.positionStatus, framePoints: r.framePoints }
      const parked = await waitForBounds(el.windowId, (b) => inside(b, V), 2000)
      row.parkedBounds = parked.bounds; row.parkSettleMs = parked.ms; row.parkedInside = parked.ok
      row.sizeChangedOnPark = !!parked.bounds && (parked.bounds.w !== orig.w || parked.bounds.h !== orig.h)
      row.visibleAfterParkMs = await waitFor(() => visNow() === 'visible', 2000)
      await sleep(300)
    }
    row.visBeforeContact = visNow()
    const c0 = Date.now()
    await ask('listWindows', { pid: el.pid })
    row.contactMs = Date.now() - c0
    row.lookAtContact = await lookSummary(el.windowId)
    await sleep(Math.max(0, c0 + 2500 - Date.now()))
    row.lookAt2500 = await lookSummary(el.windowId)
    row.firstHasButton = !!row.lookAt2500.hasButton
    if (!row.firstHasButton) {
      let seen = null
      while (seen == null && Date.now() - c0 < 6500) { await sleep(500); if ((await lookSummary(el.windowId)).hasButton) seen = Date.now() - c0 }
      row.seenLaterMs = seen
    }
    const i0 = Date.now()
    try {
      const img = await ask('windowImage', { windowId: el.windowId, maxDimension: 800 })
      row.image = { ok: true, ms: Date.now() - i0, w: img.width, h: img.height, jpegBytes: Math.round(img.jpegBase64.length * 3 / 4) }
      fs.writeFileSync(path.join(os.tmpdir(), `cu-vdprobe-${variant}-${n}.jpg`), Buffer.from(img.jpegBase64, 'base64'))
    } catch (e) { row.image = { ok: false, ms: Date.now() - i0, code: e.code ?? e.message } }
    if (parks) {
      const b0 = Date.now()
      const r = await ask('setWindowFrame', { pid: el.pid, windowId: el.windowId, x: orig.x, y: orig.y, width: orig.w, height: orig.h })
      const back = await waitForBounds(el.windowId, (b) => sameRect(b, orig), 2000)
      row.back = { callMs: Date.now() - b0, ok: r.ok, settleMs: back.ms, bounds: back.bounds, exact: !!sameRect(back.bounds, orig) }
      await sleep(300)
      row.visAfterBack = visNow()
    }
    row.vis = visTimeline(t0)
    row.mainEvents = mainEvents(t0)
    row.dpr = [...new Set(pageEvents.filter((e) => !e.src && e.dpr).map((e) => e.dpr))]
  } catch (e) { row.error = e.message.split('\n')[0] } finally {
    await el?.kill()
    if (coverPid) { await quitFixture(coverPid).catch(() => {}); livePids.delete(coverPid) }
    if (coverPid && front.pid) await ask('restoreUserFocus', { pid: front.pid }).catch(() => {})
    await sleep(500)
  }
  const inputs = inputsDuring(t0, Date.now())
  row.realInputMs = inputs.outside
  row.screenLocked = inputs.locked
  row.inconclusive = inputs.outside.length > 0 || inputs.locked
  return row
}
/**
 * 一组:等到连续 60 秒没输入 → setup(建屏 / 起替身)→ 一轮一轮跑,攒够 ROUNDS 个有效轮(最多多跑 EXTRA 轮)。
 * 一轮记了 inconclusive(用户动过),或者开下一轮之前用户正在动(空闲不到 20 秒),就先拆掉、重新等 60 秒再接着跑:
 * 用户在用电脑的时候不弹盖窗、不抢前台。
 */
const EXTRA = Number(arg('--extra') ?? 5)
let helperInputUntil = 0 // helper 自己最后一次投递物理输入的时刻:那之前的空闲清零不算用户
async function runGroup(label, setup, teardown, roundFn, summary) {
  let ctx = null; let attempts = 0; let valid = 0
  try {
    while (valid < ROUNDS && attempts < ROUNDS + EXTRA) {
      abortGuard()
      const s = sampler.last
      if (ctx && (s.lk || (s.ih < 20 && s.t - s.ih * 1000 > helperInputUntil + 150))) { await teardown(ctx); ctx = null }
      if (!ctx) { await idleGate(label); ctx = await setup(attempts + 1) }
      attempts++
      const row = await roundFn(ctx, attempts)
      row.group = label
      result.rows.push(row); flush()
      console.log(JSON.stringify({ group: label, n: attempts, ...summary(row), error: row.error, inconclusive: row.inconclusive }))
      if (row.inconclusive) { await teardown(ctx); ctx = null } else valid++
    }
  } finally { if (ctx) await teardown(ctx) }
}
async function step2() {
  for (const variant of VARIANTS) {
    await runGroup(`step2-${variant}`,
      (k) => startDisplay({ ttl: 60 + (ROUNDS + EXTRA) * 40, tag: `step2-${variant}-${k}` }),
      (disp) => disp.stop(),
      (disp, n) => step2Round(variant, disp, n),
      (row) => ({ variant, firstHasButton: row.firstHasButton, contact: row.lookAtContact?.hasButton, vis: row.visBeforeContact, image: row.image?.ok, back: row.back?.exact }))
  }
}

// ---------------------------------------------------------------- step 3:持屏进程被杀
async function step3Round(n) {
  {
    pageEvents.length = 0
    const row = { n }
    const t0 = Date.now()
    const disp = await startDisplay({ ttl: 60, tag: `step3-r${n}` })
    let el
    try {
      el = await launchElectron()
      await sleep(800)
      row.origBounds = await cgBounds(el.windowId)
      const V = disp.bounds
      const pr = await ask('setWindowFrame', { pid: el.pid, windowId: el.windowId, x: V.x + 60, y: V.y + 80 })
      row.park = { ok: pr.ok, positionStatus: pr.positionStatus, framePoints: pr.framePoints }
      const parked = await waitForBounds(el.windowId, (b) => inside(b, V), 2000)
      row.parkedBounds = parked.bounds; row.parkedInside = parked.ok
      if (!parked.ok) throw new Error('window did not move onto the virtual display')
      await waitFor(() => visNow() === 'visible', 1500)
      await sleep(500)
      sampler.watch(el.windowId)
      await sleep(150)
      const displaysBefore = sampler.last.nd
      const k0 = Date.now()
      disp.proc.kill('SIGKILL')
      await sleep(5000)
      const samples = sampler.between(k0, k0 + 5000)
      sampler.unwatch()
      const firstGone = samples.find((s) => s.nd < displaysBefore)
      row.displayGoneMs = firstGone ? Math.round(firstGone.t - k0) : null
      const pb = parked.bounds
      const firstMove = samples.find((s) => Array.isArray(s.w) && (s.w[0] !== pb.x || s.w[1] !== pb.y || s.w[2] !== pb.w || s.w[3] !== pb.h))
      row.windowMovedMs = firstMove ? Math.round(firstMove.t - k0) : null
      const lastW = samples.filter((s) => Array.isArray(s.w)).at(-1)?.w
      row.landing = lastW ? { bounds: rect(lastW), onscreen: lastW[4] === 1, displayId: displayOf(center(rect(lastW)), baseline.displays), mainDisplay: displayOf(center(rect(lastW)), baseline.displays) === baseline.displays.find((d) => d.main).id, sameSize: lastW[2] === row.origBounds.w && lastW[3] === row.origBounds.h, backAtOriginal: sameRect(rect(lastW), row.origBounds) } : null
      const distinct = []
      for (const s of samples) { const k = JSON.stringify(s.w); if (distinct.at(-1)?.k !== k) distinct.push({ k, dt: Math.round(s.t - k0), w: s.w }) }
      row.windowTrack = distinct.map(({ dt, w }) => ({ dt, w }))
      row.ownerExit = disp.exited
      row.vis = visTimeline(k0)
      row.mainEvents = mainEvents(k0)
      const afterKill = await sampler.snap(`step3-r${n}-after-kill`)
      row.displaysAfterKill = briefDisplays(afterKill.displays)
      row.diffKillVsBefore = diffWindows(disp.before, afterKill)
    } catch (e) { row.error = e.message.split('\n')[0] } finally {
      await el?.kill()
      if (!disp.exited) await disp.stop()
      await sleep(800)
    }
    const inputs = inputsDuring(t0, Date.now())
    row.realInputMs = inputs.outside
    row.screenLocked = inputs.locked
  row.inconclusive = inputs.outside.length > 0 || inputs.locked
    return row
  }
}
async function step3() {
  await runGroup('step3', async () => ({}), async () => {}, (_ctx, n) => step3Round(n),
    (row) => ({ displayGoneMs: row.displayGoneMs, windowMovedMs: row.windowMovedMs, landing: row.landing }))
}

// ---------------------------------------------------------------- step 4:借前台
function integrate(samples, pred) {
  let ms = 0
  for (let i = 0; i + 1 < samples.length; i++) if (pred(samples[i])) ms += samples[i + 1].t - samples[i].t
  return Math.round(ms)
}
async function step4Round(n, disp, standin) {
  pageEvents.length = 0
  const row = { n }
  const t0 = Date.now()
  const acts = []
  const front = () => sampler.last.f === standin.pid
  let el; let end
  try {
    if (!front()) {
      await execFileP('open', [standinApp])
      row.standinRefocusMs = await waitFor(front, 3000)
    }
    const st0 = readState(standin.statePath)
    row.standinBefore = { front: front(), active: st0.active, key: st0.key, fieldFocused: st0.fieldFocused }
    if (!row.standinBefore.front) throw new Error('stand-in is not frontmost before the round')
    el = await launchElectron([mainDisplay.x + mainDisplay.w - 580, mainDisplay.y + mainDisplay.h - 400])
    await sleep(800)
    row.frontAfterLaunch = front() ? 'standin' : sampler.last.f === el.pid ? 'electron' : 'other'
    const orig = await cgBounds(el.windowId)
    const V = disp.bounds
    await ask('setWindowFrame', { pid: el.pid, windowId: el.windowId, x: V.x + 60, y: V.y + 80 })
    const parked = await waitForBounds(el.windowId, (b) => inside(b, V), 2000)
    row.parkedInside = parked.ok
    if (!parked.ok) throw new Error('window did not move onto the virtual display')
    await waitFor(() => visNow() === 'visible', 1500)
    await sleep(300)
    await ask('listWindows', { pid: el.pid })
    let look = await lookSummary(el.windowId)
    if (!look.input) { await sleep(2500); look = await lookSummary(el.windowId) }
    row.look = { ms: look.ms, hasButton: look.hasButton, input: look.input, frame: look.frame, scale: look.scale, image: look.image, error: look.error }
    if (!look.input) throw new Error('input field not in the outline')
    const snapBefore = await sampler.snap(`step4-r${n}-before`)
    const p0 = { x: sampler.last.x, y: sampler.last.y }
    row.pointerStart = p0
    const valueBefore = readState(standin.statePath).value
    const a0 = Date.now()
    try {
      const r = await ask('act', { lookId: look.lookId, pid: el.pid, action: 'click', target: { x: look.input.rect.x + look.input.rect.w / 2, y: look.input.rect.y + look.input.rect.h / 2 }, policy: 'foreground', params: { button: 'left', clickCount: 1 }, cursorOverlay: false }, 20_000)
      row.click = { outcome: r.outcome, performed: r.performed }
    } catch (e) { row.click = { error: e.code ?? 'error', message: e.message.slice(0, 240) } }
    const a1 = Date.now(); acts.push([a0, a1]); row.clickMs = a1 - a0
    try {
      const r = await ask('act', { lookId: look.lookId, pid: el.pid, action: 'typeText', target: { ref: look.input.ref }, policy: 'foreground', params: { text: TEXT }, cursorOverlay: false }, 20_000)
      row.type = { outcome: r.outcome, performed: r.performed, value: r.evidence?.value }
    } catch (e) { row.type = { error: e.code ?? 'error', message: e.message.slice(0, 240) } }
    const a2 = Date.now(); acts.push([a1, a2]); row.typeMs = a2 - a1
    helperInputUntil = a2
    // 把焦点还给替身:先 helper 的 restoreUserFocus,再 focusWindow,最后 LaunchServices 的 open
    row.restore = []
    const r0 = Date.now()
    const attempt = async (method, fn, waitMs) => {
      const s = Date.now(); let res
      try { res = await fn() } catch (e) { res = { error: e.code ?? e.message } }
      const callMs = Date.now() - s
      const ok = (await waitFor(front, waitMs, 10)) != null
      row.restore.push({ method, callMs, ok, ms: Date.now() - s, result: res && typeof res === 'object' ? Object.fromEntries(Object.entries(res).filter(([k]) => !['stdout', 'stderr', 'appName', 'windowTitle'].includes(k))) : res })
      return ok
    }
    let back = await attempt('restoreUserFocus', () => ask('restoreUserFocus', { pid: standin.pid }), 600)
    if (!back) back = await attempt('focusWindow', () => ask('focusWindow', { pid: standin.pid, windowId: standin.windowId }), 600)
    if (!back) back = await attempt('open', async () => { await execFileP('open', [standinApp]); return { opened: true } }, 2000)
    row.restoredBy = back ? row.restore.at(-1).method : null
    row.restoreTotalMs = Date.now() - r0
    await sleep(500)
    end = Date.now()
    const samples = sampler.between(a0 - 200, end)
    row.samples = samples.length
    row.notFrontMs = integrate(samples, (s) => s.f !== standin.pid)
    const firstAway = samples.find((s) => s.f !== standin.pid)
    row.firstAwayMs = firstAway ? Math.round(firstAway.t - a0) : null
    const lastAway = [...samples].reverse().find((s) => s.f !== standin.pid)
    row.backAtMs = lastAway ? Math.round(lastAway.t - a0) + 10 : null
    row.frontPids = [...new Set(samples.map((s) => (s.f === standin.pid ? 'standin' : s.f === el.pid ? 'electron' : ownPids.get(s.f) ?? 'other')))]
    const off = (s) => Math.hypot(s.x - p0.x, s.y - p0.y) > 1
    row.pointerOffMs = integrate(samples, off)
    const spots = []
    for (const s of samples) { const k = `${Math.round(s.x)},${Math.round(s.y)}`; if (spots.at(-1)?.k !== k) spots.push({ k, dt: Math.round(s.t - a0), x: s.x, y: s.y, display: displayOf(s, [...baseline.displays, { id: 'virtual', bounds: V }]) }) }
    row.pointerTrack = spots.map(({ dt, x, y, display }) => ({ dt, x, y, display }))
    const pe = samples.at(-1)
    row.pointerEnd = { x: pe.x, y: pe.y, restored: !off(pe) }
    row.textLanded = pageEvents.some((e) => e.type === 'input' && e.value === TEXT)
    row.page = pageInputs(a0)
    const st1 = readState(standin.statePath)
    row.standinAfter = { front: front(), active: st1.active, key: st1.key, fieldFocused: st1.fieldFocused, valueChanged: st1.value !== valueBefore, leakedKeys: st1.events.filter((e) => e.kind === 'keyDown' && e.t >= a0).map((e) => e.detail).join('') }
    row.standinEvents = st1.events.filter((e) => e.t >= a0 - 100 && e.kind !== 'keyDown' && e.kind !== 'value').map((e) => ({ dt: Math.round(e.t - a0), kind: e.kind }))
    row.activations = sampler.events.filter((e) => e.ev === 'activate' && e.t >= a0 - 200 && e.t <= end).map((e) => ({ dt: Math.round(e.t - a0), app: e.pid === standin.pid ? 'standin' : e.pid === el.pid ? 'electron' : ownPids.get(e.pid) ?? 'other' }))
    row.spaceChanges = sampler.events.filter((e) => e.ev === 'space' && e.t >= a0 - 200 && e.t <= end).length
    const snapAfter = await sampler.snap(`step4-r${n}-after`)
    row.windowsDiff = diffWindows(snapBefore, snapAfter)
    // 指针没还回原位、这期间又没有真实输入:替用户挪回去
    const inputs = inputsDuring(t0, Date.now(), acts)
    if (!row.pointerEnd.restored && inputs.outside.length === 0) {
      sampler.warp(p0.x, p0.y); await sleep(100)
      row.pointerWarpedBack = { x: sampler.last.x, y: sampler.last.y }
    }
  } catch (e) { row.error = e.message.split('\n')[0] } finally {
    await el?.kill()
    await sleep(600)
  }
  const inputs = inputsDuring(t0, end ?? Date.now(), acts)
  row.realInputMs = inputs.outside
  row.idleResetInsideActMs = inputs.inside
  row.screenLocked = inputs.locked
  row.inconclusive = inputs.outside.length > 0 || inputs.locked
  return row
}
async function step4() {
  const setup = async (k) => {
    const userFront = await ask('getFrontmost', { pidOnly: true }).catch(() => ({}))
    const disp = await startDisplay({ ttl: 60 + (ROUNDS + EXTRA) * 45, tag: `step4-${k}` })
    const ctx = { disp, userFront }
    try {
      abortGuard()
      const statePath = path.join(tmp, `standin-${k}.json`)
      await execFileP('open', ['-n', standinApp, '--args', statePath, '--frame', [mainDisplay.x + 80, mainDisplay.y + 140, 560, 300].join(',')])
      const st = await waitForState(statePath, (s) => s.ready && s.fieldFocused, { timeoutMs: 8000 })
      ctx.standin = { pid: st.pid, windowId: st.windowNumber, statePath }
      ownPids.set(st.pid, 'fixture:standin')
      livePids.add(st.pid)
      cleanups.push(() => quitFixture(st.pid).catch(() => {}))
      ;(result.standinFrontAtLaunchMs ??= []).push(await waitFor(() => sampler.last.f === st.pid, 3000))
      return ctx
    } catch (e) { await teardown(ctx); throw e }
  }
  const teardown = async ({ disp, userFront, standin }) => {
    if (standin) { await quitFixture(standin.pid).catch(() => {}); livePids.delete(standin.pid) }
    await disp.stop()
    if (userFront.pid) await ask('restoreUserFocus', { pid: userFront.pid }).catch(() => {})
  }
  await runGroup('step4', setup, teardown, (ctx, n) => step4Round(n, ctx.disp, ctx.standin),
    (row) => ({ click: row.click?.performed?.delivery ?? row.click?.error, type: row.type?.outcome ?? row.type?.error, textLanded: row.textLanded, notFrontMs: row.notFrontMs, pointerOffMs: row.pointerOffMs, restoredBy: row.restoredBy, leaked: row.standinAfter?.leakedKeys }))
}

// ---------------------------------------------------------------- 跑
let failure
try {
  if (STEP !== '1') await startHelper()
  if (STEP === '1') await step1()
  if (STEP === '2') await step2()
  if (STEP === '3') await step3()
  if (STEP === '4') await step4()
} catch (e) {
  failure = e
  result.failure = { code: e.code, message: e.message.split('\n')[0] }
  console.error(e)
} finally {
  const pointer = { x: sampler.last.x, y: sampler.last.y }
  await cleanupAll().catch(() => {})
  await sleep(800)
  const final = await execFileP(samplerBin, ['snapshot', 'final']).then(({ stdout }) => JSON.parse(stdout)).catch(() => null)
  const pg = async (pattern) => (await execFileP('pgrep', ['-f', pattern]).catch(() => ({ stdout: '' }))).stdout.split('\n').filter(Boolean).length
  result.finalCheck = {
    displays: final && briefDisplays(final.displays),
    displaysBackToBaseline: !!final && JSON.stringify(briefDisplays(final.displays)) === JSON.stringify(briefDisplays(baseline.displays)),
    leftover: { owner: await pg('vdisplay-owner'), standin: await pg('VDStandInFixture.app'), cover: await pg('CoverFixture.app'), electron: await pg(elDir), helperInstance: await pg(sock) },
    socketRemoved: !fs.existsSync(sock),
    pointerAtEnd: final && { x: final.x, y: final.y, sameAsBeforeCleanup: final.x === pointer.x && final.y === pointer.y, sameAsBaseline: final.x === baseline.x && final.y === baseline.y },
  }
  result.finishedAt = new Date().toISOString()
  flush()
  console.log(JSON.stringify(result.finalCheck))
  console.log(path.relative(repo, outPath))
}
process.exit(failure ? 1 : 0)
