// Run under the Forsion GUI lock with an absolute path to a built Genesis desktop:
// node scripts/freefall.e2e.cjs /path/to/desktop
// Real managed engine, add-on loader, confirmation, tasks and settings. Only the
// disposable profile sees a loopback model, tone, ASR transcript and shortcut.
const fs = require('node:fs'),
  p = require('node:path'),
  os = require('node:os'),
  assert = require('node:assert/strict')
const root = process.argv[2],
  electron = require(p.join(root, 'scripts/lib/launch-electron.cjs')),
  { skipOnboarding } = require(p.join(root, 'scripts/lib/skip-onboarding.cjs'))
const d = fs.mkdtempSync(p.join(os.tmpdir(), 'cu-freefall-e2e-')),
  home = fs.mkdtempSync(p.join(d, 'home-')),
  ud = p.join(home, 'userdata'),
  pl = p.join(home, 'plugins'),
  base = 'tangu-computer-use',
  addon = 'computer-use-freefall'
function write(name, data) {
  fs.mkdirSync(p.dirname(name), { recursive: true })
  fs.writeFileSync(name, JSON.stringify(data, null, 2))
}
console.log('Evidence', d)
const wt = p.resolve(__dirname, '..')
const staging = process.env.FREEFALL_TEST_EXTRACTED
const cu = staging ? p.join(staging, base) : wt
const ff = staging ? p.join(staging, addon) : p.join(wt, 'addons/freefall')
for (const f of ['manifest.json', 'main.js', 'icon.png', 'tangu-plugins'])
  fs.cpSync(p.join(cu, f), p.join(pl, base, f), { recursive: true })
fs.cpSync(ff, p.join(pl, addon), { recursive: true })
function edit(id, modify) {
  const file = p.join(pl, id, 'main.js')
  fs.writeFileSync(file, modify(fs.readFileSync(file, 'utf8')))
}
edit(base, (s) =>
  s
    .replace(
      'function fetchFrame(api, opts) {',
      (m) => m + " return Promise.resolve({ok:false,error:'helper_not_running'});",
    )

    .replace(
      'if (!response || response.error)',
      'window.__calls??=[];window.__calls.push([body.op, response?.error || response?.state || !!response?.session]); if (!response || response.error)',
    ),
)
edit(
  addon,
  (s) =>
    s
      .replace('ctx.registerCommand({', 'window.__open = ({')
      .replace('navigator.mediaDevices.getUserMedia({ audio: true })', '__fakeMic()')
      .replace('window.tangu.transcribeAudio(', '__asr(')
      .replace('window.tangu.openVoiceInput?.(', '__openStream?.(') + '',
)
if (process.platform === 'darwin') {
  const key = p.join(pl, base, 'prebuilt/macos', process.arch, 'talk-key')
  fs.mkdirSync(p.dirname(key), { recursive: true })
  fs.writeFileSync(
    key,
    `#!/bin/sh
echo '{"type":"ready"}'
sleep 0.4
echo '{"type":"down","turn":2,"app":"Sample"}'
sleep 0.8
echo '{"type":"up","turn":2}'
n=0
while IFS= read -r line; do
  echo "$line" >> '${p.join(d, "hud.ndjson")}'
  case "$line" in
    *transcript*)
      n=$((n+1))
      if [ "$n" = 1 ]; then echo '{"type":"scene","turn":2,"frame":18,"text":"Locate Save","prior":"","step":0,"image":"dGVzdA=="}'; fi
      if [ "$n" = 3 ]; then sleep 0.25; echo '{"type":"cancel","turn":4}'; fi ;;
    *proposal*)
      echo '{"type":"cancel","turn":3}'
      echo '{"type":"live","turn":3}' ;;
  esac
done
`,
    { mode: 0o755 },
  )
}
const staged = fs.readFileSync(p.join(pl, addon, 'main.js'), 'utf8')
assert(!/getUserMedia|window[.]tangu[.](transcribeAudio|openVoiceInput)/.test(staged))
fs.writeFileSync(
  p.join(pl, addon, 'main.js'),
  `
ctx.tangu.request('computer-use','/assist',{method:'POST',body:{op:'poll'}})
 .then(()=>window.__direct='unexpected').catch(e=>window.__direct=e.message)

window.__tracks ??= []
async function __fakeMic() {
  const audio = new AudioContext({sampleRate:16000})
  await audio.resume()
  const dest = audio.createMediaStreamDestination()
  const tone = audio.createOscillator()
  const gain=audio.createGain()
  tone.connect(gain)
  gain.connect(dest)
  if(window.__clips) gain.gain.setValueAtTime(0,audio.currentTime + 0.52)
  tone.start()
  window.__tracks.push(dest.stream.getTracks()[0])
  const track=window.__tracks.at(-1)
  const stop=track.stop.bind(track)
  track.stop=()=>{stop();tone.stop();void audio.close()}
  if (window.__delay) await new Promise(resolve => setTimeout(resolve,500))
  return dest.stream
}
async function __asr({audioBase64}) {
  window.__wav=atob(audioBase64).slice(0,4)
  window.__batches=(window.__batches||0)+1
  return 'click 640 360'
}
function __openStream(id, cb) {
  if(!window.__stream) return null
  const emit = (type,data)=>cb({type:'message',data:JSON.stringify({type,...data})})
  emit('session.updated')
  return {
   write() { emit('conversation.item.input_audio_transcription.text',{text:'Partial',item_id:'test'}) },
   finish() { emit('conversation.item.input_audio_transcription.completed',{transcript:'point 300 200',item_id:'test'});if(window.__interrupt) cb({type:'closed'});else emit('session.finished') },
   close() { window.__closed=true }
  }
}
` + fs.readFileSync(p.join(pl, addon, 'main.js'), 'utf8'),
)
write(p.join(home, 'config.json'), { plugins: { global: { 'computer-use': { __enabled: true, headless: true } } } })
for (const folder of [ud, ud + '-dev'])
  write(p.join(folder, 'tangu-desktop-config.json'), {
    mode: 'managed',
    modelId: 'mock/local-test',
    pluginAddonsEnabled: true,
    cloudUrl: 'http://127.0.0.1:9',
    unitHostEnabled: false,
    browserEnabled: false,
  })
const env = {
  ...process.env,
  PI_CU_SOCKET_PATH: p.join(home, 'no-live.sock'),
  TANGU_HOME: home,
  TANGU_CLOUD_URL: 'http://127.0.0.1:9',
  TANGU_HARNESS_QUIET: '1',
  FORSION_WORKSPACE_DIR: p.join(d, 'ws'),
  TANGU_BROWSER_CDP: 'off',
  FORSION_TELEMETRY: '0',
}
delete env.TANGU_BACKEND_URL
let app, win, fl
const rows = {},
  log = (tag, v) => {
    rows[tag] = v
    console.log(tag, JSON.stringify(v))
  }
let hang = false
const mock = require('node:http').createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end()
  const data = JSON.parse(body)
  console.log('local model', req.url, !!data.stream)
  if (hang) return
  const vision = body.includes('Locate Save') && body.includes('dGVzdA==')
  const content = vision ? JSON.stringify({action:'point', text:'Save', x:325, y:490}) : 'Freefall local test ok'
  if (!data.stream)
    return res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }))
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const line = (v) => res.write('data: ' + JSON.stringify(v) + '\n\n')
  line({ choices: [{ delta: { role: 'assistant', content } }] })
  line({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } })
  res.end('data: [DONE]\n\n')
})
async function run() {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const cfg = require(p.join(home, 'config.json'))
  cfg.providers = [
    {
      providerId: 'mock',
      baseUrl: 'http://127.0.0.1:' + mock.address().port + '/v1',
      modelIds: ['local-test'],
      apiKey: 'test',
    },
  ]
  cfg.models = { vision: 'mock/local-test', chat: 'mock/local-test', background: 'mock/local-test', inline: 'mock/local-test' }
  write(p.join(home, 'config.json'), cfg)
  env.TANGU_MODEL = 'mock/local-test'

  app = await electron.launch({
    args: ['--user-data-dir=' + ud, '--lang=zh-CN', '--use-mock-keychain', root],
    cwd: root,
    env,
    timeout: 60000,
  })
  if (process.platform === 'darwin') await app.evaluate(({ app, BrowserWindow }) => {
    const lower = (w) => w.setAlwaysOnTop(true, 'normal', -1)
    BrowserWindow.getAllWindows().forEach(lower)
    app.on('browser-window-created', (_, w) => lower(w))
  })
  win = await app.firstWindow()
  win.setDefaultTimeout(12000)
  win.on('console', (m) => {
    if (/plugin.*(fail|error|reject)|freefall|tangu-computer-use/i.test(m.text()))
      console.log('debug', m.text().slice(0, 150))
  })
  win.on('pageerror', (e) => console.error('renderer', e.message.slice(0, 160)))
  await win.waitForSelector('#root', { timeout: 35000 })
  assert(await skipOnboarding(win, 6500))
  await win.waitForFunction(async () => (await window.tangu.backendStatus()).state === 'ready', null, {
    timeout: 40000,
  })
  if (process.env.DARK) {
    await win.evaluate(() => {
      localStorage.setItem('tangu_locale', 'en')
      localStorage.setItem('forsion_theme_pref', 'dark')
      localStorage.setItem('forsion_theme_skin', 'teal')
    })
    await win.reload()
    await win.waitForSelector('.dv-groupview')
  }
  const info = await win.evaluate(
    async (ids) =>
      (await window.amadeus.listPlugins())
        .filter((x) => ids.includes(x.id))
        .map((x) => ({
          id: x.id,
          blocked: x.blocked || null,
          ext: x.extends || null,
          ver: x.version,
          engines: x.bundle?.enginePlugins,
        })),
    [base, addon],
  )
  log('load', info)

  assert.equal(info.find((x) => x.id === addon)?.blocked, null)
  const inView = win.locator('.ff-controls'),
    draft = inView.locator('textarea'),
    hold = inView.locator('.ff-hold')
  await win.waitForSelector('.dv-groupview')
  await win.waitForFunction(() => !!window.__open)
  await win.waitForFunction(() => !!window.__direct)
  assert.match(await win.evaluate(() => window.__direct), /not owned/i)
  log('directRouteBlocked', true)
  await win.waitForTimeout(850)
  log('command', await win.evaluate(() => window.__open.run()))
  await inView.waitFor({ timeout: 4500 })
  const trackState = () => win.evaluate(() => window.__tracks.map((t) => t.readyState))
  const down = async () => {
    await hold.focus()
    await win.keyboard.down('Space')
    await win.waitForFunction(() => window.__tracks.at(-1)?.readyState === 'live')
    await win.waitForTimeout(360)
  }
  await hold.evaluate((b) => b.dispatchEvent(new PointerEvent('pointerdown', { button: 0, isPrimary: true })))
  assert.deepEqual(await trackState(), [])
  await down()
  await win.keyboard.up('Space')
  await win.waitForFunction(() => document.querySelector('.ff-controls textarea')?.value === 'click 640 360')
  log('recording', await win.evaluate(() => [window.__wav, window.__batches, window.__tracks[0].readyState]))
  assert.deepEqual(rows.recording, ['RIFF', 1, 'ended'])
  await inView
    .locator('button')
    .filter({ hasText: /预演|Preview/ })
    .click()
  log('preview', await inView.locator('.ff-result').innerText())
  assert.match(rows.preview, /640, 360/)
  await win.screenshot({ path: p.join(d, 'live.png') })
  await draft.fill('')
  await win.evaluate(() => (window.__stream = true))
  await down()
  assert.equal(await draft.inputValue(), '')
  assert.match(await inView.locator('.ff-result').innerText(), /Partial/)
  await win.keyboard.up('Space')
  await win.waitForFunction(() => document.querySelector('.ff-controls textarea')?.value === 'point 300 200')
  log('stream', await win.evaluate(() => [window.__closed, window.__batches]))
  assert.deepEqual(rows.stream, [true, 1])
  await win.evaluate(() => {
    const bar = document.createElement('div')
    bar.className = 't2c-voicebar'
    bar.id = 'existing-dictation'
    document.body.append(bar)
  })
  await hold.focus()
  await win.keyboard.press('Space')
  assert.match(await inView.locator('.ff-result').innerText(), /听写|dictation/)
  assert.equal((await trackState()).length, 2)
  await win.evaluate(() => {
    document.getElementById('existing-dictation').remove()
    window.__interrupt = true
  })
  await draft.fill('')
  await down()
  await win.keyboard.up('Space')
  await win.waitForFunction(() => document.querySelector('.ff-controls textarea')?.value === 'point 300 200')
  assert.match(await inView.locator('.ff-result').innerText(), /转写中断|interrupted/)
  assert.equal(await win.evaluate(() => window.__batches), 1)
  log('dictationAndInterruption', true)
  await win.evaluate(() => {
    window.__delay = true
    window.__stream = false
  })
  await down()
  await win.keyboard.up('Space')
  await win.waitForTimeout(600)
  assert.deepEqual(await trackState(), Array(4).fill('ended'))
  await win.evaluate(() => (window.__delay = false))
  await draft.fill('Only reply OK. Do not use tools.')
  const execute = inView.locator('button[data-cu-action=task]')
  await execute.evaluate((b) => b.click())
  assert.equal((await win.evaluate(() => window.__calls || [])).length, 0)
  await execute.click()
  await win.waitForTimeout(450)
  await win.screenshot({ path: p.join(d, 'confirm.png') })

  await win.keyboard.press('Escape')
  await execute.waitFor()
  assert.deepEqual(await win.evaluate(() => window.__calls || []), [])
  await execute.click()
  const confirm = win.getByRole('button', { name: /^(执行|Run)$/ })
  await confirm.click({ timeout: 1800 })
  await win.waitForFunction(
    () => document.querySelector('.ff-result')?.textContent?.includes('Freefall local test ok'),
    null,
    { timeout: 18000 },
  )
  log('completed', await inView.locator('.ff-result').innerText())
  await inView
    .locator('button')
    .filter({ hasText: /指导|Guide/ })
    .click()
  await win.waitForFunction(
    () => document.querySelector('.ff-result')?.textContent?.includes('Freefall local test ok'),
    null,
    { timeout: 7000 },
  )
  log('guide', await inView.locator('.ff-result').innerText())
  hang = true
  await execute.click()
  await confirm.click()
  await win.waitForFunction(() => window.__calls.filter(([op]) => op === 'start').length === 2)
  log('calls', await win.evaluate(() => window.__calls || []))
  assert(rows.calls.some(([op, out]) => op === 'start' && out === true))
  await inView.locator('[data-cu-action=stop]').click()
  await draft.fill('')
  await win.waitForFunction(() => window.__calls.some(([op]) => op === 'close'))
  // Verify the engine's persisted task state, not merely the client request.
  const db = new (require('node:sqlite').DatabaseSync)(p.join(home, 'tangu/state.db'), { readOnly: true })
  const states = () =>
    db
      .prepare(
        "SELECT status FROM agent_runs WHERE session_id IN (SELECT id FROM chat_sessions WHERE kind='task' AND title='Computer Use') ORDER BY created_at",
      )
      .all()
      .map((row) => row.status)
  try {
    for (let i = 0; i < 40 && !['interrupted', 'aborted', 'cancelled'].includes(states()[1]); i++)
      await win.waitForTimeout(200)
    const stopped = states()
    log('afterStop', stopped)
    assert.equal(stopped.length, 2)
    assert.equal(stopped[0], 'done')
    assert(['aborted', 'interrupted', 'cancelled'].includes(stopped[1]))
  } finally {
    db.close()
  }
  hang = false
  const key = inView.locator('[data-cu-action=talk]')
  if (process.platform === 'darwin') {
    await win.evaluate(() => { window.__clips = true })
    await key.click()
    await win.getByRole('button', { name: /^(启用|Enable)$/ }).click()
    const messages = () => {
      const file = p.join(d, 'hud.ndjson')
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
    }
    for (let i=0; i<90 && messages().filter(m => m.type === 'transcript').length < 3; i++) await win.waitForTimeout(120)
    log('companion',messages())
    assert(messages().some(m => m.type==='transcript' && m.text==='click 640 360'))
    assert(messages().some(m => m.type==='proposal' && m.frame===18 && m.action==='point' && m.x===325 && m.y===490))
    assert.equal(messages().filter(m => m.type === 'transcript' && m.turn === 3).length,2)
    assert(messages().filter(m => m.type === 'speech' && m.turn === 3).length >= 2)
    await win.waitForFunction(() => window.__tracks.every(t => t.readyState === 'ended'))
    await win.evaluate(() => { window.__clips = false })
    await key.click()
    await win.waitForFunction(
      () => document.querySelector('[data-cu-action=talk][aria-pressed="false"]:enabled') !== null,
    )
    log('simulatedShortcut', true)
    await draft.fill('')
  }
  await down()
  await win.evaluate(() =>
    window.tangu.openFloatingPanel({
      id: 'settings',
      title: 'Settings',
      builtin: 'settings',
      params: { tab: 'amadeus-plugins/pl-core', n: Date.now() },
    }),
  )
  for (let i = 0; i < 80 && !fl; i++) {
    fl = app.windows().find((w) => w.url().includes('window=floating'))
    await win.waitForTimeout(130)
  }
  assert(fl)
  fl.setDefaultTimeout(9000)
  await fl
    .locator('.settings-nav-subitem', { hasText: /核心插件|Core plugins/ })
    .first()
    .click()
  const card = (id) => fl.locator('.plugin-card[data-plugin-id="' + id + '"] b').first()
  await card(base).click()
  const row = fl.locator('[data-setting-anchor="plugin-addon:' + addon + '"]'),
    toggle = row.locator('[data-plugin-switch]')
  await row.scrollIntoViewIfNeeded()
  log('addonRow', (await row.innerText()).replace(/\s+/g, ' '))
  await fl.waitForTimeout(300)
  await fl.screenshot({ path: p.join(d, 'settings.png') })
  await toggle.click()
  await require(p.join(root, 'scripts/lib/disable-reason.cjs')).skipDisableReason(fl)
  await inView.waitFor({ state: 'detached' })
  await win.keyboard.up('Space')
  assert((await trackState()).every((s) => s === 'ended'))
  await toggle.click()
  await inView.waitFor()
  assert.equal(await inView.count(), 1)
  await down()
  const only = fl.locator('[data-addon-original-only]')
  await only.click()
  await inView.waitFor({ state: 'detached' })
  await win.keyboard.up('Space')
  assert((await trackState()).every((s) => s === 'ended'))
  await only.click()
  await inView.waitFor()
  assert.equal(await inView.count(), 1)
  await down()
  await fl.locator('[data-plugin-back]').first().click()
  await fl
    .locator('.settings-nav-subitem', { hasText: /已安装插件|Installed plugins/ })
    .first()
    .click()
  await card(addon).click()
  await fl
    .locator('[data-plugin-detail="' + addon + '"] [data-plugin-uninstall]')
    .first()
    .click()
  await fl.locator('[data-uninstall-dialog] .un-dlg .dialog-btn[data-danger]').first().click()
  await inView.waitFor({ state: 'detached' })
  await win.keyboard.up('Space')
  assert((await trackState()).every((s) => s === 'ended'))
  log('syntheticAudioTracksAfterEachRelease', await trackState())
  assert.deepEqual(
    rows.syntheticAudioTracksAfterEachRelease,
    Array(process.platform === 'darwin' ? 11 : 7).fill('ended'),
  )
  assert(!fs.existsSync(p.join(pl, addon)))
  assert(fs.existsSync(p.join(pl, base, 'main.js')))
  log('baseSurvivedUninstall', await win.locator('.cu-live').isVisible())
  assert(rows.baseSurvivedUninstall)
  await win.screenshot({ path: p.join(d, 'removed.png') })
  log('passed', true)
}
run()
  .catch(async (e) => {
    console.error('FAIL', e.stack?.slice(0, 750))
    process.exitCode = 1
    if (win) {
      console.log(
        'view',
        await win
          .evaluate(() => [
            window.__calls,
            !!document.querySelector('.cu-live'),
            document.querySelector('.ff-result')?.innerText,
            document.documentElement.dataset.window,
          ])
          .catch(() => null),
      )
      await win.screenshot({ path: p.join(d, 'fail.png') }).catch(() => {})
    }
    if (fl) await fl.screenshot({ path: p.join(d, 'fail-settings.png') }).catch(() => {})
  })
  .finally(async () => {
    write(p.join(d, 'results.json'), rows)
    if (app) await app.close()
    mock.closeAllConnections()
    mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
