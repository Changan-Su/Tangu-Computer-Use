import AppKit

final class Editor: NSTextView {
    var keyboardOnly = false
    var clicks = 0
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        guard event.window === window, bounds.contains(convert(event.locationInWindow, from: nil)),
              window?.makeFirstResponder(self) == true else { return }
        clicks += 1
        setSelectedRange(NSRange(location: string.utf16.count, length: 0))
    }

    // AppKit can still advertise AXSelectedText as writable when only its selector is disabled.
    @available(macOS, deprecated: 10.10)
    override func accessibilityIsAttributeSettable(_ attribute: NSAccessibility.Attribute) -> Bool {
        if keyboardOnly && attribute == .selectedText { return false }
        return super.accessibilityIsAttributeSettable(attribute)
    }
}

final class Pad: NSView {
    var events: [[String: Any]] = []
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ rect: NSRect) {
        NSColor.systemTeal.setFill()
        bounds.fill()
    }
    func record(_ event: NSEvent, _ kind: String, _ value: CGFloat) {
        let p = event.locationInWindow
        events.append(["kind": kind, "value": value, "id": event.windowNumber,
                       "x": p.x, "y": window!.frame.height - p.y])
    }
    override func mouseDown(with event: NSEvent) { record(event, "down", CGFloat(event.clickCount)) }
    override func mouseUp(with event: NSEvent) { record(event, "up", CGFloat(event.clickCount)) }
    override func scrollWheel(with event: NSEvent) { record(event, "wheel", event.scrollingDeltaY) }
}

final class InputWindow: NSWindow {
    let pad = Pad(frame: NSRect(x: 20, y: 184, width: 224, height: 60))
    let fields = [Editor(frame: NSRect(x: 20, y: 104, width: 390, height: 64)),
                  Editor(frame: NSRect(x: 20, y: 16, width: 390, height: 72))]
    var keys: [[Int]] = []
    var received = 0
    var presses = 0
    @objc func countPress(_ sender: NSButton) { presses += 1 }
    override var canBecomeMain: Bool { false }
    override var canBecomeKey: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .keyDown, .keyUp:
            keys.append([event.windowNumber, event.type == .keyDown ? 1 : 0, Int(event.keyCode)])
            received += 1
        case .leftMouseDown, .leftMouseUp, .scrollWheel: received += 1
        default: break
        }
        super.sendEvent(event)
    }

    func report() -> [String: Any] {
        let targets = ([pad.frame] + fields.map(\.frame)).map { [$0.midX, frame.height - $0.midY] }
        let range = fields[1].selectedRange()
        return [
            "id": windowNumber, "layer": level.rawValue, "visible": isVisible,
            "frame": [frame.minX, NSScreen.screens[0].frame.maxY - frame.maxY, frame.width, frame.height],
            "targets": targets, "focus": fields.firstIndex { firstResponder === $0 } ?? -1,
            "selection": [range.location, range.length], "clicks": fields.map(\.clicks), "presses": presses,
            "text": fields.map(\.string), "received": received, "pad": pad.events, "keys": keys,
        ]
    }
}

// There is no system key window. Expose this fixture's local first responder to AX.
final class InputApplication: NSApplication {
    weak var editorWindow: InputWindow?
    var rawKeys: [[Int]] = []
    override func accessibilityFocusedWindow() -> Any? { editorWindow }
    override var accessibilityFocusedUIElement: Any? { editorWindow?.firstResponder }

    override func sendEvent(_ event: NSEvent) {
        guard event.type == .keyDown || event.type == .keyUp else { return super.sendEvent(event) }
        rawKeys.append([event.windowNumber, event.type == .keyDown ? 1 : 0, Int(event.keyCode)])
        // Never replace a missing window number or redirect an event to the focused window.
        guard let window = event.window as? InputWindow, event.windowNumber == window.windowNumber else { return }
        window.sendEvent(event)
    }
}

let app = InputApplication.shared as! InputApplication
app.setActivationPolicy(.prohibited)
guard app.activationPolicy() == .prohibited else {
    fputs("Could not prohibit fixture activation\n", stderr)
    exit(3)
}
NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification,
                                       object: app, queue: nil) { _ in
    fputs("Input fixture unexpectedly activated\n", stderr)
    exit(2)
}

func makeWindow(_ sibling: Bool) -> InputWindow {
    let frame = NSRect(x: sibling ? 552 : 48, y: 90, width: 430, height: 264)
    let window = InputWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
    window.title = "Input fixture"
    window.level = NSWindow.Level(rawValue: -1)
    window.ignoresMouseEvents = true
    window.isRestorable = false
    window.animationBehavior = .none
    window.hasShadow = false
    window.contentView!.addSubview(window.pad)
    let button = NSButton(title: "Count", target: window, action: #selector(InputWindow.countPress(_:)))
    button.frame = NSRect(x: 270, y: 195, width: 130, height: 38)
    button.setAccessibilityIdentifier("fixture-count")
    window.contentView!.addSubview(button)
    window.fields[1].keyboardOnly = true
    for (index, field) in window.fields.enumerated() {
        field.setAccessibilityIdentifier(index == 0 ? "native-editor" : "keyboard-editor")
        field.isRichText = false
        if !sibling { field.string = index == 0 ? "A " : "B " }
        field.isAutomaticTextReplacementEnabled = false
        field.isAutomaticSpellingCorrectionEnabled = false
        field.isAutomaticQuoteSubstitutionEnabled = false
        field.isAutomaticDashSubstitutionEnabled = false
        window.contentView!.addSubview(field)
    }
    window.makeFirstResponder(window.fields[0])
    window.orderBack(nil)
    return window
}

let target = makeWindow(false)
let sibling = makeWindow(true)
app.editorWindow = target
@MainActor func reply(_ command: String) {
    switch command {
    case "native", "keyboard":
        let field = target.fields[command == "native" ? 0 : 1]
        precondition(target.makeFirstResponder(field))
        field.setSelectedRange(NSRange(location: field.string.utf16.count, length: 0))
    case "move":
        target.setFrame(target.frame.offsetBy(dx: 46, dy: 25), display: true)
    case "overlap":
        sibling.setFrame(target.frame, display: true)
        target.orderBack(nil)
        precondition(sibling.frame == target.frame)
    case "select":
        target.fields[1].setSelectedRange(NSRange(location: 1, length: 1))
    case "read": break
    default: fatalError("Unknown fixture command")
    }
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    let state: [String: Any] = [
        "pid": getpid(), "active": app.isActive, "locked": session?["CGSSessionScreenIsLocked"] as? Bool == true,
        "target": target.report(), "sibling": sibling.report(), "rawKeys": app.rawKeys,
    ]
    print(String(decoding: try! JSONSerialization.data(withJSONObject: state), as: UTF8.self))
    fflush(stdout)
}

DispatchQueue.global().async {
    while let command = readLine() { DispatchQueue.main.sync { reply(command) } }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
