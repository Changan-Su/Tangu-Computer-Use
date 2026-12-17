// Optional, child-process-only push to talk. Carbon delivers only the registered
// combination. No keyboard tap, microphone, screen access or accessibility grant.
import AppKit
import Carbon

private func publish(_ data: [String: String]) {
    guard var line = try? JSONSerialization.data(withJSONObject: data) else { return }
    line.append(10)
    FileHandle.standardOutput.write(line)
}

private func keyEvent(_ next: EventHandlerCallRef?, _ event: EventRef?, _ context: UnsafeMutableRawPointer?) -> OSStatus {
    guard let event else { return OSStatus(eventNotHandledErr) }
    if GetEventKind(event) == UInt32(kEventHotKeyPressed) {
        let app = NSWorkspace.shared.frontmostApplication
        publish(["type": "down", "app": app?.localizedName ?? ""])
    } else {
        publish(["type": "up"])
    }
    return noErr
}

if CommandLine.arguments == [CommandLine.arguments[0], "--check"] { exit(0) }
NSApplication.shared.setActivationPolicy(.prohibited)
let target = GetApplicationEventTarget()
var kinds = [kEventHotKeyPressed, kEventHotKeyReleased].map {
    EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32($0))
}
guard InstallEventHandler(target, keyEvent, 2, &kinds, nil, nil) == noErr else { exit(1) }
var hotKey: EventHotKeyRef?
guard RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey | optionKey),
                          EventHotKeyID(signature: 0x5443554B, id: 1), target, 0, &hotKey) == noErr else { exit(2) }
// Drop the key on parent death, even if nobody has time to send SIGTERM.
FileHandle.standardInput.readabilityHandler = { handle in
    if handle.availableData.isEmpty { exit(0) }
}
publish(["type": "ready"])
NSApplication.shared.run()
