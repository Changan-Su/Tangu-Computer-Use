// first-click 检查的替身(scripts/first-click.check.mjs):一块点一下就换颜色的板,acceptsFirstMouse 用 AppKit 缺省(NO)——
// 大多数原生 App 的视图就是这样:App 不在前台时收到的那一下点击只用来激活,不交给视图。Chatter / Melody 都返回 YES,测不到这个。
// 状态文件记:每次视图收到 mouseDown 时 App 在不在前台,队列里看到的鼠标按下(派发前),App 激活 / 失活。
// 命令行:<exe> <statePath> --frame x,y,w,h(整个窗口,全局屏幕点、左上角原点)
import AppKit

var statePath = "/dev/null"
var frame = NSRect(x: 200, y: 200, width: 600, height: 400)
var argv = Array(CommandLine.arguments.dropFirst())
if let first = argv.first, !first.hasPrefix("--") { statePath = first; argv.removeFirst() }
if let i = argv.firstIndex(of: "--frame"), i + 1 < argv.count {
	let n = argv[i + 1].split(separator: ",").compactMap { Double($0) }
	if n.count == 4 { frame = NSRect(x: n[0], y: n[1], width: n[2], height: n[3]) }
}

let siblingTest = argv.contains("--keyboard-sibling")
var sibling: NSWindow?
var siblingField: NSTextField?
var secondField: NSTextField?
var multilineField: NSTextView?
var events: [[String: Any]] = []
var clicks = 0
func log(_ kind: String) {
	events.append(["t": Int(Date().timeIntervalSince1970 * 1000), "kind": kind, "active": NSApp.isActive])
	save()
}

final class Pad: NSView {
	override var isFlipped: Bool { true }
	// 无障碍里露成一个没有按压动作的分组:检查按 ref 点它的中心(没有录屏授权的 dev helper 截不到图,只能按 ref)
	override func isAccessibilityElement() -> Bool { true }
	override func accessibilityRole() -> NSAccessibility.Role? { .group }
	override func accessibilityLabel() -> String? { "first-click pad" }
	override func draw(_ dirtyRect: NSRect) {
		(clicks % 2 == 0 ? NSColor.systemTeal : NSColor.systemOrange).setFill()
		bounds.fill()
		("first-click check: clicks=\(clicks)" as NSString).draw(at: NSPoint(x: 24, y: 24), withAttributes: [.font: NSFont.systemFont(ofSize: 22), .foregroundColor: NSColor.black])
	}
	override func mouseDown(with event: NSEvent) {
		clicks += 1
		needsDisplay = true
		log("mouseDown")
	}
}

let window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)

func targetCenter(_ view: NSView) -> [String: CGFloat]? {
	guard let window = view.window else { return nil }
	let center = view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil)
	return ["x": center.x / window.frame.width, "y": 1 - center.y / window.frame.height]
}

func save() {
	var state: [String: Any] = ["pid": Int(getpid()), "windowNumber": window.windowNumber, "ready": window.isVisible, "active": NSApp.isActive, "clicks": clicks, "events": events]
	if let sibling { state["siblingId"] = sibling.windowNumber }
	if let siblingField {
		state["fieldValue"] = siblingField.stringValue
		state["fieldTarget"] = targetCenter(siblingField)
		if let editor = siblingField.currentEditor() {
			let range = editor.selectedRange
			state["selection"] = [range.location, range.length]
		}
	}
	if let secondField { state["secondValue"] = secondField.stringValue }
	if let multilineField {
		state["multiValue"] = multilineField.string
		state["multiTarget"] = targetCenter(multilineField)
		state["multiFocused"] = sibling?.firstResponder === multilineField
	}
	try? JSONSerialization.data(withJSONObject: state).write(to: URL(fileURLWithPath: statePath), options: .atomic)
}

final class Delegate: NSObject, NSApplicationDelegate {
	var monitor: Any?
	func applicationDidFinishLaunching(_ notification: Notification) {
		monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { event in log("seen"); return event }
		NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in log("appActive") }
		NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in log("appInactive") }
		let screenHeight = NSScreen.screens.first?.frame.height ?? frame.maxY
		window.title = "FirstClickFixture"
		window.contentView = Pad()
		window.setFrame(NSRect(x: frame.minX, y: screenHeight - frame.maxY, width: frame.width, height: frame.height), display: true)
		window.orderFrontRegardless()
		if siblingTest {
			let other = NSWindow(contentRect: NSRect(x: 140, y: 160, width: 320, height: 180), styleMask: [.titled, .closable], backing: .buffered, defer: false)
			sibling = other
			other.title = "Sibling keyboard receiver"
			let field = NSTextField(frame: NSRect(x: 20, y: 30, width: 200, height: 36))
			siblingField = field
			NotificationCenter.default.addObserver(forName: NSControl.textDidChangeNotification, object: field, queue: .main) { _ in save() }
			other.contentView?.addSubview(field)
			if argv.contains("--switch-field") {
				let second = NSTextField(frame: NSRect(x: 20, y: 90, width: 200, height: 36))
				secondField = second
				other.contentView?.addSubview(second)
				NotificationCenter.default.addObserver(forName: NSControl.textDidChangeNotification, object: field, queue: .main) { _ in
					if field.stringValue.contains("§") { other.makeFirstResponder(second) }
				}
				NotificationCenter.default.addObserver(forName: NSControl.textDidChangeNotification, object: second, queue: .main) { _ in save() }
			}
			NSApp.activate()
			other.makeKeyAndOrderFront(nil)
			other.makeFirstResponder(field)
			if argv.contains("--selected-draft") {
				field.setAccessibilityIdentifier("fixture-primary")
				let multi = NSTextView(frame: NSRect(x: 225, y: 20, width: 90, height: 110))
				multi.isRichText = false
				multi.setAccessibilityIdentifier("fixture-multiline")
				multilineField = multi
				other.contentView?.addSubview(multi)
				let seed = "A🌸前替换🧪尾Z"
				let selection = (seed as NSString).range(of: "替换🧪")
				let commandURL = URL(fileURLWithPath: statePath + ".focus")
				var seeded = false
				Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
					if !seeded, let editor = field.currentEditor() {
						field.stringValue = seed
						editor.string = seed
						editor.selectedRange = selection
						seeded = true
					}
					if let command = try? String(contentsOf: commandURL, encoding: .utf8) {
						try? FileManager.default.removeItem(at: commandURL)
						if command == "multiline" { other.makeFirstResponder(multi) }
						if command == "move-caret" { field.currentEditor()?.selectedRange = NSRange(location: 0, length: 0) }
						if command == "primary" {
							other.makeFirstResponder(field)
							field.currentEditor()?.selectedRange = selection
						}
					}
					save()
				}
			}
			monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { event in
				let kind = event.type == .keyDown ? "keyDown" : "keyUp"
				log("\(kind)-\(event.windowNumber)")
				return event
			}
		}
		DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { save() }
	}
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate()
app.delegate = delegate
signal(SIGTERM) { _ in exit(0) }
app.run()
