// 虚拟屏探针的「用户正在用的 App」替身(见 docs/probes/virtual-display/)。一扇窗口、一个输入框,起来就把焦点放进输入框。
// 状态文件(每次变化原子写入)里记:自己是不是前台、窗口是不是 key、输入框是不是第一响应者、输入框里的字,
// 以及按时间排的事件:becomeActive / resignActive / becomeKey / resignKey / keyDown(收到的字符)/ value(字变了)。
// 借前台的那一下如果把键打进了用户的 App,会在这里的 keyDown / value 里看到。
//
// 命令行:<exe> <statePath> --frame x,y,w,h(整个窗口,全局屏幕点、左上角原点)
import AppKit

var statePath = "/dev/null"
var frame = NSRect(x: 120, y: 160, width: 560, height: 300)
var argv = Array(CommandLine.arguments.dropFirst())
if let first = argv.first, !first.hasPrefix("--") { statePath = first; argv.removeFirst() }
if let i = argv.firstIndex(of: "--frame"), i + 1 < argv.count {
	let n = argv[i + 1].split(separator: ",").compactMap { Double($0) }
	if n.count == 4 { frame = NSRect(x: n[0], y: n[1], width: n[2], height: n[3]) }
}

var events: [[String: Any]] = []
let window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
let field = NSTextField(frame: NSRect(x: 24, y: 120, width: 400, height: 28))

func fieldFocused() -> Bool {
	guard let responder = window.firstResponder else { return false }
	if responder === field { return true }
	if let editor = responder as? NSTextView, editor.delegate === field { return true }
	return false
}

func save() {
	let state: [String: Any] = [
		"pid": Int(getpid()), "windowNumber": window.windowNumber, "ready": window.isVisible,
		"active": NSApp.isActive, "key": window.isKeyWindow, "fieldFocused": fieldFocused(),
		"value": field.stringValue, "events": events,
	]
	try? JSONSerialization.data(withJSONObject: state).write(to: URL(fileURLWithPath: statePath), options: .atomic)
}

func log(_ kind: String, _ detail: String = "") {
	events.append(["t": Date().timeIntervalSince1970 * 1000, "kind": kind, "detail": detail])
	save()
}

final class FieldDelegate: NSObject, NSTextFieldDelegate {
	func controlTextDidChange(_ obj: Notification) { log("value", field.stringValue) }
}

final class Delegate: NSObject, NSApplicationDelegate {
	var monitor: Any?
	let fieldDelegate = FieldDelegate()
	var last = ""
	func applicationDidFinishLaunching(_ notification: Notification) {
		monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { event in
			log("keyDown", event.characters ?? "")
			return event
		}
		let screenHeight = NSScreen.screens.first?.frame.height ?? frame.maxY
		window.setFrame(NSRect(x: frame.minX, y: screenHeight - frame.maxY, width: frame.width, height: frame.height), display: false)
		window.title = "Stand-in"
		let content = NSView(frame: NSRect(origin: .zero, size: frame.size))
		let label = NSTextField(labelWithString: "virtual display probe: user's app")
		label.frame = NSRect(x: 24, y: 170, width: 400, height: 22)
		field.placeholderString = "typing here"
		field.delegate = fieldDelegate
		content.addSubview(label)
		content.addSubview(field)
		window.contentView = content
		window.isReleasedWhenClosed = false
		for (name, kind) in [(NSWindow.didBecomeKeyNotification, "becomeKey"), (NSWindow.didResignKeyNotification, "resignKey")] {
			NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { _ in log(kind) }
		}
		window.makeKeyAndOrderFront(nil)
		window.makeFirstResponder(field)
		window.orderFrontRegardless()
		NSApp.activate(ignoringOtherApps: true)
		// 通知漏了也能补上:每 100ms 看一次三个状态,变了就写
		Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
			let now = "\(NSApp.isActive)|\(window.isKeyWindow)|\(fieldFocused())"
			if now != self.last { self.last = now; save() }
		}
		save()
	}
	func applicationDidBecomeActive(_ notification: Notification) { log("becomeActive") }
	func applicationDidResignActive(_ notification: Notification) { log("resignActive") }
	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

UserDefaults.standard.register(defaults: ["ApplePersistenceIgnoreState": true])
let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
