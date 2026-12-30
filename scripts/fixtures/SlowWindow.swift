import AppKit

let count = Int(CommandLine.arguments[1])!
let delayMs = Int(CommandLine.arguments[2])!
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

final class PassiveWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class SlowGroup: NSView {
    var reads = 0
    override func accessibilityChildren() -> [Any]? {
        reads += 1
        Thread.sleep(forTimeInterval: Double(delayMs) / 1000)
        return super.accessibilityChildren()
    }
}

let window = PassiveWindow(contentRect: NSRect(x: 72, y: 72, width: 768, height: 512),
                           styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Observation fixture"
window.level = NSWindow.Level(rawValue: -1)
window.ignoresMouseEvents = true
window.isRestorable = false
window.animationBehavior = .none
window.hasShadow = false
let content = window.contentView!
let marker = NSButton(title: "Probe ready", target: nil, action: nil)
marker.frame = NSRect(x: 16, y: 460, width: 160, height: 34)
content.addSubview(marker)

// The initial web-area search visits at most 400 nodes. Only the outline walk reaches the slow groups.
let prefix = CommandLine.arguments[3] == "outline" || CommandLine.arguments[3] == "dense" ? 400 : 0
let grid = NSView(frame: NSRect(x: 0, y: 0, width: 768, height: 448))
grid.setAccessibilityElement(true)
grid.setAccessibilityRole(.group)
content.addSubview(grid)
var groups: [SlowGroup] = []
for index in 0..<(prefix + count) {
    let frame = NSRect(x: index % 32 * 24, y: index / 32 * 16, width: 24, height: 16)
    let label = NSTextField(labelWithString: String(index))
    label.font = .systemFont(ofSize: 9)
    if index < prefix {
        label.frame = frame
        grid.addSubview(label)
    } else {
        let group = SlowGroup(frame: frame)
        group.setAccessibilityElement(true)
        group.setAccessibilityRole(.group)
        group.setAccessibilityLabel("Group \(index)")
        label.frame = group.bounds
        group.addSubview(label)
        grid.addSubview(group)
        groups.append(group)
    }
}
grid.setAccessibilityChildren(grid.subviews)

func report() {
    let frame = window.frame
    let state: [String: Any] = [
        "pid": getpid(), "windowId": window.windowNumber, "layer": window.level.rawValue,
        "active": app.isActive || window.isKeyWindow, "visible": window.isVisible,
        "framePoints": ["x": frame.minX, "y": NSScreen.screens[0].frame.maxY - frame.maxY,
                        "w": frame.width, "h": frame.height],
        "scaleFactor": window.backingScaleFactor,
        "reads": groups.reduce(0) { $0 + $1.reads },
    ]
    print(String(decoding: try! JSONSerialization.data(withJSONObject: state), as: UTF8.self))
    fflush(stdout)
}

NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification,
                                       object: app, queue: nil) { _ in exit(2) }
window.orderBack(nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { report() }
DispatchQueue.global().async {
    while readLine() != nil { DispatchQueue.main.async { report() } }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
