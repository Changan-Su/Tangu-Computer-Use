#!/usr/bin/env node
/**
 * 坐标点击各段耗时的仪器:走真 helper、真 bridge.ts,点 Melody 替身(无障碍树是空的自绘窗口)。
 * 结果分布(outcomes)和耗时一起看:提速若让「没变化」提前下结论,didnt 会变多。
 * 分两种:点左侧栏目(画面会变)、点空白处(画面不变),各取中位数。耗时取自 details.execution.timings。
 *
 * 跑法:node scripts/click-latency.probe.mjs [--rounds=6] [--json=<路径>] [--helper=<助手 .app>] [--live](实时操控的快节奏)
 * 自起一份助手挂在私有 socket 上,不碰正在用的那一份;助手要已授权辅助功能和录屏。
 * 替身窗口在后台打开,点击也走后台,不动真鼠标。
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { DEFAULT_FIXTURE_DIR, buildFixture, launchFixture, quitFixture, readState } from './vision-fixtures.mjs'

if (process.platform !== 'darwin') { console.log('click-latency probe skipped (not macOS)'); process.exit(0) }

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const rounds = Number(option('rounds') ?? 6)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const execFileP = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const socket = path.join(os.homedir(), 'Library/Caches', `forsion-click-latency-${process.pid}.sock`)
if (option('helper')) process.env.PI_COMPUTER_USE_HELPER_APP_PATH = path.resolve(option('helper'))
process.env.PI_CU_SOCKET_PATH = socket
const { HELPER_APP } = await import('./calc-fixture.mjs')

const outfile = path.join(root, 'tangu-plugins/computer-use/dist', `.click-latency-${process.pid}.mjs`)
await build({
  stdin: { contents: "export { executeFind, executeObserve, executeAct, ensureComputerUseSetup } from './src/vendor/bridge.ts'", resolveDir: root, loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile, logLevel: 'silent', external: ['node:*'],
  alias: { '@earendil-works/pi-coding-agent': path.join(root, 'src/pi-compat.ts') },
  banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
})
let cu
try { cu = await import(pathToFileURL(outfile).href) } finally { fs.rmSync(outfile, { force: true }) }

const pctx = { livePace: process.argv.includes('--live'), cwd: root, hasUI: false, ui: { notify: () => {}, select: async () => undefined }, sessionManager: { getBranch: () => [] } }
const text = (result) => result.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
const median = (values) => { const sorted = values.filter(Number.isFinite).sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : undefined }
// 单个动作的助手计时在 steps 里,成批的在 performed 里;助手没报(0.7.11 及更早)时几列留空
const helperStages = ({ performed, steps }) => helperRow(performed?.helperTimings ? performed : steps?.at(-1)?.performed)
const helperRow = (performed) => ({ helperMs: performed?.helperTimings?.totalMs, windowLists: performed?.helperTimings?.windowLists, windowListMs: performed?.helperTimings?.windowListMs })
const tally = (own) => Object.entries(own.reduce((sum, { outcome }) => ({ ...sum, [outcome]: (sum[outcome] ?? 0) + 1 }), {})).map(([outcome, count]) => `${outcome}×${count}`).join(' ')
const helperPids = async () => (await execFileP('pgrep', ['-f', socket]).catch(() => ({ stdout: '' }))).stdout.split(/\s+/).filter(Boolean).map(Number)

let fixture
const rows = []
try {
  await execFileP('open', ['-n', '-g', HELPER_APP, '--args', 'serve', '--socket', socket])
  for (let i = 0; i < 50 && !fs.existsSync(socket); i++) await sleep(100)
  await cu.ensureComputerUseSetup(pctx)
  const app = await buildFixture('melody')
  const statePath = path.join(DEFAULT_FIXTURE_DIR, `click-latency-${process.pid}.json`)
  fixture = await launchFixture(app, statePath, { frame: [120, 120, 1000, 680] })
  let rootRef
  for (let i = 0; i < 20 && !rootRef; i++) {
    rootRef = text(await cu.executeFind('', { bundleId: 'com.forsion.cu-fixture.melody' }, undefined, undefined, pctx)).match(/@r\d+/)?.[0]
    if (!rootRef) await sleep(200)
  }
  if (!rootRef) throw new Error('find_roots did not list the Melody fixture')

  let seen = await cu.executeObserve('', { root: rootRef, mode: 'pixels' }, undefined, undefined, pctx)
  const nav = readState(statePath).layout.filter((item) => item.kind === 'sidebar')
  if (nav.length < 2) throw new Error(`Melody layout has no navigation rows: ${JSON.stringify(readState(statePath).layout.slice(0, 8))}`)
  const scale = () => seen.details.capture.width / 1000
  const center = ({ rect }) => ({ x: Math.round((rect.x + rect.w / 2) * scale()), y: Math.round((rect.y + rect.h / 2) * scale()) })
  const click = async (kind, point, round) => {
    const before = readState(statePath).events.length
    const started = performance.now()
    const result = await cu.executeAct('', { stateId: seen.details.capture.stateId, actions: [{ action: 'click', ...point }] }, undefined, undefined, pctx)
    const wallMs = Math.round(performance.now() - started)
    const { execution } = result.details
    const { timings, frameChange, outcome } = execution
    rows.push({ kind, round, wallMs, ...timings, ...helperStages(execution), frameChange, outcome, landed: readState(statePath).events.length > before })
    console.log(JSON.stringify(rows.at(-1)))
    // 每次重新完整看图,免得上一轮的状态影响下一轮
    seen = await cu.executeObserve('', { root: rootRef, mode: 'pixels' }, undefined, undefined, pctx)
  }
  for (let round = 0; round < rounds; round++) {
    await click('changed', center(nav[(round + 1) % 2]), round)
    await click('unchanged', { x: Math.round(100 * scale()), y: Math.round(640 * scale()) }, round)
  }
  const keys = ['wallMs', 'dispatchMs', 'settleMs', 'observeMs', 'captureMs', 'describeMs', 'recheckMs', 'rechecks', 'totalMs', 'helperMs', 'windowLists', 'windowListMs']
  const summary = Object.fromEntries(['changed', 'unchanged'].map((kind) => {
    const own = rows.filter((row) => row.kind === kind)
    return [kind, { clicks: own.length, landed: own.filter((row) => row.landed).length, outcomes: tally(own), ...Object.fromEntries(keys.map((key) => [key, median(own.map((row) => row[key]))])) }]
  }))
  console.table(summary)
  if (option('json')) fs.writeFileSync(option('json'), JSON.stringify({ helper: HELPER_APP, summary, rows }, null, 2))
} finally {
  await quitFixture(fixture).catch(() => {})
  for (const pid of await helperPids()) if (pid !== process.pid) { try { process.kill(pid, 'SIGTERM') } catch { /* 已经退了 */ } }
  fs.rmSync(socket, { force: true })
}
process.exit(0)
