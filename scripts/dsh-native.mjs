// Build the read-only DSH surface inside the signed helper. Keep the pinned checkout byte-for-byte intact.
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const mac = fileURLToPath(new URL('../native/macos/', import.meta.url))
const upstream = join(mac, 'dsh')
const whole = ['AXObservedChildren', 'AXTextFormatter', 'AXTreeProjection', 'NativePlatform', 'Protocol',
  'ScreenshotTrace', 'WindowGeometry', 'WindowSpaces']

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

// Only discovery, never DSH input, clipboard, launch, sockets or its session storage. AXValue is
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
    readAccess(ax)].join('\n'), { flag: 'wx' })
  return [...whole.map(name => join(upstream, name + '.swift')), adapted, frames,
    join(mac, 'dsh_observation.swift'), join(mac, 'dsh_catalog.swift'), join(mac, 'dsh_capture.swift')]
}
