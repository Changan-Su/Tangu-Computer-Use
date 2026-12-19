// Freefall for Computer Use. See LICENSE.freefall and README.md for provenance.
if (!ctx.base || !window.tangu) return
const t = (zh, en) => ctx.getLocale() === 'en' ? en : zh
const live = ctx.base.view('live')
const panel = document.createElement('section')
panel.className = 'ff-controls'
panel.dataset.cuPanel = 'freefall'
panel.setAttribute('aria-label', 'Freefall')

function make(parent, tag, text, cls) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  parent.append(node)
  return node
}
function button(parent, label, action) {
  const node = make(parent, 'button', label)
  node.type = 'button'
  if (action) node.dataset.cuAction = action
  return node
}

const header = make(panel, 'div', null, 'ff-row')
make(header, 'strong', 'Freefall')
const mac = /Mac/.test(navigator.platform)
const status = make(header, 'span')
status.setAttribute('role', 'status')
const shortcut = button(header, t('启用 ⌃⌥空格', 'Enable ⌃⌥Space'), 'talk')
shortcut.hidden = !mac
shortcut.setAttribute('aria-pressed', 'false')
const help = make(panel, 'div', null, 'ff-help')
help.hidden = !mac
const draft = make(panel, 'textarea')
draft.dataset.cuDraft = ''
draft.rows = 2
draft.maxLength = 4000
draft.placeholder = t('说出或输入想让电脑做的事…', 'Say or type what you want to do…')
draft.setAttribute('aria-label', t('可编辑指令', 'Editable instruction'))
const actions = make(panel, 'div', null, 'ff-row')
const hold = button(actions, t('按住说话', 'Hold to talk'))
hold.className = 'ff-hold'
hold.title = t('按住鼠标或空格录音，最多 45 秒', 'Hold mouse or Space for up to 45 seconds')
const preview = button(actions, t('预演', 'Preview'))
const guide = button(actions, t('指导', 'Guide'))
const session = button(actions, t('打开任务', 'Open task'), 'session')
const run = button(actions, t('执行…', 'Run…'), 'task')
const stop = button(actions, t('停止', 'Stop'), 'stop')
const output = make(panel, 'div', null, 'ff-result')
output.setAttribute('aria-live', 'polite')
make(panel, 'small', t('语音识别可能使用云端。松开后可编辑，确认后才执行。', 'Speech recognition may use the cloud. Release to edit, then confirm to run.'))
const marker = document.createElement('span')
marker.className = 'ff-marker'
marker.hidden = true
marker.setAttribute('aria-hidden', 'true')
const unstyle = ctx.base.style(`
.ff-controls {display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-bottom:1px solid var(--border);font-size:var(--ui-font-sm,13px);color:var(--text)}
.ff-controls button[hidden],.ff-marker[hidden] {display:none!important}
.ff-controls .ff-row {display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ff-controls .ff-row span {color:var(--text-muted);font-size:var(--ui-font-xs,12px);flex:1;min-width:6em}
.ff-controls textarea {box-sizing:border-box;width:100%;padding:8px 10px;resize:vertical;min-height:3em;max-height:8em;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg);color:inherit;font:inherit;line-height:1.45;user-select:text}
.ff-controls button {border:1px solid var(--border);padding:5px 10px;line-height:1.4;font:inherit;font-weight:500;border-radius:var(--radius-sm);color:inherit;background:transparent;cursor:pointer}
.ff-controls button:hover {background:var(--overlay-light)}
.ff-controls button:disabled {opacity:.46;cursor:default}
.ff-controls button:focus-visible,.ff-controls textarea:focus {outline:2px solid var(--accent);outline-offset:1px}
.ff-controls .ff-help {font-size:var(--ui-font-sm,13px);line-height:1.5;color:var(--text-muted)}
.ff-controls button[data-cu-action="talk"][aria-pressed="false"] {background:var(--accent);color:var(--on-accent,white);border-color:var(--accent)}
.ff-controls .ff-hold {touch-action:none;user-select:none}
.ff-controls button[aria-pressed="true"] {color:var(--accent);border-color:var(--accent)}
.ff-controls button[data-cu-action="task"] {margin-left:auto;color:var(--on-accent,white);background:var(--accent);border-color:var(--accent)}
.ff-controls button[data-cu-action="stop"] {margin-left:auto;color:var(--danger);border-color:currentColor}
.ff-controls small {color:var(--text-muted);font-size:var(--ui-font-xs,12px)}
.ff-controls .ff-result {white-space:pre-wrap;word-break:break-word;user-select:text;max-height:10em;overflow:auto;line-height:1.55}
.ff-controls .ff-result:empty {display:none}
.ff-moved {display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 14px;font-size:var(--ui-font-sm,13px);color:var(--text-muted)}
.ff-moved button {all:unset;cursor:pointer;color:var(--accent-ink);font-weight:560}
.ff-moved button:hover {text-decoration:underline}
.ff-moved button:focus-visible {outline:var(--focus-ring,2px) solid var(--accent-line);outline-offset:2px}
.ff-marker {position:absolute;transform:translate(-50%,-50%);width:20px;height:20px;border:3px solid var(--accent);border-radius:50%;box-shadow:0 0 0 2px var(--bg-card);pointer-events:none}
`)
// Freefall's own Space, only once the host lists it: its recipe needs this add-on's page view, so the view is
// registered first and the panel stays in the live view until the Space shows up in ctx.spaces.list() (no other
// flag tells a host that lists an add-on's Space). Not listed within LIST_WAIT = the old panel stays for this run.
// The recipe id carries the add-on id, so a person's own Space called "freefall" is never taken for it.
// A detached window gets a page that points back to the main window: the companion is served only there.
const VIEW = 'page'
const SPACE_ID = 'computer-use-freefall'
const SPACE_VIEW = 'plugin:computer-use-freefall:' + VIEW
const LIST_WAIT = 30000
const inMain = (document.documentElement?.dataset?.window || 'main') === 'main'
const viewable = mac && typeof ctx.registerView === 'function' && typeof ctx.spaces?.list === 'function'
let spaced = false, host = null, channel = null, note = null, listTimer = null, unlisten = () => {}
let undo = live.insert('[data-cu-assist-slot]', panel, { id: 'freefall' })
let unmark = live.insert('.cu-live-viewport', marker, { id: 'freefall-point', optional: true })
if (viewable && inMain && typeof ctx.spaces?.list === 'function') {
  // Kept in the main window, hidden, for as long as the add-on runs: the base serves this slot (attach / detach)
  // and hands the settings channel to this add-on only, through the attach event's own callback.
  host = document.createElement('div')
  host.dataset.cuAssistHost = ''
  host.hidden = true
  document.body.append(host)
  attach()
  // A base too old to serve it (it marks the slot while handling the event): the old panel, as on older hosts.
  if (!('cuAssistServed' in host.dataset)) { host.remove(); host = null }
}
if (host) {
  try { const off = ctx.spaces.subscribe?.(listed); if (typeof off === 'function') unlisten = off } catch {}
  listTimer = setTimeout(() => { if (!spaced) { listTimer = null; unlisten(); unlisten = () => {} } }, LIST_WAIT)
  queueMicrotask(listed)
}
let switchWhenIdle = false
function listed() {
  if (spaced || !host || disposed) return
  let ours = false
  try { ours = ctx.spaces.list().some(space => space?.id === SPACE_ID) } catch {}
  if (!ours || (!switchWhenIdle && !listTimer)) return
  // Never while the companion or a task runs in the live view: moving the panel would end its lease.
  if (recording || planning || task || armed || arming) { switchWhenIdle = true; return }
  switchWhenIdle = false
  clearTimeout(listTimer)
  listTimer = null
  unlisten()
  unlisten = () => {}
  spaced = true
  undo()
  unmark()
  unmark = () => {}
  host.append(panel)
  note = document.createElement('div')
  note.className = 'ff-moved'
  make(note, 'span', t('Freefall 有了自己的空间。', 'Freefall now has its own Space.'))
  button(note, t('去 Freefall 管理', 'Manage in Freefall')).onclick = () => openSpace()
  undo = live.insert('[data-cu-assist-slot]', note, { id: 'freefall' })
  for (const redraw of mounts) redraw()
  warm()
}
function attach() {
  if (host?.isConnected) host.dispatchEvent(new CustomEvent('cu-assist-attach', { bubbles: true,
    detail: Object.freeze({ accept: serve => { if (!channel && typeof serve === 'function') channel = serve } }) }))
}
async function openSpace() {
  let opened = false
  try { opened = await (ctx.spaces?.open ?? ctx.app.openSpace)?.(SPACE_ID) } catch {}
  if (!opened) ctx.app.openLink('forsion://open?view=' + encodeURIComponent(SPACE_VIEW))
}
function toMain() {
  const showMain = window.tangu?.showMainPanel
  if (typeof showMain === 'function') showMain({ spaceId: SPACE_ID, type: SPACE_VIEW })
  else ctx.app.openLink('forsion://open?view=' + encodeURIComponent(SPACE_VIEW))
}
ctx.registerCommand({
  id: 'open-freefall', title: () => t('打开 Freefall 语音操控', 'Open Freefall Voice Control'),
  keywords: 'dictation talk 语音 电脑操作 freefall',
  run: () => !inMain && viewable ? toMain() : spaced ? openSpace() : ctx.app.openLink('forsion://open?view=plugin:' + encodeURIComponent(ctx.base.id) + ':live'),
})

let disposed = false
let recording, planning, task, armed = false, arming = false
let markTimer, markObserver
function render() {
  const busy = !!(recording || planning || task)
  if (!disposed && panel.isConnected && (busy || armed || arming || draft.value || output.textContent)) {
    observer.observe(document.documentElement, { childList: true, subtree: true })
  } else observer.disconnect()
  const empty = !draft.value.trim()
  hold.disabled = !!(arming || planning || task || recording?.released)
  hold.setAttribute('aria-pressed', String(!!recording && !recording.released))
  shortcut.setAttribute('aria-pressed', String(armed))
  shortcut.disabled = arming || (!armed && busy)
  shortcut.textContent = armed ? t('关闭桌面助手', 'Disable companion') : t('启用桌面助手', 'Enable companion')
  help.textContent = armed ? t('切到要操作的应用，轻按 ⌃⌥空格输入，或按住说话，说完就开始做。浮层上可切到「只指导」。按两下 Esc 全停。', 'Switch to an app, tap ⌃⌥Space to type or hold it to speak. It starts as soon as you finish. Switch to Guide only on the bar. Press Esc twice to stop.')
    : t('启用后，在任意应用里轻按 ⌃⌥空格输入或按住说话，Forsion 从那个应用开始，在你的电脑上直接动手。请保持此标签页打开。', 'Once enabled, tap ⌃⌥Space in any app to type or hold it to speak, and Forsion works on your computer, starting in that app. Keep this tab open.')
  draft.readOnly = busy
  preview.disabled = guide.disabled = run.disabled = empty || busy
  run.hidden = busy
  stop.hidden = !busy
  session.hidden = !['running','waiting'].includes(task)
  status.textContent = recording ? recording.released ? t('转写中…','Transcribing…') : recording.stream ? t('正在录音…','Recording…') : t('等待麦克风…','Waiting for microphone…')
    : planning ? t('生成中…', 'Thinking…') : task === 'waiting' ? t('请打开任务处理请求','Open task to respond')
    : task === 'pending' ? t('等待确认','Awaiting confirmation') : task ? t('执行中…','Running…')
    : armed ? t('桌面助手已启用','Companion on') : t('就绪','Ready')
  for (const page of pages) page()
  // The Space showed up while something was running in the live view: move over once it is idle.
  if (switchWhenIdle && !busy && !armed && !arming) queueMicrotask(listed)
}
function hideMark() {
  clearTimeout(markTimer)
  markObserver?.disconnect()
  markObserver = null
  marker.hidden = true
}
function clearResult() {
  hideMark()
  output.textContent = ''
}
draft.oninput = () => { clearResult(); render() }

// Freefall v1 frame-pixel grammar. The preview layer never posts native input.
function previewLine(line) {
  const match = /^(move|double|click|point)\s+(\d{1,6})\s+(\d{1,6})(.*)$/i.exec(line)
  if (!match) return false
  const verb = match[1].toLowerCase()
  const tail = match[4].trim()
  if (tail && !(verb === 'click' && /^(left|right|middle)( x[1-3])?$|^x[1-3]$/.test(tail))
      && !(verb === 'point' && /^"[^"]*"$/.test(tail))) return false
  const x = Number(match[2]), y = Number(match[3])
  const name = { move: t('移动','Move'), double: t('双击','Double-click'), click: t('点按','Click'), point: t('指向','Point') }[verb]
  output.textContent = t('仅预演 · ', 'Preview only · ') + name + ' (' + x + ', ' + y + ')' + (tail ? ' ' + tail : '')
  const image = marker.parentElement?.closest('.cu-live-viewport')?.querySelector('img')
  const box = image?.getBoundingClientRect()
  if (!box?.width || !image.complete || !image.naturalWidth || !panel.closest('.cu-live')?.contains(image)) {
    output.textContent += t(' · 暂无实时画面', ' · No live frame')
  } else if (x >= image.naturalWidth || y >= image.naturalHeight) {
    output.textContent += t(' · 坐标超出画面', ' · Outside this frame')
  } else {
    // Showing the result changes the stage height. Follow the base's layout,
    // zoom and pan transforms until this short-lived point disappears.
    const frame = image.parentElement
    function locate() {
      if (!frame.contains(image) || !frame.contains(marker)) return hideMark()
      const rect = image.getBoundingClientRect()
      const viewport = frame.getBoundingClientRect()
      if (!viewport.width || !viewport.height || !image.naturalWidth || !image.naturalHeight) return hideMark()
      marker.style.left = (100 * (rect.left - viewport.left + x * rect.width / image.naturalWidth) / viewport.width) + '%'
      marker.style.top = (100 * (rect.top - viewport.top + y * rect.height / image.naturalHeight) / viewport.height) + '%'
      marker.hidden = false
    }
    markObserver = new MutationObserver(locate)
    for (const node of [frame, image]) markObserver.observe(node, { attributes: true, attributeFilter: ['style'] })
    markTimer = setTimeout(hideMark, 3000)
    locate()
  }
  return true
}
async function plan(explain) {
  if (planning || recording || task) return
  clearResult()
  const text = draft.value.trim()
  if (!text || previewLine(text)) return
  const job = planning = new AbortController()
  render()
  try {
    const prompt = (explain ? 'Give the user short, numbered instructions to do this manually.'
      : 'Preview the likely steps and flag any effects that need confirmation. Be concise.') +
      ' This is an advisory, text-only response. No tools or screenshot are available. Never claim to have taken action. Reply in ' + t('Chinese.', 'English.')
    const result = await ctx.tangu.complete({ selection: text, prompt, signal: job.signal })
    if (planning === job) output.textContent = t('仅文字建议 · 未操作电脑\n', 'Text only · No actions taken\n') + result.text
  } catch {
    if (planning === job) output.textContent = t('未能生成建议，请检查文本模型。', 'Check your text model and try again.')
  } finally {
    if (planning === job) { planning = null; render() }
  }
}
preview.onclick = () => plan(false)
guide.onclick = () => plan(true)

// The desktop ASR slot can be streaming-only. Fall back to WAV only before a
// stream accepts audio. A partial transcript is never a runnable instruction.
function wav(packets) {
  const size = packets.reduce((n, packet) => n + packet.byteLength, 0)
  const bytes = new Uint8Array(44 + size)
  const header = new DataView(bytes.buffer)
  const tag = (offset, value) => bytes.set(new TextEncoder().encode(value), offset)
  tag(0, 'RIFF')
  header.setUint32(4, size + 36, true)
  tag(8, 'WAVEfmt ')
  header.setUint32(16, 16, true)
  header.setUint16(20, 1, true)
  header.setUint16(22, 1, true)
  header.setUint32(24, 16000, true)
  header.setUint32(28, 32000, true)
  header.setUint16(32, 2, true)
  header.setUint16(34, 16, true)
  tag(36, 'data')
  header.setUint32(40, size, true)
  let offset = 44
  for (const packet of packets) { bytes.set(new Uint8Array(packet), offset); offset += packet.byteLength }
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary)
}
const speechError = t('未能转写。请检查语音模型，或直接输入。', 'Transcription failed. Check the speech model or type instead.')
const speechModelError = t('在 Freefall 里选的语音识别模型用不了。换一个，或改回跟随桌面设置。', 'The speech recognition model chosen in Freefall is not available. Pick another, or follow the desktop setting.')
const speechSettingError = t('读不到 Freefall 的语音识别设置，请稍后再试。', 'Could not read the speech recognition setting in Freefall. Try again shortly.')
const speechHostError = t('这个版本的 Forsion 用不了在 Freefall 里选的语音识别模型。请更新 Forsion，或改回跟随桌面设置。', 'This version of Forsion cannot use the speech recognition model chosen in Freefall. Update Forsion, or follow the desktop setting.')
// The speech model chosen on Freefall's page: '' follows the desktop setting, 'local' is on-device SenseVoice.
// The stream and its whole-utterance fallback get the same choice; a choice that does not work fails, never another model.
function speechRequest(id) {
  if (!id) return {}
  return id === 'local' ? { modelId: 'local', backend: 'local' } : { modelId: id, backend: 'cloud' }
}
// Without the page's channel (an older host or base) nothing can be chosen: the desktop setting applies.
// With it, a value that cannot be read is not known (null), never taken as "follow the desktop".
// Resolves to the model id ('' = desktop setting) or { error } with the words to show.
async function speechChoice() {
  if (!channel) return ''
  if (!saved.loaded || saved.asr === null) take(await askSettings('get'))
  if (!saved.loaded || saved.asr === null) return { error: speechSettingError }
  // The saved value only: a choice still being saved (and that may fail) never routes audio.
  const id = saved.asr
  if (!id) return ''
  // A host that lists the chat kind also routes a named model in both the stream and the fallback (same release);
  // an older one may use another model, so nothing is recorded there.
  if (!(ctx.ui?.modelPickerKinds || []).includes('chat') || typeof ctx.tangu?.modelCatalog !== 'function') return { error: speechHostError }
  // Only a model the host lists now: a removed connection or model would otherwise reach another service.
  let catalog = null
  try { catalog = await ctx.tangu.modelCatalog('asr') } catch {}
  const found = Array.isArray(catalog?.models) && catalog.models.find(m => m?.id === id)
  return found && found.available !== false ? id : { error: speechModelError }
}
function stopTracks(rec) {
  clearTimeout(rec.limit)
  clearTimeout(rec.keyTimer)
  if (rec.node) { rec.node.onaudioprocess = null; rec.node.disconnect() }
  rec.source?.disconnect()
  rec.stream?.getTracks().forEach(track => { track.onended = null; track.stop() })
  rec.audio?.close().catch(() => {})
  rec.audio = rec.node = rec.source = rec.stream = null
}
function hud(type, text = '', turn = activeTurn) {
  if (!disposed && armed && Number.isInteger(turn)) panel.dispatchEvent(new CustomEvent('cu-companion', {
    bubbles: true, detail: { type, text, turn },
  }))
}
let activeTurn = null
function discard(rec, message = '') {
  if (recording !== rec) return
  if (rec.sourceId === 'talk' && message) hud('failure', message, rec.turn)
  recording = null
  stopTracks(rec)
  clearTimeout(rec.timer)
  clearTimeout(rec.handshake)
  clearTimeout(rec.finishing)
  clearTimeout(rec.partialTimer)
  rec.packets.length = 0
  try { rec.connection?.close() } catch {}
  output.textContent = message
  render()
}
function accept(rec, value) {
  if (recording !== rec || !rec.released || !panel.isConnected || disposed) return
  const text = String(value || '').trim()
  if (!text) return discard(rec, t('没有识别到语音。', 'No speech detected.'))
  if (rec.sourceId === 'talk') {
    discard(rec)
    if (rec.turn !== activeTurn || !armed) return
    if (text.length > 800) return hud('failure', t('指令过长，请分段。', 'Please split this into shorter requests.'))
    hud('transcript', text, rec.turn)
    if (rec.live && requested) void capture('talk', '', true)
    return
  }
  const prefix = rec.app ? rec.app + ' · ' : ''
  const next = [draft.value.trim(), prefix + text].filter(Boolean).join('\n')
  discard(rec)
  if (next.length > draft.maxLength) {
    output.textContent = t('超出 4000 字限制，请手动合并。\n', 'Over 4,000 characters. Edit manually.\n') + text
    return
  }
  draft.value = next
  render()
}
async function batch(rec) {
  if (!rec.packets.length) return discard(rec, t('请按住说完再松开。', 'Hold while speaking, then release.'))
  try {
    const audioBase64 = wav(rec.packets)
    rec.packets.length = 0
    const text = await window.tangu.transcribeAudio({ audioBase64, mime: 'audio/wav', dictation: true, ...speechRequest(rec.asr) })
    accept(rec, text)
  } catch { discard(rec, rec.asr ? speechModelError : speechError) }
}
function recoverTranscript(rec) {
  if (rec.sourceId === 'talk') return discard(rec, speechError)
  if (recording !== rec) return
  const text = [...rec.items.values()].filter(item => item.done && item.text).map(item => item.text).join(' ')
  if (!text) return discard(rec, speechError)
  rec.released = true
  accept(rec, text)
  output.textContent = t('转写中断，仅保留已识别的完整句子。执行前请核对。', 'Transcription interrupted. Only completed phrases were kept. Check before running.') + '\n' + output.textContent
}
// The talk key keeps its own copy of the audio while streaming, so a stream that
// drops or stalls falls back to one whole-utterance transcription of the same audio
// with the same speech service, unless that model only works as a stream.
function streamFailed(rec) {
  if (recording !== rec || rec.batch) return
  const whole = rec.sourceId === 'talk' && !rec.supported && rec.all?.length
  if (!whole && (rec.sent || rec.supported || rec.items.size)) return recoverTranscript(rec)
  rec.batch = true
  clearTimeout(rec.handshake)
  clearTimeout(rec.finishing)
  clearTimeout(rec.partialTimer)
  if (whole) { rec.packets = rec.all; rec.items.clear() }
  rec.all = null
  try { rec.connection?.close() } catch {}
  rec.connection = null
  if (rec.released) void batch(rec)
}
function send(rec, packet) {
  rec.sent = true
  rec.connection.write(packet)
}
function receive(rec, event) {
  if (recording !== rec || rec.batch) return
  try {
    if (event.type === 'closed') return streamFailed(rec)
    if (event.type === 'supported') return streamOnly(rec)
    const m = JSON.parse(event.data)
    if (m.type === 'dictation.supported') streamOnly(rec)
    if (m.type === 'session.updated' && !rec.ready) {
      rec.ready = true
      clearTimeout(rec.handshake)
      for (const packet of rec.packets) send(rec, packet)
      rec.packets.length = 0
      if (rec.released) finishStream(rec)
    } else if (m.type === 'session.finished' && rec.released) {
      const items = [...rec.items.values()]
      // Words still not final when the stream ends: the whole utterance is transcribed again, never only the first half.
      if (rec.sourceId === 'talk' && items.some(item => !item.done && item.text)) return streamFailed(rec)
      accept(rec, items.filter(item => item.done).map(item => item.text).join(' '))
    } else if (m.type === 'error' || m.type === 'conversation.item.input_audio_transcription.failed') {
      streamFailed(rec)
    } else if (m.item_id && !rec.items.get(m.item_id)?.done) {
      if (m.type === 'input_audio_buffer.committed' && !rec.items.has(m.item_id)) rec.items.set(m.item_id, { text: '' })
      if (m.type === 'conversation.item.input_audio_transcription.completed') rec.items.set(m.item_id, { text: m.transcript, done: true })
      if (m.type === 'conversation.item.input_audio_transcription.text') rec.items.set(m.item_id, { text: (m.text || '') + (m.stash || '') })
      output.textContent = [...rec.items.values()].map(item => item.text).join(' ')
      if (rec.sourceId === 'talk' && !rec.released) partial(rec)
    }
  } catch { streamFailed(rec) }
}
// A model that only works as a stream gets longer to answer; there is no whole-utterance fallback for it.
function streamOnly(rec) {
  rec.supported = true
  if (rec.ready || rec.sourceId !== 'talk') return
  clearTimeout(rec.handshake)
  rec.handshake = setTimeout(() => streamFailed(rec), 8000)
}
// Shows the words while the key is held, at most every 180 ms; the latest words are never dropped.
function partial(rec) {
  clearTimeout(rec.partialTimer)
  const post = () => {
    if (recording !== rec || rec.released || rec.batch) return
    rec.lastPartial = Date.now()
    hud('partial', output.textContent, rec.turn)
  }
  const wait = 180 - (Date.now() - (rec.lastPartial || 0))
  if (wait <= 0) post()
  else rec.partialTimer = setTimeout(post, wait)
}
// If the key-up message is lost, stop recording even if the request is stalled.
function keyHeartbeat(rec) {
  rec.lastKeyAt = Date.now()
  clearTimeout(rec.keyTimer)
  rec.keyTimer = setTimeout(() => discard(rec, t('快捷键连接中断。', 'Shortcut connection interrupted.')), 2200)
}
function release(source) {
  const rec = recording
  if (!rec || rec.sourceId !== source || rec.released) return
  if (!rec.node) return discard(rec, t('麦克风还未就绪，请重新按住说话。', 'Microphone not ready. Hold again to talk.'))
  rec.released = true
  stopTracks(rec)
  render()
  rec.timer = setTimeout(() => recoverTranscript(rec), 30000)
  if (rec.batch) void batch(rec)
  // Not ready yet: the handshake limit (4 s, 8 s for a stream-only model) still decides; finishing starts once it is.
  else if (rec.ready) finishStream(rec)
}
// The stream is told the utterance ended. One that has not answered 6.5 s later is treated as failed.
function finishStream(rec) {
  if (rec.sourceId === 'talk') {
    clearTimeout(rec.finishing)
    rec.finishing = setTimeout(() => streamFailed(rec), 6500)
  }
  try { rec.connection.finish() } catch { streamFailed(rec) }
}
// The desktop stream is exclusive per window. Leave an existing composer
// dictation alone, including when it starts during the OS permission prompt.
const dictating = () => !!document.querySelector('.t2c-voicebar, .t2c-mic-control.recording')
const micBusy = t('请先结束 Tangu 听写。', 'Finish Tangu dictation first.')
async function capture(sourceId, app = '', live = false) {
  if (recording || planning || task || arming || !panel.isConnected || disposed) return
  clearResult()
  if (dictating()) { output.textContent = micBusy; if (sourceId === 'talk') hud('failure', micBusy); return }
  const rec = recording = { sourceId, app, live, turn: activeTurn, items: new Map(), packets: [] }
  render()
  if (sourceId === 'talk') keyHeartbeat(rec)
  rec.limit = setTimeout(() => live && !rec.voiced
    ? discard(rec, t('长时间没有说话，已关闭麦克风。', 'Idle. Microphone off.')) : release(sourceId), 45000)
  const choice = speechChoice().catch(() => ({ error: speechSettingError }))
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (recording !== rec || !panel.isConnected) { stream.getTracks().forEach(track => track.stop()); return }
    rec.stream = stream
    if (dictating()) return discard(rec, micBusy)
    for (const track of stream.getAudioTracks()) {
      track.onended = () => { if (recording === rec && !rec.released) recoverTranscript(rec) }
    }
    const audio = rec.audio = new AudioContext({ sampleRate: 16000 })
    if (audio.sampleRate !== 16000) throw Error()
    const input = rec.source = audio.createMediaStreamSource(stream)
    const node = rec.node = audio.createScriptProcessor(1024, 1, 1)
    function connectSpeech() {
      // The same stream the Tangu composer uses, with the speech service chosen in Forsion.
      try {
        rec.connection = window.tangu.openVoiceInput?.(rec.asr || undefined, event => queueMicrotask(() => receive(rec, event)))
      } catch {}
      rec.batch = !rec.connection
      // Released while the setting was still being read: no stream, so transcribe what was recorded.
      if (rec.batch && rec.released) { void batch(rec); return }
      if (rec.batch || rec.sourceId !== 'talk') return
      rec.all = [...rec.packets]
      // Not ready in time (a model still loading, a slow network): transcribe the whole utterance instead.
      rec.handshake = setTimeout(() => streamFailed(rec), 4000)
    }
    // The microphone records while the speech setting is read; the speech service opens once it is known.
    async function connectChosen() {
      const chosen = await choice
      if (recording !== rec) return
      if (typeof chosen !== 'string') return discard(rec, chosen.error)
      rec.asr = chosen
      connectSpeech()
    }
    if (!live) void connectChosen()
    node.onaudioprocess = ({ inputBuffer }) => {
      if (rec !== recording || rec.released) return
      if (rec.sourceId === 'talk' && Date.now() - rec.lastKeyAt > 2200) return discard(rec)
      const samples = inputBuffer.getChannelData(0)
      const pcm = new Int16Array(samples.length)
      for (let i = 0; i < samples.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767)))
      if (live) {
        // Keep a short local pre-roll. Never open a cloud stream for idle silence.
        let power = 0
        for (const value of samples) power += value * value
        const loud = power / samples.length > 0.00018
        rec.streak = loud ? (rec.streak || 0) + 1 : 0
        if (!rec.voiced && rec.streak >= 2) {
          rec.voiced = true
          hud('speech', t('正在聆听…', 'Listening…'), rec.turn)
          void connectChosen()
        }
        if (!rec.voiced && rec.packets.length >= 5) rec.packets.shift()
        if (rec.voiced) {
          rec.quiet = loud ? 0 : (rec.quiet || 0) + 1
          if (rec.quiet >= 12) return release(sourceId)
        }
      }
      if (rec.all && rec.all.length < 720) rec.all.push(pcm.buffer)
      if (rec.ready && !rec.batch) {
        try { send(rec, pcm.buffer) } catch { streamFailed(rec) }
      } else if (rec.packets.length < 720) rec.packets.push(pcm.buffer)
      else discard(rec, speechError)
    }
    input.connect(node)
    node.connect(audio.destination)
    render()
    await audio.resume()
  } catch { discard(rec, t('无法录音，请检查麦克风权限或直接输入。', 'Check microphone access or type instead.')) }
}
hold.onpointerdown = e => {
  if (!e.isTrusted || e.button !== 0 || !e.isPrimary) return
  hold.setPointerCapture(e.pointerId)
  void capture(e.pointerId)
}
hold.onpointerup = e => release(e.pointerId)
hold.onpointercancel = hold.onlostpointercapture = e => {
  if (recording?.sourceId === e.pointerId && !recording.released) discard(recording)
}
hold.onkeydown = e => {
  if (e.code === 'Space' && e.isTrusted && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault()
    if (!e.repeat) void capture('space')
  }
}
hold.onkeyup = e => { if (e.code === 'Space') { e.preventDefault(); release('space') } }
hold.onblur = () => { if (recording?.sourceId === 'space' && !recording.released) discard(recording) }
function blur() {
  if (recording && !recording.released && recording.sourceId !== 'talk') discard(recording)
}
function cancelLocal() {
  if (recording) discard(recording, recording.sourceId === 'talk' ? t('已停止。','Stopped.') : '')
  if (planning) { planning.abort(); planning = null }
  clearResult()
  render()
}
stop.onclick = () => { if (!task) cancelLocal() }
panel.onkeydown = e => { if (e.key === 'Escape' && !task) cancelLocal() }

// Arm only in response to an explicit click followed by the base's confirmation.
let requested = false
shortcut.onclick = e => { if (e.isTrusted) requested = !armed }
panel.addEventListener('cu-assist', e => {
  if (disposed) return
  const { kind, state, app, summary } = e.detail
  if (kind === 'talk') {
    if (state === 'heartbeat') {
      if (recording?.sourceId === 'talk' && !recording.released) keyHeartbeat(recording)
      return
    }
    if (state === 'cancel') {
      activeTurn = null
      if (recording?.sourceId === 'talk') discard(recording)
      return
    }
    if (state === 'down' || state === 'live') {
      activeTurn = e.detail.turn
      if (armed && requested) {
        if (task || planning || recording) hud('failure', t('请先结束面板任务。', 'Finish the panel task first.'))
        else void capture('talk', app, state === 'live')
      }
      return
    }
    if (state === 'up') { if (activeTurn === e.detail.turn) release('talk'); return }
    arming = state === 'pending' || state === 'closing'
    // Each time the companion comes on, its helper counts turns from the start again: rows are keyed by this too.
    if (requested && state === 'ready' && !armed) generation++
    armed = requested && state === 'ready'
    if (!armed && state !== 'pending') {
      requested = false
      if (recording?.sourceId === 'talk') discard(recording)
      // Closing the companion stops its voice task, once the base confirms it closed: no row stays "running", and
      // one that could not be confirmed says so instead of "stopped".
      if (state !== 'closing') for (const row of tasks) if (row.state === 'running') {
        Object.assign(row, { state: state === 'unconfirmed' ? 'unconfirmed' : 'stopped', endedAt: Date.now(), steps: null })
      }
    }
    if (armed) pageNote = ''
    else if (state === 'failed') pageNote = t('桌面助手没能打开或已断开，请再打开一次。', 'The companion could not start or was disconnected. Turn it on again.')
    else if (state === 'unconfirmed') pageNote = t('没能确认已停止，请检查 Tangu 任务。', 'Could not confirm it stopped. Check the Tangu task.')
    if (state === 'failed' || state === 'unconfirmed') output.textContent = t('快捷键不可用，请用按住说话。', 'Shortcut unavailable. Use Hold to talk.')
  } else {
    if (state === 'session-error') {
      output.textContent = t('无法打开任务。', 'Could not open task.')
      return
    }
    if (!task && state === 'pending') clearResult()
    task = ['pending', 'running', 'waiting'].includes(state) ? state : null
    if (state === 'done') output.textContent = summary || t('已完成。','Completed.')
    if (state === 'model') output.textContent = t('请先在 Tangu 选择模型。', 'Select a model in Tangu first.')
    if (state === 'failed') output.textContent = t('执行中断，请检查本机引擎与任务状态。', 'Interrupted. Check the local engine and task status.')
    if (state === 'unconfirmed') output.textContent = t('未能确认停止，请检查 Tangu 任务。', 'Stop unconfirmed. Check the Tangu task.')
  }
  render()
})
// ---- Freefall's own Space (hosts with an add-on Space): one page, four blocks.
// The switch arms the companion through the base (same confirmation, lease and checks); the two models and the
// approval level are the base's settings freefall_model / freefall_asr_model / freefall_approval, read and saved through the base.
// Recent tasks are this launch's voice tasks, kept in memory only.
const pages = new Set()
const mounts = new Set()
const tasks = []
let pageNote = ''
// Which arming of the companion a task belongs to (its helper restarts turn numbers each time).
let generation = 0
panel.addEventListener('cu-assist-task', e => {
  const d = e.detail || {}
  if (!Number.isSafeInteger(d.turn) || typeof d.text !== 'string') return
  const key = generation + ':' + d.turn
  const at = tasks.findIndex(task => task.key === key)
  const task = { key, turn: d.turn, state: String(d.state), text: d.text, startedAt: Number(d.startedAt) || Date.now(),
    endedAt: Number(d.endedAt) || null, steps: Number.isSafeInteger(d.steps) ? d.steps : null }
  if (at >= 0) tasks.splice(at, 1)
  tasks.unshift(task)
  if (tasks.length > 20) tasks.length = 20
  render()
})
// The three settings, kept here for every page of this run: a page opened later, or a read that succeeds only on the
// startup retry, shows the same values. Answers older than the newest one applied are dropped.
const saved = { model: null, approval: null, asr: null, asrSaves: false, loaded: false }
const wanted = new Map(), sending = new Set()
let settingSeq = 0, appliedSeq = 0
// Unanswered (the base is too old, not running, or slow) = not known.
function askSettings(op, key, value) {
  const seq = ++settingSeq
  if (!channel) return Promise.resolve({ error: 'unavailable', seq })
  return new Promise(resolve => {
    let late = false
    const timer = setTimeout(() => { late = true; resolve({ error: 'timeout', seq }) }, 5000)
    Promise.resolve().then(() => channel(op, key, value, spaced)).catch(() => ({ error: 'unavailable' }))
      .then(d => {
        clearTimeout(timer)
        // A save that lands after its timeout: read again so the page shows what is stored now.
        if (late && op === 'set' && !disposed) void askSettings('get').then(take)
        resolve({ ...(d && typeof d === 'object' ? d : { error: 'unavailable' }), seq })
      })
  })
}
function take(d) {
  if (!d || d.error || d.seq < appliedSeq) return false
  appliedSeq = d.seq
  // An older base answers without `asr`: it cannot save one either, so the desktop setting applies ('') and the
  // row stays off.
  Object.assign(saved, { model: d.model, approval: d.approval, asr: 'asr' in d ? d.asr : '', asrSaves: 'asr' in d, loaded: true })
  render()
  return true
}
// The last choice wins: saves of one key go one at a time, and a choice made while one is on its way is sent next.
// A save that times out may still land, so the value is read again rather than kept as it was.
async function saveSetting(key, value) {
  wanted.set(key, value)
  render()
  if (sending.has(key)) return
  sending.add(key)
  try {
    while (wanted.has(key) && !disposed) {
      const next = wanted.get(key)
      const d = await askSettings('set', key, next)
      if (wanted.get(key) === next) wanted.delete(key)
      if (d.error === 'timeout') take(await askSettings('get'))
      else take(d)
    }
  } finally { sending.delete(key); wanted.delete(key); render() }
}
const SAVED_AS = { freefall_model: 'model', freefall_asr_model: 'asr', freefall_approval: 'approval' }
const shown = key => wanted.has(key) ? wanted.get(key) : saved[SAVED_AS[key]]
let warmTries = 0, warmTimer = null
// Reads once the Space is listed (which also tells the base's settings list), retried while unanswered.
function warm() {
  clearTimeout(warmTimer)
  void askSettings('get').then(d => {
    if (take(d) || disposed || !spaced) return
    if (++warmTries < 20) warmTimer = setTimeout(warm, 3000)
  })
}
const TIERS = [
  ['every', t('每步都问', 'Ask every step'), t('每个会改东西的步骤都先问', 'Asks before each step that changes something')],
  ['risky', t('只问要紧的', 'Ask what matters'), t('发送、删除、付款、输入密码前问；看不出要动哪里时也问', 'Asks before sending, deleting, paying or entering a password, and when it cannot tell what a step acts on')],
  ['none', t('全不问', 'Never ask'), t('不经询问就发送、删除、付款和输入密码；按两下 Esc 随时停', 'Sends, deletes, pays and enters passwords without asking. Press Esc twice to stop anytime')],
]
const RESULT = { running: [t('进行中', 'Running'), ''], done: [t('完成', 'Done'), ''], stopped: [t('已停止', 'Stopped'), 'stop'],
  timeout: [t('已超时', 'Timed out'), 'stop'], failed: [t('失败', 'Failed'), 'fail'],
  unconfirmed: [t('没能确认停下', 'Could not confirm it stopped'), 'fail'] }
function took(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return t(s + ' 秒', s + ' s')
  return t(Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒', Math.floor(s / 60) + ' min ' + (s % 60) + ' s')
}
const pageCss = `
.ffs{height:100%;overflow:auto;background:var(--bg);color:var(--text)}
.ffs-in{max-width:840px;margin:0 auto;padding:36px 24px 48px;display:flex;flex-direction:column;gap:28px}
.ffs h1{margin:0;font-size:20px;font-weight:650}
.ffs-sub{margin:4px 0 0;color:var(--text-faint);font-size:var(--ui-font-meta,12px)}
.ffs-card{border-radius:var(--radius-md);background:var(--overlay-light)}
.ffs-card .settings-control-row{padding:12px 16px;min-height:60px}
.ffs-h{display:block;color:var(--text);font-size:var(--ui-font-meta,12px);font-weight:620}
.ffs-hs{display:block;margin:2px 0 10px;color:var(--text-faint);font-size:var(--ui-font-caption,11px)}
.ffs-tiers{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.ffs-tier{all:unset;box-sizing:border-box;cursor:pointer;display:block;padding:14px 16px;border-radius:var(--radius-md);background:var(--overlay-light);color:var(--text)}
.ffs-tier:hover{background:var(--overlay-medium)}
.ffs-tier[aria-checked=true]{background:color-mix(in srgb, var(--accent-ink) 12%, transparent)}
.ffs-tier[aria-checked=true] b{color:var(--accent-ink)}
.ffs-tier:focus-visible{outline:var(--focus-ring) solid var(--accent-line);outline-offset:2px}
.ffs-tier[aria-disabled=true]{cursor:default;opacity:.6}
.ffs-tier b{display:block;font-size:var(--ui-font-meta,12px);font-weight:620}
.ffs-tier span{display:block;margin-top:4px;color:var(--text-muted);font-size:var(--ui-font-caption,11px);line-height:1.5}
.ffs-list{display:flex;flex-direction:column}
.ffs-task{display:grid;grid-template-columns:1fr 64px 76px 56px 48px;gap:12px;align-items:center;padding:11px 16px;font-size:var(--ui-font-meta,12px)}
.ffs-task+.ffs-task{border-top:var(--border-width) solid var(--border)}
.ffs-task .q{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ffs-task .m{color:var(--text-faint);font-variant-numeric:tabular-nums;text-align:right}
.ffs-task .r{font-weight:560}.ffs-task .r.stop{color:var(--text-muted)}.ffs-task .r.fail{color:var(--danger)}
.ffs-empty{padding:16px;color:var(--text-muted);font-size:var(--ui-font-meta,12px)}
.ffs-foot{margin:8px 2px 0;color:var(--text-faint);font-size:var(--ui-font-caption,11px)}
.ffs-pick{flex:0 1 260px;display:flex;justify-content:flex-end}
.ffs-pick input{box-sizing:border-box;width:100%;padding:6px 10px;border:none;border-radius:var(--radius-sm);background:var(--overlay-medium);color:inherit;font:inherit;font-size:var(--ui-font-meta,12px)}
.ffs-pick input:focus-visible{outline:var(--focus-ring) solid var(--accent-line);outline-offset:1px}
.ffs-go{all:unset;cursor:pointer;color:var(--accent-ink);font-weight:560;font-size:var(--ui-font-meta,12px)}
.ffs-go:hover{text-decoration:underline}
.ffs-go:focus-visible{outline:var(--focus-ring) solid var(--accent-line);outline-offset:2px}
`
// The view behind the Space: the page in the main window once the Space is listed; otherwise a line that says where
// Freefall is (the live view, or the main window for a detached one). Redrawn when the Space shows up.
function mountView(el) {
  let off = () => {}
  const draw = () => { off(); el.replaceChildren(); off = inMain && spaced ? mountPage(el) : mountNotice(el) }
  mounts.add(draw)
  draw()
  return () => { mounts.delete(draw); off(); el.replaceChildren() }
}
function mountNotice(el) {
  make(el, 'style').textContent = pageCss
  const inner = make(make(el, 'div', null, 'ffs'), 'div', null, 'ffs-in')
  const head = make(inner, 'div')
  make(head, 'h1', 'Freefall')
  make(head, 'p', inMain ? t('Freefall 的控制在「被操控的窗口」里。', 'Freefall controls are in the Controlled window view.')
    : t('请在主窗口里打开 Freefall。', 'Open Freefall in the main window.'), 'ffs-sub')
  const go = button(make(inner, 'div'), inMain ? t('打开被操控的窗口', 'Open Controlled window') : t('回到主窗口', 'Back to the main window'))
  go.className = 'ffs-go'
  go.onclick = () => inMain ? ctx.app.openLink('forsion://open?view=plugin:' + encodeURIComponent(ctx.base.id) + ':live') : toMain()
  return () => {}
}
function mountPage(el) {
  const style = make(el, 'style')
  style.textContent = pageCss
  const root = make(el, 'div', null, 'ffs')
  const inner = make(root, 'div', null, 'ffs-in')
  const head = make(inner, 'div')
  make(head, 'h1', 'Freefall')
  make(head, 'p', t('按住快捷键说一句，Forsion 在你的电脑上替你操作。', 'Hold the shortcut and say it, and Forsion acts on your computer for you.'), 'ffs-sub')

  function row(title) {
    const card = make(inner, 'div', null, 'ffs-card')
    const line = make(card, 'div', null, 'settings-control-row')
    const copy = make(make(line, 'div', null, 'settings-control-copy'), 'span')
    make(copy, 'strong', title)
    return { line, hint: make(copy, 'small') }
  }
  const companion = row(t('桌面助手', 'Desktop companion'))
  const toggle = button(companion.line, null, 'talk')
  toggle.className = 'settings-switch'
  toggle.dataset.cuAssistFor = 'freefall'
  toggle.setAttribute('role', 'switch')
  toggle.setAttribute('aria-label', t('桌面助手', 'Desktop companion'))
  make(toggle, 'span')
  toggle.onpointerdown = attach
  // Same as the live view's button: only a trusted click asks the base, which confirms before arming.
  toggle.onclick = e => { if (e.isTrusted) requested = !armed }

  const model = row(t('语音任务用的模型', 'Model for voice tasks'))
  const autoHint = t('留空时优先用适合电脑操作的快模型，没有就用 Forsion 的缺省模型', 'When empty, a fast model suited to computer use is preferred, otherwise your Forsion default model')
  model.hint.textContent = autoHint
  const pick = make(model.line, 'div', null, 'ffs-pick')
  let picker, input
  function saveModel(value) {
    if (!saved.loaded || shown('freefall_model') === null || value === shown('freefall_model')) return
    void saveSetting('freefall_model', value)
  }
  try {
    picker = ctx.ui.mountModelPicker(pick, { kind: 'chat', value: '', disabled: true, label: t('语音任务用的模型', 'Model for voice tasks'),
      followLabel: t('自动', 'Automatic'), onChange: saveModel })
  } catch { picker = null }
  if (!picker) {
    input = make(pick, 'input')
    input.placeholder = t('自动', 'Automatic')
    input.maxLength = 256
    input.disabled = true
    input.setAttribute('aria-label', t('语音任务用的模型', 'Model for voice tasks'))
    input.onchange = () => saveModel(input.value.trim())
  }

  const speech = row(t('语音识别模型', 'Speech recognition model'))
  const speechHint = t('留空时跟随桌面的语音识别设置', 'When empty, follows the desktop speech recognition setting')
  speech.hint.textContent = speechHint
  const speechPick = make(speech.line, 'div', null, 'ffs-pick')
  let speechPicker, speechInput
  function saveSpeech(value) {
    if (!saved.loaded || !saved.asrSaves || shown('freefall_asr_model') === null || value === shown('freefall_asr_model')) return
    void saveSetting('freefall_asr_model', value)
  }
  // Hosts older than the chat kind still have the speech kind; a host without a picker gets a text field.
  try {
    speechPicker = ctx.ui.mountModelPicker(speechPick, { kind: 'asr', value: '', disabled: true, label: t('语音识别模型', 'Speech recognition model'),
      followLabel: t('跟随桌面设置', 'Follow desktop setting'), onChange: saveSpeech })
  } catch { speechPicker = null }
  if (!speechPicker) {
    speechInput = make(speechPick, 'input')
    speechInput.placeholder = t('跟随桌面设置', 'Follow desktop setting')
    speechInput.maxLength = 256
    speechInput.disabled = true
    speechInput.setAttribute('aria-label', t('语音识别模型', 'Speech recognition model'))
    speechInput.onchange = () => saveSpeech(speechInput.value.trim())
  }

  const level = make(inner, 'div')
  make(level, 'span', t('审批档位', 'Approval level'), 'ffs-h')
  make(level, 'span', t('助手做事时，哪些步骤要先问你。', 'Which steps the companion asks you about first.'), 'ffs-hs')
  const group = make(level, 'div', null, 'ffs-tiers')
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', t('审批档位', 'Approval level'))
  // An unknown stored level is judged as "every" by the engine: shown so, and any choice replaces it.
  const levelNow = () => saved.loaded ? (TIERS.some(([v]) => v === shown('freefall_approval')) ? shown('freefall_approval') : 'every') : null
  const tiers = TIERS.map(([value, name, detail]) => {
    const tier = make(group, 'button', null, 'ffs-tier')
    tier.type = 'button'
    tier.setAttribute('role', 'radio')
    make(tier, 'b', name)
    make(tier, 'span', detail)
    // Only the setting changes here; leaving "never ask" withdraws its consent in the engine when it is saved.
    tier.onclick = () => {
      if (!saved.loaded || shown('freefall_approval') === value) return
      void saveSetting('freefall_approval', value)
    }
    return [value, tier]
  })
  const levelNote = make(level, 'p', null, 'ffs-foot')

  const recent = make(inner, 'div')
  make(recent, 'span', t('最近任务', 'Recent tasks'), 'ffs-h').style.marginBottom = '10px'
  const list = make(recent, 'div', null, 'ffs-card ffs-list')
  make(recent, 'p', t('只显示这次启动以来的任务', 'Only tasks since Forsion started'), 'ffs-foot')

  function update() {
    const current = shown('freefall_model')
    const known = saved.loaded && current !== null
    if (picker) picker.update({ value: known ? current : '', disabled: !known })
    if (input) { input.disabled = !known; if (document.activeElement !== input) input.value = known ? current : '' }
    model.hint.textContent = known ? autoHint : t('读不到当前设置', 'Current setting unavailable')
    const speechNow = shown('freefall_asr_model')
    const speechKnown = saved.loaded && speechNow !== null && saved.asrSaves
    if (speechPicker) speechPicker.update({ value: speechKnown ? speechNow : '', disabled: !speechKnown })
    if (speechInput) { speechInput.disabled = !speechKnown; if (document.activeElement !== speechInput) speechInput.value = speechKnown ? speechNow : '' }
    speech.hint.textContent = speechKnown ? speechHint : saved.loaded && !saved.asrSaves
      ? t('更新「电脑操作」插件后才能在这里选', 'Update the Computer Use plugin to choose it here') : t('读不到当前设置', 'Current setting unavailable')
    const chosen = levelNow()
    for (const [value, tier] of tiers) {
      tier.setAttribute('aria-checked', String(chosen === value))
      tier.setAttribute('aria-disabled', String(!saved.loaded))
    }
    levelNote.textContent = !saved.loaded ? t('读不到当前档位', 'Current level unavailable')
      : chosen === 'none' ? t('第一次用时会在 Forsion 里请你另外同意一次。', 'Forsion asks for your OK once the first time it is used.') : ''
    levelNote.hidden = !levelNote.textContent
    toggle.setAttribute('aria-checked', String(armed))
    toggle.classList.toggle('active', armed)
    toggle.disabled = arming || (!armed && !!(recording || planning || task))
    companion.hint.textContent = armed ? t('已启用 · 按住 ⌃⌥空格说话', 'On · Hold ⌃⌥Space to talk')
      : arming ? t('正在处理…', 'Working…') : pageNote || t('未启用', 'Off')
    list.replaceChildren()
    if (!tasks.length) make(list, 'div', t('还没有任务。按住 ⌃⌥空格说一句试试。', 'No tasks yet. Hold ⌃⌥Space and say something.'), 'ffs-empty')
    for (const task of tasks) {
      const line = make(list, 'div', null, 'ffs-task')
      make(line, 'span', task.text, 'q').title = task.text
      const [label, cls] = RESULT[task.state] || RESULT.failed
      make(line, 'span', label, 'r' + (cls ? ' ' + cls : ''))
      make(line, 'span', task.endedAt ? took(task.endedAt - task.startedAt) : '', 'm')
      make(line, 'span', task.steps == null ? '' : t(task.steps + ' 步', task.steps + (task.steps === 1 ? ' step' : ' steps')), 'm')
      make(line, 'span', new Date(task.startedAt).toLocaleTimeString(t('zh-CN', 'en-US'), { hour: '2-digit', minute: '2-digit', hour12: false }), 'm')
    }
  }
  pages.add(update)
  update()
  if (!saved.loaded) void askSettings('get').then(take)
  return () => {
    pages.delete(update)
    try { picker?.dispose() } catch {}
    try { speechPicker?.dispose() } catch {}
  }
}
// Registered in every window where the Space can exist: the host lists the Space only once this view is there.
if (viewable) ctx.registerView({ id: VIEW, title: 'Freefall', mount: el => mountView(el) })

function reset() {
  activeTurn = null
  requested = armed = arming = false
  task = null
  cancelLocal()
  draft.value = ''
  render()
}
// Observe only during an interaction. The host reattaches the same node on redraw.
const observer = new MutationObserver(() => {
  if (!panel.isConnected) reset()
  else if (recording && !recording.batch && dictating()) recoverTranscript(recording)
})
window.addEventListener('blur', blur)
window.addEventListener('pagehide', reset)
render()
return () => {
  disposed = true
  clearTimeout(listTimer)
  clearTimeout(warmTimer)
  unlisten()
  observer.disconnect()
  window.removeEventListener('blur', blur)
  window.removeEventListener('pagehide', reset)
  reset()
  // Leaving the slot releases the companion's lease; detaching stops the base serving it.
  if (host) {
    panel.remove()
    host.dispatchEvent(new CustomEvent('cu-assist-detach', { bubbles: true }))
    host.remove()
  }
  undo()
  unmark()
  unstyle()
}
