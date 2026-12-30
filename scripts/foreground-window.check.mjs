// Compile the production key dispatcher with two offscreen AppKit receivers.
// There is no event posting, application activation, AX connection or screen capture.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dshSources } from './dsh-native.mjs';

if (process.platform !== 'darwin') process.exit(0);
const native = fileURLToPath(new URL('../native/macos/', import.meta.url));
const bridge = readFileSync(join(native, 'bridge.swift'), 'utf8');
function section(start, end) {
  const a = bridge.indexOf(start), b = bridge.indexOf(end, a);
  assert.ok(a >= 0 && b > a, 'missing production method ' + start);
  return bridge.slice(a,b);
}
const methods = [
  section('static func pressAccepted(', 'private func requireSamePicture('),
  section('private func userActiveBeforeInput()', '/// `window`:').replace('ForegroundInputGap.available(delivery: delivery)',
    'ForegroundInputGap.available(delivery: delivery, elapsed: { _ in self.elapsed }, held: { self.held }, keyDown: { _ in false })'),
  section('private func modifierFlag(', '// Only the browser\'s own toolbar'),
  section('private func verifyKeyboardWindow(', '\n}\n\n@main'),
].join('\n').replaceAll('NSWorkspace.shared.frontmostApplication?.processIdentifier','frontPID');
assert.doesNotMatch(methods, /\.post\(|postToPid|NSWorkspace|\.activate\(|CGWarp|AXUIElementPerformAction|CGEventSource\./);
const dir = mkdtempSync(join(tmpdir(),'cu-foreground-window-'));
try {
  const swift = join(dir,'check.swift'), exe = join(dir,'windows');
  const fixture = readFileSync(join(native,'foreground_window_tests.swift'),'utf8');
  assert.ok(fixture.includes('// INSERT_BRIDGE_METHODS'));
  writeFileSync(swift, fixture.replace('// INSERT_BRIDGE_FAILURE', () => section('struct BridgeFailure: Error', 'final class AXRefStore'))
    .replace('// INSERT_BRIDGE_METHODS', () => methods));
  execFileSync('xcrun',['swiftc','-parse-as-library','-module-cache-path',join(dir,'cache'),
    '-target', (process.arch === 'x64' ? 'x86_64' : 'arm64') + '-apple-macosx14.0',
    ...await dshSources(dir),join(native,'foreground_activity.swift'),swift,'-o',exe], {stdio:'inherit'});
  execFileSync(exe,[],{stdio:'inherit',timeout:12000,cwd:dir});
} finally { rmSync(dir,{force:true,recursive:true}); }
