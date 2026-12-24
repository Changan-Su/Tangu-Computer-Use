#!/usr/bin/env node
// 「看过之后窗口被别人动过」(window_touches.swift)的单测:临时编一个 @main 可执行文件跑一遍,再核对 bridge.swift 的接线。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

if (process.platform !== 'darwin') { console.log('window touches check skipped (not macOS)'); process.exit(0) }
const native = path.resolve(import.meta.dirname, '../native/macos')
const temp = mkdtempSync(path.join(os.tmpdir(), 'cu-window-touches-'))
try {
  execFileSync('xcrun', ['swiftc', '-module-cache-path', path.join(temp, 'cache'), '-parse-as-library',
    ...['capture_overlays.swift', 'window_touches.swift', 'window_touches_tests.swift'].map((file) => path.join(native, file)), '-o', path.join(temp, 'test')], { stdio: 'inherit' })
  execFileSync(path.join(temp, 'test'), [], { stdio: 'inherit' })
} finally { rmSync(temp, { recursive: true, force: true }) }

const source = readFileSync(path.join(native, 'window_touches.swift'), 'utf8')
assert.doesNotMatch(source, /keyCode|characters\b(?! and)|FileHandle|write\(|print\(|NSLog|os_log/, 'window_touches.swift reads no key content and writes nothing')
const bridge = readFileSync(path.join(native, 'bridge.swift'), 'utf8')
const act = bridge.slice(bridge.indexOf('private func act('), bridge.indexOf('private func actBatch('))
const gates = [...act.matchAll(/\n\s*try requireCurrentView\(\)/g)].map((match) => match.index)
assert.equal(gates.length, 3, 'act() checks at the start, after its preparation, and before a coordinate event')
assert.ok(gates[1] < act.indexOf('if let element, action == "press" || action == "click" {'), 'the second check comes before any input')
assert.ok(gates[2] < act.indexOf('try acquirePhysicalInputIfNeeded()\n\t\t\ttry focusTargetForPhysicalInput()'), 'the third check comes before the target is brought forward')
assert.equal(bridge.match(/try act\(/g).length, 1, 'every act goes through recordedAct')
assert.match(bridge, /WindowTouches\.shared\.willPost\(event\.type\)\n\s*OwnInputLedger/, 'every HID event is announced before it is posted')
console.log('PASS bridge.swift checks the observation before input')
