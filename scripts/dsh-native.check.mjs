import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshSources, frameCapture, readAccess, controlInput, windowPointer, windowKeyboard } from './dsh-native.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 'tangu-dsh-tests-'))
try {
  const sources = await dshSources(temp)
  const original = readFileSync(join(root, 'native/macos/dsh/AXAccess.swift'), 'utf8')
  const adapter = readAccess(original)
  assert.match(adapter, /AXUIElementCopyMultipleAttributeValues\(element, names as CFArray/)
  assert.match(adapter, /let names = scope.names/)
  assert.match(adapter, /struct AXRootDiscovery \{/)
  assert.doesNotMatch(adapter, /AXUIElementSetAttributeValue|AXUIElementPerformAction|dlopen\(/)
  const writer = controlInput(original)
  assert.match(writer, /try before\(\)\s+return AXUIElementPerformAction/)
  assert.match(writer, /try before\(\)\s+let error = AXUIElementSetAttributeValue\(element, attributeName/)
  assert.doesNotMatch(writer, /pasteCommand|NSPasteboard|dlopen\(/)
  for (const changed of [original.replace('func metadata(', 'func renamed('), original + '\n    func children(',
    original.replace('struct AXRootDiscovery {', 'struct RenamedDiscovery {')]) {
    assert.throws(() => readAccess(changed), /Check DSH declaration/)
  }
  const window = readFileSync(join(root, 'native/macos/dsh/WindowCapture.swift'), 'utf8')
  const frames = frameCapture(window)
  assert.match(frames, /SCScreenshotManager.captureImage/)
  assert.match(frames, /guard image.width == pixelsWide, image.height == pixelsHigh/)
  assert.match(frames, /finish\(\.success\(image\)\)/)
  assert.doesNotMatch(frames, /CapturedPNG|CGImageDestination|Self\.encode\(/)
  for (const changed of [window.replace('Self.encode(image)', 'Self.serialize(image)'), window + '\nfinish(.success(png))']) {
    assert.throws(() => frameCapture(changed), /Check DSH declaration/)
  }
  const pointer = readFileSync(join(root, 'native/macos/dsh/WindowPointerInput.swift'), 'utf8')
  const keyboard = readFileSync(join(root, 'native/macos/dsh/KeyboardInput.swift'), 'utf8')
  assert.equal(windowPointer(pointer).match(/try poster\.checkTarget\(\)/g)?.length, 4)
  assert.equal(windowKeyboard(keyboard).match(/try preparePair\?\(/g)?.length, 2)
  for (const [adapt, input, site] of [
    [controlInput, original, 'return AXUIElementPerformAction('],
    [controlInput, original, 'let error = AXUIElementSetAttributeValue(element, attributeName as CFString, value)'],
    [windowPointer, pointer, 'guard current.bounds == route.bounds'],
    [windowPointer, pointer, 'try await Self.postPair(downInterval:'],
    [windowPointer, pointer, 'postPointer(wheel, to: route.owner.pid, system: false)'],
    [windowPointer, pointer, 'units: .line, wheelCount: 2,'],
    [windowKeyboard, keyboard, 'willPost(press.pid)'],
    [windowKeyboard, keyboard, 'willPost(scalars.index(after: index)'],
  ]) {
    assert.throws(() => adapt(input.replace(site, 'changed')), /Check DSH declaration/)
    assert.throws(() => adapt(input.replace(site, site + '\n                ' + site)), /Check DSH declaration/)
  }
  console.log('PASS pinned DSH build inputs and declaration drift')
  if (process.platform === 'darwin') {
    const binary = join(temp, 'observations')
    const target = (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx14.0'
    execFileSync('xcrun', ['swiftc', '-parse-as-library', '-target', target, ...sources,
      'scripts/fixtures/DSHObservationTest.swift', 'scripts/fixtures/DSHCaptureTest.swift',
      'scripts/fixtures/DSHInputTest.swift', '-o', binary],
    { cwd: root, stdio: 'inherit' })
    execFileSync(binary, [], { stdio: 'inherit', timeout: 15000 })
  }
} finally { rmSync(temp, { recursive: true, force: true }) }
