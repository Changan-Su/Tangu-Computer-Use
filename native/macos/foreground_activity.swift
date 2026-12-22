import Foundation
import CoreGraphics

// Read physical HID state only. Never collect the keys or coordinates.
enum ForegroundInputGap {
    // A recent physical event can be a short handoff between the user and the
    // agent. Wait at most `timeout` for the usual 0.35 s without input.
    // Continuous activity still returns false after the deadline.
    static func waitUntilAvailable(
        delivery: String,
        timeout: TimeInterval = 0.8,
        elapsed: (CGEventType) -> Double = secondsSinceLast,
        held: () -> Bool = modifierOrButtonHeld,
        keyDown: (CGKeyCode) -> Bool = keyReportedDown
    ) -> Bool {
        guard delivery == "hid" else { return true }
        let deadline = Date().addingTimeInterval(max(0, timeout))
        repeat {
            if available(delivery: delivery, elapsed: elapsed, held: held, keyDown: keyDown) { return true }
            if Date() >= deadline { return false }
            usleep(50_000)
        } while true
    }

    static func available(
        delivery: String,
        elapsed: (CGEventType) -> Double = secondsSinceLast,
        held: () -> Bool = modifierOrButtonHeld,
        keyDown: (CGKeyCode) -> Bool = keyReportedDown
    ) -> Bool {
        guard delivery == "hid" else { return true }
        guard !held(), !ordinaryKeyHeld(elapsed: elapsed, keyDown: keyDown) else { return false }
        let types: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel,
            .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
            .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp]
        return types.allSatisfy { type in
            let idle = elapsed(type)
            return idle.isFinite && idle >= 0.35
        }
    }

    // With autorepeat disabled, a key can stay down without producing events, so the
    // 0.35 s rule alone would miss it. The key state alone is not reliable either: it can
    // report key code 0 (the letter A) as down while nobody is typing.
    // Count a key as held only when the last press is newer than the last release.
    // Not detected: A is held, then B is pressed and released, and A stays down.
    static func ordinaryKeyHeld(elapsed: (CGEventType) -> Double, keyDown: (CGKeyCode) -> Bool) -> Bool {
        // Read the release first. Time passes between the two reads, so a press and a release
        // with the same timestamp give a press age that is equal or larger, never smaller.
        let sinceRelease = elapsed(.keyUp)
        guard elapsed(.keyDown) < sinceRelease else { return false }
        return (CGKeyCode(0)...CGKeyCode(127)).contains(where: keyDown)
    }

    static func secondsSinceLast(_ type: CGEventType) -> Double {
        CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: type)
    }

    static func keyReportedDown(_ key: CGKeyCode) -> Bool {
        CGEventSource.keyState(.hidSystemState, key: key)
    }

    static func modifierOrButtonHeld() -> Bool {
        let modifiers: CGEventFlags = [.maskShift, .maskControl, .maskAlternate, .maskCommand]
        return !CGEventSource.flagsState(.hidSystemState).intersection(modifiers).isEmpty
            || [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(.hidSystemState, button: $0) }
    }
}

// Once down is posted, balance it exactly once, including on an interrupted
// drag or event construction failure. Never advance to an unposted destination.
enum DragSequence {
    static func run(points: [CGPoint], check: () throws -> Void,
                    down: () -> Void, move: (CGPoint) throws -> Void,
                    release: (CGPoint, Bool) -> Void) throws {
        guard var last = points.first else { return }
        try check()
        down()
        var completed = false
        defer { release(last, completed) }
        for point in points.dropFirst() {
            try check()
            try move(point)
            last = point
        }
        try check()
        completed = true
    }
}

/// A data-only signal beside the helper socket. Desktop can read it while a long input
/// command is running; no screenshots, focus changes or helper startup are involved.
final class ForegroundActivity {
    static let shared = ForegroundActivity()
    private let lock = NSLock()
    private var depth = 0
    private var takeId = 0
    private var targetPid: Int32?
    private var runId: String?
    private var active = false
    private var file: URL?
    private var timer: DispatchSourceTimer?
    private let now: () -> Double

    init(now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 }) { self.now = now }

    func configure(socketPath: String) {
        lock.lock(); defer { lock.unlock() }
        file = URL(fileURLWithPath: socketPath).deletingLastPathComponent().appendingPathComponent("foreground.json")
        publish(active: false, until: now())
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "forsion.foreground-signal"))
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in self?.heartbeat() }
        timer.resume()
        self.timer = timer
    }

    // Called inside the recursive physical-input lock. A permitted foreground policy
    // alone does not activate the signal: successful AX/background paths stay silent.
    func enter(targetPid: Int32? = nil, runId: String? = nil) {
        lock.lock(); defer { lock.unlock() }
        depth += 1
        if let targetPid { self.targetPid = targetPid; self.runId = runId }
    }
    func physicalInput() {
        lock.lock(); defer { lock.unlock() }
        guard !active else { return } // HID movement can emit 120 events/s; the heartbeat renews the lease.
        takeId += 1
        active = true
        publish(active: true, until: now() + 2500)
    }
    /// The helper is about to put another app in front without physical input (bringing a covered web page forward so
    /// it reports and repaints). Desktop has to know the screen was taken, the same as for a real click: it shows the
    /// conversation while the run goes on and hands Forsion back when it ends. One second and not the 350ms a finished
    /// click leaves: activation is asynchronous, and Desktop only acts on a lease it reads after its own window lost
    /// focus. Not renewed by the heartbeat; while input is in progress the longer lease already says so.
    func tookForeground(targetPid: Int32? = nil, runId: String? = nil) {
        lock.lock(); defer { lock.unlock() }
        guard !active else { return }
        takeId += 1
        self.targetPid = targetPid
        self.runId = runId
        publish(active: true, until: now() + 1000)
    }
    func leave() {
        lock.lock(); defer { lock.unlock() }
        depth = max(0, depth - 1)
        if depth == 0 && active {
            active = false
            // Preserve a short click between desktop polls, then expire deterministically.
            publish(active: false, until: now() + 350)
        }
    }
    private func heartbeat() {
        lock.lock(); defer { lock.unlock() }
        if active { publish(active: true, until: now() + 2500) }
    }
    private func publish(active: Bool, until: Double) {
        guard let file else { return }
        var payload: [String: Any] = ["v": 1, "active": active, "expiresAt": until,
                                     "updatedAt": now(), "helperPid": ProcessInfo.processInfo.processIdentifier]
        payload["takeId"] = takeId
        payload["targetPid"] = targetPid
        payload["runId"] = runId
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        try? data.write(to: file, options: .atomic)
    }
    deinit { timer?.cancel() }
}
