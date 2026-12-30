// Background target and popup for window-alignment.check.mjs. Reads only its own and the test helper's geometry.
import AppKit

let helper = Int32(CommandLine.arguments[1])!
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let screen = NSScreen.screens[0].visibleFrame
let start = NSRect(x: floor(screen.midX) - 400, y: floor(screen.midY) - 260, width: 800, height: 520)
var clicks: [[String: Any]] = []

final class Target: NSView {
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        clicks.append(["id": event.windowNumber, "x": p.x, "y": p.y])
    }
    override func draw(_ rect: NSRect) {
        NSColor.darkGray.setFill()
        bounds.fill()
        NSColor.systemRed.setFill()
        NSRect(x: bounds.midX - 15, y: bounds.midY - 15, width: 30, height: 30).fill()
    }
}

func makeWindow(_ frame: CGRect, level: Int) -> NSWindow {
    let window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.level = NSWindow.Level(rawValue: level)
    window.contentView = Target(frame: CGRect(origin: .zero, size: frame.size))
    window.isReleasedWhenClosed = false
    window.hasShadow = false
    window.isRestorable = false
    return window
}

let main = makeWindow(start, level: -2)
let popup = makeWindow(start.insetBy(dx: 280, dy: 230), level: -1)
main.orderBack(nil)

func reply() {
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let windows: [[String: Any]] = rows.compactMap { info in
        guard let pid = info[kCGWindowOwnerPID as String] as? Int32, pid == getpid() || pid == helper,
              let raw = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: raw as CFDictionary),
              let id = info[kCGWindowNumber as String] as? Int,
              let layer = info[kCGWindowLayer as String] as? Int else { return nil }
        return ["id": id, "layer": layer, "pid": pid, "frame": [rect.minX, rect.minY, rect.width, rect.height]]
    }
    let state: [String: Any] = ["id": main.windowNumber, "popup": popup.windowNumber, "clicks": clicks,
        "active": app.isActive, "windows": windows,
        "locked": (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true]
    print(String(data: try! JSONSerialization.data(withJSONObject: state), encoding: .utf8)!)
    fflush(stdout)
}

DispatchQueue.global().async {
    while let command = readLine() {
        DispatchQueue.main.sync {
            switch command {
            case "move": main.setFrame(start.offsetBy(dx: 100, dy: -45), display: true)
            case "resize": main.setFrame(start.insetBy(dx: 45, dy: 25), display: true)
            case "reset": main.setFrame(start, display: true)
            case "show": popup.orderBack(nil)
            case "hide": popup.orderOut(nil)
            case "shift": popup.setFrame(popup.frame.offsetBy(dx: 30, dy: 0), display: true)
            case "read": break
            default: fatalError("Unknown fixture command")
            }
            reply()
        }
    }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
