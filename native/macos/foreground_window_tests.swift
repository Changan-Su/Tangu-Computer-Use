import AppKit
import ApplicationServices

// Compiled by scripts/foreground-window.check.mjs. NSWindows are never ordered on screen.
// INSERT_BRIDGE_FAILURE

final class Receiver: NSObject {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 220, height: 90),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let button = NSButton()
    var id: UInt32 { UInt32(window.windowNumber) }
    var downs = 0, ups = 0, accepted = 0
    override init() {
        super.init()
        window.contentView!.addSubview(button)
        button.target = self
        button.action = #selector(accept)
    }
    @objc func accept() { accepted += 1 }
    func press() -> AXError {
        guard button.window === window else { return .invalidUIElement }
        precondition(button.sendAction(button.action!, to: self))
        return .success
    }
}

@main final class TestBridge {
    let intended = Receiver(), sibling = Receiver()
    lazy var focused: Receiver = intended
    var frontPID: Int32 = 41
    var elapsed = 1.0, held = false
    var afterPair: (() -> Void)?
    var loseAppDuringFocusCheck = false
    private let physicalInputLock = NSRecursiveLock()
    private static let windowNumberField = CGEventField(rawValue: 51)!
    private func requireUnlockedScreen() throws {}
    private func requireReadableFocus() throws {}
    // Shadow the accessibility reads, including AXUIElementCreateApplication.
    private func AXUIElementCreateApplication(_ pid: Int32) -> Receiver { focused }
    private func copyAttribute(_ app: Receiver, attribute: CFString) -> Receiver? {
        if loseAppDuringFocusCheck { frontPID = 42 }
        return app.button.window == nil ? nil : app
    }
    private func asAXElement(_ value: Receiver) -> Receiver? { value }
    private func exactWindowID(_ value: Receiver) -> UInt32 { value.id }
    private func postEvent(_ event: CGEvent, pid: Int32, delivery: String) {
        let receiver = frontPID == pid ? focused : sibling
        precondition(NSEvent(cgEvent: event)?.windowNumber == Int(receiver.id))
        if event.type == .keyDown { receiver.downs += 1 }
        if event.type == .keyUp { receiver.ups += 1; afterPair?() }
    }

    // INSERT_BRIDGE_METHODS

    static func main() throws {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        try TestBridge().runChecks()
    }
    private func runChecks() throws {
        func check(_ ok: Bool, _ label: String) { precondition(ok, label); print("PASS " + label) }
        func refused(_ code: String, _ work: () throws -> Void) {
            do { try work(); preconditionFailure("unexpected input") }
            catch let e as BridgeFailure { precondition(e.code == code, e.code) }
            catch { preconditionFailure(String(describing: error)) }
        }
        func enter() throws {
            try postKeyPress(keys: ["return"], pid: 41, delivery: "hid", windowId: intended.id)
        }
        check(intended.id > 0 && intended.id != sibling.id && !intended.window.isVisible && !sibling.window.isVisible, "isolated AppKit window ids")
        let names = ["del", "forward_delete", "page down", "arrow_left", "arrow_right", "return", "esc", "+", "~", "\""]
        let codes = try dshKeys(names).map { item -> CGKeyCode in
            guard case let .press(name, flags) = item, flags.isEmpty else { preconditionFailure("unexpected modifier") }
            return try KeyboardInput.keyCode(name)
        }
        check(codes == [51, 117, 121, 123, 124, 36, 53, 24, 50, 39], "Tangu key names retain their physical codes")
        for keys in [["meta", "shift", "a"], ["cmd+shift+a"]] {
            let strokes = try dshKeys(keys)
            guard strokes.count == 1, case .press("a", ["command", "shift"]) = strokes[0] else { preconditionFailure("unexpected chord") }
        }
        refused("invalid_args") { _ = try dshKeys(["return", "KP_Enter"]) }
        refused("unsafe_text_control") { _ = try dshKeys(["\n"]) }
        check(intended.downs == 0, "both chord formats work and unapproved keys stop before dispatch")
        elapsed = 0.02
        for _ in 0..<10 { refused("user_active", enter) }
        elapsed = 2
        held = true
        refused("user_active", enter)
        held = false
        check(intended.downs == 0, "continuous typing and held key yield zero deliveries")
        focused = sibling
        refused("keyboard_window_changed", enter)
        focused = intended
        loseAppDuringFocusCheck = true
        refused("foreground_unavailable", enter)
        loseAppDuringFocusCheck = false
        frontPID = 41
        check(intended.downs == 0 && sibling.downs == 0, "window and late application switch yield zero deliveries")
        afterPair = { self.focused = self.sibling }
        refused("partial_text_input") { try postUnicodeText("abc", pid: 41, delivery: "hid", windowId: intended.id) }
        afterPair = nil
        check(intended.downs == 1 && intended.ups == 1 && sibling.downs == 0, "typing stops after the first complete pair on focus loss")
        focused = intended
        try enter()
        check(intended.downs == 2 && intended.ups == 2, "restored target accepts exactly one further key")
        afterPair = { self.focused = self.sibling }
        refused("keyboard_window_changed") {
            try postKeyPress(keys: ["Return", "Tab"], pid: 41, delivery: "hid", windowId: intended.id)
        }
        afterPair = nil
        check(intended.downs == 3 && intended.ups == 3 && sibling.downs == 0, "Return delivered once before focus loss stops Tab")
        focused = intended
        for _ in 0..<2 { let ok = try Self.pressAccepted(intended.press()); precondition(ok) }
        check(intended.accepted == 2, "explicit harmless presses reach the native button twice")
        refused("press_delivery_uncertain") {
            _ = intended.press()
            _ = try Self.pressAccepted(.cannotComplete)
        }
        check(intended.accepted == 3, "receiver accepted once before a simulated lost reply")
        intended.button.removeFromSuperview()
        refused("stale_control") { _ = try Self.pressAccepted(intended.press()) }
        refused("keyboard_window_changed", enter)
        check(intended.accepted == 3 && intended.downs == 3, "removed control receives nothing")
        check(sibling.downs == 0 && sibling.ups == 0 && sibling.accepted == 0, "wrong receiver count is zero")
    }
}
