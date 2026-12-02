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
const insert = bridge.indexOf('\tprivate func insertSelectedText(');
const endInsert = bridge.indexOf('\n\tprivate func verifyKeyboardWindow(', insert);
assert.ok(insert >= 0 && endInsert > insert, 'bridge selection edit and readback are present');
const temp = mkdtempSync(join(tmpdir(), 'protected-ax-text-'));
try {
  const script = join(temp, 'check.swift');
  writeFileSync(script, `
import Foundation
import ApplicationServices

typealias CFString = String
let kAXRoleAttribute = "AXRole"
let kAXSubroleAttribute = "AXSubrole"
let kAXValueAttribute = "AXValue"
let kAXSelectedTextAttribute = "AXSelectedText"

final class AXUIElement {
    var attributes: [String: Any]
    var reads: [String] = []
    var writes: [String] = []
    var selectionWritable = true
    var writeReply = AXError.success
    init(_ attributes: [String: Any]) { self.attributes = attributes }
    func select(_ range: CFRange) {
        var raw = range
        attributes[kAXSelectedTextRangeAttribute] = AXValueCreate(.cfRange, &raw)!
    }
}

struct BridgeFailure: Error {
    let message: String
    let code: String
}
func AXUIElementIsAttributeSettable(_ field: AXUIElement, _ key: CFString, _ result: inout DarwinBoolean) -> AXError {
    result = DarwinBoolean(key == kAXSelectedTextAttribute && field.selectionWritable)
    return .success
}
func rangeIn(_ value: AXValue) -> NSRange {
    var range = CFRange()
    precondition(AXValueGetValue(value, .cfRange, &range))
    return NSRange(location: range.location, length: range.length)
}
func AXUIElementSetAttributeValue(_ field: AXUIElement, _ key: CFString, _ text: CFString) -> AXError {
    precondition(key == kAXSelectedTextAttribute)
    field.writes.append(text)
    let old = field.attributes[kAXValueAttribute] as! NSString
    let range = rangeIn(field.attributes[kAXSelectedTextRangeAttribute] as! AXValue)
    field.attributes[kAXValueAttribute] = old.replacingCharacters(in: range, with: text)
    field.select(CFRange(location: range.location + text.utf16.count, length: 0))
    // A timeout can arrive after the receiver has already mutated the selection.
    return field.writeReply
}
func AXUIElementCopyParameterizedAttributeValue(_ field: AXUIElement, _ key: CFString, _ selection: AXValue, _ result: inout CFTypeRef?) -> AXError {
    precondition(key == kAXStringForRangeParameterizedAttribute)
    result = (field.attributes[kAXValueAttribute] as! NSString).substring(with: rangeIn(selection)) as NSString
    return .success
}

final class Bridge {
    private func pidForElement(_ element: AXUIElement) -> Int32? { 10 }
    private func exactWindowID(_ window: AXUIElement) -> UInt32? { window.attributes["windowID"] as? UInt32 }
    private func asAXElement(_ raw: AnyObject) -> AXUIElement? { raw as? AXUIElement }
    private func copyAttribute(_ element: AXUIElement, attribute: CFString) -> AnyObject? {
        element.reads.append(attribute)
        return element.attributes[attribute] as AnyObject?
    }
${bridge.slice(from, to)}
${bridge.slice(insert, endInsert)}

    func checkSelectionEdit() throws {
        let window = AXUIElement(["windowID": UInt32(11)])
        let original = "前🌸old尾"
        let selection = CFRange(location: 3, length: 3)
        let text = "第1行\\n第2行\\t👩‍💻"
        func field() -> AXUIElement {
            let field = AXUIElement([kAXRoleAttribute: "AXTextArea", kAXWindowAttribute: window, kAXValueAttribute: original])
            field.select(selection)
            return field
        }
        func insert(_ field: AXUIElement, verify: () throws -> Void = {}) throws -> Bool? {
            try insertSelectedText(text, in: field, pid: 10, windowId: 11, namedField: false, observedSelection: selection, verifyFocus: verify)
        }
        func rejected(_ code: String, _ edit: () throws -> Bool?) {
            do { _ = try edit(); preconditionFailure("unexpected edit") }
            catch let failure as BridgeFailure { precondition(failure.code == code, failure.code) }
            catch { preconditionFailure(String(describing: error)) }
        }
        let writable = field()
        let verified = try insert(writable)
        precondition(verified == true && writable.writes == [text])
        precondition(writable.attributes[kAXValueAttribute] as? String == "前🌸" + text + "尾")
        let caret = selectedTextRange(writable)!
        precondition(caret.location == selection.location + text.utf16.count && caret.length == 0)
        let moved = field()
        rejected("keyboard_selection_changed") {
            try insert(moved) { moved.select(CFRange(location: 0, length: 0)) }
        }
        precondition(moved.writes.isEmpty && moved.attributes[kAXValueAttribute] as? String == original)
        let uncertain = field()
        uncertain.writeReply = .cannotComplete
        rejected("text_delivery_uncertain") { try insert(uncertain) }
        precondition(uncertain.writes == [text] && uncertain.attributes[kAXValueAttribute] as? String == "前🌸" + text + "尾")
        let readOnly = field()
        readOnly.selectionWritable = false
        rejected("unwritable_text_field") { try insert(readOnly) }
        precondition(readOnly.writes.isEmpty)
    }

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
try Bridge().checkSelectionEdit()
`);
  const result = spawnSync('xcrun', ['swift', '-module-cache-path', join(temp, 'cache'), script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  console.log('Protected AX values and selected text are skipped before reading.');
  console.log('AX selection contract passed: multiline insertion, UTF-16 caret, moved selection, read-only field, and timeout after mutation.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
