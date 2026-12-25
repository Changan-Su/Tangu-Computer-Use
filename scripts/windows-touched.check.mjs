/**
 * Windows counterpart of window-touched.check.mjs: the agent looks at a stand-in window, a second process playing the
 * user changes that window with real mouse and key input and stops, and the agent then acts on the old look. Per cell:
 * whether the helper sent the action, what it landed on, and whether a refused action goes through after a new look.
 *   node scripts/windows-touched.check.mjs <windows-bridge.exe> [--record]
 * --record only prints the table (for a helper without the protection).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('This check moves the mouse and types: it requires a dedicated GitHub Actions Windows desktop')
const helper = process.argv[2], record = process.argv.includes('--record')
assert.ok(helper, 'Pass the Windows helper path')
const output = path.resolve('outputs/windows-touched')
fs.mkdirSync(output, { recursive: true })
const stateFile = path.join(output, 'state.json'), commandFile = path.join(output, 'command.txt')
for (const f of [stateFile, commandFile]) fs.rmSync(f, { force: true })
const quote = (v) => "'" + v.replaceAll("'", "''") + "'"
const powershell = (script) => {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true })
  child.stderr.on('data', (d) => fs.appendFileSync(path.join(output, 'powershell.log'), d))
  return child
}
const fixture = powershell(`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions
$refs=@([System.Windows.Forms.Form].Assembly.Location,[System.Drawing.Bitmap].Assembly.Location,[System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location,[System.Linq.Enumerable].Assembly.Location)
Add-Type -TypeDefinition (Get-Content -LiteralPath ${quote(path.resolve('scripts/vision-fixture/windows-touched.cs'))} -Raw) -ReferencedAssemblies $refs
[WindowsTouchedFixture]::Run(${quote(stateFile)}, ${quote(commandFile)})`)
// The user: another process, real input queue.
const user = powershell(`$ProgressPreference='SilentlyContinue'
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class U { [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,int d,UIntPtr e); [DllImport("user32.dll")] public static extern void keybd_event(byte k,byte s,uint f,UIntPtr e); }'
$z=[UIntPtr]::Zero
while ($null -ne ($line=[Console]::In.ReadLine())) {
  foreach ($step in $line.Split(' ')) {
    $a=$step.Split(',')
    switch ($a[0]) {
      'at' { [void][U]::SetCursorPos([int]$a[1],[int]$a[2]) }
      'move' { [U]::mouse_event(1,[int]$a[1],[int]$a[2],0,$z) }
      'down' { [U]::mouse_event(2,0,0,0,$z) }
      'up' { [U]::mouse_event(4,0,0,0,$z) }
      'wheel' { [U]::mouse_event(0x800,0,0,[int]$a[1],$z) }
      'key' { [U]::keybd_event([byte]$a[1],0,0,$z); [U]::keybd_event([byte]$a[1],0,2,$z) }
    }
    Start-Sleep -Milliseconds 40
  }
  [Console]::Out.WriteLine('done')
}`)
const userLines = createInterface({ input: user.stdout })
const asUser = (...steps) => new Promise((resolve) => { userLines.once('line', resolve); user.stdin.write(steps.join(' ') + '\n') })

const bridge = spawn(path.resolve(helper), [], { windowsHide: true })
bridge.stderr.on('data', (d) => fs.appendFileSync(path.join(output, 'bridge.log'), d))
const replies = new Map()
let seq = 0
createInterface({ input: bridge.stdout }).on('line', (line) => { const r = JSON.parse(line); replies.get(r.id)?.(r) })
const request = (cmd, args = {}) => new Promise((resolve, reject) => {
  const id = String(++seq)
  const timer = setTimeout(() => { replies.delete(id); reject(new Error(`${cmd} timed out`)) }, 16_000)
  replies.set(id, (r) => { clearTimeout(timer); replies.delete(id); resolve(r) })
  bridge.stdin.write(JSON.stringify({ protocolVersion: 4, id, cmd, args }) + '\n')
})

const state = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { return null } }
async function until(what, test, ms = 6000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(30)) { const s = state(); if (s && test(s)) return s }
  throw new Error(`${what}: ${JSON.stringify(state())}`)
}
let serial = 0
const command = async (name) => { const id = ++serial; fs.writeFileSync(commandFile, `${id}:${name}`); return until(name, (s) => s.serial >= id) }

const ROW = 28
const centre = (box) => [Math.round(box[0] + box[2] / 2), Math.round(box[1] + box[3] / 2)]
const rowAt = (s, row) => [s.list[0] + 80, s.list[1] + 2 + ROW * (row - 1) + ROW / 2]
const click = ([x, y]) => [`at,${x},${y}`, 'down', 'up']
async function look() {
  const s = state(), r = await request('listRoots', { pid: s.pid })
  const root = (r.result.roots ?? r.result.windows ?? r.result).find((w) => w.windowId === s.hwnd)
  assert.ok(root, `the fixture window is not listed: ${JSON.stringify(r).slice(0, 600)}`)
  const seen = await request('look', { rootRef: root.rootRef, includeImage: true, readText: 'never' })
  assert.ok(seen.ok, JSON.stringify(seen.error))
  return { ...seen.result, at: s }
}
const pixel = (seen, [x, y]) => { const f = seen.window.framePoints; return { x: Math.round((x - f.x) * seen.image.width / f.w), y: Math.round((y - f.y) * seen.image.height / f.h) } }
const find = (node, test) => test(node) ? node : (node.children ?? []).map((c) => find(c, test)).find(Boolean)
const refOf = (seen, label) => { const n = find(seen.outline, (x) => (x.label ?? x.name ?? x.title) === label); assert.ok(n?.ref, `no ref for ${label}`); return { ref: n.ref } }
const send = (seen, action, target, params, policy) => request('act', { lookId: seen.lookId, pid: seen.at.pid, policy, action, target, params, runId: 'agent-run' })

const usual = { button: 'left', clickCount: 1 }
// touched: coordinates and keys from the old look must not be sent. breaks: the control reference that changed with it.
const changes = {
  none: { run: async () => {} },
  scroll: { touched: true, run: (s) => asUser(`at,${rowAt(s, 5)}`, 'wheel,-120', 'wheel,-120') },
  tab: { touched: true, run: (s) => asUser(...click(centre(s.tab))) },
  content: { touched: true, breaks: 'press-ref', run: (s) => asUser(...click(centre(s.change))) },
  typed: { touched: true, breaks: 'set-ref', run: (s) => asUser(...click(centre(s.input)), 'key,88') },
  move: { touched: true, run: (s) => asUser(`at,${s.bounds[0] + 250},${s.bounds[1] + 12}`, 'down', 'move,15,15', 'move,20,20', 'move,10,10', 'up') },
  // A window manager moved it: no mouse or key input at all.
  resize: { geometry: true, run: () => command('resize') },
  other: { run: (s) => asUser(...click(centre(s.other))) },
  // The content changed by itself.
  self: { moves: true, run: () => command('self') },
  // The agent's own earlier action on the same look.
  own: { run: async (s, seen) => { const r = await send(seen, 'click', pixel(seen, rowAt(s, 5)), usual, 'foreground'); assert.ok(r.ok && !r.result.error, JSON.stringify(r)) } },
}
const point = (seen) => pixel(seen, rowAt(seen.at, 4))
const actions = {
  'click-fg': { want: 'click Alpha-4', run: (s) => send(s, 'click', point(s), usual, 'foreground') },
  'drag-fg': { want: 'click Alpha-4', run: (s) => send(s, 'drag', point(s), { path: [point(s), pixel(s, rowAt(s.at, 6))] }, 'foreground') },
  'scroll-bg': { scroll: true, run: (s) => send(s, 'scroll', point(s), { scrollX: 0, scrollY: 3 }, 'background') },
  'key-fg': { want: 'key Down@Alpha', run: (s) => send(s, 'keypress', point(s), { keys: ['down'] }, 'foreground') },
  'press-ref': { control: true, want: 'button Approve', run: (s) => send(s, 'click', refOf(s, 'Approve'), usual, 'foreground') },
  'set-ref': { control: true, want: 'text hello', run: (s) => send(s, 'setText', refOf(s, 'Fixture input'), { text: 'hello' }, 'foreground') },
}
const all = (node, test, found = []) => { if (test(node)) found.push(node); for (const c of node.children ?? []) all(c, test, found); return found }
// Two buttons with the same name: the screenshot tells them apart, the reference alone does not.
actions['press-twin'] = { control: true, twin: true, want: 'button Open-2', run: (s) => send(s, 'click', { ref: all(s.outline, (n) => n.title === 'Open').at(-1).ref }, usual, 'foreground') }
const mustRefuse = (change, name, action) => action.control ? !!change.touched && (!!action.twin || change.breaks === name) : !!(change.touched || change.geometry)
const rows = []
try {
  await until('fixture', (s) => s.hwnd, 60_000)
  await asUser('move,0,0')
  for (const [changeName, change] of Object.entries(changes)) for (const [actionName, action] of Object.entries(actions)) {
    const row = { change: changeName, action: actionName }
    try {
      await command('reset')
      await until('foreground', (s) => s.front === s.hwnd)
      await delay(120)
      const seen = await look()
      const start = state()
      await change.run(seen.at, seen)
      await delay(450)
      const before = state()
      const events = before.events.length
      if (changeName !== 'none') assert.ok(JSON.stringify([before.events, before.top, before.bounds, before.front]) !== JSON.stringify([start.events, start.top, start.bounds, start.front]), 'the change did not happen')
      const reply = await action.run(seen)
      await delay(250)
      const after = state(), error = reply.error ?? reply.result?.error
      const landed = after.events.slice(events)
      if (action.scroll && after.top !== before.top) landed.push(`scroll ${before.name}`)
      Object.assign(row, { code: error?.code, message: error?.message, outcome: reply.result?.outcome, delivery: reply.result?.performed?.delivery, landed })
      const right = action.scroll ? landed.includes('scroll Alpha') : landed.includes(action.want)
      row.result = !landed.length ? (error ? 'refused' : 'sent, nothing landed') : right ? 'sent, right place' : 'sent, WRONG place'
      row.expected = mustRefuse(change, actionName, action) ? 'refused' : 'sent'
      row.ok = row.expected === 'refused' ? row.result === 'refused' && row.code === (change.touched ? 'user_active' : 'stale_look') : row.result === 'sent, right place' || (!!change.moves && row.result === 'sent, WRONG place')
      if (row.expected === 'refused' && row.ok) {
        const again = await action.run(await look())
        row.afterLook = (again.error ?? again.result?.error)?.code ?? 'sent'
        row.ok = row.afterLook === 'sent'
      }
    } catch (e) { row.result = 'not measured'; row.message = e.message }
    rows.push(row)
    console.log(`${record ? '' : row.ok ? 'PASS ' : 'FAIL '}${changeName.padEnd(8)} ${actionName.padEnd(10)} ${row.result.padEnd(22)} ${(row.landed ?? []).join(' | ')} ${row.code ?? ''} ${row.result === 'not measured' || row.result === 'refused' ? row.message ?? '' : ''}${row.afterLook ? ` → after a new look: ${row.afterLook}` : ''}`)
  }
} finally {
  fs.writeFileSync(path.join(output, 'table.json'), JSON.stringify(rows, null, 1))
  fs.writeFileSync(commandFile, `${++serial}:close`)
  await delay(500)
  bridge.kill(); user.kill(); fixture.kill()
}
const bad = rows.filter((r) => record ? r.result === 'not measured' : !r.ok).length
console.log(`${rows.length - bad}/${rows.length} cells ${record ? 'measured' : 'passed'}`)
if (bad || !rows.length) process.exitCode = 1
