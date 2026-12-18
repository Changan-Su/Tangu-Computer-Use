// Desktop companion for the optional Freefall add-on. Adapted the non-activating
// panel, window-only capture and input takeover from Freefall (see LICENSE.freefall).
import AppKit
import Vision
import AVFAudio
import AVFoundation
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
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           event.charactersIgnoringModifiers == "v", let editor = firstResponder as? NSTextView {
            editor.paste(nil)
            return true
        }
        return super.performKeyEquivalent(with: event)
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
        let scale = min(1.5, 1280 / max(bounds.width, bounds.height))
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
    let streamButton = NSButton()
    let keyField = NSSecureTextField()
    var configuring = false
    var connecting = false
    var stream: DuplexSession?
    private var draftBeforeStream: String?
    #if FREEFALL_TEST
    var fixtureTarget: Target?
    var reachedPermissions = false
    #endif
    private func selectedWindow() -> Target? {
        #if FREEFALL_TEST
        if let fixtureTarget { return fixtureTarget }
        #endif
        return Target.current()
    }
    private var activity: NSObjectProtocol?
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
        put(status, 88, 109, 122, 20)
        button(replay, "", #selector(readAnswer))
        replay.image = NSImage(systemSymbolName: "speaker.wave.2", accessibilityDescription: t("朗读", "Read aloud"))
        replay.toolTip = t("关闭连续对话并朗读回答", "End Live and read the answer aloud")
        replay.isHidden = true
        put(replay, 210, 104, 35, 30)
        button(liveButton, t("分句", "Phrases"), #selector(toggleLive))
        put(liveButton, 248, 104, 81, 30)
        button(streamButton, "Live", #selector(toggleStream))
        put(streamButton, 333, 104, 74, 30)
        streamButton.toolTip = t("实时共享声音和窗口", "Stream microphone and window")
        keyField.placeholderString = t("Gemini API 密钥（本次连接）", "Gemini API key for this session")
        keyField.bezelStyle = .roundedBezel
        keyField.isHidden = true
        put(keyField, 14, 12, 340, 28)
        let close = NSButton()
        button(close, t("停止", "Stop"), #selector(dismiss))
        put(close, 410, 104, 58, 30)
        detail.font = .systemFont(ofSize: 14)
        detail.maximumNumberOfLines = 3
        detail.lineBreakMode = .byWordWrapping
        detail.preferredMaxLayoutWidth = 444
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
        status.textColor = live || held || stream != nil ? .systemRed : .secondaryLabelColor
        detail.stringValue = text
        detail.toolTip = text
        liveButton.title = live ? t("结束分句", "End") : t("分句", "Phrases")
        liveButton.state = live ? .on : .off
        confirm.title = proposal.map {
            $0.action == "click" ? t("点击标记处", "Click here") :
            $0.action == "up" ? t("向上滚动", "Scroll up") : t("向下滚动", "Scroll down")
        } ?? t("提问", "Ask")
        if stream != nil && proposal == nil { confirm.title = t("等待指令", "Listening") }
        confirm.isEnabled = proposal != nil || (stream == nil && !query.stringValue.isEmpty)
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
    func resetStream() {
        stream?.stop()
        stream = nil
        if let activity { ProcessInfo.processInfo.endActivity(activity); self.activity = nil }
        configuring = false
        connecting = false
        keyField.stringValue = ""
        keyField.isHidden = true
        if let draftBeforeStream {
            query.stringValue = draftBeforeStream
            self.draftBeforeStream = nil
        }
        query.isEditable = true
        query.isSelectable = true
        query.isHidden = false
        liveButton.isHidden = false
        streamButton.isHidden = false
        streamButton.title = "Live"
        streamButton.state = .off
    }
    func presentSetup() {
        configuring = true
        query.isHidden = true
        keyField.isHidden = false
        liveButton.isHidden = true
        streamButton.title = t("返回", "Back")
        idle = clock + 120
        show("Gemini Live Duplex", t(
            "持续向 Google 发送麦克风声音和当前窗口画面，可能计费。\n密钥只用于本次连接。切窗或按 Esc 结束。",
            "Live streams your mic and this window to Google. Charges may apply.\nThe key is for this session only. Press Esc to stop."))
        confirm.title = t("开始 Live", "Start Live")
        confirm.isEnabled = true
    }
    @objc func toggleStream() {
        if stream != nil || connecting { return pause(t("已停止共享和收音。", "Sharing and microphone stopped.")) }
        if configuring {
            invalidate()
            show("Freefall", t("轻按 Live 开启实时音视频。", "Choose Live for continuous audio and video."))
            return
        }
        guard let target, target == Target.current() else { return dismiss() }
        invalidate()
        held = false
        live = false
        presentSetup()
    }
    @objc func startStream() {
        guard configuring, !quiet, let target, target == selectedWindow() else { return }
        let key = keyField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (16...256).contains(key.utf8.count), key.utf8.allSatisfy({ (33...126).contains($0) }) else {
            detail.stringValue = t("请输入本次连接使用的 Gemini API 密钥。", "Enter a Gemini API key for this session.")
            return
        }
        #if FREEFALL_TEST
        reachedPermissions = true
        return
        #else
        guard CGPreflightScreenCaptureAccess() else {
            _ = CGRequestScreenCaptureAccess()
            return pause(t("请允许屏幕录制后再开启 Live。", "Allow Screen Recording before starting Live."))
        }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
                AVCaptureDevice.requestAccess(for: .audio) { _ in }
            }
            return pause(t("请允许麦克风后再开启 Live。", "Allow microphone access, then start Live again."))
        }
        #endif
        prepareStreamUI()
        let session = DuplexSession(link: LiveSocket(), voice: LiveAudio(), clock: { ProcessInfo.processInfo.systemUptime },
            current: { [weak self] in
                guard let self, self.stream != nil, self.hud.isVisible, self.target == target else { return false }
                return Target.current() == target
            },
            capture: {
                guard Target.current() == target else { throw CocoaError(.userCancelled) }
                let bytes = try await target.frame()
                guard Target.current() == target else { throw CocoaError(.userCancelled) }
                return bytes
            },
            notice: { [weak self] who, text in self?.caption(who, text) },
            suggest: { [weak self] args, bytes in
                guard let self, self.stream != nil, !self.verifying, self.proposal == nil, target == Target.current() else { return false }
                self.generation += 1
                self.lastImage = bytes
                self.busy = true
                var msg = args
                msg["type"] = "proposal"
                msg["frame"] = self.generation
                msg["turn"] = self.turn
                self.presentProposal(msg)
                return self.proposal != nil || (msg["action"] as? String == "point" && self.marker.isVisible)
            },
            clear: { [weak self] in self?.bargeIn() },
            ended: { [weak self] reason in
                guard let self else { return }
                switch reason {
                case "focus", "stopped": self.dismiss()
                case "audio": self.pause(t("麦克风连接中断，请检查音频设备。", "Check the microphone and audio output device."))
                case "screen": self.pause(t("窗口不可用，已停止共享。", "Window unavailable. Sharing stopped."))
                case "provider": self.pause(t("请检查 Gemini Live Duplex 权限、密钥和额度。", "Check Gemini Live Duplex access, key and quota."))
                default: self.pause(t("Live 已断开，麦克风和共享已关闭。", "Live disconnected. Microphone and sharing off."))
                }
            })
        stream = session
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep], reason: "Freefall Live")
        show(t("连接中", "Connecting"), t("正在连接 Gemini Live Duplex…", "Connecting to Gemini Live Duplex…"))
        session.open(key: key)
    }
    func prepareStreamUI() {
        draftBeforeStream = query.stringValue
        hud.makeFirstResponder(nil)
        keyField.stringValue = ""
        keyField.isHidden = true
        configuring = false
        connecting = true
        step = 0
        prior = ""
        query.stringValue = ""
        query.isHidden = false
        query.isEditable = false
        query.isSelectable = false
        confirm.isEnabled = false
        streamButton.title = t("断开", "End Live")
        streamButton.state = .on
        idle = clock + 600
    }
    func caption(_ who: String, _ text: String) {
        if who == "ready" {
            connecting = false
            show(t("● Live · 共享中", "● Live · Sharing"), t("直接说话，随时插话。按 Esc 结束。", "Talk or interrupt anytime. Press Esc to stop."))
        } else if who == "user" {
            query.stringValue = String(text.suffix(110))
        } else if who == "model", proposal == nil, !verifying {
            detail.stringValue = String(text.suffix(125))
            detail.toolTip = text
        }
    }
    func bargeIn() {
        generation += 1
        proposal = nil
        lastImage = nil
        verifying = false
        busy = false
        marker.orderOut(nil)
        show(t("● Live · 共享中", "● Live · Sharing"), t("正在听…", "Listening…"))
    }
    func invalidate() {
        resetStream()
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
        idle = clock + (query.stringValue.isEmpty ? 8 : 120)
        show(t("已暂停", "Paused"), reason)
    }
    func down() {
        guard !held else { return }
        let next = Target.current()
        invalidate()
        if next != target { prior = ""; query.stringValue = "" }
        target = next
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
            show(t("就绪", "Ready"), t("点 Live 实时共享语音和画面，或直接输入问题。按 Esc 停止。", "Choose Live for continuous screen and audio sharing. Esc to stop."))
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
        show(t("● 分句", "● Phrases"), t("正在聆听。停顿后发送语音和当前窗口，按 Esc 结束。", "Listening. A pause sends speech and this window. Esc to end."))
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
        guard !configuring, stream == nil else { return }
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
        show(live ? t("● 分句 · 查看中", "● Looking") : t("查看中", "Looking"), query.stringValue)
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
        guard !configuring, stream == nil, msg["turn"] as? Int == turn, hud.isVisible else { return }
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
            presentProposal(msg)
        default: break
        }
    }
    func presentProposal(_ msg: Message) {
        let text = msg["text"] as? String ?? ""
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
            if action != "point" && (stream != nil || step < 5) {
                proposal = Proposal(action: action, point: point, target: target, image: bytes)
            }
        }
        if stream != nil {
            show(t("● Live · 共享中", "● Live · Sharing"), text)
            return
        }
        show(live ? t("● 分句", "● Phrases") : t("当前窗口", "Current window"), text)
        replay.isHidden = false
    }
    @objc func apply() {
        if configuring { startStream(); return }
        if stream != nil && proposal == nil { return }
        guard !verifying else { return }
        guard let p = proposal else { return ask() }
        // Account for local speech even if the remote transcript hasn't arrived.
        guard !held && !awaitingVoice else { return }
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
        let confirmedAt = clock
        Task { @MainActor in
            // Let microphone frames captured around the confirmation reach
            // the tap, then re-check its onset latch just before posting.
            if let stream {
                try? await Task.sleep(nanoseconds: 200_000_000)
                guard generation == token else { return }
                guard stream.canSendInput(confirmedAt: confirmedAt) else { return stream.cancelStep() }
            }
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
            if let stream, !stream.canSendInput(confirmedAt: confirmedAt) {
                if generation == token { stream.cancelStep() }
                return
            }
            for event in events {
                event?.setIntegerValueField(.eventSourceUserData, value: 0x5443554B)
                event?.postToPid(p.target.pid)
            }
            if let stream {
                verifying = false
                stream.complete("sent")
                if self.stream != nil { show(t("● Live · 共享中", "● Live · Sharing"), t("已发送操作，正在看下一帧。", "Input sent. Checking the next frame.")) }
                return
            }
            step += 1
            prior = "Previous action sent (verify result): " + p.action + ". " + prior
            try? await Task.sleep(nanoseconds: 550_000_000)
            if generation == token {
                verifying = false
                if localizedStep { show(live ? t("● 分句", "● Phrases") : "Freefall", t("已发送操作，请检查结果。", "Input sent. Check the result.")) }
                else { capture() }
            }
        }
    }
    let stale = t("画面或焦点变了，请重新提问。", "Screen or focus changed. Ask again.")
    func tick() {
        let now = clock
        defer { lastTick = now }
        guard hud.isVisible else { if stream != nil { dismiss() }; return }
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
        stream?.tick()
        if held && now - hotKeyAt > 44 { return up() }
        if !held && (busy || proposal != nil || live || marker.isVisible || awaitingVoice || verifying || stream != nil) && !hud.frame.contains(NSEvent.mouseLocation) {
            let elapsed = min(0.18, now - lastTick)
            let moved = hypot(mouse.x - NSEvent.mouseLocation.x, mouse.y - NSEvent.mouseLocation.y) > 12
            let input = [CGEventType.leftMouseDown, .rightMouseDown, .scrollWheel, .keyDown].contains {
                CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) < elapsed
            }
            if input || ((busy || verifying) && moved) {
                if let stream {
                    // Direct manipulation in the shared window takes priority,
                    // but does not hang up a conversation.
                    stream.cancelStep()
                } else { pause(t("已将控制交还给你。", "You’re in control.")) }
            }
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
