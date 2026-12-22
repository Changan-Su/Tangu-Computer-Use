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
        keyDown: (CGKeyCode) -> Bool = keyReportedDown,
        ledger: OwnInputLedger = .shared
    ) -> Bool {
        guard delivery == "hid" else { return true }
        let deadline = Date().addingTimeInterval(max(0, timeout))
        repeat {
            if available(delivery: delivery, elapsed: elapsed, held: held, keyDown: keyDown, ledger: ledger) { return true }
            if Date() >= deadline { return false }
            usleep(50_000)
        } while true
    }

    static func available(
        delivery: String,
        elapsed: (CGEventType) -> Double = secondsSinceLast,
        held: () -> Bool = modifierOrButtonHeld,
        keyDown: (CGKeyCode) -> Bool = keyReportedDown,
        ledger: OwnInputLedger = .shared
    ) -> Bool {
        guard delivery == "hid" else { return true }
        // Read the counters before the idle check. Input that arrives between the two reads
        // then shows up as an extra event at the next check.
        let counters = ledger.readCounters()
        if idle(elapsed: elapsed, held: held, keyDown: keyDown) {
            ledger.startIfExpired(from: counters)
            return true
        }
        return ledger.onlyOwnInput()
    }

    private static func idle(elapsed: (CGEventType) -> Double, held: () -> Bool, keyDown: (CGKeyCode) -> Bool) -> Bool {
        guard !held(), !ordinaryKeyHeld(elapsed: elapsed, keyDown: keyDown) else { return false }
        return OwnInputLedger.types.allSatisfy { type in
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

// Events that the helper posts at the HID tap are counted as physical input, so a move would
// block the click that follows it. The system counts each posted event exactly once, by type.
// Compare the counts with what the helper posted: any extra event came from someone else.
// Not detected at once: a user event of the same type while a posted event is not counted yet
// (29 ms at most in measurements). The next check sees it.
final class OwnInputLedger {
    static let shared = OwnInputLedger()
    static let types: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel,
        .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
        .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp]
    // Must exceed the 0.35 s idle rule plus the delay before a posted event is counted.
    static let lifetime = 0.4

    private let lock = NSLock()
    private let count: (CGEventType) -> UInt32
    private let now: () -> TimeInterval
    private var baseline: [UInt32]?
    private var posted = [UInt32](repeating: 0, count: types.count)
    private var lastPost: TimeInterval?

    init(count: @escaping (CGEventType) -> UInt32 = { CGEventSource.counterForEventType(.hidSystemState, eventType: $0) },
         now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.count = count
        self.now = now
    }

    func readCounters() -> [UInt32] { Self.types.map(count) }

    /// Call immediately before posting an event at the HID tap.
    func willPost(_ type: CGEventType) {
        lock.lock(); defer { lock.unlock() }
        if let index = Self.types.firstIndex(of: type) { posted[index] &+= 1 }
        lastPost = now()
    }

    /// Call when nobody is using the Mac. Keeps the current baseline while a posted event may
    /// still be uncounted: resetting it then would make that event look like user input.
    func startIfExpired(from counters: [UInt32]) {
        lock.lock(); defer { lock.unlock() }
        guard !isCurrent else { return }
        baseline = counters
        posted = [UInt32](repeating: 0, count: Self.types.count)
        lastPost = nil
    }

    /// True when the helper posted recently and every event since the last idle check is its own.
    func onlyOwnInput() -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard let baseline, isCurrent else { return false }
        let counters = readCounters()
        return counters.indices.allSatisfy { counters[$0] &- baseline[$0] <= posted[$0] }
    }

    private var isCurrent: Bool {
        guard let lastPost else { return false }
        return now() - lastPost < Self.lifetime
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
