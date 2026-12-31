// A regular bundle has localized names. Keep both windows unable to take focus.
import AppKit

final class Canvas: NSView {
    var selected = false
    var button: NSRect { NSRect(x: bounds.width * 0.68 - 104, y: 64, width: 208, height: 76) }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        (selected ? NSColor.systemGreen : NSColor.black).setFill()
        button.fill()
        let label = (selected ? "已打开详情" : (CommandLine.arguments.contains("--english") ? "Details" : "查看详情")) as NSString
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 17), .foregroundColor: NSColor.white]
        let size = label.size(withAttributes: attrs)
        label.draw(at: NSPoint(x: button.midX - size.width / 2, y: button.midY - size.height / 2), withAttributes: attrs)
    }
}

final class TestWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    // AppKit reports a titled window that cannot be main as AXDialog.
    override var canBecomeMain: Bool { styleMask.contains(.titled) && !CommandLine.arguments.contains("--dialog") }
    var events = [String]()
    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown, .leftMouseUp:
            let canvas = contentView as! Canvas
            let hit = canvas.button.contains(canvas.convert(event.locationInWindow, from: nil))
            events.append(hit ? (event.type == .leftMouseDown ? "down" : "up") : "miss")
            if hit && event.type == .leftMouseUp {
                canvas.selected = true
                canvas.needsDisplay = true
            }
        case .keyDown, .keyUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .scrollWheel:
            events.append("unexpected")
        default: super.sendEvent(event)
        }
    }
    var report: [String: Any] {
        ["id": windowNumber, "visible": isVisible, "layer": level.rawValue, "events": events]
    }
}

let app = NSApplication.shared
NotificationCenter.default.addObserver(forName: NSApplication.willBecomeActiveNotification, object: app, queue: nil) { _ in
    exit(3)
}
app.setActivationPolicy(.regular)
func makeWindow(_ main: Bool) -> TestWindow {
    let rect = NSRect(x: 64, y: 90, width: main ? 720 : 156, height: main ? 430 : 90)
    let w = TestWindow(contentRect: rect, styleMask: main ? [.titled, .closable, .miniaturizable, .resizable] : [.borderless], backing: .buffered, defer: false)
    w.contentView = Canvas(frame: NSRect(origin: .zero, size: rect.size))
    w.level = .init(rawValue: main ? -1 : -2)
    w.ignoresMouseEvents = true
    w.animationBehavior = .none
    w.isRestorable = false
    w.hasShadow = false
    if main {
        w.title = "Window fixture"
        w.orderBack(nil)
    } else {
        w.setAccessibilityElement(false)
        w.isExcludedFromWindowsMenu = true
    }
    return w
}
let auxiliary = makeWindow(false), target = makeWindow(true)
@MainActor func report() {
    let canvas = target.contentView as! Canvas
    let point = canvas.convert(NSPoint(x: canvas.button.midX, y: canvas.button.midY), to: nil)
    let lock = (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool
    let state: [String: Any] = ["pid": getpid(), "active": app.isActive, "locked": lock == true,
        "regular": app.activationPolicy() == .regular, "main": target.report, "auxiliary": auxiliary.report,
        "selected": canvas.selected, "x": point.x / target.frame.width, "y": 1 - point.y / target.frame.height]
    print(String(decoding: try! JSONSerialization.data(withJSONObject: state), as: UTF8.self))
    fflush(stdout)
}
DispatchQueue.global().async {
    while readLine() != nil { DispatchQueue.main.sync { report() } }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
