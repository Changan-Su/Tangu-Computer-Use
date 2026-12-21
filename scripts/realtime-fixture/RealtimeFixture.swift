import AppKit
import Foundation

private let windowKey = "fixture-window"

final class RealtimeFixtureDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var stateLabel: NSTextField!
    private var value = 0
    private var frame = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 180))
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        stateLabel = NSTextField(labelWithString: "fixture state 0")
        stateLabel.frame = NSRect(x: 24, y: 112, width: 360, height: 28)
        content.addSubview(stateLabel)
        let button = NSButton(title: "Apply", target: nil, action: nil)
        button.frame = NSRect(x: 24, y: 48, width: 120, height: 36)
        content.addSubview(button)
        window = NSWindow(contentRect: content.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Forsion realtime fixture"
        window.contentView = content
        window.level = NSWindow.Level(rawValue: -1)
        window.collectionBehavior = [.canJoinAllSpaces, .stationary]
        window.isReleasedWhenClosed = false
        window.orderBack(nil)
        NSApp.setActivationPolicy(.accessory)
        emit("ready", status: "changed")
        DispatchQueue.global(qos: .utility).async { [weak self] in
            while let line = readLine() {
                DispatchQueue.main.async { self?.handle(line.trimmingCharacters(in: .whitespacesAndNewlines)) }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    private func emit(_ event: String, status: String, key: String = windowKey) {
        let line = "{\"event\":\"\(event)\",\"status\":\"\(status)\",\"windowKey\":\"\(key)\",\"stateId\":\"fixture-\(frame)\",\"frame\":\(frame)}\n"
        FileHandle.standardOutput.write(line.data(using: .utf8)!)
    }

    private func handle(_ command: String) {
        switch command {
        case "click":
            value += 1
            frame += 1
            stateLabel.stringValue = "fixture state \(value)"
            emit("successor", status: "changed")
        case "same":
            emit("successor", status: "similar")
        case "window-change":
            frame += 1
            emit("successor", status: "changed", key: "other-window")
        case "animate":
            frame += 1
            stateLabel.stringValue = "fixture animating"
            emit("successor", status: "changed")
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
                guard let self else { return }
                self.frame += 1
                self.stateLabel.stringValue = "fixture settled"
                self.emit("successor", status: "changed")
            }
        case "delayed-click":
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                guard let self else { return }
                self.value += 1
                self.frame += 1
                self.stateLabel.stringValue = "fixture state \(self.value)"
                self.emit("successor", status: "changed")
            }
        case "quit":
            NSApp.terminate(nil)
        default:
            emit("error", status: "unavailable")
        }
    }
}

let app = NSApplication.shared
let delegate = RealtimeFixtureDelegate()
app.delegate = delegate
app.run()
