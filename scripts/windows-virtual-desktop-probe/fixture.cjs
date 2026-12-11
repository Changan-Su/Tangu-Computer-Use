const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdirSync, mkdtempSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { app, BrowserWindow } = require('electron')

assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_WORKFLOW, 'cu-parity-windows')
assert.equal(process.env.GITHUB_JOB, 'virtual-desktop-research')
const native = require(path.resolve(process.argv[2]))
const output = path.resolve(process.argv[3])
mkdirSync(output, { recursive: true })
app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'forsion-p4-')))
const report = { platform: process.platform, arch: process.arch, osRelease: os.release(), electron: process.versions.electron, phases: {} }
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function until(test, label) {
  for (let i = 0; i < 60; i++) {
    const result = await test()
    if (result) return result
    await sleep(100)
  }
  throw new Error(label)
}

async function window(title, x, fixture = false) {
  const win = new BrowserWindow({ title, x, y: 130, width: 570, height: 390, frame: false, show: false })
  if (fixture) await win.loadFile(path.join(__dirname, 'page.html'))
  else await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<title>' + title + '</title><h1>' + title + '</h1>'))
  win.show()
  return win
}

async function focus(win, label) {
  const handle = win.getNativeWindowHandle()
  win.focus()
  await until(() => {
    const state = native.state(handle)
    if (state.foreground) return true
    if (state.current && !state.cloaked) native.activate(handle)
    return false
  }, label)
}

function measurePixels(bitmap) {
  const offset = bitmap.readUInt32LE(10), width = bitmap.readInt32LE(18), height = -bitmap.readInt32LE(22)
  const color = (x, y) => bitmap.readUInt32LE(offset + 4 * (y * width + x)) & 0xffffff
  const left = 0xfd7204, right = 0xfb1946, on = 0x1ff781, off = 0x693bee
  for (let y = 10; y < 60; y++) {
    for (let x = 3; x < Math.min(65, width - 370); x++) {
      if (color(x, y) !== left || color(x + 340, y) !== right) continue
      let tick = 0
      for (let bit = 0; bit < 16; bit++) {
        const pixel = color(x + 22 + bit * 20, y)
        if (pixel === on) tick |= 1 << bit
        else if (pixel !== off) return null
      }
      return tick
    }
  }
  return null
}

function frame(handle, flag, fixture, phase, sample) {
  const before = Date.now()
  const { ok, bitmap } = native.print(handle, flag)
  const ms = Date.now() - before
  const tick = measurePixels(bitmap)
  if (sample === 0 || sample === 5)
    writeFileSync(path.join(output, [fixture, phase, flag, sample].join('-') + '.bmp'), bitmap)
  const expected = Math.floor(Date.now() / 100) & 0xffff
  return { ok: Boolean(ok), ms, tick, ageMs: tick === null ? null : ((expected - tick + 65536) & 0xffff) * 100,
    hash: createHash('sha256').update(bitmap).digest('hex') }
}

async function gather(win, fixtureName, phaseName) {
  const handle = win.getNativeWindowHandle()
  const samples = []
  for (let i = 0; i < 6; i++) {
    const nativeState = native.state(handle)
    const renderer = await win.webContents.executeJavaScript('window.sample()')
    const flags = [0, 2].map(flag => ({ flag, ...frame(handle, flag, fixtureName, phaseName, i) }))
    samples.push({ nativeState, renderer, flags })
    await sleep(500)
  }
  return samples
}

async function click(win, guard, prepare) {
  const handle = win.getNativeWindowHandle()
  const controls = []
  for (const route of [0, 1]) {
    await prepare?.()
    const before = await win.webContents.executeJavaScript('window.sample()')
    const precondition = { fixture: native.state(handle), guard: native.state(guard) }
    if (!precondition.guard.foreground) {
      controls.push({ route: route === 0 ? 'root' : 'renderer-child', precondition, skipped: 'Owned guard was not foreground' })
      continue
    }
    const code = native.postClick(handle, 155, 126, route)
    await sleep(600)
    const after = await win.webContents.executeJavaScript('window.sample()')
    const afterState = { fixture: native.state(handle), guard: native.state(guard) }
    controls.push({ route: route === 0 ? 'root' : 'renderer-child', code,
      deliveredClicks: after.clicks - before.clicks, trustedClicks: after.trustedClicks - before.trustedClicks,
      precondition, afterState })
  }
  return controls
}

async function main() {
  let parked, control, anchor, originalDesktop, otherDesktop
  try {
    control = await window('Forsion P4 foreground control', 390)
    const controlHandle = control.getNativeWindowHandle()
    await focus(control, 'Owned control never acquired foreground')
    originalDesktop = native.state(controlHandle).desktop
    native.chord(controlHandle, 0x44)
    await until(() => !native.state(controlHandle).current, 'Win+Ctrl+D did not switch to a secondary desktop')

    anchor = await window('Forsion P4 secondary desktop control', 380)
    const anchorHandle = anchor.getNativeWindowHandle()
    await focus(anchor, 'Secondary owned window never acquired foreground')
    otherDesktop = native.state(anchorHandle).desktop
    assert.notEqual(otherDesktop, originalDesktop)
    native.chord(anchorHandle, 0x25)
    await until(() => native.state(controlHandle).current && !native.state(anchorHandle).current, 'Did not return to the exact original desktop')

    parked = await window('Forsion P4 Electron renderer', 35, true)
    const parkedHandle = parked.getNativeWindowHandle()
    await focus(parked, 'The Electron fixture did not acquire foreground')
    const before = native.state(parkedHandle)
    assert.equal(before.current, 1)
    assert.equal(before.cloaked, 0)
    assert.equal(before.desktop, originalDesktop)
    report.phases.exposed = { samples: await gather(parked, 'p4', 'exposed'), post: await click(parked, parkedHandle) }

    await focus(control, 'The original desktop control must hold the foreground')
    const moveResult = native.move(parkedHandle, otherDesktop)
    report.moveResult = moveResult
    assert.equal(moveResult, 0)
    await until(() => {
      const state = native.state(parkedHandle)
      return state.desktop === otherDesktop && state.current === 0 && state.cloaked === 2
    }, 'The API returned without parking the Electron HWND on the inactive desktop')
    await sleep(1800)
    report.phases.parked = { samples: await gather(parked, 'p4', 'parked') }
    const ensureOriginalDesktop = async () => {
      if (!native.state(controlHandle).current) {
        await focus(anchor, 'Secondary owned anchor must regain foreground before restoring the original desktop')
        native.chord(anchorHandle, 0x25)
        await until(() => native.state(controlHandle).current, 'The original desktop did not become current again')
      }
      await focus(control, 'The original owned control must be foreground before posting to the parked HWND')
      assert.equal(native.state(parkedHandle).current, 0)
    }
    report.phases.parked.post = await click(parked, controlHandle, ensureOriginalDesktop)
    await ensureOriginalDesktop()
    assert.ok(report.phases.parked.samples.every(sample => sample.nativeState.desktop === otherDesktop &&
      sample.nativeState.current === 0 && sample.nativeState.cloaked === 2))

    const returnResult = native.move(parkedHandle, originalDesktop)
    report.returnResult = returnResult
    assert.equal(returnResult, 0)
    await until(() => {
      const state = native.state(parkedHandle)
      return state.desktop === originalDesktop && state.current === 1 && state.cloaked === 0
    }, 'The Electron HWND did not return to its original desktop')
    await focus(parked, 'Returned fixture did not regain foreground')
    await sleep(650)
    report.phases.returned = { samples: await gather(parked, 'p4', 'returned'), post: await click(parked, parkedHandle) }
    for (const phase of ['exposed', 'returned']) {
      const { samples } = report.phases[phase]
      assert.ok(samples.at(-1).renderer.raf > samples[0].renderer.raf, 'The visible renderer must advance its animation')
      assert.ok(new Set(samples.map(sample => sample.flags[1].tick).filter(tick => tick !== null)).size >= 3,
        'The visible flag 2 frames must serve as a fresh native positive control')
    }
    report.pass = true
  } catch (error) {
    report.error = error.stack
    console.error(error.stack)
  } finally {
    try {
      if (control && anchor && originalDesktop && otherDesktop) {
        const controlHandle = control.getNativeWindowHandle()
        const anchorHandle = anchor.getNativeWindowHandle()
        if (native.state(controlHandle).current) {
          await focus(control, 'The original owned control was not available for cleanup')
          native.chord(controlHandle, 0x27)
        }
        await until(() => native.state(anchorHandle).current, 'The temporary desktop was not current for cleanup')
        await focus(anchor, 'The secondary owned control was not available for cleanup')
        native.chord(anchorHandle, 0x73)
        await until(() => native.state(controlHandle).current, 'The temporary secondary desktop did not close')
        report.closedTemporaryDesktop = true
      }
    } catch (cleanup) {
      report.cleanupError = cleanup.message
      report.pass = false
    }
    for (const win of [parked, anchor, control]) if (win && !win.isDestroyed()) win.destroy()
    writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report))
    app.exit(report.pass ? 0 : 1)
  }
}

app.whenReady().then(main)
