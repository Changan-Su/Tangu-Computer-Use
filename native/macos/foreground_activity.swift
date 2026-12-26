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
        // is then not part of the baseline, so the ledger can still see it as an extra event.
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
        ModifierWatch.shared.held()
            || [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(.hidSystemState, button: $0) }
    }
}

// The system can report a modifier as down after nobody pressed it: another program that posts
// one Command+C pair leaves Command reported down until the next key event without it. Pressing
// a real modifier always counts a flagsChanged event, and that pair does not. So a modifier that
// appears while the flagsChanged count is still the one last seen with no modifier is not held.
// Still refused: a leftover modifier when no check has seen the current count without a modifier,
// for example when the helper starts after the leftover appeared.
// Not detected: a program that holds a modifier without a flagsChanged event, and a real modifier
// that stays down after another program's event made the system report no modifier for a while.
final class ModifierWatch {
    static let shared = ModifierWatch()
    // The count and the flags may not update together. Without this quiet time, a press whose
    // count is visible before its flags would be saved as "no modifier" and then ignored.
    static let settled = 0.35

    private let lock = NSLock()
    private let flags: () -> CGEventFlags
    private let count: () -> UInt32
    private let sinceChange: () -> Double
    private var clearCount: UInt32?

    init(flags: @escaping () -> CGEventFlags = { CGEventSource.flagsState(.hidSystemState) },
         count: @escaping () -> UInt32 = { CGEventSource.counterForEventType(.hidSystemState, eventType: .flagsChanged) },
         sinceChange: @escaping () -> Double = { ForegroundInputGap.secondsSinceLast(.flagsChanged) }) {
        self.flags = flags
        self.count = count
        self.sinceChange = sinceChange
    }

    func held() -> Bool {
        lock.lock(); defer { lock.unlock() }
        let before = count()
        let down = !flags().intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).isEmpty
        let quiet = sinceChange()
        let after = count()
        if down { return clearCount != after }
        if before == after, quiet.isFinite, quiet >= Self.settled { clearCount = after }
        return false
    }
}

// Events that the helper posts at the HID tap are counted as physical input, so a move would
// block the click that follows it. The system counts each posted event exactly once, by type.
// Compare the counts with what the helper posted: any extra event came from someone else.
// Not detected at once: a user event of the same type while a posted event is not counted yet
// (usually under 2 ms, 29 ms at most in measurements). The first check with no uncounted event
// sees it. If every check during fast typing has one, the user event is missed until typing ends.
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

    /// True when the helper posted recently and no more events of any type were
    /// counted since the baseline than the helper posted.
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

/// Is the user giving input to this window right now? Input in the last 0.35 s counts, and the helper's own events do not.
/// Keys go to the app in front. Pointer input goes to the window under the pointer.
func userInputReaches(pid: Int32, window: UInt32, quiet: Bool, sinceKey: Double, sincePointer: Double, frontmost: Int32?, under: () -> UInt32?) -> Bool {
    guard !quiet else { return false }
    if frontmost == pid, sinceKey < 0.35 { return true }
    return sincePointer < 0.35 && under() == window
}

extension ForegroundInputGap {
    /// 0 while a button is held, even if the pointer rests.
    static func secondsSincePointer() -> Double {
        if [CGMouseButton.left, .right, .center].contains(where: { CGEventSource.buttonState(.hidSystemState, button: $0) }) { return 0 }
        return OwnInputLedger.types.filter { ![.keyDown, .keyUp, .flagsChanged].contains($0) }.map(secondsSinceLast).min() ?? .infinity
    }
}
