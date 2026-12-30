import AppKit

final class CatalogItem: NSView {
    var sheet = false
    var slow = false
    var roleReads = 0

    override func accessibilityRole() -> NSAccessibility.Role? {
        if slow {
            roleReads += 1
            Thread.sleep(forTimeInterval: 0.125)
        }
        return sheet ? .sheet : .group
    }
}

final class CatalogWindow: NSWindow {
    var items: [CatalogItem] = []
    var childReads = 0
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func accessibilitySubrole() -> NSAccessibility.Subrole? { .standardWindow }

    override func accessibilityChildren() -> [Any]? {
        childReads += 1
        return items
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification,
                                       object: app, queue: nil) { _ in exit(2) }

func makeWindow(x: Int, y: Int, sheet: Bool) -> CatalogWindow {
    let window = CatalogWindow(contentRect: NSRect(x: x, y: y, width: 360, height: 210),
                               styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Catalog fixture"
    window.level = NSWindow.Level(rawValue: -1)
    window.ignoresMouseEvents = true
    window.hasShadow = false
    window.isRestorable = false
    window.animationBehavior = .none
    for index in 0..<(sheet ? 33 : 32) {
        let item = CatalogItem(frame: NSRect(x: index % 8 * 42, y: index / 8 * 36, width: 36, height: 30))
        item.sheet = index == 32
        item.setAccessibilityElement(true)
        item.setAccessibilityParent(window)
        window.contentView!.addSubview(item)
        window.items.append(item)
    }
    window.orderBack(nil)
    return window
}

let windows = [makeWindow(x: 70, y: 90, sheet: false), makeWindow(x: 470, y: 140, sheet: true)]
func reply(_ command: String) {
    let rows: [[String: Any]] = windows.map { window in
        if command != "report" {
            window.childReads = 0
            for item in window.items {
                item.roleReads = 0
                item.slow = !item.sheet && command == "slow \(window.windowNumber)"
            }
        }
        let frame = window.frame
        return [
            "id": window.windowNumber, "layer": window.level.rawValue, "visible": window.isVisible,
            "frame": [frame.minX, NSScreen.screens[0].frame.maxY - frame.maxY, frame.width, frame.height],
            "children": window.childReads, "slowRoles": window.items.reduce(0) { $0 + $1.roleReads },
        ]
    }
    let locked = (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true
    let state: [String: Any] = ["pid": getpid(), "active": app.isActive, "locked": locked, "windows": rows]
    print(String(decoding: try! JSONSerialization.data(withJSONObject: state), as: UTF8.self))
    fflush(stdout)
}

DispatchQueue.global().async {
    while let command = readLine() { DispatchQueue.main.sync { reply(command) } }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
