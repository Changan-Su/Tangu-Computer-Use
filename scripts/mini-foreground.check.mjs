import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.platform !== 'darwin') process.exit(0);
const root = path.resolve(import.meta.dirname, '..');
const temp = mkdtempSync(path.join(os.tmpdir(), 'cu-mini-signal-'));
try {
  execFileSync('xcrun', ['swiftc', '-module-cache-path', path.join(temp, 'cache'), '-parse-as-library',
    path.join(root, 'native/macos/foreground_activity.swift'), path.join(root, 'native/macos/foreground_activity_tests.swift'), '-o', path.join(temp, 'test')], { stdio: 'inherit' });
  execFileSync(path.join(temp, 'test'), [], { stdio: 'inherit' });
  // The Swift test covers the rules only. These two lines in bridge.swift apply them to real events.
  const bridge = readFileSync(path.join(root, 'native/macos/bridge.swift'), 'utf8');
  assert.equal(bridge.match(/\.post\(tap:/g)?.length, 1, 'bridge.swift posts at the HID tap in one place');
  assert.match(bridge, /OwnInputLedger\.shared\.willPost\(event\.type\)\n\s*event\.post\(tap: \.cghidEventTap\)/, 'every HID event is recorded immediately before it is posted');
  assert.match(bridge, /\n\s*up\.flags = delivery == "hid" \? \[\] : flags\n/, 'a HID key-up carries no modifiers');
  console.log('PASS bridge.swift records every HID event and releases keys without modifiers');
} finally { rmSync(temp, { recursive: true, force: true }); }
