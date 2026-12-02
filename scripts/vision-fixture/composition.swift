// Synthetic foreground editor with unfinished pinyin and a nonactivating candidate panel.
// All event observations belong to this process. Only the pasteboard generation is observed.
import AppKit
import Carbon

// Preflight is read-only and exits before constructing an application or any windows.
if CommandLine.arguments.contains("--session-state") {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { exit(1) }
    print(session["CGSSessionScreenIsLocked"] as? Bool == true ? "locked" : "unlocked")
    exit(0)
}

final class CandidatePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

let stateURL = URL(fileURLWithPath: CommandLine.arguments[1])
let commandURL = stateURL.appendingPathExtension("command")
let app = NSApplication.shared
let window = NSWindow(contentRect: NSRect(x: 120, y: 210, width: 480, height: 160),
                      styleMask: [.titled, .closable], backing: .buffered, defer: false)
let editor = NSTextView(frame: NSRect(x: 20, y: 50, width: 440, height: 70))
let candidatePanel = CandidatePanel(contentRect: NSRect(x: 140, y: 190, width: 270, height: 45),
                           styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
let candidates = NSSegmentedControl(labels: ["拟好", "你好", "你号"], trackingMode: .selectOne, target: nil, action: nil)
let preedit = "nihao"
let prefix = "模拟："
let marked = NSRange(location: prefix.utf16.count, length: preedit.utf16.count)
let caret = NSRange(location: NSMaxRange(marked), length: 0)

func inputSourceID() -> String {
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
          let id = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return "unknown" }
    return Unmanaged<CFString>.fromOpaque(id).takeUnretainedValue() as String
}

final class Delegate: NSObject, NSApplicationDelegate {
    var monitor: Any?
    var phase = "idle"
    var keyEvents = 0
    var focusLosses = 0
    var samples = 0
    var violations = 0
    var pasteboardGeneration = 0
    var source = ""

    func sample() {
        if phase == "composing" {
            samples += 1
            if !(editor.string == prefix + preedit && editor.hasMarkedText()
                 && NSEqualRanges(editor.markedRange(), marked) && NSEqualRanges(editor.selectedRange(), caret)
                 && window.firstResponder === editor && window.isKeyWindow && app.isActive
                 && candidatePanel.isVisible && !candidatePanel.isKeyWindow && candidates.selectedSegment == 1) {
                violations += 1
            }
        }
        let state: [String: Any] = [
            "pid": Int(getpid()), "windowNumber": window.windowNumber, "ready": window.isVisible,
            "active": app.isActive, "editorFocused": window.isKeyWindow && window.firstResponder === editor,
            "phase": phase, "samples": samples, "violations": violations, "keyEvents": keyEvents,
            "focusLosses": focusLosses, "source": source, "currentSource": inputSourceID(),
            "panelOnScreen": candidatePanel.isVisible && candidatePanel.occlusionState.contains(.visible),
            "pasteboardUnchanged": NSPasteboard.general.changeCount == pasteboardGeneration,
            "committed": editor.string == prefix + "你好" && !editor.hasMarkedText() && !candidatePanel.isVisible
        ]
        try? JSONSerialization.data(withJSONObject: state).write(to: stateURL, options: .atomic)
    }

    func tick() {
        if let command = try? String(contentsOf: commandURL, encoding: .utf8) {
            try? FileManager.default.removeItem(at: commandURL)
            if command == "begin" && phase == "idle" && app.isActive && window.firstResponder === editor {
                editor.setMarkedText(preedit, selectedRange: NSRange(location: marked.length, length: 0),
                                     replacementRange: NSRange(location: NSNotFound, length: 0))
                candidates.selectedSegment = 1
                window.addChildWindow(candidatePanel, ordered: .above)
                candidatePanel.orderFrontRegardless()
                source = inputSourceID()
                pasteboardGeneration = NSPasteboard.general.changeCount
                phase = "composing"
            }
            if command == "commit" && phase == "composing" {
                sample()
                phase = "done"
                if let choice = candidates.label(forSegment: candidates.selectedSegment) {
                    editor.insertText(choice, replacementRange: editor.markedRange())
                    editor.unmarkText()
                }
                candidatePanel.orderOut(nil)
            }
        }
        sample()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "Simulated composition"
        editor.isRichText = false
        editor.string = prefix
        editor.setSelectedRange(NSRange(location: marked.location, length: 0))
        window.contentView?.addSubview(editor)
        candidates.frame = NSRect(x: 8, y: 6, width: 254, height: 32)
        candidatePanel.contentView?.addSubview(candidates)
        candidatePanel.level = .floating
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(editor)
        app.activate(ignoringOtherApps: true)
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { event in
            if self.phase == "composing" { self.keyEvents += 1 }
            return event
        }
        NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main) { _ in
            if self.phase == "composing" { self.focusLosses += 1 }
        }
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in self.tick() }
        sample()
    }
    func applicationDidResignActive(_ notification: Notification) {
        if phase == "composing" { focusLosses += 1 }
    }
}

let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
signal(SIGTERM) { _ in exit(0) }
app.run()
