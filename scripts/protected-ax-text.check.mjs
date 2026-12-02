import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.platform !== 'darwin') process.exit(0);

// Exercise the actual bridge read helpers against a synthetic AX element. No
// app or accessibility session is needed, including for app-supplied attributes.
const bridge = readFileSync(new URL('../native/macos/bridge.swift', import.meta.url), 'utf8');
const from = bridge.indexOf('\tprivate func boolAttribute(');
const to = bridge.indexOf('\n\t// kAXSheetsAttribute', from);
assert.ok(from >= 0 && to > from, 'bridge value readers are present');
const temp = mkdtempSync(join(tmpdir(), 'protected-ax-text-'));
try {
  const script = join(temp, 'check.swift');
  writeFileSync(script, `
import Foundation

typealias CFString = String
let kAXRoleAttribute = "AXRole"
let kAXSubroleAttribute = "AXSubrole"
let kAXValueAttribute = "AXValue"
let kAXSelectedTextAttribute = "AXSelectedText"

final class AXUIElement {
    let attributes: [String: Any]
    var reads: [String] = []
    init(_ attributes: [String: Any]) { self.attributes = attributes }
}

final class Bridge {
    private func copyAttribute(_ element: AXUIElement, attribute: CFString) -> AnyObject? {
        element.reads.append(attribute)
        return element.attributes[attribute] as AnyObject?
    }
${bridge.slice(from, to)}

    func check() {
        let content: [String: Any] = [kAXValueAttribute: "fixture value", kAXSelectedTextAttribute: "fixture selection"]
        let flags: [[String: Any]] = [
            [kAXRoleAttribute: "AXTextField", "AXProtectedContent": true],
            [kAXRoleAttribute: "AXTextField", "AXProtectedContent": NSNumber(value: 1)],
            [kAXRoleAttribute: "AXSecureTextField"],
            [kAXRoleAttribute: "AXTextField", kAXSubroleAttribute: "AXSecureTextField"],
        ]
        for flag in flags {
            let field = AXUIElement(content.merging(flag) { _, new in new })
            let role = flag[kAXRoleAttribute] as? String ?? ""
            let subrole = flag[kAXSubroleAttribute] as? String ?? ""
            precondition(displayValue(field, role: role, subrole: subrole).isEmpty)
            precondition(stringAttribute(field, attribute: kAXValueAttribute) == nil)
            precondition(stringAttribute(field, attribute: kAXSelectedTextAttribute) == nil)
            precondition(!field.reads.contains(kAXValueAttribute) && !field.reads.contains(kAXSelectedTextAttribute))
        }
        for ordinary in [content, content.merging(["AXProtectedContent": false]) { _, new in new }] {
            let field = AXUIElement(ordinary)
            precondition(displayValue(field, role: "AXTextField", subrole: "") == "fixture value")
            precondition(stringAttribute(field, attribute: kAXValueAttribute) == "fixture value")
            precondition(stringAttribute(field, attribute: kAXSelectedTextAttribute) == "fixture selection")
        }
    }
}

Bridge().check()
`);
  const result = spawnSync('xcrun', ['swift', '-module-cache-path', join(temp, 'cache'), script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  console.log('Protected AX values and selected text are skipped before reading.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
