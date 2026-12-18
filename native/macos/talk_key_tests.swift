// Appended by scripts/check-talk-key.sh instead of the Carbon entry point.
// These windows never activate, capture the desktop or register a shortcut.
precondition(quiet)
let output = CommandLine.arguments[1]
let canvas = NSImage(size: NSSize(width: 640, height: 320))
canvas.lockFocus()
NSColor.white.setFill()
NSRect(x: 0, y: 0, width: 640, height: 320).fill()
("Save" as NSString).draw(at: CGPoint(x: 404, y: 82), withAttributes: [
    .font: NSFont.systemFont(ofSize: 42), .foregroundColor: NSColor.black
])
canvas.unlockFocus()
let frameBytes = NSBitmapImageRep(data: canvas.tiffRepresentation!)!.representation(using: .jpeg, properties: [:])!
let found = localStep("point to Save", frameBytes)!
precondition(found["action"] as? String == "point", String(describing: found))
precondition((620.0...820.0).contains(found["x"] as! Double))
precondition((590.0...770.0).contains(found["y"] as! Double))
precondition(localStep("点击 Save", frameBytes)!["action"] as? String == "click")
precondition(localStep("点击 Close", frameBytes)!["action"] as? String == "answer")
precondition(localStep("向下滚动", frameBytes)!["action"] as? String == "down")
precondition(localStep("What is this?", frameBytes) == nil)
private let hud = companion.hud
precondition(hud.level.rawValue == -1 && companion.marker.level.rawValue == -1)
precondition(!NSApp.isActive)
companion.position()
companion.show(t("当前窗口", "Current window"), t("已标出「保存」。确认后点击。", "Found Save. Confirm to click the marked button."))
companion.replay.isHidden = false
companion.query.stringValue = t("点击保存", "Click Save")
companion.confirm.title = t("点击标记处", "Click here")
companion.confirm.isEnabled = true
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.22))
let view = hud.contentView!
let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
view.cacheDisplay(in: view.bounds, to: rep)
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output))
precondition(!NSApp.isActive)
companion.receive(["type": "transcript", "turn": companion.turn, "text": "should be ignored"])
precondition(companion.query.stringValue == t("点击保存", "Click Save"))
companion.busy = true
companion.receive(["type": "proposal", "turn": companion.turn, "frame": companion.generation - 1, "text": "old"])
precondition(companion.busy)
let oversized = String(repeating: "a", count: 801)
companion.query.stringValue = oversized
companion.ask()
precondition(!companion.busy && companion.query.stringValue == oversized)
companion.dismiss()
precondition(!hud.isVisible && !companion.marker.isVisible)
print("PASS local vision, geometry, inactive companion, dismissal")
companion.fixtureTarget = Target(pid: 1, id: 23, bounds: CGRect(x: 0, y: 0, width: 400, height: 400))
companion.target = companion.fixtureTarget
companion.query.stringValue = "unsent"
companion.presentSetup()
precondition(companion.keyField.isHidden == false && companion.query.isHidden)
precondition(companion.confirm.isEnabled && companion.stream == nil)
companion.keyField.stringValue = "synthetic-test-only"
companion.startStream()
precondition(!companion.reachedPermissions && companion.stream == nil) // even a valid-looking key cannot connect in quiet mode
companion.keyField.stringValue = ""
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.18))
let disclosure = companion.detail
precondition(disclosure.lineBreakMode == .byWordWrapping)
precondition(disclosure.stringValue.contains("Esc") && disclosure.stringValue.contains(t("计费", "Charges")))
let height = disclosure.cell!.cellSize(forBounds: NSRect(x: 0, y: 0, width: disclosure.bounds.width, height: 500)).height
precondition(height > 22 && height <= disclosure.bounds.height + 1, "Disclosure height: \(height)")
let setup = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
view.cacheDisplay(in: view.bounds, to: setup)
try! setup.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output + "-setup.png"))
companion.prepareStreamUI()
precondition(companion.query.stringValue.isEmpty)
companion.pause("No network")
precondition(companion.query.stringValue == "unsent")
companion.presentSetup()
companion.keyField.stringValue = "fixture"
companion.dismiss()
precondition(companion.keyField.stringValue.isEmpty && companion.keyField.isHidden && !NSApp.isActive)
print("PASS native Live setup, no silent connection, secret cleared")
