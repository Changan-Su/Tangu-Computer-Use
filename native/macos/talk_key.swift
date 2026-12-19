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
/// Diagnostic trace, off unless asked for: FREEFALL_TRACE=<file>, or the marker file ~/Library/Logs/Freefall/trace
/// (the host passes the helper no environment of its own) → ~/Library/Logs/Freefall/talk-key.log. Kept as an instrument.
private let tracePath: String? = {
    if let path = ProcessInfo.processInfo.environment["FREEFALL_TRACE"], !path.isEmpty { return path }
    let dir = NSHomeDirectory() + "/Library/Logs/Freefall"
    return FileManager.default.fileExists(atPath: dir + "/trace") ? dir + "/talk-key.log" : nil
}()
func trace(_ line: @autoclosure () -> String) {
    guard let tracePath else { return }
    let data = Data((String(format: "%.3f ", ProcessInfo.processInfo.systemUptime) + line() + "\n").utf8)
    if let file = FileHandle(forWritingAtPath: tracePath) { _ = try? file.seekToEnd(); try? file.write(contentsOf: data); try? file.close() }
    else { FileManager.default.createFile(atPath: tracePath, contents: data) }
}
func describe(_ event: NSEvent?) -> String {
    guard let event else { return "nil" }
    guard let cg = event.cgEvent else { return "type=\(event.type.rawValue) no-cg" }
    return "type=\(event.type.rawValue) state=\(cg.getIntegerValueField(.eventSourceStateID)) user=\(String(cg.getIntegerValueField(.eventSourceUserData), radix: 16))"
        + " pid=\(cg.getIntegerValueField(.eventSourceUnixProcessID)) ts=\(event.timestamp) human=\(isHumanInput(event))"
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
        // A button acts on release; the 600 ms guard is measured from the press.
        if event.type == .leftMouseDown || event.type == .keyDown { companion.pressAt = isHumanInput(event) ? event.timestamp : -.infinity }
        if tracePath != nil && (event.type == .leftMouseDown || event.type == .leftMouseUp) { companion.tracePress(self, event) }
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
    override func cancelOperation(_ sender: Any?) {
        if self === companion.bar { companion.closeInput() } else { companion.dismiss() }
    }
}

private func windowTitle(_ id: CGWindowID) -> String {
    let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [Message]
    return String((rows?.first?[kCGWindowName as String] as? String ?? "").prefix(200))
}

private func hexColor(_ hex: String) -> NSColor? {
    guard hex.count == 7, hex.hasPrefix("#"), let v = UInt32(hex.dropFirst(), radix: 16) else { return nil }
    return NSColor(srgbRed: CGFloat(v >> 16 & 255) / 255, green: CGFloat(v >> 8 & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
}

// Only a person's click counts on the confirmation bar. Computer Use posts with
// a nil source (state 0), this helper tags its own events and its own pid is
// stamped on anything it creates.
func isHumanInput(stateID: Int64, userData: Int64, pid: Int64) -> Bool {
    userData != 0x5443554B && stateID == Int64(CGEventSourceStateID.hidSystemState.rawValue) && pid != Int64(getpid())
}
func isHumanInput(_ event: NSEvent?) -> Bool {
    guard let cg = event?.cgEvent else { return false }
    return isHumanInput(stateID: cg.getIntegerValueField(.eventSourceStateID), userData: cg.getIntegerValueField(.eventSourceUserData),
                        pid: cg.getIntegerValueField(.eventSourceUnixProcessID))
}
/// A click counts only if a person made it and pressed (not released) at least 600 ms after it appeared.
func countsAsPress(human: Bool, pressAt: Double, shownAt: Double) -> Bool {
    human && pressAt - shownAt >= 0.6
}
/// The app this helper runs for (Forsion), as its host named it: the host's process when that is a regular app (and,
/// when the host also named its bundle, runs from it), else a running regular app at the host's bundle path. Never just
/// any ancestor (a terminal or launcher started it in development). nil = not found: the bar says to switch to Forsion.
func ownerApp(hostPid: pid_t?, hostBundle: String?, isApp: (pid_t) -> Bool, running: [(pid: pid_t, bundle: String, regular: Bool)]) -> pid_t? {
    let want = hostBundle.flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0).standardizedFileURL.path }
    func atWant(_ bundle: String) -> Bool { URL(fileURLWithPath: bundle).standardizedFileURL.path == want }
    if let pid = hostPid, pid > 1, isApp(pid), want == nil || running.contains(where: { $0.pid == pid && atWant($0.bundle) }) { return pid }
    guard want != nil else { return nil }
    return running.first { $0.regular && atWant($0.bundle) }?.pid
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
    /// Act mode: "Transcribing…" gives up at this time (longer than the add-on's own 30 s limit).
    var voiceDeadline = Double.infinity
    /// Act mode: words were spoken for a task that has not started yet (no "starting" back).
    var voicePending = false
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
    // "Act after speaking" bar (default). Guide only keeps the card above.
    var mode = "act"
    var accent = NSColor(srgbRed: 44 / 255, green: 95 / 255, blue: 158 / 255, alpha: 1)
    let bar = Overlay(520, 80)
    let pill = NSVisualEffectView()
    let dot = NSView()
    let field = NSTextField()
    let caption = NSTextField(labelWithString: "")
    let consentText = NSTextField(wrappingLabelWithString: "")
    let modeButton = NSButton()
    let primary = NSButton()
    let secondary = NSButton()
    let statusPill = NSVisualEffectView()
    let statusLabel = NSTextField(labelWithString: "")
    // Paper tint over the blur material: near white in light, near black in dark. Without it
    // the material alone reads as mid grey wherever nothing light sits behind the bar.
    let paper = NSView()
    let statusPaper = NSView()
    let statusDot = NSView()
    let mic = NSImageView()
    /// Round icon key: submit (arrow) on the input bar, stop (square) while working.
    let goButton = NSButton()
    let consentTitle = NSTextField(labelWithString: "")
    let consentHint = NSTextField(wrappingLabelWithString: "")
    var confirmLabel = ""
    var denyLabel = ""
    var barState = "hidden"
    var barHideAt = Double.infinity
    var confirmShownAt = 0.0
    var confirmId = ""
    /// When the last press inside the companion's windows began (human only, else -inf).
    var pressAt = -Double.infinity
    var working = false { didSet { if working != oldValue { watchUser(working) } } }
    var workText = ""
    var workStatus = ""
    var front: Message = [:]
    var escPresses: [Double] = []
    var escHidDown = false
    /// Turn of the newest task Forsion reported; messages of older tasks are dropped.
    var taskTurn = Int.min
    /// The confirmation or consent message on screen, and one waiting while the person types or speaks.
    var shownAsk: Message?
    var pendingAsk: Message?
    /// The person's own mouse or keyboard input held the Act task until they continue.
    var userHeld = false
    var heldShownAt = 0.0
    var userSentAt = -Double.infinity
    var userMonitor: Any?
    /// The secure-input state last sent to Forsion (see secureTick).
    var reportedSecure: (on: Bool, front: Int32)?
    /// The consent card shown is the all-level one ("never ask"): it says what will no longer ask.
    var consentAll = false
    /// The engine card the consent bar shows: a decline answers only that card.
    var consentId = ""
    /// 「去 Forsion 允许」 could not bring Forsion forward: the bar says to switch to it.
    var ownerMissing = false
    #if FREEFALL_TEST
    var published: [Message] = []
    var fixtureFront: Message?
    var ownerOpened = 0
    #endif

    override init() {
        super.init()
        if tracePath != nil {
            // A press that never reaches these windows: who owns the window under it while the bar shows.
            NSEvent.addGlobalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
                // Only while a card asks for a press (consent or confirmation), not while the person works elsewhere.
                guard let self, self.bar.isVisible, self.barState == "consent" || self.barState == "confirm" else { return }
                let at = NSEvent.mouseLocation
                let top = (NSScreen.screens.first?.frame.height ?? 0) - at.y
                let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [Message] ?? []
                let under = rows.first { row in
                    guard let rect = row[kCGWindowBounds as String] as? [String: Any],
                          let bounds = CGRect(dictionaryRepresentation: rect as CFDictionary) else { return false }
                    return bounds.contains(CGPoint(x: at.x, y: top))
                }
                trace("global \(describe(event)) at=\(at) bar=\(self.bar.frame) state=\(self.barState) under=\(under?[kCGWindowOwnerName as String] ?? "-")"
                      + " pid=\(under?[kCGWindowOwnerPID as String] ?? "-") layer=\(under?[kCGWindowLayer as String] ?? "-")")
            }
            trace("start pid=\(getpid())")
        }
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
        button(confirm, t("提问", "Ask"), #selector(applyTap))
        put(confirm, 360, 11, 106, 30)
        streamButton.isHidden = true // Live (Gemini) stays in the code for B, not on screen.
        // Theme-colored point, no stroke (replaces the system blue ring).
        let ring = NSView(frame: NSRect(origin: .zero, size: marker.frame.size))
        ring.wantsLayer = true
        ring.layer?.cornerRadius = 19
        marker.contentView = ring
        setupBar()
        paintMarker()
    }
    func paintMarker() {
        marker.contentView?.layer?.backgroundColor = accent.withAlphaComponent(0.42).cgColor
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
        let message = fields.merging(["type": kind, "turn": turn]) { _, b in b }
        #if FREEFALL_TEST
        published.append(message)
        #endif
        publish(message)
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
        streamButton.isHidden = true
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
        voiceDeadline = .infinity
        voicePending = false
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
        if mode == "act" {
            // A confirmation on screen waits while the person speaks or types, then comes back.
            if barState == "confirm" || barState == "consent" { stashAsk() }
            // The app in front at this moment is where the task starts.
            front = frontFields(next)
            live = false
            held = true
            sentDown = false
            hotKeyAt = clock
            idle = clock + 48
            let token = turn
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
                guard held && turn == token else { return }
                sentDown = true
                presentListening()
                event("down", front.merging(["mode": mode]) { a, _ in a })
            }
            return
        }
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
        // A tap opens the bar in both modes (typing, and the mode switch).
        guard sentDown else { invalidate(); hud.orderOut(nil); return presentInput() }
        if mode == "act" {
            awaitingVoice = true
            voicePending = true
            voiceDeadline = clock + 35
            event("up")
            barState = "listening"
            statusLabel.stringValue = t("转写中…", "Transcribing…")
            layoutBar()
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
        switch msg["type"] as? String {
        case "style":
            if let fill = msg["fill"] as? String, let color = hexColor(fill) { accent = color; paintMarker(); if bar.isVisible { layoutBar() } }
            return
        case "task": return currentTask(msg) ? taskUpdate(msg) : ()
        case "instant": return instantScroll(msg)
        case "confirm", "consent":
            guard currentTask(msg) else { return }
            // Never over the person's typing or speaking: it waits and comes back after.
            if barState == "input" || barState == "listening" { pendingAsk = msg; return }
            return showAsk(msg)
        case "settled":
            // Answered elsewhere (Forsion) or no longer pending.
            guard currentTask(msg) else { return }
            pendingAsk = nil
            if barState == "confirm" || barState == "consent" { confirmId = ""; shownAsk = nil; if working { presentWork() } else { hideBar() } }
            return
        default: break
        }
        if mode == "act" && !hud.isVisible {
            guard msg["turn"] as? Int == turn else { return }
            let text = msg["text"] as? String ?? ""
            if msg["type"] as? String == "partial" && held { field.stringValue = String(text.suffix(120)) }
            if msg["type"] as? String == "failure" {
                awaitingVoice = false
                voicePending = false
                // The earlier task goes on: its waiting confirmation comes back.
                if pendingAsk != nil { return afterEntry() }
                presentResult(t("没听清", "Didn’t catch that"), text)
            }
            return
        }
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
    @objc func applyTap() { apply(event: NSApp.currentEvent) }
    func apply(event input: NSEvent?) {
        if configuring { startStream(); return }
        if stream != nil && proposal == nil { return }
        guard !verifying else { return }
        guard let p = proposal else { return ask() }
        // Sending input needs a person's press on 「点这里」, begun 600 ms after it was offered.
        guard countsAsPress(human: isHumanInput(input), pressAt: pressAt, shownAt: p.at) else { return }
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
        if bar.isVisible && now > barHideAt { hideBar() }
        if mode == "act" && held && now - hotKeyAt > 44 { return up() }
        if mode == "act" && awaitingVoice && !held && barState == "listening" && now > voiceDeadline { voiceTimedOut() }
        guard hud.isVisible else { if stream != nil { dismiss() }; return }
        // Physical Esc only: Computer Use's own key presses never close anything.
        let esc = CGEventSource.keyState(.hidSystemState, key: CGKeyCode(kVK_Escape))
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


// The "act after speaking" bar: a top-centered capsule for input, a small
// working strip with one status line, the confirmation bar and the consent
// card. Capsules only, no stroke; system light / dark, Forsion accent.
extension Companion {
    func setupBar() {
        let root = NSView(frame: NSRect(origin: .zero, size: bar.frame.size))
        bar.contentView = root
        for (view, tint) in [(pill, paper), (statusPill, statusPaper)] {
            view.material = .popover
            view.state = .active
            view.blendingMode = .behindWindow
            view.wantsLayer = true
            view.layer?.masksToBounds = true
            tint.wantsLayer = true
            tint.autoresizingMask = [.width, .height]
            view.addSubview(tint)
            root.addSubview(view)
        }
        for view in [dot, statusDot] { view.wantsLayer = true }
        mic.image = NSImage(systemSymbolName: "mic.fill", accessibilityDescription: t("麦克风", "Microphone"))
        mic.imageScaling = .scaleProportionallyUpOrDown
        consentTitle.font = .systemFont(ofSize: 15, weight: .semibold)
        consentHint.font = .systemFont(ofSize: 12)
        consentHint.textColor = .secondaryLabelColor
        for view in [consentTitle, consentHint, mic] as [NSView] { pill.addSubview(view) }
        field.isBordered = false
        field.isBezeled = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = .systemFont(ofSize: 15)
        field.target = self
        field.action = #selector(submitBar)
        field.placeholderString = t("想让它做什么？回车开始，按住 ⌃⌥空格说", "What should it do? Return to start, or hold ⌃⌥Space")
        (field.cell as? NSTextFieldCell)?.sendsActionOnEndEditing = false
        (field.cell as? NSTextFieldCell)?.usesSingleLineMode = true
        caption.font = .systemFont(ofSize: 14, weight: .medium)
        caption.lineBreakMode = .byTruncatingTail
        consentText.font = .systemFont(ofSize: 13.5)
        consentText.maximumNumberOfLines = 5
        statusLabel.font = .systemFont(ofSize: 11)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.alignment = .left
        for view in [dot, field, caption, consentText] as [NSView] { pill.addSubview(view) }
        goButton.imagePosition = .imageOnly
        for (button, action) in [(modeButton, #selector(toggleMode)), (primary, #selector(primaryTap)), (secondary, #selector(secondaryTap)),
                                 (goButton, #selector(goTap))] {
            button.isBordered = false
            button.wantsLayer = true
            button.focusRingType = .none
            button.keyEquivalent = ""
            button.target = self
            button.action = action
            pill.addSubview(button)
        }
        statusPill.addSubview(statusDot)
        statusPill.addSubview(statusLabel)
    }
    private var paperColor: NSColor {
        NSColor(name: nil) { look in
            look.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
                ? NSColor(srgbRed: 0x2a / 255, green: 0x29 / 255, blue: 0x2b / 255, alpha: 0.9)
                : NSColor(srgbRed: 0xfd / 255, green: 0xfd / 255, blue: 0xfc / 255, alpha: 0.9)
        }
    }
    private func textWidth(_ text: String, _ font: NSFont) -> CGFloat {
        ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }
    @objc func goTap() {
        switch barState {
        case "input": if working && field.stringValue.trimmingCharacters(in: .whitespaces).isEmpty { stopAll() } else { submitBar() }
        case "working", "steer": stopAll()
        default: break
        }
    }
    private var onAccent: NSColor {
        let c = accent.usingColorSpace(.sRGB) ?? accent
        return 0.2126 * c.redComponent + 0.7152 * c.greenComponent + 0.0722 * c.blueComponent > 0.6 ? .black : .white
    }
    private func paint(_ button: NSButton, _ title: String, filled: Bool) {
        button.attributedTitle = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: filled ? onAccent : NSColor.labelColor])
        button.layer?.backgroundColor = (filled ? accent : NSColor.labelColor.withAlphaComponent(0.09)).cgColor
        button.layer?.cornerRadius = button.frame.height / 2
    }
    func layoutBar() {
        let consent = barState == "consent"
        let strip = ["working", "steer", "result"].contains(barState)
        let confirm = barState == "confirm"
        let paused = barState == "held"
        let listening = barState == "listening"
        let entry = barState == "input" || listening
        let width: CGFloat = consent ? 480 : strip ? 360 : confirm || paused ? 480 : 540
        let inset: CGFloat = 20
        var pillHeight: CGFloat = strip ? 34 : confirm || paused ? 44 : 48
        var bodyHeight: CGFloat = 0
        if consent {
            consentTitle.stringValue = consentAll ? t("让 Forsion 全程不再问你？", "Let Forsion act without asking at all?")
                : t("让 Forsion 替你动手？", "Let Forsion click and type for you?")
            bodyHeight = ceil(consentText.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: width - 2 * inset, height: 400)).height ?? 40)
            pillHeight = 18 + 20 + 6 + bodyHeight + 8 + 18 + 12 + 30 + 14
        }
        let showStatus = !consent && !statusLabel.stringValue.isEmpty
        let height = pillHeight + (showStatus ? 26 : 0)
        bar.setContentSize(NSSize(width: width, height: height))
        bar.contentView?.frame = NSRect(x: 0, y: 0, width: width, height: height)
        pill.frame = NSRect(x: 0, y: height - pillHeight, width: width, height: pillHeight)
        // Capsules; the consent card is a dialog (DESIGN.md --radius-lg).
        pill.layer?.cornerRadius = consent ? 16 : pillHeight / 2
        paper.frame = pill.bounds
        let mid = pillHeight / 2
        dot.isHidden = consent
        let dotSize: CGFloat = strip ? 6 : 8
        dot.frame = NSRect(x: strip ? 14 : 18, y: mid - dotSize / 2, width: dotSize, height: dotSize)
        dot.layer?.cornerRadius = dotSize / 2
        field.isHidden = !entry
        field.isEditable = barState == "input"
        caption.isHidden = entry || consent
        caption.font = .systemFont(ofSize: strip ? 13 : 14, weight: confirm ? .semibold : .medium)
        // A long task reads from its end (方案: 「…成周五，然后发出去」).
        caption.lineBreakMode = barState == "working" || barState == "steer" ? .byTruncatingHead : .byTruncatingTail
        for view in [consentTitle, consentText, consentHint] as [NSView] { view.isHidden = !consent }
        modeButton.isHidden = !entry
        mic.isHidden = !(entry || barState == "working" || barState == "steer")
        goButton.isHidden = !(barState == "input" || barState == "working" || barState == "steer")
        secondary.isHidden = !(confirm || consent || paused)
        primary.isHidden = !(confirm || paused || consent)
        bar.effectiveAppearance.performAsCurrentDrawingAppearance {
            paper.layer?.backgroundColor = paperColor.cgColor
            statusPaper.layer?.backgroundColor = paperColor.cgColor
            dot.layer?.backgroundColor = (listening || (working && !paused) || confirm ? accent : NSColor.tertiaryLabelColor).cgColor
            var right = width - (strip ? 5 : 8)
            func place(_ view: NSView, _ w: CGFloat, _ h: CGFloat, y: CGFloat? = nil, gap: CGFloat = 8) {
                view.frame = NSRect(x: right - w, y: y ?? (mid - h / 2), width: w, height: h)
                right -= w + gap
            }
            func text(_ button: NSButton, _ title: String, filled: Bool, y: CGFloat? = nil) {
                let font = NSFont.systemFont(ofSize: 13, weight: .semibold)
                place(button, textWidth(title, font) + 26, 30, y: y)
                paint(button, title, filled: filled)
            }
            func round(_ symbol: String, _ size: CGFloat) {
                place(goButton, size, size, gap: 6)
                let config = NSImage.SymbolConfiguration(pointSize: size * 0.42, weight: .bold)
                goButton.image = NSImage(systemSymbolName: symbol, accessibilityDescription: symbol == "stop.fill" ? t("停止", "Stop") : t("开始", "Go"))?
                    .withSymbolConfiguration(config)
                goButton.contentTintColor = onAccent
                goButton.layer?.backgroundColor = accent.cgColor
                goButton.layer?.cornerRadius = size / 2
                goButton.toolTip = symbol == "stop.fill" ? t("停止", "Stop") : t("开始", "Go")
            }
            func micIcon(_ size: CGFloat) {
                place(mic, size, size, gap: 10)
                mic.contentTintColor = listening ? accent : .secondaryLabelColor
            }
            switch barState {
            case "input", "listening":
                if barState == "input" { round(working ? "stop.fill" : "arrow.up", 32) }
                micIcon(16)
                // Small secondary switch; the default mode needs no attention.
                let label = mode == "act" ? t("说完就做", "Act") : t("只指导", "Guide only")
                let font = NSFont.systemFont(ofSize: 11)
                place(modeButton, textWidth(label, font) + 8, 20)
                modeButton.attributedTitle = NSAttributedString(string: label, attributes: [.font: font, .foregroundColor: NSColor.tertiaryLabelColor])
                modeButton.layer?.backgroundColor = NSColor.clear.cgColor
                modeButton.toolTip = t("切换：说完就做 / 只指导", "Switch: act / guide only")
            case "working", "steer":
                round("stop.fill", 24)
                micIcon(14)
            case "confirm":
                text(secondary, denyLabel.isEmpty ? t("不允许", "Don’t allow") : denyLabel, filled: false)
                text(primary, confirmLabel.isEmpty ? t("允许", "Allow") : confirmLabel, filled: true)
            case "held":
                text(secondary, t("停止", "Stop"), filled: false)
                text(primary, t("继续", "Continue"), filled: true)
            case "consent":
                // The way to agree is on the right; declining sits at the left edge, away from where the
                // confirmation keys were, so a quick second click cannot land on it.
                text(primary, t("去 Forsion 允许", "Allow in Forsion"), filled: true, y: 14)
                let no = t("不用了", "Not now")
                secondary.frame = NSRect(x: inset, y: 14, width: textWidth(no, NSFont.systemFont(ofSize: 13, weight: .semibold)) + 26, height: 30)
                paint(secondary, no, filled: false)
            default: break
            }
            let left: CGFloat = strip ? 28 : 36
            let textRight = barState == "result" ? width - 16 : right
            field.frame = NSRect(x: left, y: mid - 11, width: max(80, textRight - left - 4), height: 22)
            caption.frame = NSRect(x: left, y: mid - 9, width: max(60, textRight - left - 4), height: 18)
            consentTitle.frame = NSRect(x: inset, y: pillHeight - 18 - 20, width: width - 2 * inset, height: 20)
            consentText.frame = NSRect(x: inset, y: pillHeight - 18 - 20 - 6 - bodyHeight, width: width - 2 * inset, height: bodyHeight)
            consentHint.frame = NSRect(x: inset, y: 14 + 30 + 12, width: width - 2 * inset, height: 18)
            statusPill.isHidden = !showStatus
            if showStatus {
                // Measured with the label's font: intrinsic size undercounts CJK fallback glyphs.
                let w = min(width, textWidth(statusLabel.stringValue, statusLabel.font ?? .systemFont(ofSize: 11)) + 37)
                statusPill.frame = NSRect(x: (width - w) / 2, y: 0, width: w, height: 20)
                statusPill.layer?.cornerRadius = 10
                statusPaper.frame = statusPill.bounds
                statusDot.frame = NSRect(x: 10, y: 7.5, width: 5, height: 5)
                statusDot.layer?.cornerRadius = 2.5
                statusDot.layer?.backgroundColor = ((working && !paused) || confirm ? accent : NSColor.tertiaryLabelColor).cgColor
                statusLabel.frame = NSRect(x: 21, y: 3, width: w - 29, height: 14)
            }
        }
        positionBar()
        bar.orderFrontRegardless()
    }
    func positionBar() {
        let rect = target?.screenRect ?? .zero
        let screen = NSScreen.screens.max { a, b in
            func area(_ s: NSScreen) -> CGFloat { let r = s.frame.intersection(rect); return r.width * r.height }
            return area(a) < area(b)
        } ?? NSScreen.main
        guard let frame = screen?.visibleFrame else { return }
        bar.setFrameOrigin(CGPoint(x: frame.midX - bar.frame.width / 2, y: frame.maxY - bar.frame.height - 10))
    }
    func frontFields(_ window: Target?) -> Message {
        guard let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != getpid() else { return [:] }
        var fields: Message = ["app": String((app.localizedName ?? "").prefix(100)), "pid": Int(app.processIdentifier),
                               "title": window.map { windowTitle($0.id) } ?? ""]
        if let bundle = app.bundleIdentifier { fields["bundle"] = bundle }
        return fields
    }
    func presentInput() {
        barState = "input"
        barHideAt = .infinity
        statusLabel.stringValue = working ? t("再说一句 = 改口，按 Esc 收起", "Say it again to change course. Esc to close") : ""
        layoutBar()
        bar.makeKey()
        bar.makeFirstResponder(field)
    }
    func presentListening() {
        barState = "listening"
        barHideAt = .infinity
        field.stringValue = ""
        field.placeholderString = t("正在听…", "Listening…")
        statusLabel.stringValue = working ? t("改口：说完就换成新的话", "Changing course: the new words replace the task") : ""
        layoutBar()
    }
    func presentWork() {
        if userHeld { return presentHeld() }
        barState = "working"
        barHideAt = .infinity
        bar.makeFirstResponder(nil)
        caption.stringValue = workText
        caption.toolTip = workText
        statusLabel.stringValue = workStatus
        layoutBar()
    }
    func presentHeld() {
        if barState != "held" { heldShownAt = clock }
        barState = "held"
        barHideAt = .infinity
        bar.makeFirstResponder(nil)
        caption.stringValue = workText
        caption.toolTip = workText
        statusLabel.stringValue = t("你在操作，已停下。再说一句或点继续", "You took over, so it stopped. Say it again or click Continue")
        layoutBar()
    }
    func presentResult(_ title: String, _ detail: String) {
        barState = "result"
        caption.stringValue = title
        statusLabel.stringValue = String(detail.prefix(160))
        barHideAt = clock + (detail.isEmpty ? 2.5 : 5)
        bar.makeFirstResponder(nil)
        layoutBar()
    }
    func presentConfirm(_ id: String, _ summary: String, _ label: String?, deny: String? = nil) {
        confirmId = id
        confirmShownAt = clock
        barState = "confirm"
        barHideAt = .infinity
        bar.makeFirstResponder(nil)
        caption.stringValue = String(summary.prefix(120))
        caption.toolTip = summary
        confirmLabel = label.map { String($0.prefix(12)) } ?? ""
        denyLabel = deny.map { String($0.prefix(16)) } ?? ""
        statusLabel.stringValue = t("Forsion 在等你决定，这期间不会动", "Forsion is waiting and will not act meanwhile")
        layoutBar()
    }
    /// fresh: the card has just appeared (its 600 ms guard starts now). Redrawing the card already on screen keeps it.
    func presentConsent(fresh: Bool = true) {
        if fresh || barState != "consent" { confirmShownAt = clock }
        barState = "consent"
        barHideAt = .infinity
        // Only Forsion's own card can record the consent; this bar explains it, brings Forsion forward and can decline.
        consentText.stringValue = consentAll
            ? t("Forsion 会在你的电脑上自己点击和输入，发送消息、删除、付款、往密码框输入也不会先问你。按两下 Esc 或动鼠标键盘就能让它停。",
                "Forsion will click and type by itself on your computer, and will send messages, delete, pay and type into password fields without asking you first. Press Esc twice or use the mouse or keyboard to stop it.")
            : t("Forsion 会在你的电脑上自己点击和输入。发送、删除、付款、输入密码之前会先问你。",
                "Forsion will click and type by itself on your computer. It asks you before sending, deleting, paying or entering a password.")
        consentHint.stringValue = ownerMissing ? t("请切到 Forsion 窗口点「允许」。", "Switch to the Forsion window and click Allow.")
            : t("在 Forsion 里点「允许」就开始。", "Allow it in Forsion to begin.")
        statusLabel.stringValue = ""
        layoutBar()
        if tracePath != nil {
            trace("consent shown at=\(confirmShownAt) bar=\(bar.frame) primary=\(bar.convertToScreen(primary.convert(primary.bounds, to: nil)))"
                  + " secondary=\(bar.convertToScreen(secondary.convert(secondary.bounds, to: nil))) level=\(bar.level.rawValue)")
        }
    }
    func showAsk(_ msg: Message) {
        if msg["type"] as? String == "consent" {
            shownAsk = msg; consentAll = msg["level"] as? String == "all"; consentId = msg["id"] as? String ?? ""; ownerMissing = false
            return presentConsent()
        }
        guard let id = msg["id"] as? String, let summary = msg["summary"] as? String else { return }
        shownAsk = msg
        presentConfirm(id, summary, msg["label"] as? String, deny: msg["deny"] as? String)
    }
    /// The shortcut covers a confirmation: it waits, unanswered, until the input bar closes.
    func stashAsk() {
        if let shownAsk { pendingAsk = shownAsk }
        shownAsk = nil
        confirmId = ""
    }
    /// Leaving the input bar: a waiting confirmation comes back, else the task, else nothing.
    func afterEntry() {
        if let ask = pendingAsk { pendingAsk = nil; return showAsk(ask) }
        working ? presentWork() : hideBar()
    }
    /// Task, confirmation and settled messages carry the turn that started their task;
    /// once a newer task starts, whatever an older one still sends is dropped.
    func currentTask(_ msg: Message) -> Bool {
        guard let turn = msg["turn"] as? Int, turn >= taskTurn else { return false }
        let state = msg["state"] as? String
        if msg["type"] as? String == "task" && (state == "starting" || state == "steer") && turn > taskTurn {
            taskTurn = turn
            if let old = pendingAsk?["turn"] as? Int, old < turn { pendingAsk = nil }
        }
        return true
    }
    #if FREEFALL_TEST
    func currentFront() -> Message { fixtureFront ?? frontFields(Target.current()) }
    #else
    func currentFront() -> Message { frontFields(Target.current()) }
    #endif
    func hideBar() {
        barState = "hidden"
        barHideAt = .infinity
        field.stringValue = ""
        field.placeholderString = t("想让它做什么？回车开始，按住 ⌃⌥空格说", "What should it do? Return to start, or hold ⌃⌥Space")
        bar.makeFirstResponder(nil)
        bar.orderOut(nil)
    }
    func closeInput() {
        guard barState == "input" || barState == "listening" else { return }
        // Closing while it listens or transcribes drops that turn: its words never start a task.
        if barState == "listening" { held = false; invalidate() }
        field.stringValue = ""
        afterEntry()
    }
    /// Nothing came back for the words just spoken: that turn is dropped and the bar says so, then closes.
    func voiceTimedOut() {
        invalidate()
        if pendingAsk != nil { return afterEntry() }
        presentResult(t("没听清", "Didn’t catch that"), t("没有转写出来，请再说一次。", "Nothing was transcribed. Please say it again."))
    }
    @objc func toggleMode() {
        // Switching before the spoken words have started their task drops them: they never start an act task.
        // (While a previous task is stopping for them, Forsion reports that task stopped.)
        let dropped = mode == "act" && (held || voicePending)
        let listening = barState == "listening"
        if dropped { held = false; invalidate() }
        mode = mode == "act" ? "guide" : "act"
        if dropped && listening {
            presentInput()
            statusLabel.stringValue = t("已切换，刚才那句没有执行。", "Switched. What you just said was not run.")
        }
        layoutBar()
    }
    @objc func submitBar() {
        guard barState == "input" else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard text.utf16.count <= 800 else {
            statusLabel.stringValue = t("最多 800 字，请缩短。", "Up to 800 characters. Please shorten it.")
            return layoutBar()
        }
        field.stringValue = ""
        if mode == "guide" {
            // Guide only replaces an acting task, which stops first.
            if working { event("submit", ["text": text, "mode": "guide"]) }
            hideBar()
            position()
            query.stringValue = text
            return begin(text)
        }
        // The app in front when Return is pressed, never one kept from an earlier request.
        event("submit", currentFront().merging(["text": text, "mode": mode]) { a, _ in a })
        userHeld = false
        workText = text
        workStatus = t("想一下…", "Thinking…")
        presentWork()
    }
    func tracePress(_ window: NSWindow, _ event: NSEvent) {
        let name = window === bar ? "bar" : window === hud ? "hud" : window === marker ? "marker" : "other"
        let hit = window.contentView?.hitTest(event.locationInWindow)
        let hitName = hit === primary ? "primary" : hit === secondary ? "secondary" : hit.map { String(describing: type(of: $0)) } ?? "nil"
        trace("send \(name) \(describe(event)) hit=\(hitName) state=\(barState) pressAt=\(pressAt) shownAt=\(confirmShownAt) clock=\(clock)"
              + " key=\(window.isKeyWindow) active=\(NSApp.isActive)")
    }
    func traceTap(_ name: String) {
        let input = NSApp.currentEvent
        trace("\(name) state=\(barState) cur=\(describe(input)) pressAt=\(pressAt) shownAt=\(confirmShownAt) clock=\(clock)"
              + " counts=\(countsAsPress(human: isHumanInput(input), pressAt: pressAt, shownAt: confirmShownAt))")
    }
    @objc func primaryTap() {
        if tracePath != nil { traceTap("primaryTap") }
        switch barState {
        case "input": submitBar()
        case "working", "steer": stopAll()
        case "confirm": answer(true)
        case "held": resume()
        case "consent": showForsion()   // agreeing happens only on Forsion's card
        default: hideBar()
        }
    }
    @objc func secondaryTap() {
        if tracePath != nil { traceTap("secondaryTap") }
        if barState == "confirm" { answer(false) } else if barState == "consent" { consentAnswer(false) } else if barState == "held" { stopAll() }
    }
    // Approve / deny only by a person's click, pressed no sooner than 600 ms after it appeared.
    func answer(_ approve: Bool, event input: NSEvent? = NSApp.currentEvent) {
        guard barState == "confirm", !confirmId.isEmpty,
              countsAsPress(human: isHumanInput(input), pressAt: pressAt, shownAt: confirmShownAt) else { return }
        event(approve ? "approve" : "deny", ["id": confirmId])
        confirmId = ""
        shownAsk = nil
        workStatus = approve ? t("好，继续…", "OK, continuing…") : t("不做这一步", "Skipping that step")
        presentWork()
    }
    func consentAnswer(_ yes: Bool, event input: NSEvent? = NSApp.currentEvent) {
        guard barState == "consent", countsAsPress(human: isHumanInput(input), pressAt: pressAt, shownAt: confirmShownAt) else { return }
        event("consent", ["answer": yes ? "yes" : "no", "id": consentId])
        shownAsk = nil
        consentId = ""
        hideBar()
    }
    /// 「去 Forsion 允许」: brings Forsion's window forward and asks it to open the run's session, where its own card
    /// records the answer (the card is drawn only there). Records nothing here.
    func showForsion(event input: NSEvent? = NSApp.currentEvent) {
        guard barState == "consent", countsAsPress(human: isHumanInput(input), pressAt: pressAt, shownAt: confirmShownAt) else { return }
        goToForsion()
    }
    /// After a person's press: Forsion opens the session that holds this card, and comes forward.
    func goToForsion() {
        guard barState == "consent" else { return }
        if !consentId.isEmpty { event("consent", ["answer": "open", "id": consentId]) }
        openOwner()
    }
    /// Forsion could not be brought forward: the bar says so instead of doing nothing.
    func ownerNotOpened() {
        guard barState == "consent" else { return }
        trace("owner not opened")
        ownerMissing = true
        presentConsent(fresh: false)
    }
    #if FREEFALL_TEST
    func openOwner() { ownerOpened += 1 }
    #else
    func openOwner() {
        // The host (Forsion's main process, or the app bundle it runs from) as the plugin named it when it started this helper.
        let env = ProcessInfo.processInfo.environment
        let running = NSWorkspace.shared.runningApplications.map { (pid: $0.processIdentifier, bundle: $0.bundleURL?.path ?? "", regular: $0.activationPolicy == .regular) }
        guard let pid = ownerApp(hostPid: env["FORSION_HOST_PID"].flatMap { Int32($0) }, hostBundle: env["FORSION_HOST_APP"],
                                 isApp: { NSRunningApplication(processIdentifier: $0)?.activationPolicy == .regular }, running: running),
              let app = NSRunningApplication(processIdentifier: pid), let url = app.bundleURL else {
            trace("owner not found host=\(env["FORSION_HOST_PID"] ?? "-") bundle=\(env["FORSION_HOST_APP"] ?? "-")")
            return ownerNotOpened()
        }
        trace("owner open pid=\(pid) url=\(url.path)")
        // Opening a running app brings it forward (as the Dock does); a background helper cannot just activate it.
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let card = consentId
        NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in
            // Judged by Forsion actually being in front shortly after, not only by the call's answer; only for the card
            // the press was on (one that replaced it meanwhile keeps its own hint).
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
                trace("owner opened error=\(error.map { String(describing: $0) } ?? "-") front=\(front ?? 0) want=\(pid)")
                if (error != nil || front != pid) && self?.consentId == card { self?.ownerNotOpened() }
            }
        }
    }
    #endif
    /// The system's secure keyboard input (a password field has the keyboard) and the app in front, sent on every tick:
    /// Forsion lets typing where it cannot tell the focus through only on a fresh "off" for the app in front.
    func secureTick(on: Bool = IsSecureEventInputEnabled(), front: Int32 = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0) {
        reportedSecure = (on, front)
        event("secure", ["on": on, "front": Int(front)])
    }
    /// Continue after the person's own input held the task (same press rules as a confirmation).
    func resume(event input: NSEvent? = NSApp.currentEvent) {
        guard barState == "held", userHeld, countsAsPress(human: isHumanInput(input), pressAt: pressAt, shownAt: heldShownAt) else { return }
        userHeld = false
        event("resume")
        workStatus = t("继续…", "Continuing…")
        presentWork()
    }
    /// While an Act task runs, the person's own click, scroll or key press holds it. Hardware
    /// input only: what Computer Use or this helper posts never counts. Forsion decides (it may
    /// not hold, e.g. while a card waits there) and answers "held"; only then the bar says so.
    func userActed(human: Bool) {
        guard human, working, !userHeld, barState != "confirm", barState != "consent", clock - userSentAt >= 0.25 else { return }
        userSentAt = clock
        event("user")
    }
    func watchUser(_ on: Bool) {
        guard !quiet else { return }
        if on && userMonitor == nil {
            // Reads the event type, its source and the shortcut keys only; never what was typed or where.
            userMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown]) { [weak self] e in
                let flags = e.modifierFlags.intersection(.deviceIndependentFlagsMask)
                let shortcut = e.type == .keyDown && (e.keyCode == UInt16(kVK_Escape) || (e.keyCode == UInt16(kVK_Space) && flags.contains([.control, .option])))
                self?.userActed(human: !shortcut && isHumanInput(e))
            }
        } else if !on, let monitor = userMonitor {
            NSEvent.removeMonitor(monitor)
            userMonitor = nil
        }
    }
    func taskUpdate(_ msg: Message) {
        let status = msg["status"] as? String ?? ""
        let state = msg["state"] as? String
        // An ended task never replaces typing or a held shortcut; it only clears "working".
        func ended(_ title: String, _ detail: String) {
            working = false
            voicePending = false
            userHeld = false
            pendingAsk = nil
            shownAsk = nil
            if barState == "input" || (barState == "listening" && held) { statusLabel.stringValue = title; return layoutBar() }
            presentResult(title, detail)
        }
        switch state {
        case "starting":
            working = true
            voicePending = false
            userHeld = false
            if let text = msg["text"] as? String { workText = text }
            workStatus = msg["preauth"] as? Bool == true ? t("想一下…", "Thinking…")
                : msg["consent"] as? Bool == true ? t("想一下… 第一次要在 Forsion 里同意一次", "Thinking… Allow it once in Forsion the first time")
                : t("想一下… 要确认的步骤会在 Forsion 里等你", "Thinking… Steps that need approval wait in Forsion")
        case "working": working = true; workStatus = String(status.prefix(80))
        case "held": userHeld = working
        case "steer": userHeld = false; workStatus = t("听到改口，停下这一步", "Heard a change, stopping this step")
        case "done": return ended(t("做完了", "Done"), status)
        case "failed":
            return ended(t("没做完", "Didn’t finish"), status.isEmpty ? t("请在 Forsion 里查看这次任务。", "Check this task in Forsion.") : status)
        case "stopped": return ended(t("已停止", "Stopped"), "")
        case "timeout": return ended(t("已停止", "Stopped"), t("单次任务最长 10 分钟。", "A task can run for up to 10 minutes."))
        case "unconfirmed": return ended(t("未能确认停止", "Stop unconfirmed"), t("请在 Forsion 里查看这次任务。", "Check this task in Forsion."))
        default: return
        }
        // A new task or a steer follows a finished hold, so it leaves "Transcribing…";
        // plain progress never covers a hold in progress, typing, a confirmation or the held bar.
        let keep: Set<String> = state == "working" || state == "held" ? ["input", "listening", "confirm", "consent", "held"] : ["input", "confirm", "consent"]
        if !keep.contains(barState) { presentWork() }
    }
    func instantScroll(_ msg: Message) {
        // Forsion stopped any acting task before scrolling: nothing of it is left on the bar.
        working = false
        userHeld = false
        pendingAsk = nil
        shownAsk = nil
        let action = msg["action"] as? String
        guard action == "up" || action == "down", let target, target == Target.current(), !quiet, AXIsProcessTrusted() else {
            return presentResult(t("没能滚动", "Couldn’t scroll"), t("请回到原窗口再试。", "Return to the window and try again."))
        }
        let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: action == "up" ? 420 : -420, wheel2: 0, wheel3: 0)
        wheel?.location = CGPoint(x: target.bounds.midX, y: target.bounds.midY)
        wheel?.setIntegerValueField(.eventSourceUserData, value: 0x5443554B)
        wheel?.postToPid(target.pid)
        presentResult(action == "up" ? t("已向上滚动", "Scrolled up") : t("已向下滚动", "Scrolled down"), "")
    }
    /// Two physical Esc presses within 0.4 s. Reads hardware key state only,
    /// so a single Esc still reaches the app and posted keys never count.
    func escape(down: Bool, at now: Double) -> Bool {
        defer { escHidDown = down }
        guard down && !escHidDown else { return false }
        escPresses = escPresses.filter { now - $0 <= 0.4 } + [now]
        guard escPresses.count >= 2 else { return false }
        escPresses = []
        return true
    }
    func escTick() {
        let down = CGEventSource.keyState(.hidSystemState, key: CGKeyCode(kVK_Escape))
        if escape(down: down, at: clock) && (working || bar.isVisible || hud.isVisible || held || awaitingVoice) { stopAll() }
    }
    /// Stop the run, close the overlays and release the microphone (cancel).
    func stopAll() {
        pendingAsk = nil
        shownAsk = nil
        userHeld = false
        event("stop")
        dismiss()
        working = false
        presentResult(t("已停止", "Stopped"), "")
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
Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in companion.escTick() }
Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in companion.secureTick() }
publish(["type": "ready"])
NSApplication.shared.run()
