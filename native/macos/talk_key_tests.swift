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

// Act after speaking: the bar, the confirmation rules and double Esc.
companion.target = nil
precondition(companion.mode == "act" && companion.streamButton.isHidden)
let hidState = Int64(CGEventSourceStateID.hidSystemState.rawValue)
precondition(isHumanInput(stateID: hidState, userData: 0, pid: 0))
precondition(!isHumanInput(stateID: hidState, userData: 0x5443554B, pid: 0))
precondition(!isHumanInput(stateID: 0, userData: 0, pid: 0), "Computer Use posts with a nil source")
precondition(!isHumanInput(stateID: hidState, userData: 0, pid: Int64(getpid())))
let posted = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: .zero, mouseButton: .left)!
let spoofed = CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: .leftMouseDown, mouseCursorPosition: .zero, mouseButton: .left)!
precondition(!isHumanInput(NSEvent(cgEvent: posted)) && !isHumanInput(NSEvent(cgEvent: spoofed)) && !isHumanInput(nil))
precondition(posted.getIntegerValueField(.eventSourceStateID) != hidState, "a nil-source event (Computer Use) is not HID state by itself")
precondition(!countsAsPress(human: true, pressAt: 10.3, shownAt: 10.0), "a press begun within 600 ms never counts, released later or not")
precondition(countsAsPress(human: true, pressAt: 10.7, shownAt: 10.0) && !countsAsPress(human: false, pressAt: 11, shownAt: 10))
companion.escHidDown = false
companion.escPresses = []
precondition(!companion.escape(down: true, at: 10.0))
precondition(!companion.escape(down: true, at: 10.1), "a held key is one press")
precondition(!companion.escape(down: false, at: 10.15))
precondition(companion.escape(down: true, at: 10.3), "second press within 0.4 s")
_ = companion.escape(down: false, at: 10.35)
precondition(!companion.escape(down: true, at: 11.0))
_ = companion.escape(down: false, at: 11.05)
precondition(!companion.escape(down: true, at: 11.5), "0.5 s apart is not a double press")
print("PASS double Esc timing, human-only confirmation input")

companion.published.removeAll()
companion.presentConfirm("call-1", t("发送给小林？", "Send to Xiaolin?"), t("发送", "Send"))
companion.answer(true, event: NSEvent(cgEvent: spoofed))
companion.confirmShownAt -= 1
companion.answer(true, event: NSEvent(cgEvent: posted))
companion.answer(false, event: nil)
precondition(companion.published.isEmpty && companion.barState == "confirm", "no approval from synthetic input or within 600 ms")
companion.receive(["type": "task", "turn": companion.turn, "state": "starting", "text": "x", "preauth": false])
precondition(companion.barState == "confirm", "status updates never replace a pending confirmation")
companion.receive(["type": "settled"])
precondition(companion.barState == "confirm", "messages without the task's turn are dropped")
companion.receive(["type": "settled", "turn": companion.turn])
precondition(companion.barState == "working" && companion.confirmId.isEmpty, "answered in Forsion: the bar goes back to work")
companion.receive(["type": "consent", "turn": companion.turn])
precondition(companion.barState == "consent" && !companion.primary.isHidden && !companion.secondary.isHidden, "consent: go to Forsion, or decline")
precondition(companion.secondary.frame.maxX < companion.primary.frame.minX && companion.secondary.frame.minX <= 20, "declining sits at the left edge")
companion.primaryTap()
precondition(companion.published.isEmpty && companion.ownerOpened == 0, "no agreeing from the native bar; synthetic input does not even open Forsion")
companion.goToForsion()
precondition(companion.published.isEmpty && companion.barState == "consent" && companion.ownerOpened == 1, "a card without an id: Forsion comes forward, nothing is sent")
companion.receive(["type": "consent", "turn": companion.turn, "id": "c-8"])
companion.goToForsion()
precondition(companion.published.count == 1 && companion.published[0]["type"] as? String == "consent" && companion.published[0]["answer"] as? String == "open"
    && companion.published[0]["id"] as? String == "c-8" && companion.barState == "consent" && companion.ownerOpened == 2,
    "去 Forsion 允许 asks Forsion to open the card's session and records nothing; the card stays until answered there")
companion.published.removeAll()
companion.consentAnswer(false, event: NSEvent(cgEvent: posted))
precondition(companion.published.isEmpty && companion.barState == "consent", "posted input cannot decline either")
companion.consentAnswer(false, event: nil)
precondition(companion.published.isEmpty, "nor without a person's press")
precondition(!companion.consentAll && ["会先问你", "asks you before"].contains(where: companion.consentText.stringValue.contains), "standard consent: the four kinds still ask")
companion.receive(["type": "consent", "turn": companion.turn, "level": "all"])
precondition(companion.barState == "consent" && companion.consentAll && ["也不会先问你", "without asking you first"].contains(where: companion.consentText.stringValue.contains)
    && ["让 Forsion 全程不再问你？", "Let Forsion act without asking at all?"].contains(companion.consentTitle.stringValue), "all-level consent says what no longer asks")
precondition(!companion.primary.isHidden && !companion.secondary.isHidden, "all-level consent: go to Forsion, or decline")
companion.primaryTap()
precondition(companion.published.isEmpty, "no agreeing to the all level from the native bar either")
companion.receive(["type": "consent", "turn": companion.turn])
precondition(!companion.consentAll, "the next standard card has the standard text")
// Forsion is the host the plugin named (its process, else its app bundle); a terminal that started it never is.
let apps: [(pid: pid_t, bundle: String, regular: Bool)] = [(pid: 10, bundle: "/Applications/Utilities/Terminal.app", regular: true), (pid: 20, bundle: "/tmp/x/Forsion.app", regular: true)]
precondition(ownerApp(hostPid: 20, hostBundle: nil, isApp: { $0 == 20 }, running: apps) == 20, "the host's own process")
precondition(ownerApp(hostPid: 30, hostBundle: "/tmp/x/./Forsion.app", isApp: { _ in false }, running: apps) == 20, "a host process that is not an app: its bundle")
precondition(ownerApp(hostPid: nil, hostBundle: nil, isApp: { _ in true }, running: apps) == nil
    && ownerApp(hostPid: 30, hostBundle: "/tmp/y/Other.app", isApp: { _ in false }, running: apps) == nil, "not found: nothing, never the terminal")
precondition(ownerApp(hostPid: 10, hostBundle: "/tmp/x/Forsion.app", isApp: { _ in true }, running: apps) == 20,
    "a named process that runs from another bundle than the one named (the terminal): the named bundle wins")
precondition(ownerApp(hostPid: 20, hostBundle: "/tmp/x/Forsion.app", isApp: { $0 == 20 }, running: apps) == 20, "process and bundle agree")
// Not found or not brought forward: the bar says to switch to Forsion.
companion.receive(["type": "consent", "turn": companion.turn, "id": "c-9"])
let consentShownAt = companion.confirmShownAt
companion.confirmShownAt -= 1
companion.ownerNotOpened()
precondition(companion.confirmShownAt == consentShownAt - 1, "redrawing the same card keeps its 600 ms guard where it was: a press right after still counts")
precondition(companion.barState == "consent" && ["请切到 Forsion 窗口点「允许」。", "Switch to the Forsion window and click Allow."].contains(companion.consentHint.stringValue), "going to Forsion failed: said on the bar")
companion.receive(["type": "consent", "turn": companion.turn, "id": "c-10"])
precondition(!companion.ownerMissing && companion.consentId == "c-10", "a new card: its own id, the usual hint")
companion.secureTick(on: false, front: 42)
companion.secureTick(on: false, front: 42)
companion.secureTick(on: true, front: 43)
precondition(companion.published.map { "\($0["type"]!) \($0["on"]!) \($0["front"]!)" } == ["secure false 42", "secure false 42", "secure true 43"], "secure input sent on every tick (Node uses only fresh samples)")
companion.published.removeAll()
companion.presentConfirm("call-1", t("发送给小林？", "Send to Xiaolin?"), t("发送", "Send"))
companion.stopAll()
precondition(companion.published.map { $0["type"] as? String } == ["stop", "cancel"], "stop releases the microphone via cancel")
precondition(!companion.working && companion.barState == "result" && !companion.hud.isVisible)
companion.published.removeAll()
companion.presentInput()
companion.field.stringValue = "  rename the note  "
companion.front = ["app": "Mail", "bundle": "com.apple.mail", "pid": 7, "title": "Inbox"]
companion.fixtureFront = ["app": "Notes", "bundle": "com.apple.Notes", "pid": 42, "title": "Groceries"]
companion.submitBar()
precondition(companion.published.count == 1 && companion.published[0]["type"] as? String == "submit")
precondition(companion.published[0]["text"] as? String == "rename the note" && companion.published[0]["bundle"] as? String == "com.apple.Notes")
precondition(companion.published[0]["pid"] as? Int == 42, "#34 the app in front at Return, not one kept from earlier")
precondition(companion.published[0]["mode"] as? String == "act" && companion.barState == "working")
companion.receive(["type": "style", "fill": "#b36c46"])
precondition(companion.accent.usingColorSpace(.sRGB)!.redComponent > 0.6)
companion.receive(["type": "task", "turn": companion.turn, "state": "done", "status": "Renamed."])
precondition(companion.barState == "result" && !companion.working)
companion.published.removeAll()
companion.fixtureFront = [:]
companion.presentInput()
companion.field.stringValue = "tidy up"
companion.submitBar()
precondition(companion.published[0]["bundle"] == nil && companion.published[0]["pid"] == nil, "no app in front: nothing is pre-authorized")
companion.hideBar()
precondition(!NSApp.isActive)
print("PASS typed submit carries the front app, accent follows the theme, results")

// #32: the shortcut never strands a confirmation; a newer task drops what an older one sends.
companion.published.removeAll()
companion.mode = "act"
let t1 = companion.turn
companion.receive(["type": "task", "turn": t1, "state": "starting", "text": "old task", "preauth": true])
companion.receive(["type": "confirm", "turn": t1, "id": "c-old", "summary": "Send?", "label": "Send"])
precondition(companion.barState == "confirm" && companion.confirmId == "c-old")
companion.down(); companion.up()
precondition(companion.barState == "input" && companion.confirmId.isEmpty && companion.pendingAsk?["id"] as? String == "c-old")
companion.receive(["type": "task", "turn": t1, "state": "working", "status": "x"])
precondition(companion.barState == "input", "progress never covers typing")
companion.closeInput()
precondition(companion.barState == "confirm" && companion.confirmId == "c-old", "closing the input bar brings the confirmation back")
companion.down(); companion.up()
companion.receive(["type": "settled", "turn": t1])
precondition(companion.pendingAsk == nil && companion.barState == "input")
companion.receive(["type": "confirm", "turn": t1, "id": "c-2", "summary": "Delete?"])
precondition(companion.barState == "input" && companion.pendingAsk?["id"] as? String == "c-2", "a confirmation never covers typing")
companion.fixtureFront = ["app": "Notes", "bundle": "com.apple.Notes", "pid": 42, "title": "Groceries"]
companion.field.stringValue = "new task"
companion.submitBar()
let t2 = companion.turn
precondition(t2 > t1 && companion.barState == "working")
companion.receive(["type": "task", "turn": t2, "state": "steer"])
precondition(companion.pendingAsk == nil, "the replaced task's confirmation is dropped")
companion.receive(["type": "confirm", "turn": t1, "id": "c-3", "summary": "x"])
companion.receive(["type": "task", "turn": t1, "state": "stopped"])
precondition(companion.barState == "working" && companion.confirmId.isEmpty, "messages of the older task are dropped")
companion.receive(["type": "task", "turn": t2, "state": "starting", "text": "new task", "preauth": true])
precondition(companion.working && companion.barState == "working")
companion.down(); companion.up()
companion.receive(["type": "task", "turn": t2, "state": "done", "status": "ok"])
precondition(companion.barState == "input" && !companion.working, "an ended task never replaces typing")
companion.closeInput()
precondition(companion.barState == "hidden")
print("PASS confirmation waits behind the input bar, turn checks on task / confirm / settled")

// #31: guide only on the bar stops the acting task first.
companion.receive(["type": "task", "turn": t2, "state": "starting", "text": "new task", "preauth": true])
companion.published.removeAll()
companion.mode = "guide"
companion.presentInput()
companion.field.stringValue = "where is the menu"
companion.submitBar()
precondition(companion.published.first?["type"] as? String == "submit" && companion.published.first?["mode"] as? String == "guide")
companion.mode = "act"
// The person's own input holds the Act task; posted input never does.
companion.receive(["type": "task", "turn": t2, "state": "starting", "text": "new task", "preauth": true])
companion.published.removeAll()
companion.userActed(human: false)
precondition(companion.published.isEmpty && companion.barState == "working", "posted input never holds the task")
companion.userActed(human: true)
precondition(companion.published.map { $0["type"] as? String } == ["user"] && companion.barState == "working", "Forsion decides whether it holds")
companion.userActed(human: true)
precondition(companion.published.count == 1, "at most one report per 0.25 s")
companion.userSentAt -= 1
companion.userActed(human: true)
precondition(companion.published.count == 2 && companion.barState == "working", "not held by Forsion: a later takeover reports again")
companion.receive(["type": "task", "turn": t2, "state": "held"])
precondition(companion.barState == "held" && !companion.primary.isHidden && !companion.secondary.isHidden && companion.statusLabel.stringValue.contains(t("继续", "Continue")))
companion.userSentAt -= 1
companion.userActed(human: true)
companion.receive(["type": "task", "turn": t2, "state": "working", "status": "Clicking…"])
precondition(companion.published.count == 2 && companion.barState == "held", "held: no more reports; progress never covers it")
companion.heldShownAt -= 1
companion.pressAt = companion.clock
companion.resume(event: NSEvent(cgEvent: posted))
companion.primaryTap()
precondition(companion.published.count == 2 && companion.barState == "held", "only a person's press continues")
companion.down(); companion.up()
companion.closeInput()
precondition(companion.barState == "held", "after typing the held task is still held")
companion.receive(["type": "task", "turn": t2, "state": "steer"])
precondition(!companion.userHeld && companion.barState == "working", "speaking again replaces the held task")
companion.presentConfirm("c-4", "Send?", "Send")
let reported = companion.published.count
companion.userSentAt -= 1
companion.userActed(human: true)
precondition(companion.published.count == reported && companion.barState == "confirm", "a confirmation is already waiting for the person")
companion.secondaryTap()
// An instant scroll follows Forsion stopping the acting task: nothing of it stays on the bar.
companion.pendingAsk = ["type": "confirm", "turn": t2, "id": "c-5", "summary": "x"]
companion.receive(["type": "instant", "turn": companion.turn, "action": "down"])
precondition(!companion.working && companion.pendingAsk == nil && companion.barState == "result")
companion.stopAll()
companion.hideBar()
// Guide 「点这里」: same human-press rule before any input is sent.
companion.fixtureTarget = Target(pid: 1, id: 23, bounds: CGRect(x: 0, y: 0, width: 400, height: 400))
companion.target = companion.fixtureTarget
companion.proposal = Proposal(action: "click", point: CGPoint(x: 10, y: 10), target: companion.fixtureTarget!, image: Data())
companion.pressAt = companion.clock + 1
companion.apply(event: NSEvent(cgEvent: posted))
companion.apply(event: nil)
precondition(companion.proposal != nil && !companion.verifying, "guide input needs a person's press")
companion.dismiss()
print("PASS user input holds the act task until continue, guide input needs a person")

// Review #6 / #10: spoken words that have not started their task never run after a mode switch, closing the bar,
// or no transcript in time (each drops the turn: "cancel" goes to Forsion).
func speak() {
    companion.down()
    companion.sentDown = true
    companion.presentListening()
    companion.up()
}
func sent() -> [String?] { companion.published.map { $0["type"] as? String } }
companion.stopAll()
companion.hideBar()
companion.mode = "act"
speak()
precondition(companion.voicePending && companion.barState == "listening" && companion.voiceDeadline < .infinity)
companion.published.removeAll()
companion.toggleMode()
precondition(sent() == ["cancel"] && companion.mode == "guide" && companion.barState == "input" && !companion.voicePending,
             "switching to guide drops the words")
precondition(companion.statusLabel.stringValue == t("已切换，刚才那句没有执行。", "Switched. What you just said was not run."))
companion.published.removeAll()
companion.toggleMode()
precondition(sent().isEmpty && companion.mode == "act", "nothing pending: a switch drops nothing")
companion.hideBar()
speak()
companion.published.removeAll()
companion.voiceDeadline = companion.clock - 1
companion.tick()
precondition(sent() == ["cancel"] && companion.barState == "result" && !companion.voicePending, "no transcript in time: dropped, the bar says so")
companion.hideBar()
speak()
companion.published.removeAll()
companion.closeInput()
precondition(sent() == ["cancel"] && companion.barState == "hidden", "closing while transcribing drops the words")
// Taken words waiting for the previous task to stop: a switch still drops them.
speak()
companion.receive(["type": "task", "turn": companion.turn, "state": "steer"])
precondition(companion.voicePending && companion.barState == "working")
companion.published.removeAll()
companion.toggleMode()
precondition(sent() == ["cancel"] && !companion.voicePending && companion.mode == "guide")
companion.mode = "act"
companion.stopAll()
companion.hideBar()
print("PASS review #6 a mode switch drops words not yet started; #10 no transcript in 35 s ends the turn; closing while transcribing drops it")

// Screenshots of every bar state, light and dark (TANGU_HARNESS_QUIET keeps them off screen).
func shoot(_ name: String) {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.12))
    let view = companion.bar.contentView!
    let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
    view.cacheDisplay(in: view.bounds, to: rep)
    try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output + "-bar-" + name + ".png"))
}
companion.receive(["type": "style", "fill": "#2c5f9e"])
for look in ["light", "dark"] {
    companion.bar.appearance = NSAppearance(named: look == "light" ? .aqua : .darkAqua)
    companion.working = false
    companion.presentInput()
    companion.field.stringValue = t("把标题加粗，日期改成周五，然后发出去", "Make the title bold, set the date to Friday, then send it")
    companion.layoutBar()
    shoot("input-" + look)
    companion.field.stringValue = ""
    companion.presentListening()
    companion.statusLabel.stringValue = t("转写中…", "Transcribing…")
    companion.receive(["type": "task", "turn": companion.turn, "state": "working", "status": "x"])
    precondition(companion.barState == "listening", "progress never covers a hold")
    companion.receive(["type": "task", "turn": companion.turn, "state": "starting", "text": t("把标题加粗，日期改成周五，然后发出去", "Make the title bold, set the date to Friday, then send it"), "preauth": true])
    precondition(companion.barState == "working", "a started task leaves Transcribing…")
    companion.receive(["type": "task", "turn": companion.turn, "state": "working", "status": t("正在点击…", "Clicking…")])
    shoot("working-" + look)
    companion.receive(["type": "task", "turn": companion.turn, "state": "steer"])
    shoot("steer-" + look)
    precondition(companion.bar.frame.width < 400 && companion.caption.lineBreakMode == .byTruncatingHead && !companion.goButton.isHidden,
                 "working is a narrow strip that keeps the end of the request, with a round stop key")
    companion.receive(["type": "task", "turn": companion.turn, "state": "held"])
    shoot("held-" + look)
    companion.userHeld = false
    companion.presentConfirm("call-2", t("发送给小林？", "Send to Xiaolin?"), t("发送", "Send"), deny: t("不发", "Don’t send"))
    precondition(companion.secondary.attributedTitle.string == t("不发", "Don’t send"), "the no key names the action")
    shoot("confirm-" + look)
    companion.receive(["type": "task", "turn": companion.turn, "state": "stopped"])
    shoot("stopped-" + look)
    companion.presentConsent()
    precondition(companion.pill.layer?.cornerRadius == 16 && !companion.consentHint.isHidden && !companion.primary.isHidden)
    shoot("consent-" + look)
    companion.consentAll = true
    companion.presentConsent()
    precondition(companion.consentText.frame.minY >= companion.consentHint.frame.maxY, "the all-level text fits above the hint")
    shoot("consent-all-" + look)
    companion.consentAll = false
    companion.hideBar()
}
print("PASS bar screenshots")
