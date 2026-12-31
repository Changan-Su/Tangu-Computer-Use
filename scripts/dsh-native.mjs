// Build DSH observation and window input inside the signed helper. Keep the pinned files intact.
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const mac = fileURLToPath(new URL('../native/macos/', import.meta.url))
const upstream = join(mac, 'dsh')
const whole = ['AXObservedChildren', 'AXTextFormatter', 'AXTreeProjection', 'NativePlatform', 'Protocol',
  'ScreenshotTrace', 'WindowGeometry', 'WindowSpaces', 'HeldInputs', 'KeyChord', 'PIDEventPoster',
  'PointerObstruction', 'SystemKeyboardInput', 'SystemPointerInput']

// A renamed, ambiguous or reordered declaration needs an explicit adapter update.
function offset(text, key) {
  const start = text.indexOf(key)
  if (start < 0 || start !== text.lastIndexOf(key)) throw new Error('Check DSH declaration: ' + key)
  return start
}
function section(text, first, next) {
  const start = offset(text, first), end = offset(text, next)
  if (end <= start) throw new Error('Check DSH ordering: ' + first)
  return text.slice(start, end)
}
function replaceOnce(text, key, value) {
  offset(text, key)
  return text.replace(key, value)
}

// The reader only discovers controls. AXValue is
// intentionally fetched separately after validating role, subrole and AXProtectedContent.
export function readAccess(source) {
  const part = (from, to) => section(source, from, to)
  let reader = part('enum AXTreeFrame', '/// Attribute-setting action names') +
    part('struct AXRootDiscovery {', '    private let framework:') + `
    let deadline: ContinuousClock.Instant
    init(deadline: ContinuousClock.Instant, timeout: Float, cancellation: CancellationLatch) {
        self.deadline = deadline
        self.timeout = timeout
        self.cancellation = cancellation
    }
` +
    part('    private func prepare(', '    func hoverElement(') +
    part('    func children(', '    private func processID(') +
    part('    func actions(', '    func listActions(') +
    part('    func writable(', '    func requireEnabled(') +
    part('    private func bounds(position:', '    private func enableAX(') + '}\n'
  reader = replaceOnce(reader, 'let error = AXUIElementSetMessagingTimeout(element, limit ?? timeout)',
    'let error = AXUIElementSetMessagingTimeout(element, try remainingTimeout(limit ?? timeout))')
  const fields = part('        let names = ["AXRole", "AXTitle"', '        var output: CFArray?')
  reader = replaceOnce(reader, 'private func metadata(_ element: AXUIElement)',
    'private func metadata(_ element: AXUIElement, scope: DSHAttributeScope = .outline)')
  reader = replaceOnce(reader, fields, '        let names = scope.names\n')
  for (const name of ['metadata(', 'bounds(position:', 'childValues(', 'readChildren(_ parent: AXUIElement, budget: inout AXChildRecoveryBudget,']) {
    reader = replaceOnce(reader, 'private func ' + name, 'func ' + name)
  }
  return reader
}

// Forsion builds its grid and JPEG from the same CGImage. Keep DSH's window selection,
// geometry checks, cancellation and single-flight callback. Skip the PNG transport step.
export function frameCapture(source) {
  const encoder = section(source, '    private static func encode(_ image: CGImage)', '    private static func captureFailure(')
  let code = replaceOnce(source, encoder, '')
  code = replaceOnce(code, 'struct CapturedPNG: Sendable { let bytes: Data; let width: Int; let height: Int }', '')
  code = replaceOnce(code, '                        let png = try autoreleasepool { try Self.encode(image) }\n', '')
  code = replaceOnce(code, 'finish(.success(png))', 'finish(.success(image))')
  code = replaceOnce(code, 'private static let encoder = DispatchQueue(label: "dsh.cua.png")', 'private static let handoff = DispatchQueue(label: "dsh.cua.frame")')
  code = replaceOnce(code, 'encoder.async {', 'handoff.async {')
  return code.replaceAll('CapturedPNG', 'CGImage').replaceAll('png-encode.', 'frame-handoff.')
}

// Keep mutations separate from discovery. The only caller builds a typed operation,
// never a model-provided action or attribute. Check again after AXEnabled and timeout setup.
export function controlInput(source) {
  let input = section(source, '    func requireEnabled(', '    func setAttribute(') +
    section(source, '    func apply(_ change: ElementChange)', '    func pasteCommand(') +
    section(source, '    private func textRange(', '    func bounds(_ element:')
  input = replaceOnce(input, 'func perform(_ element: AXUIElement, _ action: String)',
    'private func perform(_ element: AXUIElement, _ action: String, before: () throws -> Void)')
  input = replaceOnce(input, '            return AXUIElementPerformAction(',
    '            try before()\n            return AXUIElementPerformAction(')
  input = replaceOnce(input, 'func apply(_ change: ElementChange)',
    'func apply(_ change: ElementChange, before: () throws -> Void)')
  input = replaceOnce(input, 'try perform(element, action)', 'try perform(element, action, before: before)')
  input = replaceOnce(input, '            let error = AXUIElementSetAttributeValue(element, attributeName as CFString, value)',
    '            try before()\n            let error = AXUIElementSetAttributeValue(element, attributeName as CFString, value)')
  input = replaceOnce(input, '            let error = AXUIElementSetAttributeValue(element, "AXSelectedTextRange" as CFString, value)',
    '            try before()\n            let error = AXUIElementSetAttributeValue(element, "AXSelectedTextRange" as CFString, value)')
  return 'extension AXAccess {\n' + input + '}\n'
}

// Keep the event builders, pacing and balanced releases upstream. Check the destination again
// between a tracking event and each press. Tangu's wheel API uses pixels, including a zero primer.
export function windowPointer(source) {
  let pointer = replaceOnce(source, 'private let poster: PIDEventPoster', 'private let poster: DSHWindowInput')
  pointer = replaceOnce(pointer, 'init(poster: PIDEventPoster,', 'init(poster: DSHWindowInput,')
  pointer = replaceOnce(pointer, 'private func mouseEvent(', 'func mouseEvent(')
  // The socket worker can ask WindowServer for one window instead of listing the
  // entire desktop for every down. Keep upstream's process, lock and frame checks.
  pointer = replaceOnce(pointer, 'static func validateWindow(_ route: WindowRoute)',
    'static func validateWindow(_ route: WindowRoute, readBounds: (Int32, UInt32) throws -> WindowBounds = { try NativePlatform.ownedWindow($0, $1).bounds })')
  pointer = replaceOnce(pointer, 'let current = try NativePlatform.ownedWindow(route.owner.pid, route.windowID)',
    'let current = try readBounds(route.owner.pid, route.windowID)')
  pointer = replaceOnce(pointer, 'guard current.bounds == route.bounds', 'guard current == route.bounds')
  pointer = replaceOnce(pointer,
    '(button == "left" && (count == 1 || count == 2)) || (["right", "middle"].contains(button) && count == 1)',
    '["left", "right", "middle"].contains(button) && (1...3).contains(count)')
  pointer = replaceOnce(pointer,
    'try Self.validateScroll(in: route, at: point, deltaLinesX: deltaLinesX, deltaLinesY: deltaLinesY)',
    'try Self.validate(point, in: route)')
  pointer = replaceOnce(pointer, 'units: .line, wheelCount: 2,', 'units: .pixel, wheelCount: 2,')
  for (const site of ['        post(move)\n', '            try await Self.postPair(downInterval:',
    '        postPointer(move, to: route.owner.pid, system: false)', '        postPointer(wheel, to: route.owner.pid, system: false)']) {
    pointer = replaceOnce(pointer, site, site.match(/^ +/)[0] + 'try poster.checkTarget()\n' + site)
  }
  return pointer
}

// Stamp both events before the first one leaves. Only the checked literal path can call post(text).
export function windowKeyboard(source) {
  let keyboard = replaceOnce(source, 'final class KeyboardInput {',
    'final class KeyboardInput {\n    var preparePair: ((CGEvent, CGEvent) throws -> Void)?')
  keyboard = replaceOnce(keyboard, '                willPost(press.pid)',
    '                try preparePair?(event.down, event.up)\n                willPost(press.pid)')
  keyboard = replaceOnce(keyboard, '                willPost(scalars.index(after: index)',
    '                try preparePair?(down, up)\n                willPost(scalars.index(after: index)')
  // Keep graphemes together in bounded UTF-16 payloads. resolveText still validates
  // every scalar. The window adapter refuses all command characters before calling it.
  keyboard = replaceOnce(keyboard, 'let scalars = text.scalars',
    'let scalars = DSHWindowInput.textChunks(String(text.scalars))')
  keyboard = replaceOnce(keyboard, 'let code = try Self.textKeyCode(scalar)',
    'let code = try Self.textKeyCode(scalar.unicodeScalars.first!)')
  keyboard = replaceOnce(keyboard, '// A Unicode scalar always has one or two UTF-16 code units.',
    '// All payloads contain 1 to 32 UTF-16 code units.')
  return keyboard
}

async function inputSources(dir) {
  const [activity, request, pointer, keyboard] = await Promise.all(
    ['DesktopInputActivity', 'RequestAdmission', 'WindowPointerInput', 'KeyboardInput']
      .map(name => readFile(join(upstream, name + '.swift'), 'utf8')))
  const support = [
    section(activity, 'import CoreGraphics', '@MainActor final class DesktopInputActivity'),
    activity.slice(offset(activity, 'extension CGEventSource {')),
    section(request, 'struct RequestParameters: Sendable {', '    static let fields ='),
    section(request, '    static func invalid(', '    func contains('), '}',
  ].join('\n')
  const sources = { DSHInputSupport: support, DSHWindowPointer: windowPointer(pointer), DSHWindowKeyboard: windowKeyboard(keyboard) }
  return Promise.all(Object.entries(sources).map(async ([name, code]) => {
    const path = join(dir, name + '.swift')
    await writeFile(path, code, { flag: 'wx' })
    return path
  }))
}

export async function dshSources(dir) {
  execFileSync(process.execPath, [fileURLToPath(new URL('./dsh-upstream.mjs', import.meta.url))], { stdio: 'inherit' })
  const [runtime, worker, diff, ax, capture] = await Promise.all(['Runtime', 'AXWorker', 'AXTreeDifference', 'AXAccess', 'WindowCapture']
    .map(name => readFile(join(upstream, name + '.swift'), 'utf8')))
  const frames = join(dir, 'DSHWindowCapture.swift')
  await writeFile(frames, frameCapture(capture), { flag: 'wx' })
  const adapted = join(dir, 'DSHReadAccess.swift')
  await writeFile(adapted, ['import Foundation\nimport ApplicationServices\nimport Darwin',
    section(runtime, 'final class CancellationLatch', 'struct InputGap:'),
    section(worker, 'struct CaptureTarget:', 'struct ForegroundPlan:'),
    section(diff, 'struct AXTreeLine {', 'struct AXTreeReadOptions:'),
    readAccess(ax), controlInput(ax)].join('\n'), { flag: 'wx' })
  return [...whole.map(name => join(upstream, name + '.swift')), adapted, frames,
    join(mac, 'dsh_observation.swift'), join(mac, 'dsh_catalog.swift'), join(mac, 'dsh_capture.swift'),
    ...await inputSources(dir), join(mac, 'dsh_input.swift')]
}
