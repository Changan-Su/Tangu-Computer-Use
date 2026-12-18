#!/usr/bin/env node
// Freefall doctor: walks the companion chain of one Forsion home, read-only, and says where it breaks.
//
//   node scripts/freefall-doctor.mjs [--home ~/.forsion-dev] [--user-data <desktop userData>] [--log <desktop stdout log>] [--open]
//
// Checks, in the order the chain needs them:
//   1. bundle: parent plugin version, engine half built, talk-key present / executable / signed / newer than its source, `--check` runs
//   2. add-on: manifest (apiVersion 2, extends tangu-computer-use, minVersion met), the view and slot it hooks are in the parent
//   3. desktop: "Plugin add-ons" switch, renderer storage per origin (disabled plugins, Original only, hold, host checkup,
//      and whether the Controlled window view was ever opened and closed with the slot seen)
//   4. engine: process for this home, Computer Use enabled / active, /assist route answers, Freefall settings, consent file
//   5. processes: talk-key, the helper serving this home's socket (and whether it still runs a replaced binary), helper permissions
//   6. --open (opt-in): opens a companion lease on the engine like the panel does, waits for talk-key's ready, closes it.
//      While it is open (about a second) ⌃⌥Space is live: run it when nobody is pressing it.
// The engine token is taken from the engine's own environment and never printed. Nothing is written anywhere.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connect } from 'node:net'

const args = process.argv.slice(2)
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const HOME = path.resolve((opt('--home') ?? '~/.forsion-dev').replace(/^~(?=\/|$)/, os.homedir()))
const tilde = (p) => String(p).split(os.homedir()).join('~')
let failed = 0
const say = (level, what, detail = '') => {
  if (level === 'fail') failed++
  console.log(`${level.padEnd(4)} ${what}${detail ? ': ' + tilde(detail) : ''}`)
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined } }
const semver = (v) => String(v ?? '').split('.').map((n) => parseInt(n, 10) || 0)
const atLeast = (have, want) => { const a = semver(have), b = semver(want); for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); return true }
const run = (cmd, argv) => spawnSync(cmd, argv, { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024 })

console.log(`Freefall doctor · home ${tilde(HOME)}`)

// 1. bundle
const BUNDLE = path.join(HOME, 'plugins', 'tangu-computer-use')
const parent = readJson(path.join(BUNDLE, 'manifest.json'))
if (!parent) say('fail', 'parent plugin', `no manifest in ${BUNDLE}`)
else say('ok', 'parent plugin', `${parent.id} ${parent.version}`)
const engineHalf = path.join(BUNDLE, 'tangu-plugins', 'computer-use', 'dist', 'index.js')
say(fs.existsSync(engineHalf) ? 'ok' : 'fail', 'engine half built', engineHalf)
const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
const talkKey = path.join(BUNDLE, 'prebuilt', 'macos', arch, 'talk-key')
const source = path.join(BUNDLE, 'native', 'macos', 'talk_key.swift')
if (!fs.existsSync(talkKey)) say('fail', 'talk-key', `missing ${talkKey} (prebuilt is local-only: npm run build:native, then install again)`)
else {
  let exec = true
  try { fs.accessSync(talkKey, fs.constants.X_OK) } catch { exec = false }
  say(exec ? 'ok' : 'fail', 'talk-key executable', talkKey)
  const sig = run('codesign', ['-dv', talkKey]).stderr ?? ''
  const field = (k) => sig.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]
  say(field('Identifier') ? 'ok' : 'fail', 'talk-key signature', `${field('Identifier') ?? 'unsigned'} · ${field('TeamIdentifier') && field('TeamIdentifier') !== 'not set' ? 'team ' + field('TeamIdentifier') : field('Signature') ?? '?'}`)
  const built = fs.statSync(talkKey).mtime
  const src = fs.existsSync(source) ? fs.statSync(source).mtime : undefined
  if (src) say(built >= src ? 'ok' : 'warn', 'talk-key newer than its source', `built ${built.toISOString()} · source ${src.toISOString()}`)
  const check = run(talkKey, ['--check'])
  say(check.status === 0 ? 'ok' : 'fail', 'talk-key --check', check.status === 0 ? 'starts and exits 0' : `exit ${check.status ?? check.signal ?? check.error?.code}`)
}

// 2. add-on
const ADDON = path.join(HOME, 'plugins', 'computer-use-freefall')
const addon = readJson(path.join(ADDON, 'manifest.json'))
if (!addon) say('fail', 'Freefall add-on', `no manifest in ${ADDON}`)
else {
  const ext = [addon.extends].flat().map((e) => (typeof e === 'string' ? { id: e } : e ?? {}))
  const base = ext.find((e) => e.id === 'tangu-computer-use')
  say(addon.id === 'computer-use-freefall' && addon.apiVersion === 2 && base ? 'ok' : 'fail', 'Freefall add-on manifest',
    `${addon.id} ${addon.version} · apiVersion ${addon.apiVersion} · extends ${ext.map((e) => e.id).join(',') || 'nothing'}`)
  if (base?.minVersion) say(atLeast(parent?.version, base.minVersion) ? 'ok' : 'fail', 'parent version meets minVersion', `${parent?.version} ≥ ${base.minVersion}`)
  const main = fs.readFileSync(path.join(ADDON, addon.main || 'main.js'), 'utf8')
  const parentMain = fs.existsSync(path.join(BUNDLE, 'main.js')) ? fs.readFileSync(path.join(BUNDLE, 'main.js'), 'utf8') : ''
  const view = main.match(/ctx\.base\.view\(['"]([^'"]+)['"]\)/)?.[1]
  const selector = main.match(/\.insert\(['"](\[data-cu-assist-slot\])['"]/)?.[1]
  const viewId = parentMain.match(/const VIEW_ID = ['"]([^'"]+)['"]/)?.[1]
  say(view && view === viewId ? 'ok' : 'fail', 'add-on hooks a parent view', `add-on view '${view}' · parent registers '${viewId}'`)
  say(selector && /slot\.dataset\.cuAssistSlot\s*=/.test(parentMain) ? 'ok' : 'fail', 'parent draws the slot',
    'the "Enable companion" button sits in [data-cu-assist-slot], drawn only in the main window\'s Controlled window view')
}

// 3. desktop
const userDataCandidates = opt('--user-data') ? [opt('--user-data')]
  : ['forsion-desktop' + (path.basename(HOME).endsWith('-dev') ? '-dev' : ''), 'Forsion', 'forsion']
    .map((n) => path.join(os.homedir(), 'Library', 'Application Support', n))
const userData = userDataCandidates.find((d) => fs.existsSync(path.join(d, 'tangu-desktop-config.json')))
if (!userData) say('warn', 'desktop userData', `none of ${userDataCandidates.join(', ')} has tangu-desktop-config.json (pass --user-data)`)
else {
  const cfg = readJson(path.join(userData, 'tangu-desktop-config.json'))
  say(cfg?.pluginAddonsEnabled === true ? 'ok' : cfg?.pluginAddonsEnabled === false ? 'fail' : 'warn', 'Plugin add-ons switch',
    `pluginAddonsEnabled = ${cfg?.pluginAddonsEnabled} in ${userData}`)
  let store
  try { store = localStorage(path.join(userData, 'Local Storage', 'leveldb')) } catch (e) { say('warn', 'renderer storage', `unreadable: ${e.message}`) }
  for (const [origin, kv] of store ?? []) {
    const has = (k) => kv.has(k)
    if (![...kv.keys()].some((k) => k.startsWith('forsion.pluginAddons.') || k === 'amadeus.plugins.disabled' || k === 'forsion.addonAnchors.v1')) continue
    const disabled = JSON.parse(kv.get('amadeus.plugins.disabled') ?? '[]')
    const off = disabled.filter((id) => id === 'tangu-computer-use' || id === 'computer-use-freefall')
    say(off.length ? 'fail' : 'ok', `${origin} plugin switches`, off.length ? `turned off: ${off.join(', ')}` : 'neither Computer Use nor Freefall is turned off')
    const original = JSON.parse(kv.get('forsion.pluginAddons.v1') ?? '{}')?.originalOnly ?? []
    say(original.includes('tangu-computer-use') ? 'fail' : 'ok', `${origin} Original only`, original.includes('tangu-computer-use') ? 'on for Computer Use: its add-ons are stopped' : 'off')
    if (has('forsion.pluginAddons.hold.computer-use-freefall')) say('fail', `${origin} add-on held`, kv.get('forsion.pluginAddons.hold.computer-use-freefall'))
    const checked = JSON.parse(kv.get('forsion.pluginAddons.checked.v1.computer-use-freefall') ?? 'null')
    if (checked) say(['running', 'not-shown', 'waiting', 'unchecked'].includes(checked.state) ? 'ok' : 'warn', `${origin} host checkup`,
      `${checked.state} (add-on ${checked.addonVersion} on ${checked.baseVersion}, ${new Date(checked.at).toISOString()})`)
    const anchors = JSON.parse(kv.get('forsion.addonAnchors.v1') ?? 'null')?.entries ?? {}
    const slot = Object.entries(anchors).find(([k]) => k.includes('computer-use-freefall') && k.endsWith('[data-cu-assist-slot]'))?.[1]
    say(slot?.confirmed?.includes(parent?.version) ? 'ok' : 'warn', `${origin} Controlled window opened`,
      slot ? `slot seen on ${slot.confirmed.join(', ') || 'no version'}; ${slot.streak} opens since without it (written when the view closes)`
        : 'never opened and closed here with Freefall on (the record is written when the view closes)')
  }
}

// 4. engine
const ps = run('ps', ['-axww', '-o', 'pid=,lstart=,command=']).stdout ?? ''
const engineLine = ps.split('\n').find((l) => /standalone\/main\.js/.test(l) && l.includes(`--data-dir ${path.join(HOME, 'tangu')}`))
const enginePid = engineLine?.trim().split(/\s+/)[0]
const port = engineLine?.match(/--port (\d+)/)?.[1]
say(enginePid ? 'ok' : 'fail', 'engine for this home', enginePid ? `pid ${enginePid}, port ${port}, ${engineLine.match(/node (\S+)/)?.[1] ?? ''}` : 'not running (start the desktop app)')
const engineCfg = readJson(path.join(HOME, 'config.json'))?.plugins?.global?.['computer-use'] ?? {}
say('info', 'Freefall settings', `allow acting directly ${engineCfg.freefall_preauth ?? 'default (on)'} · voice task model ${engineCfg.freefall_model || 'empty (catalog match, else the default model)'}`)
say('info', 'consent', fs.existsSync(path.join(HOME, 'tangu', 'plugin-preauth-consent.json')) ? 'a consent file exists' : 'not given yet (asked once, on a card in Forsion)')
let assist
const token = enginePid ? (run('ps', ['eww', '-o', 'command=', '-p', enginePid]).stdout ?? '').split(' ').find((e) => e.startsWith('TANGU_LOCAL_TOKEN='))?.slice(18) : undefined
const api = async (p, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: r.status, body: await r.json().catch(() => undefined) }
}
if (enginePid && !token) say('warn', 'engine API', 'no local token in the engine environment')
if (enginePid && token) {
  const list = (await api('/agent/plugins').catch(() => ({ body: undefined }))).body?.plugins ?? []
  const cu = list.find((p) => p.id === 'computer-use')
  say(cu?.enabled && cu?.active ? 'ok' : 'fail', 'Computer Use in the engine', cu ? `${cu.version} enabled ${cu.enabled} active ${cu.active}` : 'not listed')
  for (const owner of ['tangu-computer-use', 'computer-use']) {
    const probe = await api(`/extensions/${owner}/computer-use/assist`, { op: 'poll', id: 'none' }).catch(() => ({ status: 0 }))
    if (probe.status !== 404 && probe.status !== 0) { assist = `/extensions/${owner}/computer-use/assist`; break }
  }
  say(assist ? 'ok' : 'fail', '/assist route', assist ?? 'not mounted')
}

// 5. processes
const talkProcs = ps.split('\n').filter((l) => /prebuilt\/macos\/[^/]+\/talk-key/.test(l))
say(talkProcs.length ? 'ok' : 'info', 'talk-key running', talkProcs.length ? talkProcs.map((l) => l.trim().split(/\s+/)[0]).join(', ')
  : 'no (it starts when "Enable companion" is turned on and stops when the lease ends)')
const sock = opt('--socket') ?? (fs.existsSync(path.join(HOME, 'cu', 'bridge.sock')) ? path.join(HOME, 'cu', 'bridge.sock')
  : path.join(os.homedir(), 'Library', 'Caches', 'tangu-computer-use', 'bridge.sock'))
const helper = ps.split('\n').find((l) => l.includes('MacOS/bridge serve') && l.includes(sock))
if (!helper) say('info', 'helper', `nothing serving ${sock} (the plugin starts it on first use)`)
else {
  const pid = helper.trim().split(/\s+/)[0]
  const exe = (run('lsof', ['-p', pid, '-Fn', '-a', '-d', 'txt']).stdout ?? '').split('\n').find((l) => l.startsWith('n') && l.endsWith('/MacOS/bridge'))?.slice(1)
  say(exe && !exe.includes('/.tangu-computer-use-install-') ? 'ok' : 'warn', 'helper binary', `pid ${pid} runs ${exe ?? '?'}${exe?.includes('/.tangu-computer-use-install-') ? ' (a replaced copy: restart the helper)' : ''}`)
  const perm = await helperAsk(sock, { cmd: 'permissionStatus' }).catch((e) => ({ error: e.message }))
  say(perm.accessibility && perm.screenRecordingPreflight ? 'ok' : 'warn', 'helper permissions',
    perm.error ?? `accessibility ${perm.accessibility} · screen recording ${perm.screenRecordingPreflight}`)
}

// 6. --open
if (args.includes('--open')) {
  if (!assist) say('fail', 'open companion', 'no /assist route')
  else {
    const t0 = Date.now()
    const opened = await api(assist, { op: 'open', kind: 'talk', locale: 'en' })
    if (!opened.body?.id) say('fail', 'open companion', `engine answered ${opened.status} ${JSON.stringify(opened.body)}`)
    else {
      let ready = false, error
      while (!ready && !error && Date.now() - t0 < 5_000) {
        await new Promise((r) => setTimeout(r, 100))
        const r = await api(assist, { op: 'poll', id: opened.body.id })
        if (r.body?.error) error = r.body.error
        ready = (r.body?.events ?? []).some((e) => e.type === 'ready')
      }
      const tk = (run('ps', ['-axww', '-o', 'pid=,command=']).stdout ?? '').split('\n').find((l) => /prebuilt\/macos\/[^/]+\/talk-key/.test(l))
      await api(assist, { op: 'close', id: opened.body.id }).catch(() => {})
      say(ready ? 'ok' : 'fail', 'open companion', ready ? `talk-key ready after ${Date.now() - t0} ms (pid ${tk?.trim().split(/\s+/)[0] ?? '?'}), closed again` : `no ready within 5 s${error ? ' · ' + error : ''}`)
    }
  }
}

// Optional: lines of a desktop stdout log that mention the chain.
if (opt('--log')) {
  const lines = fs.readFileSync(opt('--log'), 'utf8').split('\n')
    // Paths are left out of the match: the checkout itself may be named after Freefall.
    .filter((l) => /computer-use|freefall|assist|talk-key|addon|拓展/i.test(l.replace(/\S*\/\S*/g, ''))).slice(-20)
  say('info', 'log lines', lines.length ? '' : 'none')
  for (const l of lines) console.log('     ' + tilde(l).slice(0, 240))
}
process.exit(failed ? 1 : 0)

function helperAsk(socket, payload) {
  return new Promise((resolve, reject) => {
    const s = connect(socket); let buf = ''
    const timer = setTimeout(() => { s.destroy(); reject(Error('helper timeout')) }, 5_000)
    s.on('error', (e) => { clearTimeout(timer); reject(e) })
    s.on('data', (d) => {
      buf += d; const nl = buf.indexOf('\n'); if (nl < 0) return
      clearTimeout(timer); s.end()
      const m = JSON.parse(buf.slice(0, nl)); m.ok ? resolve(m.result) : reject(Error(m.error?.message ?? 'helper error'))
    })
    s.write(JSON.stringify({ id: 'doctor_1', ...payload }) + '\n')
  })
}

// Chromium Local Storage is a leveldb: newest value per key across the tables (.ldb) and the write-ahead log (.log).
function localStorage(dir) {
  const varint = (b, i) => { let r = 0, s = 0, c; do { c = b[i++]; r += (c & 0x7f) * 2 ** s; s += 7 } while (c >= 0x80); return [r, i] }
  const snappy = (b) => {
    let [n, i] = varint(b, 0); const out = Buffer.alloc(n); let o = 0
    while (i < b.length) {
      const t = b[i++], k = t & 3
      if (k === 0) {
        let len = t >> 2
        if (len >= 60) { const nb = len - 59; len = b.readUIntLE(i, nb); i += nb }
        len += 1; b.copy(out, o, i, i + len); o += len; i += len; continue
      }
      let len, off
      if (k === 1) { len = ((t >> 2) & 7) + 4; off = ((t >> 5) << 8) | b[i++] } else if (k === 2) { len = (t >> 2) + 1; off = b.readUInt16LE(i); i += 2 } else { len = (t >> 2) + 1; off = b.readUInt32LE(i); i += 4 }
      for (let j = 0; j < len; j++, o++) out[o] = out[o - off]
    }
    return out
  }
  const block = (d, off, size) => (d[off + size] === 1 ? snappy(d.subarray(off, off + size)) : d.subarray(off, off + size))
  function* entries(b) {
    const restarts = b.readUInt32LE(b.length - 4); const end = b.length - 4 - 4 * restarts
    let i = 0, key = Buffer.alloc(0)
    while (i < end) {
      let sh, un, vl; [sh, i] = varint(b, i); [un, i] = varint(b, i); [vl, i] = varint(b, i)
      key = Buffer.concat([key.subarray(0, sh), b.subarray(i, i + un)]); i += un
      yield [key, b.subarray(i, i + vl)]; i += vl
    }
  }
  const best = new Map()
  const keep = (k, seq, v) => { const id = k.toString('latin1'); const cur = best.get(id); if (!cur || cur.seq < seq) best.set(id, { seq, v }) }
  for (const f of fs.readdirSync(dir).sort()) {
    const d = fs.readFileSync(path.join(dir, f))
    if (f.endsWith('.ldb')) {
      const foot = d.subarray(d.length - 48); let i = 0, io, isz
      ;[, i] = varint(foot, i); [, i] = varint(foot, i); [io, i] = varint(foot, i); [isz, i] = varint(foot, i)
      for (const [, h] of entries(block(d, io, isz))) {
        const [o, j] = varint(h, 0); const [s] = varint(h, j)
        for (const [k, v] of entries(block(d, o, s))) {
          const tag = k.readBigUInt64LE(k.length - 8)
          keep(k.subarray(0, k.length - 8), Number(tag >> 8n), (tag & 0xffn) === 1n ? Buffer.from(v) : null)
        }
      }
    } else if (f.endsWith('.log')) {
      let i = 0, buf = Buffer.alloc(0)
      const records = []
      while (i + 7 <= d.length) {
        const left = 32768 - (i % 32768); if (left < 7) { i += left; continue }
        const len = d.readUInt16LE(i + 4), type = d[i + 6]; const frag = d.subarray(i + 7, i + 7 + len); i += 7 + len
        if (type === 1) records.push(frag); else if (type === 2) buf = Buffer.from(frag); else if (type === 3) buf = Buffer.concat([buf, frag]); else if (type === 4) { records.push(Buffer.concat([buf, frag])); buf = Buffer.alloc(0) }
      }
      for (const r of records) {
        if (r.length < 12) continue
        const seq = Number(r.readBigUInt64LE(0)); const count = r.readUInt32LE(8); let j = 12
        for (let n = 0; n < count && j < r.length; n++) {
          const type = r[j++]; let kl, vl; [kl, j] = varint(r, j); const k = r.subarray(j, j + kl); j += kl
          if (type === 1) { [vl, j] = varint(r, j); keep(k, seq + n, Buffer.from(r.subarray(j, j + vl))); j += vl } else keep(k, seq + n, null)
        }
      }
    }
  }
  const byOrigin = new Map()
  for (const [id, { v }] of best) {
    const sep = id.indexOf('\x00\x01'); if (!id.startsWith('_') || sep < 0 || !v) continue
    const origin = id.slice(1, sep), key = id.slice(sep + 2)
    const text = v[0] === 0 ? v.subarray(1).toString('utf16le') : v.subarray(1).toString('latin1')
    if (!byOrigin.has(origin)) byOrigin.set(origin, new Map())
    byOrigin.get(origin).set(key, text)
  }
  return byOrigin
}
