#!/usr/bin/env node
/**
 * Two-repo smoke for Freefall pre-authorization: the real engine (createPluginRuns, agentLoop, approval gate, in-memory
 * SQLite) runs this plugin's installAssist and guarded tool declarations (real confirmRequired) with a scripted fake
 * model. Tool bodies are stubs: nothing is sent to any app. The native helper is a stub fed with the events it would send.
 *
 *   node scripts/freefall-engine.smoke.mjs --engine <tangu-agent checkout, built (dist/)>
 *
 * Asserts: (a) with the request, the first call of an owned command tool raises the consent card and the plugin
 * cannot approve it; (b) after consent, ordinary actions raise no card; (c) a high-risk action raises a card with
 * canApprove, renderer routes cannot approve it, the native event approves it through answerApproval and only then
 * it runs with userConfirmedCall; (d) confirmRequired gets a call context with the runId; (e) another run in the same
 * session without the request is not pre-authorized.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const i = process.argv.indexOf('--engine')
const ENGINE = i > 0 ? path.resolve(process.argv[i + 1]) : ''
if (!ENGINE) { console.error('usage: node scripts/freefall-engine.smoke.mjs --engine <tangu-agent checkout>'); process.exit(2) }
const temp = mkdtempSync(path.join(tmpdir(), 'freefall-engine-smoke-'))
process.env.TANGU_HOME = path.join(temp, 'tangu') // before any engine module computes its paths
const D = (p) => import(pathToFileURL(path.join(ENGINE, 'dist', p)).href)
const until = async (fn, label, ms = 10_000) => {
  const t0 = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout: ${label}`); await new Promise((r) => setTimeout(r, 20)) }
}

try {
  // This plugin's code, one bundle (the gate state is shared by assist and the tool wrapper).
  const entry = path.join(temp, 'entry.ts'), outfile = path.join(temp, 'cu.mjs')
  writeFileSync(entry, `export { installAssist, guardAssistTools, engineHasLevels } from ${JSON.stringify(path.join(root, 'src/assist.ts'))}
export { buildToolProvider } from ${JSON.stringify(path.join(root, 'src/tools.ts'))}
export * as G from ${JSON.stringify(path.join(root, 'src/freefallGate.ts'))}
`)
  await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'error',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
  const CU = await import(pathToFileURL(outfile).href)

  const { configureTangu } = await D('seams/runtime.js')
  const { createTanguProfile } = await D('profiles/index.js')
  const { createSqliteHost } = await D('adapters/standalone/sqliteHost.js')
  const { toSqliteDDL } = await D('core/dialectDDL.js')
  const { STANDALONE_SCHEMA } = await D('db/schemaStandalone.js')
  const { runMigration } = await D('db/migrate.js')
  const { query } = await D('core/db.js')
  const { registerPlugin } = await D('plugins/registry.js')
  const { createPluginRuns } = await D('plugins/runs.js')
  const { resolveApproval } = await D('services/approvals.js')
  const { runPreauth, readPreauthConsent } = await D('services/pluginRunPreauth.js')

  // Engine: real in-memory SQLite + real agentLoop + scripted fake model (the engine tests' pattern).
  const USER = 'u1'
  const script = []
  const fakeBrain = {
    llm: {
      resolveModelAndKey: async () => ({ model: { provider: 'test', name: 'test' }, apiKey: 'k', baseUrl: 'b', apiModelId: 'm' }),
      buildProviderPayload: async (o) => ({ messages: o.messages.map((m) => ({ ...m })), tools: o.tools }),
      streamProviderCompletion: async (o) => {
        if (!o.onToken) return { content: 'bg', reasoning: '', toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 }, finishReason: 'stop' }
        // Cards park in the approval tray and the loop keeps calling the model: a step can wait for the test.
        const next = script.shift() ?? { step: say('Done.') }
        if (next.when) await until(next.when, `model step waits: ${next.label}`)
        return next.step
      },
    },
    users: { getUserById: async () => ({ id: USER, username: 'u' }) },
    memory: { getMemory: async () => ({ content: '' }) },
    models: { hasDirectModel: () => false },
  }
  const billing = { canConsumeTokenPoints: async () => ({ ok: true }), consumeTokenPoints: async () => ({ ok: true }), calculateCost: async () => 0, logApiUsage: async () => {} }
  const { host, db } = createSqliteHost({ dataDir: 'memory', localToken: 'x', userId: USER })
  db.exec(toSqliteDDL(STANDALONE_SCHEMA))
  configureTangu({ host, brain: fakeBrain, billing, profile: createTanguProfile({ sandboxMode: 'none', defaultModelId: 'test/model' }) })
  await runMigration()
  await D('services/agentLoop.js') // loaded up front: a first import inside the run would stall the lease poll

  const tool = (n, args) => ({ toolCalls: [{ id: `tc${n}`, type: 'function', function: { name: 'act_ui', arguments: JSON.stringify(args) } }],
    content: '', reasoning: '', usage: { prompt_tokens: 1, completion_tokens: 1 }, finishReason: 'tool_calls' })
  const say = (text) => ({ content: text, reasoning: '', toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 }, finishReason: 'stop' })

  // The window the person spoke in (saved observation = live re-read: the target did not change).
  const Rc = (x, y, w = 40, h = 20) => ({ x, y, w, h })
  const node = (ref, role, title, rect) => ({ ref, role, subrole: '', title, description: '', focused: false, rect, children: [] })
  const outline = { root: { ...node('e0', 'AXWindow', 'Groceries', Rc(0, 0, 800, 600)), children: [node('e1', 'AXButton', 'Bold', Rc(10, 10)), node('e2', 'AXButton', 'Send', Rc(60, 10))] } }
  const notes = { appName: 'Notes', bundleId: 'com.apple.Notes', pid: 42, windowId: 7, windowTitle: 'Groceries' }
  const states = new Map([['s1', { kind: 'desktop', target: notes, outline }]])
  const front = { name: 'Notes', bundle: 'com.apple.Notes', pid: 42, title: 'Groceries' }

  // Real declarations (names, schemas, approval, confirmRequired through the real guard); bodies are stubs.
  const ran = [], contexts = []
  const store = { getScopeSettings: () => ({}), isPluginEnabledSync: () => true }
  const real = CU.buildToolProvider(store)
  const stubbed = { ...real, tools: () => real.tools().map((t) => ({ ...t, execute: async (args, tcx) => { ran.push({ name: t.name, args, userConfirmedCall: !!tcx?.userConfirmedCall }); return 'ok' } })) }
  const guarded = CU.guardAssistTools(stubbed, (id) => states.get(id), async (id) => states.get(id))
  const observed = { ...guarded, id: 'plugin:computer-use', origin: 'plugin', ownerPlugin: 'computer-use',
    tools: () => guarded.tools().map((t) => (t.capabilities?.confirmRequired
      ? { ...t, capabilities: { ...t.capabilities, confirmRequired: (args, call) => { contexts.push(call); return t.capabilities.confirmRequired(args, call) } } }
      : t)) }
  registerPlugin({ id: 'computer-use', name: 'Computer Use', description: 'smoke', defaultEnabled: true, toolProvider: observed })
  const names = observed.tools().map((t) => t.name)

  const engineRuns = createPluginRuns('computer-use', () => true, () => {}, () => names)
  const starts = []
  const runs = { ...engineRuns, start: async (input) => { const r = await engineRuns.start(input); starts.push({ ...input, ...r }); return r } }
  let route, press, settingsNow = {}
  const told = []
  const dispose = CU.installAssist({ sdk: { runs }, paths: { dataDir: path.join(temp, 'data'), pluginDir: path.join(temp, 'plugin') }, log() {},
    registerScopedRoutes: (fn) => fn({ post(_p, h) { route = h } }) },
  (emit) => { press = emit; return Object.assign(() => {}, { send: (m) => told.push(m) }) },
  Date.now, { toolNames: () => names, settings: () => settingsNow, pollMs: 30, addonInstalled: async () => true })
  const post = (body) => route({ user: { userId: USER }, body }, { json: (r) => r })
  const lease = await post({ op: 'open', kind: 'talk', locale: 'en' })
  assert(lease.id, 'assist open')
  // The renderer's poll (events older than 1.5 s end the lease, like a helper after sleep).
  const polled = []
  const keepAlive = setInterval(() => void post({ op: 'poll', id: lease.id }).then((r) => polled.push(r)), 300)

  script.push({ step: tool(1, { stateId: 's1', actions: [{ action: 'press', ref: 'e1' }] }) },
    // The consented first call runs at the next iteration boundary (parked calls settle there), after this one.
    { when: () => readPreauthConsent(USER, 'computer-use') === 'granted', label: 'consent answered', step: tool(2, { stateId: 's1', actions: [{ action: 'press', ref: 'e1' }] }) },
    { step: tool(3, { stateId: 's1', actions: [{ action: 'press', ref: 'e2' }] }) })
  press({ type: 'submit', turn: 1, text: 'make it bold, then send it', mode: 'act', front })
  const voice = await until(() => starts[0], 'voice run started')
  const R1 = voice.runId
  globalThis.dump = async () => { console.error('status', await runs.status(R1, USER).catch((e) => e.message)); console.error('events', (await query('SELECT type, payload FROM agent_run_events WHERE run_id = ?', [R1])).map((r) => r.type + ' ' + String(r.payload).slice(0, 400))); console.error('told', JSON.stringify(told).slice(0, 1500)); console.error('ran', ran, 'contexts', contexts.length, 'polled', JSON.stringify(polled.slice(0, 5))) }
  assert.equal(voice.preauthorizeOwnTools, true, 'the voice run requests pre-authorization (no consent on record yet)')
  assert(voice.toolNames.includes('act_ui') && !voice.toolNames.includes('jev_ui'))

  // (a) consent card on the first owned command call; the plugin cannot approve it.
  const consent = await until(async () => (await runs.approvals(R1, USER)).find((a) => a.reason?.kind === 'consent'), 'consent card')
  assert.equal(consent.canApprove, false, '(a) consent: canApprove false')
  await assert.rejects(runs.answerApproval(R1, USER, consent.approvalId, 'approve', { source: 'native-gesture' }), /cannot be approved by this plugin/, '(a) plugin approve refused')
  assert.equal(ran.length, 0, '(a) nothing ran before consent')
  resolveApproval(consent.approvalId, { action: 'approve' }, R1) // the person agrees on the card in Forsion
  await until(() => readPreauthConsent(USER, 'computer-use') === 'granted', 'consent recorded')
  console.log('PASS (a) first owned command call raised the consent card; the plugin could not approve it')

  // (b) ordinary actions after consent: no card.
  const e1 = (r) => JSON.stringify(r.args ?? r.arguments).includes('e1')
  await until(() => ran.filter(e1).length >= 2, 'two ordinary presses ran')
  const cards = (await query("SELECT payload FROM agent_run_events WHERE run_id = ? AND type = 'approval_request'", [R1])).map((r) => JSON.parse(r.payload))
  assert.equal(cards.filter(e1).length, 1, '(b) the only card for an ordinary press is the consent card')
  assert.equal(ran[0].userConfirmedCall, false, '(b) the press after consent ran on the pre-authorization, with no card')
  console.log('PASS (b) after consent, ordinary actions ran without a card')

  // (c) high risk: canApprove, renderer cannot approve, native event approves through answerApproval.
  const risky = await until(async () => (await runs.approvals(R1, USER)).find((a) => a.reason?.kind !== 'consent'), 'high-risk card')
  assert.equal(risky.canApprove, true, '(c) canApprove')
  for (const body of [{ op: 'approve', id: lease.id, approvalId: risky.approvalId }, { op: 'companion', id: lease.id, type: 'approve', turn: 1, text: risky.approvalId }]) {
    const r = await post(body)
    assert(r.error, `(c) renderer route refused: ${JSON.stringify(r)}`)
  }
  await new Promise((r) => setTimeout(r, 100))
  assert(!ran.some((r) => !e1(r)), '(c) not run while waiting')
  assert((await runs.approvals(R1, USER)).some((a) => a.approvalId === risky.approvalId), '(c) the card is still waiting after the renderer posts')
  const shown = await until(() => told.find((m) => m.type === 'confirm' && m.id === risky.approvalId), 'native bar shows the card')
  press({ type: 'approve', turn: 1, id: shown.id })
  const sent = await until(() => ran.find((r) => !e1(r)), 'approved press ran')
  assert.equal(sent.userConfirmedCall, true, '(c) ran with userConfirmedCall')
  const by = (await query("SELECT payload FROM agent_run_events WHERE run_id = ? AND type = 'approval_result'", [R1])).map((r) => JSON.parse(r.payload)).find((p) => p.approvalId === risky.approvalId)
  assert.equal(by?.by?.via, 'plugin', '(c) answered through answerApproval')
  await until(async () => (await runs.status(R1, USER)).status === 'done', 'voice run done')
  console.log('PASS (c) high-risk card: canApprove true, renderer routes refused, native approve via answerApproval, ran with userConfirmedCall')

  // (d) confirmRequired got the call context with the run id; no handshake deadlock.
  assert(contexts.length >= 3 && contexts.every((c) => c?.runId === R1), `(d) contexts: ${JSON.stringify(contexts)}`)
  assert.equal(CU.G.engineLacksCallContext(), false)
  console.log('PASS (d) confirmRequired received the call context with the runId')

  // (e) same session, a run without the request: not pre-authorized (its own approval setting asks).
  script.push({ step: tool(4, { stateId: 's1', actions: [{ action: 'press', ref: 'e1' }] }) })
  const R2 = '33333333-3333-4333-8333-333333333333'
  await engineRuns.start({ userId: USER, prompt: 'again', cwd: voice.cwd, sessionId: voice.sessionId, requestId: R2, toolNames: ['act_ui'], title: 'Computer Use' })
  assert.equal(runPreauth(R2), undefined, '(e) not registered')
  const plain = await until(async () => (await runs.approvals(R2, USER))[0], 'card in the plain run')
  assert.notEqual(plain.reason?.kind, 'consent')
  assert.equal(ran.length, 3, '(e) the ordinary press waits for approval')
  await runs.answerApproval(R2, USER, plain.approvalId, 'reject')
  await until(async () => ['done', 'failed'].includes((await runs.status(R2, USER)).status), 'plain run ended')
  console.log('PASS (e) another run in the same session without the request is not pre-authorized')

  // (f) "Never ask" on an engine with consent levels: the run requests 'all'; its first must-confirm call brings the
  // all-level consent card (its own text on the bar); agreed in Forsion, that call runs with no card of its own.
  // Switching away withdraws only the all level at the next task.
  assert(CU.engineHasLevels(runs), '(f) the runs API this plugin gets has consent levels')
  settingsNow = { freefall_approval: 'none' }
  script.push({ step: tool(5, { stateId: 's1', actions: [{ action: 'press', ref: 'e2' }] }) })
  const ranBefore = ran.length
  press({ type: 'submit', turn: 2, text: 'send it', mode: 'act', front })
  const allRun = await until(() => starts[1], 'never-ask run started')
  assert.equal(allRun.preauthorizeOwnTools, 'all', '(f) requests the all level')
  const allCard = await until(async () => (await runs.approvals(allRun.runId, USER)).find((a) => a.reason?.kind === 'consent'), 'all-level consent card')
  assert.match(String(allCard.previewI18n?.key), /ConsentAll$/, '(f) the all-level card')
  await until(() => told.find((m) => m.type === 'consent' && m.level === 'all'), 'bar shows the all-level text')
  assert.equal(ran.length, ranBefore, '(f) nothing sent before the consent')
  const before = ran.length
  resolveApproval(allCard.approvalId, { action: 'approve' }, allRun.runId) // the person agrees on the card in Forsion
  await until(() => readPreauthConsent(USER, 'computer-use') === 'granted-all', 'all level recorded')
  const sentAll = await until(() => ran.slice(before).find((r) => !e1(r)), 'send ran at the all level')
  assert.equal(sentAll.userConfirmedCall, false, '(f) no card of its own')
  await until(async () => (await runs.status(allRun.runId, USER)).status === 'done', 'never-ask run done')
  const allAsks = (await query("SELECT payload FROM agent_run_events WHERE run_id = ? AND type = 'approval_request'", [allRun.runId])).length
  assert.equal(allAsks, 1, '(f) the consent card was the only card')
  settingsNow = {}
  press({ type: 'submit', turn: 3, text: 'look', mode: 'act', front })
  const after = await until(() => starts[2], 'next run started')
  assert.equal(after.preauthorizeOwnTools, true, '(f) back to the standard request')
  assert.equal(readPreauthConsent(USER, 'computer-use'), 'granted', '(f) only the all level was withdrawn')
  await until(async () => (await runs.status(after.runId, USER)).status === 'done', 'next run done')
  console.log('PASS (f) never ask: requested the all level, all-level consent card with its own bar text, the agreed call ran without a card; switching away withdrew only the all level')

  clearInterval(keepAlive)
  await dispose()
  console.log('PASS engine smoke: real createPluginRuns + agentLoop + approval gate with this plugin\'s assist and guarded tools')
  process.exitCode = 0
} catch (e) {
  console.error(e)
  await globalThis.dump?.().catch(() => {})
  process.exitCode = 1
} finally {
  rmSync(temp, { recursive: true, force: true })
  setTimeout(() => process.exit(process.exitCode ?? 1), 200).unref()
}
