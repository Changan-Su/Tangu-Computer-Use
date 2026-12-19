#!/usr/bin/env node
/**
 * Freefall speed bench (live model, real engine, Calculator fixture). Measures how fast a voice task acts:
 * start → first executed action, gaps between executed actions, total time. Same path as a voice task:
 * /assist open → native `submit` (act, frontmost app) → dispatch → runs.start with the English voice prompt,
 * toolNames and the frontmost-app lines. Only the native helper is replaced: a stub prints the `submit` line the
 * real helper prints after a person types / speaks, and logs what Node tells the bar. No microphone, no real app
 * other than Calculator (scripts/calc-fixture.mjs), no desktop shell.
 *
 *   npm run build
 *   node scripts/freefall-speed.live.mjs --engine <tangu-agent checkout, built> [--runs 3] [--models ds/deepseek-flash,default]
 *        [--out <new dir>] [--auth ~/.forsion-dev/provider-auth.json] [--base-plugin ~/.forsion-dev/plugins/tangu-computer-use]
 *        [--text "<request>"] [--timeout 240]
 *   python3 scripts/step-timing.py <out>/forsion        # the same numbers, from the run's own state.db
 *
 * "default" = no model setting and no catalog: the run starts without modelId (the engine's default model).
 * Runs are not pre-authorized (freefall_preauth off) and the isolated config sets approval to full-auto: no native bar
 * can approve here and no consent is faked. Speed does not depend on pre-authorization.
 * Isolation: the engine gets its own TANGU_HOME under --out; provider-auth.json is linked in only while it boots
 * (like tangu-agent's live harness). The plugin copy is the installed dev plugin with this checkout's dist and skills
 * on top, so the installed helper (and its macOS permissions) stays the same; if the bundle's sealed helper is not the
 * installed one, the bench stops before any model call. PI_COMPUTER_USE_HELPER_APP_PATH / PI_CU_SOCKET_PATH are honoured
 * (pass the dev desktop's values to use its helper). Calculator must be closed; the bench opens and closes its own.
 * Writes report.md + results.json for harness-runs/archive.mjs add; copied provider keys are blanked at the end.
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connect, createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { SOCK, ensureDaemon, freshCalculator } from './calc-fixture.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const home = os.homedir()
const ENGINE = opt('engine')
const RUNS = Number(opt('runs', '3'))
const LEGS = opt('models', 'ds/deepseek-flash,default').split(',').map((s) => s.trim()).filter(Boolean)
const OUT = path.resolve(opt('out', path.join(os.tmpdir(), `freefall-speed-${Date.now()}`)))
const AUTH = path.resolve(opt('auth', path.join(home, '.forsion-dev', 'provider-auth.json')))
const DEV_CONFIG = path.join(home, '.forsion-dev', 'config.json')
const BASE = path.resolve(opt('base-plugin', path.join(home, '.forsion-dev', 'plugins', 'tangu-computer-use')))
const TEXT = opt('text', 'Work out 12 × 34 + 56 on the calculator by pressing its buttons.')
const EXPECT = opt('expect', '464')
const TIMEOUT = Number(opt('timeout', '240')) * 1000
const TERMINAL = new Set(['done', 'failed', 'interrupted', 'aborted', 'cancelled'])
const BAR_END = ['done', 'failed', 'stopped', 'unconfirmed', 'timeout']
const STARTED = new Date().toISOString()

function stop(code, why) { console.error(`STOP ${why}`); process.exit(code) }
if (process.platform !== 'darwin') stop(2, 'macOS only')
if (!ENGINE || !fs.existsSync(path.join(ENGINE, 'dist/standalone/main.js'))) stop(2, '--engine must be a built tangu-agent checkout (dist/standalone/main.js)')
if (!fs.existsSync(path.join(root, 'tangu-plugins/computer-use/dist/index.js'))) stop(2, 'build this checkout first (npm run build)')
if (!fs.existsSync(path.join(BASE, 'prebuilt/macos', process.arch, 'bridge'))) stop(2, `no installed plugin to build on at ${BASE}`)
if (fs.existsSync(OUT)) stop(2, `${OUT} exists; give a new --out`)

let seq = 0
function ask(payload) {
  return new Promise((resolve, reject) => {
    const sock = connect(SOCK); let buf = ''
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`timeout: ${payload.cmd}`)) }, 20_000)
    sock.on('error', (e) => { clearTimeout(timer); reject(e) })
    sock.on('data', (d) => {
      buf += d; const nl = buf.indexOf('\n'); if (nl < 0) return
      clearTimeout(timer); sock.end()
      const msg = JSON.parse(buf.slice(0, nl))
      msg.ok ? resolve(msg.result) : reject(new Error(msg.error?.message || 'helper error'))
    })
    sock.write(`${JSON.stringify({ id: `speed_${++seq}`, ...payload })}\n`)
  })
}
const calculatorPids = () => spawnSync('pgrep', ['-x', 'Calculator'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number)
const findNode = (n, pred) => { if (!n) return null; if (pred(n)) return n; for (const c of n.children || []) { const hit = findNode(c, pred); if (hit) return hit } return null }

// ── Gates: nothing below talks to a model until these pass. ──
if (calculatorPids().length) stop(3, 'Calculator is already open (yours?). Close it and run again; the bench opens and closes its own.')
const diag = await ensureDaemon(ask).catch((e) => stop(3, `helper: ${e.message}`))
const perms = diag.permissions ?? diag
if (perms.accessibility === false || perms.screenRecording === false) stop(3, `helper lacks macOS permissions: ${JSON.stringify({ accessibility: perms.accessibility, screenRecording: perms.screenRecording })}`)

// ── Isolated layout: <out>/forsion/{config.json, plugins/, tangu/} like the live harness ──
const shared = path.join(OUT, 'forsion'), tangu = path.join(shared, 'tangu'), workspace = path.join(OUT, 'workspace')
for (const d of [tangu, workspace, path.join(OUT, 'talk'), path.join(OUT, 'userData')]) fs.mkdirSync(d, { recursive: true })
const plugin = path.join(shared, 'plugins', 'tangu-computer-use')
fs.cpSync(BASE, plugin, { recursive: true, filter: (p) => !p.split('/').some((x) => ['.git', 'node_modules'].includes(x)) })
for (const rel of ['tangu-plugins/computer-use/dist', 'skills']) {
  fs.rmSync(path.join(plugin, rel), { recursive: true, force: true })
  fs.cpSync(path.join(root, rel), path.join(plugin, rel), { recursive: true })
}
// Same helper as the installed one, or the engine would replace it and the user's permissions would go with it.
if (spawnSync(process.execPath, [path.join(plugin, 'scripts/setup-helper.mjs'), '--check'], { stdio: 'ignore' }).status !== 0) {
  stop(3, `the helper sealed in ${BASE} is not the one installed at ${diag.helperAppPath || process.env.PI_COMPUTER_USE_HELPER_APP_PATH || '/Applications/tangu-computer-use.app'} `
    + '(setup-helper --check). The engine would replace the installed helper and its Accessibility / Screen Recording grants. '
    + 'Point --base-plugin at the bundle that installed it, or update the helper and grant the permissions again first.')
}
fs.cpSync(path.join(root, 'addons/freefall'), path.join(shared, 'plugins', 'computer-use-freefall'), { recursive: true })
// The native helper stub: prints what the real helper prints after the person submits on the bar; logs what Node tells it.
const stub = path.join(OUT, 'talk-stub.mjs')
fs.writeFileSync(stub, `import fs from 'node:fs'
import { createInterface } from 'node:readline'
const req = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(OUT, 'talk-request.json'))}, 'utf8'))
const log = (o) => fs.appendFileSync(req.log, JSON.stringify({ at: Date.now(), ...o }) + '\\n')
const say = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); log({ out: o }) }
createInterface({ input: process.stdin }).on('line', (line) => { try { log({ in: JSON.parse(line) }) } catch { log({ raw: line }) } })
process.stdin.on('end', () => process.exit(0))
say({ type: 'ready' })
setTimeout(() => say({ type: 'submit', turn: 1, mode: 'act', text: req.text, ...req.front }), 300)
`)
const talkKey = path.join(plugin, 'prebuilt/macos', process.arch, 'talk-key')
fs.rmSync(talkKey, { force: true })
fs.writeFileSync(talkKey, `#!/bin/sh\nexec '${process.execPath}' '${stub}' "$@"\n`, { mode: 0o755 })

// Model credentials: only the provider entries the legs need, copied from the dev config (never printed).
const devConfig = JSON.parse(fs.readFileSync(DEV_CONFIG, 'utf8'))
const DEFAULT_MODEL = opt('default-model', devConfig.cloud?.defaultModel || '')
const wanted = new Set([...LEGS.filter((m) => m !== 'default'), DEFAULT_MODEL].filter(Boolean).map((m) => m.split('/')[0]))
const providers = (devConfig.providers || []).filter((p) => wanted.has(p.providerId))
const secrets = providers.map((p) => p.apiKey).filter((k) => typeof k === 'string' && k.length > 8)
const configFile = path.join(shared, 'config.json')
fs.writeFileSync(configFile, JSON.stringify({ providers, plugins: { global: { 'computer-use': { __enabled: true, freefall_preauth: false } } } }, null, 2), { mode: 0o600 })
// Full-auto for the plugin's task folder (runs.start reads project defaults keyed by realpath(cwd)).
const projects = {}
for (const id of ['computer-use', 'tangu-computer-use']) {
  const cwd = path.join(tangu, 'plugin-data', id, 'desktop-tasks')
  fs.mkdirSync(cwd, { recursive: true })
  projects[fs.realpathSync(cwd)] = { approvalMode: 'full-auto' }
}
fs.writeFileSync(path.join(tangu, 'project-settings.json'), JSON.stringify({ version: 1, projects }, null, 2))

// ── Engine ──
const port = await new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
const base = `http://127.0.0.1:${port}`, TOKEN = randomUUID(), engineLog = path.join(OUT, 'engine.log')
const needAuth = [...wanted].some((p) => ['codex', 'xai'].includes(p))
const authLink = path.join(shared, 'provider-auth.json')
if (needAuth) fs.symlinkSync(AUTH, authLink)
const env = { ...process.env, TANGU_HOME: tangu, TANGU_DEFAULT_WORKSPACE: workspace, TANGU_BROWSER_EXTENSION: '0', TANGU_BROWSER_CDP: 'off',
  FORSION_DESKTOP_CONFIG: path.join(OUT, 'userData', 'tangu-desktop-config.json'), TANGU_LLM_DEBUG: '1', TANGU_HARNESS_QUIET: '1' }
delete env.TANGU_MODEL
const engine = spawn(process.execPath, [path.join(ENGINE, 'dist/standalone/main.js'), '--port', String(port), '--host', '127.0.0.1',
  '--data-dir', path.join(tangu, 'state.db'), '--sandbox', 'auto', '--cloud-url', 'http://127.0.0.1:9', '--token', TOKEN,
  ...(DEFAULT_MODEL ? ['--model', DEFAULT_MODEL] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] })
engine.stdout.on('data', (d) => fs.appendFileSync(engineLog, d)); engine.stderr.on('data', (d) => fs.appendFileSync(engineLog, d))
let engineExit = null; engine.once('exit', (code) => { engineExit = code })
const api = async (p, init = {}) => {
  const r = await fetch(base + p, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(init.headers || {}) } })
  const text = await r.text(); let body; try { body = JSON.parse(text) } catch { body = text }
  return { status: r.status, body }
}
const post = (p, body) => api(p, { method: 'POST', body: JSON.stringify(body) })
function cleanup() {
  try { engine.kill('SIGTERM') } catch {}
  fs.rmSync(authLink, { force: true })
  // The copied keys never outlive the bench.
  try { const c = JSON.parse(fs.readFileSync(configFile, 'utf8')); for (const p of c.providers || []) p.apiKey = ''; fs.writeFileSync(configFile, JSON.stringify(c, null, 2)) } catch {}
  for (const pid of calculatorPids().filter((p) => ours.has(p))) { try { process.kill(pid) } catch {} }
}
const ours = new Set()
process.on('SIGINT', () => { cleanup(); process.exit(130) })

let models = []
try {
  for (let i = 0; i < 120 && engineExit === null; i++) { if ((await fetch(`${base}/health`).catch(() => null))?.ok) break; await sleep(500) }
  if (engineExit !== null) throw Error(`engine exited (${engineExit}); see ${engineLog}`)
  const list = (await api('/agent/models')).body
  models = (Array.isArray(list) ? list : list?.models || []).map((m) => m.id)
} finally { if (needAuth) fs.rmSync(authLink, { force: true }) }
const missing = [...LEGS.filter((m) => m !== 'default'), DEFAULT_MODEL].filter((m) => m && !models.includes(m))
if (missing.length) { cleanup(); stop(4, `engine did not load ${missing.join(', ')} (no credentials here?)`) }

const plugins = (await api('/agent/plugins')).body?.plugins || []
const cu = plugins.find((p) => /computer-use/.test(p.id) && !/freefall/.test(p.id))
if (!cu) { cleanup(); stop(4, 'Computer Use plugin did not load in the isolated home') }
await api(`/agent/plugins/${cu.id}/enabled`, { method: 'PUT', body: JSON.stringify({ enabled: true }) })
let route = null
for (const owner of [...new Set([cu.id, 'computer-use', 'tangu-computer-use'])]) {
  const probe = await post(`/extensions/${owner}/${cu.id}/assist`, { op: 'poll', id: 'none' })
  if (probe.status !== 404) { route = `/extensions/${owner}/${cu.id}/assist`; break }
}
if (!route) { cleanup(); stop(4, 'no /assist route on the Computer Use plugin') }

const sql = (q) => JSON.parse(execFileSync('sqlite3', ['-readonly', '-json', path.join(tangu, 'state.db'), q], { encoding: 'utf8' }) || '[]')
const runIds = () => new Set(sql('select id from agent_runs').map((r) => r.id))
const readDisplay = async (calc, win) => {
  const look = await ask({ cmd: 'look', pid: calc.pid, windowId: win.windowId, includeImage: false })
  // The result line carries the AX identifier "StandardInputView;value:<n>" (the newest one is last); the first
  // static text can be the expression ("12×34+56" reads as 123456), so it is only the fallback.
  const labelled = []
  const walk = (n) => { if (!n) return; if (typeof n.identifier === 'string' && n.identifier.startsWith('StandardInputView;value:')) labelled.push(n.identifier); for (const c of n.children || []) walk(c) }
  walk(look.outline)
  if (labelled.length) return labelled.at(-1).slice('StandardInputView;value:'.length).replace(/[^\d.-]/g, '')
  return String(findNode(look.outline, (n) => n.role === 'AXStaticText' && n.value)?.value ?? '').replace(/[^\d.-]/g, '')
}

// ── Trials ──
const trials = []
try {
  for (const leg of LEGS) {
    const set = await api(`/agent/plugins/${cu.id}/settings?scope=global`, { method: 'PUT', body: JSON.stringify({ patch: { freefall_model: leg === 'default' ? '' : leg } }) })
    if (set.status !== 200) throw Error(`could not set freefall_model: ${JSON.stringify(set.body)}`)
    for (let n = 1; n <= RUNS; n++) {
      const foreign = calculatorPids().filter((p) => !ours.has(p))
      if (foreign.length) throw Error('someone opened Calculator during the bench; stopping')
      const { calc, win } = await freshCalculator(ask)
      ours.add(calc.pid)
      const log = path.join(OUT, 'talk', `${leg.replace(/\W+/g, '_')}-${n}.jsonl`)
      fs.writeFileSync(path.join(OUT, 'talk-request.json'), JSON.stringify({ log, text: TEXT,
        front: { bundle: calc.bundleId, pid: calc.pid, app: calc.name || calc.appName || 'Calculator', title: win.title || '' } }))
      const before = runIds(), t0 = Date.now()
      const opened = await post(route, { op: 'open', kind: 'talk', locale: 'en' })
      if (!opened.body?.id) throw Error(`assist open: ${JSON.stringify(opened.body)}`)
      let fresh = [], done = false
      while (!done && Date.now() - t0 < TIMEOUT) {
        await sleep(1500)
        await post(route, { op: 'poll', id: opened.body.id })
        fresh = sql('select id, model_id, status, session_id from agent_runs').filter((r) => !before.has(r.id))
        const told = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
        const ended = told.some((e) => e.in?.type === 'task' && BAR_END.includes(e.in.state))
        done = (fresh.length && fresh.every((r) => TERMINAL.has(r.status)) && ended) || (fresh.length && fresh.every((r) => TERMINAL.has(r.status)) && Date.now() - t0 > 20_000)
      }
      const display = await readDisplay(calc, win).catch(() => '?')
      await post(route, { op: 'close', id: opened.body.id })
      try { process.kill(calc.pid) } catch {}
      for (let i = 0; i < 40 && calculatorPids().includes(calc.pid); i++) await sleep(150)
      const told = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
      const submitAt = told.find((e) => e.out?.type === 'submit')?.at
      const endAt = told.find((e) => e.in?.type === 'task' && BAR_END.includes(e.in.state))?.at
      const sessions = [...new Set(fresh.map((r) => r.session_id))]
      const approval = sessions.map((s) => { try { return JSON.parse(sql(`select agent_config from chat_sessions where id='${s}'`)[0]?.agent_config || '{}').approvalMode } catch { return '?' } })
      const asked = fresh.length ? sql(`select count(*) n from agent_run_events where type='approval_request' and run_id in (${fresh.map((r) => `'${r.id}'`).join(',')})`)[0].n : 0
      trials.push({ leg, n, runs: fresh, display, wallMs: submitAt && endAt ? endAt - submitAt : null, approval, asked, timedOut: !done,
        endState: told.find((e) => e.in?.type === 'task' && BAR_END.includes(e.in.state))?.in })
      console.log(`${leg} #${n}: ${fresh.map((r) => `${r.model_id}:${r.status}`).join(' ') || 'no run'} display=${display} wall=${trials.at(-1).wallMs}ms`)
    }
  }
} catch (e) { console.error(`STOP ${e.message}`); trials.push({ error: e.message }) } finally { cleanup() }
await sleep(1000)

// ── Numbers: step-timing.py on this bench's own state.db (one definition of "first action", "gap", "total") ──
const timing = JSON.parse(execFileSync('python3', [path.join(root, 'scripts/step-timing.py'), '--json', '--since', '2000-01-01', shared], { encoding: 'utf8' }) || '[]')
const byRun = new Map(timing.map((r) => [r.run, r]))
const med = (xs) => { const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2 }
const rows = []
for (const t of trials.filter((x) => !x.error)) {
  const expected = t.leg === 'default' ? DEFAULT_MODEL : t.leg
  const r = t.runs.length === 1 ? byRun.get(t.runs[0].id) : null
  const why = []
  if (t.timedOut) why.push('timed out')
  if (t.runs.length !== 1) why.push(`${t.runs.length} runs (model retry?)`)
  else {
    if (t.runs[0].status !== 'done') why.push(`status ${t.runs[0].status}`)
    if (t.runs[0].model_id !== expected) why.push(`model ${t.runs[0].model_id}, expected ${expected}`)
  }
  if (!t.approval.every((a) => a === 'full-auto')) why.push(`approval ${t.approval.join('/')}`)
  if (t.asked) why.push(`${t.asked} approval cards`)
  if (!t.display.endsWith(EXPECT)) why.push(`display ${t.display || '(empty)'}, expected ${EXPECT}`)
  if (!r) why.push('no acting call')
  rows.push({ key: `${t.leg}#${t.n}`, name: `${t.leg} run ${t.n}`, ok: why.length === 0, ms: t.wallMs,
    detail: why.length ? why.join('; ') : `first ${r.first.toFixed(1)}s after ${r.rounds} rounds, gaps ${r.gaps.map((g) => g.toFixed(1)).join('/') || '-'}, total ${r.total.toFixed(1)}s, ${r.actions} actions`,
    model: t.runs.map((x) => x.model_id).join(','), first: r?.first ?? null, rounds: r?.rounds ?? null, gaps: r?.gaps ?? [], total: r?.total ?? null,
    actions: r?.actions ?? null, before: r?.before ?? [], wallMs: t.wallMs, display: t.display, output: t.endState?.status || '' })
}
const legs = LEGS.map((leg) => {
  const valid = rows.filter((r) => r.key.startsWith(`${leg}#`) && r.ok)
  return { leg, model: leg === 'default' ? DEFAULT_MODEL : leg, valid: valid.length, of: rows.filter((r) => r.key.startsWith(`${leg}#`)).length,
    first: med(valid.map((r) => r.first)), rounds: med(valid.map((r) => r.rounds)), gap: med(valid.flatMap((r) => r.gaps)),
    total: med(valid.map((r) => r.total)), wall: med(valid.map((r) => r.wallMs)) }
})
const leak = secrets.length ? secrets.reduce((n, k) => n + fs.readFileSync(engineLog, 'utf8').split(k).length - 1, 0) : 0
const s = (x, d = 1) => (x == null ? '-' : x.toFixed(d))
const report = ['# Freefall speed bench', '', `Request: ${TEXT} (expect ${EXPECT})`, `Engine: ${ENGINE}`, `Default model (no modelId): ${DEFAULT_MODEL || '(none)'}`,
  'Runs not pre-authorized, approval full-auto (asserted per run). Times from step-timing.py: model + tool time, approval waits excluded; wall = stub submit → bar told the task ended.', '',
  '| leg | model | valid | to first | rounds | gap | total | wall |', '|---|---|---|---|---|---|---|---|',
  ...legs.map((l) => `| ${l.leg} | ${l.model} | ${l.valid}/${l.of} | ${s(l.first)}s | ${s(l.rounds, 0)} | ${s(l.gap)}s | ${s(l.total)}s | ${s(l.wall == null ? null : l.wall / 1000)}s |`), '',
  ...rows.map((r) => `- ${r.ok ? 'PASS' : 'INVALID'} ${r.key} ${r.model}: ${r.detail}; before: ${r.before.join(' > ') || '(none)'}`),
  ...trials.filter((x) => x.error).map((x) => `- STOPPED: ${x.error}`), '', `Key occurrences in engine.log: ${leak}`]
fs.writeFileSync(path.join(OUT, 'report.md'), report.join('\n') + '\n')
fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ model: LEGS.map((l) => (l === 'default' ? `default=${DEFAULT_MODEL}` : l)).join(' vs '), only: ['freefall-speed'],
  startedAt: STARTED, finishedAt: new Date().toISOString(), reason: null, legs, results: rows }, null, 2))
console.log(report.join('\n'))
console.log(`\nout: ${OUT}`)
process.exit(leak ? 5 : rows.length && rows.every((r) => r.ok) ? 0 : 1)
