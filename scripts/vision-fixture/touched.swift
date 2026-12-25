// window-touched 检查的替身(scripts/window-touched.check.mjs):一扇能滚动、切标签、拖动、收按键的窗口,
// 每个落点都记成「标签-行号」,一看就知道落在原来那一行还是别的行。
// 命令行:<exe> <statePath> --frame x,y,w,h(整个窗口,全局屏幕点、左上角原点)
// SIGUSR2 = 恢复初始状态;SIGUSR1 = 内容自己滚一段(没有任何人动它)。
import AppKit

var statePath = "/dev/null"
let initialFrame = NSRect(x: 200, y: 200, width: 600, height: 500)
var frame = initialFrame
var argv = Array(CommandLine.arguments.dropFirst())
if let first = argv.first, !first.hasPrefix("--") { statePath = first; argv.removeFirst() }
if let i = argv.firstIndex(of: "--frame"), i + 1 < argv.count {
	let n = argv[i + 1].split(separator: ",").compactMap { Double($0) }
	if n.count == 4 { frame = NSRect(x: n[0], y: n[1], width: n[2], height: n[3]) }
}

let tabHeight: CGFloat = 40, rowHeight: CGFloat = 40, listWidth: CGFloat = 380
var tab = "Alpha", offset: CGFloat = 0, selected = -1
var events: [[String: Any]] = []
func log(_ kind: String, _ detail: String) {
	events.append(["t": Int(Date().timeIntervalSince1970 * 1000), "kind": kind, "detail": detail])
	save()
}

final class Canvas: NSView {
	override var isFlipped: Bool { true }
	override var acceptsFirstResponder: Bool { true }
	override var mouseDownCanMoveWindow: Bool { false }
	override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
	var pressed: (row: Int, dragged: Bool)?
	func point(_ event: NSEvent) -> NSPoint { convert(event.locationInWindow, from: nil) }
	func row(_ p: NSPoint) -> Int { Int((p.y - tabHeight + offset) / rowHeight) }
	override func draw(_ dirtyRect: NSRect) {
		(tab == "Alpha" ? NSColor.white : NSColor(calibratedRed: 0.8, green: 0.9, blue: 1, alpha: 1)).setFill()
		bounds.fill()
		let ink: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 20), .foregroundColor: NSColor.black]
		for i in 0..<40 {
			let y = tabHeight + CGFloat(i) * rowHeight - offset
			guard y > tabHeight - rowHeight, y < bounds.maxY else { continue }
			if i == selected { NSColor.selectedContentBackgroundColor.withAlphaComponent(0.3).setFill(); NSRect(x: 0, y: y, width: listWidth, height: rowHeight).fill() }
			("\(tab) item \(i)" as NSString).draw(at: NSPoint(x: 16, y: y + 8), withAttributes: ink)
		}
		NSColor.lightGray.setFill()
		NSRect(x: 0, y: 0, width: bounds.width, height: tabHeight).fill()
		("[Alpha]      [Beta]" as NSString).draw(at: NSPoint(x: 16, y: 8), withAttributes: ink)
	}
	override func mouseDown(with event: NSEvent) {
		window?.makeFirstResponder(self)
		let p = point(event)
		if p.y < tabHeight {
			tab = p.x < 100 ? "Alpha" : "Beta"
			log("tab", tab)
		} else if p.x < listWidth {
			pressed = (row(p), false)
			selected = row(p)
			log(event.clickCount > 1 ? "double" : "click", "\(tab)-\(row(p))")
		} else { log("click", "blank") }
		needsDisplay = true
	}
	override func mouseDragged(with event: NSEvent) { pressed?.dragged = true }
	override func mouseUp(with event: NSEvent) {
		if let pressed, pressed.dragged { log("drag", "\(tab)-\(pressed.row)>\(tab)-\(row(point(event)))") }
		pressed = nil
	}
	override func scrollWheel(with event: NSEvent) {
		let next = min(max(0, offset - event.scrollingDeltaY), 1100)
		guard next != offset else { return }
		offset = next
		needsDisplay = true
		log("scroll", "\(tab):\(Int(offset))")
	}
	override func keyDown(with event: NSEvent) { log("key", "\(event.keyCode)@\(tab):\(selected)") }
}

let window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
let canvas = Canvas()
let approve = NSButton(title: "Approve", target: nil, action: nil)
let swap = NSButton(title: "Swap", target: nil, action: nil)
let field = NSTextField(string: "")
let first = NSButton(title: "Open", target: nil, action: nil)
let second = NSButton(title: "Open", target: nil, action: nil)

func topLeft(_ r: NSRect) -> NSRect {
	let top = NSScreen.screens.first?.frame.maxY ?? 0
	return NSRect(x: r.minX, y: top - r.maxY, width: r.width, height: r.height)
}
func save() {
	let state: [String: Any] = ["pid": Int(getpid()), "windowNumber": window.windowNumber, "ready": window.isVisible, "active": NSApp.isActive,
		"tab": tab, "offset": Int(offset), "selected": selected, "approve": approve.title, "field": field.stringValue, "events": events]
	try? JSONSerialization.data(withJSONObject: state).write(to: URL(fileURLWithPath: statePath), options: .atomic)
}
// A value set through accessibility sends no change notification, so a timer looks as well.
var loggedField = ""
func noteField() {
	guard field.stringValue != loggedField else { return }
	loggedField = field.stringValue
	log("text", loggedField)
}
func reset() {
	tab = "Alpha"; offset = 400; selected = 1 // 列表停在中间，滚轮朝哪个方向都能滚动
	approve.title = "Approve"; field.stringValue = ""; loggedField = ""
	window.setFrame(topLeft(frame), display: true)
	window.makeFirstResponder(canvas)
	canvas.needsDisplay = true
	log("reset", "")
}

final class Delegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
	var sources: [DispatchSourceSignal] = []
	@objc func pressed(_ sender: NSButton) {
		if sender === swap { approve.title = approve.title == "Approve" ? "Reject" : "Approve" }
		log("button", sender === second ? "Open-2" : sender === first ? "Open-1" : sender.title)
	}
	func controlTextDidChange(_ note: Notification) { noteField() }
	func applicationDidFinishLaunching(_ note: Notification) {
		window.title = "Touched"
		window.contentView = canvas
		for (i, button) in [approve, swap, first, second].enumerated() {
			button.frame = NSRect(x: 420, y: 60 + CGFloat(i) * 50, width: 140, height: 32)
			button.target = self; button.action = #selector(pressed(_:))
			canvas.addSubview(button)
		}
		field.frame = NSRect(x: 420, y: 280, width: 140, height: 28)
		field.delegate = self
		field.setAccessibilityLabel("Note")
		Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in noteField() }
		canvas.addSubview(field)
		window.setFrame(topLeft(frame), display: true)
		window.orderFrontRegardless()
		for (sig, body) in [(SIGUSR2, { reset() }), (SIGUSR1, { offset = 600; canvas.needsDisplay = true; log("self", "600") })] {
			signal(sig, SIG_IGN)
			let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
			source.setEventHandler(handler: body)
			source.resume()
			sources.append(source)
		}
		reset()
		DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { save() }
	}
}
let delegate = Delegate()
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
