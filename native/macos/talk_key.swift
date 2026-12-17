// Desktop companion for the optional Freefall add-on. Adapted the non-activating
// panel, window-only capture and input takeover from Freefall (see LICENSE.freefall).
import AppKit
import Vision
import AVFAudio
import Carbon
import ScreenCaptureKit

typealias Message = [String: Any]
private let quiet = ProcessInfo.processInfo.environment["TANGU_HARNESS_QUIET"] == "1"
private let zh = CommandLine.arguments.contains("--zh")
private func t(_ chinese: String, _ english: String) -> String { zh ? chinese : english }
private func publish(_ data: Message) {
    guard var line = try? JSONSerialization.data(withJSONObject: data) else { return }
    line.append(10)
    FileHandle.standardOutput.write(line)
}

private final class Overlay: NSPanel {
    override var canBecomeKey: Bool { !ignoresMouseEvents }
    override var canBecomeMain: Bool { false }
    init(_ width: CGFloat, _ height: CGFloat, passive: Bool = false) {
        super.init(contentRect: NSRect(x: 0, y: 0, width: width, height: height),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        level = quiet ? NSWindow.Level(rawValue: -1) : .floating
        isOpaque = false
        backgroundColor = .clear
        hasShadow = !passive
        ignoresMouseEvents = passive
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        becomesKeyOnlyIfNeeded = true
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        sharingType = .none
    }
    // Ignore events the helper posts itself. Actions cannot confirm another one.
    override func sendEvent(_ event: NSEvent) {
        if let cg = event.cgEvent, cg.getIntegerValueField(.eventSourceUserData) == 0x5443554B { return }
        super.sendEvent(event)
    }
    override func cancelOperation(_ sender: Any?) { companion.dismiss() }
}

private struct Target: Equatable {
    let pid: pid_t
    let id: CGWindowID
    let bounds: CGRect
    static func current(at point: CGPoint? = nil) -> Target? {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Message] else { return nil }
        for row in rows {
            guard let owner = row[kCGWindowOwnerPID as String] as? pid_t, owner != getpid(),
                  let layer = row[kCGWindowLayer as String] as? Int,
                  let rect = row[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: rect as CFDictionary),
                  let id = row[kCGWindowNumber as String] as? CGWindowID else { continue }
            if let point {
                if !bounds.contains(point) || layer < 0 { continue }
                guard owner == pid && layer == 0 else { return nil }
            } else if owner != pid || layer != 0 { continue }
            guard bounds.width >= 90, bounds.height >= 70 else { return nil }
            return Target(pid: owner, id: id, bounds: bounds)
        }
        return nil
    }
    var screenRect: CGRect {
        CGRect(x: bounds.minX, y: (NSScreen.screens.first?.frame.height ?? 0) - bounds.maxY,
               width: bounds.width, height: bounds.height)
    }
    func frame() async throws -> Data {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let win = content.windows.first(where: { $0.windowID == id && $0.owningApplication?.processID == pid }),
              win.frame == bounds else { throw CocoaError(.userCancelled) }
        let filter = SCContentFilter(desktopIndependentWindow: win)
        let cfg = SCStreamConfiguration()
        let scale = min(1.5, 1344 / max(bounds.width, bounds.height))
        cfg.width = Int(bounds.width * scale)
        cfg.height = Int(bounds.height * scale)
        cfg.showsCursor = false
        cfg.ignoreShadowsSingleWindow = true
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        guard let bytes = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.76]),
              bytes.count < 1_500_000 else { throw CocoaError(.fileReadTooLarge) }
        return bytes
    }
}

// Small local vocabulary works even if the vision provider is unavailable.
// Only one unambiguous text hit qualifies. Never turn an OCR miss into a click.
private func localStep(_ text: String, _ bytes: Data) -> Message? {
    let phrase = text.trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
    let lower = phrase.lowercased()
    for (action, words) in [("up", ["scroll up", "向上滚动", "上滑"]), ("down", ["scroll down", "向下滚动", "下滑"])] {
        if words.contains(lower) {
            return ["action": action, "x": 500.0, "y": 500.0,
                    "text": t("将在标记处滚动一次。", "Scroll once at the marker.")]
        }
    }
    let verbs = ["point to ", "show me ", "click ", "指出", "指向", "点击", "点按"]
    guard let verb = verbs.first(where: { lower.hasPrefix($0) }) else { return nil }
    let name = String(phrase.dropFirst(verb.count)).trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
    guard !name.isEmpty else { return nil }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    let fail: Message = ["action": "answer", "text": t("没有找到唯一匹配。请说出完整的按钮文字。", "No unique match. Try the exact button label.")]
    do { try VNImageRequestHandler(data: bytes).perform([request]) } catch { return fail }
    let hits = (request.results ?? []).filter {
        guard let top = $0.topCandidates(1).first, top.confidence > 0.42 else { return false }
        return top.string.caseInsensitiveCompare(name) == .orderedSame
    }
    guard hits.count == 1, let box = hits.first?.boundingBox else { return fail }
    let click = ["click ", "点击", "点按"].contains(verb)
    return ["action": click ? "click" : "point", "x": Double(box.midX * 1000), "y": Double((1 - box.midY) * 1000),
            "text": t("已标出「" + name + "」。", "Found “" + name + "”.")]
}

private struct Proposal {
    let action: String
    let point: CGPoint
    let target: Target
    let image: Data
    let at = ProcessInfo.processInfo.systemUptime
}

private final class Companion: NSObject, NSTextFieldDelegate {
    let hud = Overlay(480, 146)
    let marker = Overlay(38, 38, passive: true)
    let heading = NSTextField(labelWithString: "Freefall")
    let status = NSTextField(labelWithString: "")
    let detail = NSTextField(wrappingLabelWithString: "")
    let query = NSTextField()
    let confirm = NSButton()
    let liveButton = NSButton()
    let replay = NSButton()
    private lazy var voice = AVSpeechSynthesizer()
    var speaking = false
    var sentDown = false
    var awaitingVoice = false
    var lastWindowCheck = 0.0
    var verifying = false
    var target: Target?
    var live = false
    var held = false
    var busy = false
    var turn = 0
    var step = 0
    var generation = 0
    var localizedStep = false
    var prior = ""
    var lastImage: Data?
    var proposal: Proposal?
    var escWasDown = false
    var lastTick = ProcessInfo.processInfo.systemUptime
    var deadline = Double.infinity
    var idle = Double.infinity
    var hotKeyAt = 0.0
    var mouse = NSEvent.mouseLocation
    var clock: Double { ProcessInfo.processInfo.systemUptime }

    override init() {
        super.init()
        let card = NSVisualEffectView(frame: NSRect(origin: .zero, size: hud.frame.size))
        card.material = .popover
        card.state = .active
        card.wantsLayer = true
        card.layer?.cornerRadius = 18
        card.layer?.masksToBounds = true
        hud.contentView = card
        func put(_ view: NSView, _ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat) {
            view.frame = NSRect(x: x, y: y, width: width, height: height)
            card.addSubview(view)
        }
        func button(_ b: NSButton, _ label: String, _ action: Selector) {
            b.title = label
            b.bezelStyle = .rounded
            b.target = self
            b.action = action
        }
        heading.font = .systemFont(ofSize: 15, weight: .semibold)
        put(heading, 18, 109, 72, 21)
        status.font = .systemFont(ofSize: 12, weight: .medium)
        status.textColor = .secondaryLabelColor
        status.lineBreakMode = .byTruncatingTail
        put(status, 92, 109, 148, 20)
        button(replay, "", #selector(readAnswer))
        replay.image = NSImage(systemSymbolName: "speaker.wave.2", accessibilityDescription: t("朗读", "Read aloud"))
        replay.toolTip = t("关闭连续对话并朗读回答", "End Live and read the answer aloud")
        replay.isHidden = true
        put(replay, 247, 104, 39, 30)
        button(liveButton, t("连续对话", "Live"), #selector(toggleLive))
        put(liveButton, 292, 104, 94, 30)
        let close = NSButton()
        button(close, t("停止", "Stop"), #selector(dismiss))
        put(close, 392, 104, 74, 30)
        detail.font = .systemFont(ofSize: 14)
        detail.maximumNumberOfLines = 3
        detail.lineBreakMode = .byTruncatingTail
        put(detail, 18, 47, 444, 53)
        query.placeholderString = t("输入问题，或按住 ⌃⌥空格说话", "Ask about this window or hold ⌃⌥Space")
        query.bezelStyle = .roundedBezel
        query.target = self
        query.action = #selector(ask)
        query.delegate = self
        (query.cell as? NSTextFieldCell)?.sendsActionOnEndEditing = false
        put(query, 14, 12, 340, 28)
        button(confirm, t("提问", "Ask"), #selector(apply))
        put(confirm, 360, 11, 106, 30)
        let ring = NSView(frame: NSRect(origin: .zero, size: marker.frame.size))
        ring.wantsLayer = true
        ring.layer?.cornerRadius = 19
        ring.layer?.borderColor = NSColor.systemBlue.cgColor
        ring.layer?.borderWidth = 4
        ring.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.15).cgColor
        marker.contentView = ring
    }
    func show(_ title: String, _ text: String) {
        replay.isHidden = true
        status.stringValue = title
        status.textColor = live || held ? .systemRed : .secondaryLabelColor
        detail.stringValue = text
        detail.toolTip = text
        liveButton.title = live ? t("关闭麦克风", "End Live") : t("连续对话", "Live")
        liveButton.state = live ? .on : .off
        confirm.title = proposal.map {
            $0.action == "click" ? t("点击标记处", "Click here") :
            $0.action == "up" ? t("向上滚动", "Scroll up") : t("向下滚动", "Scroll down")
        } ?? t("提问", "Ask")
        confirm.isEnabled = proposal != nil || !query.stringValue.isEmpty
        hud.orderFrontRegardless()
    }
    func position(_ avoid: CGPoint? = nil) {
        let rect = target?.screenRect ?? .zero
        let screen = NSScreen.screens.max { a, b in
            func area(_ s: NSScreen) -> CGFloat { let r = s.frame.intersection(rect); return r.width * r.height }
            return area(a) < area(b)
        }
        guard let frame = screen?.visibleFrame else { return }
        var origin = CGPoint(x: frame.midX - hud.frame.width/2, y: frame.minY + 26)
        if let p = avoid, p.y < origin.y + hud.frame.height + 32 { origin.y = frame.maxY - hud.frame.height - 26 }
        hud.setFrameOrigin(origin)
    }
    func event(_ kind: String, _ fields: Message = [:]) {
        publish(fields.merging(["type": kind, "turn": turn]) { _, b in b })
    }
    @objc func readAnswer() {
        let answer = detail.stringValue
        invalidate()
        live = false
        held = false
        let utterance = AVSpeechUtterance(string: answer)
        utterance.voice = AVSpeechSynthesisVoice(language: answer.range(of: "[一-龥]", options: .regularExpression) != nil ? "zh-CN" : "en-US")
        voice.speak(utterance)
        speaking = true
        show("Freefall", answer)
    }
    func invalidate() {
        if speaking { voice.stopSpeaking(at: .immediate); speaking = false }
        verifying = false
        awaitingVoice = false
        turn += 1
        generation += 1
        lastImage = nil
        proposal = nil
        marker.orderOut(nil)
        busy = false
        deadline = .infinity
        event("cancel")
    }
    @objc func dismiss() {
        invalidate()
        live = false
        held = false
        target = nil
        prior = ""
        query.stringValue = ""
        hud.orderOut(nil)
    }
    func pause(_ reason: String) {
        invalidate()
        live = false
        held = false
        idle = clock + 8
        show(t("已暂停", "Paused"), reason)
    }
    func down() {
        guard !held else { return }
        let next = Target.current()
        if next != target { prior = ""; query.stringValue = "" }
        target = next
        invalidate()
        position()
        guard target != nil else { return pause(t("请先打开目标窗口。", "Open the window you want help with.")) }
        live = false
        held = true
        sentDown = false
        hotKeyAt = clock
        idle = clock + 48
        show(t("按住说话", "Listening"), t("松开后查看当前窗口。再按一次可打断。", "Release to share this window. Hold again to interrupt."))
        let token = turn
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
            if held && turn == token { sentDown = true; event("down", ["app": NSWorkspace.shared.frontmostApplication?.localizedName ?? ""]) }
        }
    }
    func up() {
        guard held else { return }
        held = false
        idle = clock + 90
        if !sentDown {
            invalidate()
            show(t("就绪", "Ready"), t("输入问题，或开启连续对话。按 Esc 停止。", "Type a question or start Live. Press Esc to stop."))
            return
        }
        awaitingVoice = true
        event("up")
        show(t("转写中", "Transcribing"), detail.stringValue)
    }
    @objc func toggleLive() {
        if live { return pause(t("麦克风已关闭。", "Microphone off.")) }
        guard let target, target == Target.current() else { return dismiss() }
        invalidate()
        live = true
        held = false
        idle = clock + 90
        event("live")
        show(t("● 连续对话", "● Live"), t("正在聆听。停顿后发送语音和当前窗口，按 Esc 结束。", "Listening. A pause sends speech and this window. Esc to end."))
    }
    func controlTextDidChange(_ obj: Notification) {
        if proposal != nil || busy || live || held || awaitingVoice || verifying || marker.isVisible || speaking {
            invalidate()
            live = false
            held = false
            show(t("输入中", "Typing"), t("回车提问", "Press Return to ask"))
        }
        confirm.isEnabled = !query.stringValue.isEmpty
    }
    @objc func ask() {
        let text = query.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        invalidate()
        live = false
        held = false
        begin(text)
    }
    func begin(_ text: String) {
        guard text.utf16.count <= 800 else {
            return pause(t("问题超过 800 字符，请缩短后重试。", "Up to 800 characters. Shorten your question and retry."))
        }
        query.stringValue = text
        hud.makeFirstResponder(nil)
        step = 0
        capture()
    }
    func capture() {
        guard let target, target == Target.current() else { return dismiss() }
        guard !quiet else { return pause(stale) }
        guard CGPreflightScreenCaptureAccess() else {
            _ = CGRequestScreenCaptureAccess()
            return pause(t("请在系统设置允许屏幕录制，再重启桌面助手。", "Allow Screen Recording in System Settings, then restart the companion."))
        }
        busy = true
        deadline = clock + 50
        idle = clock + 90
        mouse = NSEvent.mouseLocation
        generation += 1
        let token = generation
        show(live ? t("● 连续对话 · 查看中", "● Live · Looking") : t("查看中", "Looking"), query.stringValue)
        Task { @MainActor in
            let bytes = try? await target.frame()
            guard generation == token else { return }
            guard let bytes, target == Target.current() else { return pause(t("无法读取原窗口。", "Could not read the original window.")) }
            let request = query.stringValue
            let match = await Task.detached { localStep(request, bytes) }.value
            guard generation == token && target == Target.current() else { return }
            lastImage = bytes
            localizedStep = match != nil
            if var match {
                match["turn"] = turn
                match["frame"] = token
                match["type"] = "proposal"
                receive(match)
                return
            }
            event("scene", ["frame": token, "text": query.stringValue, "prior": prior, "step": step, "image": bytes.base64EncodedString()])
        }
    }
    func receive(_ msg: Message) {
        guard msg["turn"] as? Int == turn, hud.isVisible else { return }
        if let frame = msg["frame"] as? Int, frame != generation { return }
        let text = msg["text"] as? String ?? ""
        switch msg["type"] as? String {
        case "failure": pause(text)
        case "speech" where live:
            awaitingVoice = true
            generation += 1
            verifying = false
            proposal = nil
            lastImage = nil
            marker.orderOut(nil)
            busy = false
            deadline = .infinity
            show(t("● 正在聆听", "● Listening"), text)
        case "partial" where live || held:
            detail.stringValue = text
        case "transcript" where awaitingVoice && !held && !text.isEmpty:
            awaitingVoice = false
            if ["stop","cancel","停止","停","取消"].contains(text.lowercased().trimmingCharacters(in: .punctuationCharacters)) { dismiss(); return }
            begin(text)
        case "proposal" where busy && msg["frame"] as? Int == generation:
            guard let target, target == Target.current(), let bytes = lastImage else { return dismiss() }
            busy = false
            deadline = .infinity
            lastImage = nil
            let action = msg["action"] as? String ?? "answer"
            prior = String((query.stringValue + " → " + text).prefix(600))
            if ["click","point","up","down"].contains(action),
               let x = msg["x"] as? Double, let y = msg["y"] as? Double,
               (0..<1000).contains(x), (0..<1000).contains(y) {
                let point = CGPoint(x: target.bounds.minX + x * target.bounds.width / 1000,
                                    y: target.bounds.minY + y * target.bounds.height / 1000)
                let screenPoint = CGPoint(x: point.x, y: (NSScreen.screens.first?.frame.height ?? 0) - point.y)
                position(screenPoint)
                marker.setFrameOrigin(CGPoint(x: screenPoint.x - 19, y: screenPoint.y - 19))
                marker.orderFrontRegardless()
                if action != "point" && step < 5 {
                    proposal = Proposal(action: action, point: point, target: target, image: bytes)
                }
            }
            show(live ? t("● 连续对话", "● Live") : t("当前窗口", "Current window"), text)
            replay.isHidden = false
        default: break
        }
    }
    @objc func apply() {
        guard !verifying else { return }
        guard let p = proposal else { return ask() }
        guard AXIsProcessTrusted() else {
            let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
            return pause(t("请允许辅助功能，再重新提问。", "Allow Accessibility, then ask again."))
        }
        guard clock - p.at < 25 && Target.current(at: p.point) == p.target else { return pause(stale) }
        proposal = nil
        verifying = true
        confirm.isEnabled = false
        marker.orderOut(nil)
        let token = generation
        Task { @MainActor in
            let current = try? await p.target.frame()
            guard generation == token else { return }
            guard current == p.image, clock - p.at < 25, Target.current(at: p.point) == p.target,
                  Target.current() == p.target, !quiet else { return pause(stale) }
            let events: [CGEvent?]
            if p.action == "click" {
                events = [CGEventType.leftMouseDown, .leftMouseUp].map {
                    CGEvent(mouseEventSource: nil, mouseType: $0, mouseCursorPosition: p.point, mouseButton: .left)
                }
            } else {
                let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1,
                                    wheel1: p.action == "up" ? 420 : -420, wheel2: 0, wheel3: 0)
                wheel?.location = p.point
                events = [wheel]
            }
            guard events.allSatisfy({ $0 != nil }) else { return pause(stale) }
            for event in events {
                event?.setIntegerValueField(.eventSourceUserData, value: 0x5443554B)
                event?.postToPid(p.target.pid)
            }
            step += 1
            prior = "Previous action sent (verify result): " + p.action + ". " + prior
            try? await Task.sleep(nanoseconds: 550_000_000)
            if generation == token {
                verifying = false
                if localizedStep { show(live ? t("● 连续对话", "● Live") : "Freefall", t("已发送操作，请检查结果。", "Input sent. Check the result.")) }
                else { capture() }
            }
        }
    }
    let stale = t("画面或焦点变了，请重新提问。", "Screen or focus changed. Ask again.")
    func tick() {
        let now = clock
        defer { lastTick = now }
        guard hud.isVisible else { return }
        let esc = CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(kVK_Escape))
        defer { escWasDown = esc }
        if (esc && !escWasDown) || now > idle || now - lastTick > 3 { return dismiss() }
        if now > deadline || (proposal.map { now - $0.at >= 25 } ?? false) { return pause(stale) }
        if let target {
            if NSWorkspace.shared.frontmostApplication?.processIdentifier != target.pid { return dismiss() }
            // App identity alone misses Cmd-backtick and tabbed window changes.
            // Do this even when the pointer is inside the companion.
            if now - lastWindowCheck >= 0.12 {
                lastWindowCheck = now
                guard Target.current() == target else { return dismiss() }
            }
        }
        if held && now - hotKeyAt > 44 { return up() }
        if !held && (busy || proposal != nil || live || marker.isVisible || awaitingVoice || verifying) && !hud.frame.contains(NSEvent.mouseLocation) {
            let elapsed = min(0.18, now - lastTick)
            let moved = hypot(mouse.x - NSEvent.mouseLocation.x, mouse.y - NSEvent.mouseLocation.y) > 12
            let input = [CGEventType.leftMouseDown, .rightMouseDown, .scrollWheel, .keyDown].contains {
                CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) < elapsed
            }
            if input || ((busy || verifying) && moved) { pause(t("已将控制交还给你。", "You’re in control.")) }
        }
        mouse = NSEvent.mouseLocation
    }
}

if CommandLine.arguments.contains("--check") { exit(0) }
NSApplication.shared.setActivationPolicy(.accessory)
private let companion = Companion()
private func keyEvent(_ next: EventHandlerCallRef?, _ event: EventRef?, _ context: UnsafeMutableRawPointer?) -> OSStatus {
    guard !quiet, let event else { return OSStatus(eventNotHandledErr) }
    if GetEventKind(event) == UInt32(kEventHotKeyPressed) { companion.down() } else { companion.up() }
    return noErr
}
let target = GetApplicationEventTarget()
var kinds = [kEventHotKeyPressed, kEventHotKeyReleased].map {
    EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32($0))
}
guard InstallEventHandler(target, keyEvent, 2, &kinds, nil, nil) == noErr else { exit(1) }
var hotKey: EventHotKeyRef?
guard quiet || RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey | optionKey),
                          EventHotKeyID(signature: 0x5443554B, id: 1), target, 0, &hotKey) == noErr else { exit(2) }
DispatchQueue.global().async {
    while let line = readLine() {
        if let msg = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? Message {
            DispatchQueue.main.async { companion.receive(msg) }
        }
    }
    exit(0)
}
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in companion.tick() }
publish(["type": "ready"])
NSApplication.shared.run()
