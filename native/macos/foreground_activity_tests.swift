import Foundation
import CoreGraphics

@main struct ForegroundActivityTests {
    static func main() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let signal = dir.appendingPathComponent("foreground.json")
        var now = 1000.0
        let activity = ForegroundActivity(now: { now })
        activity.configure(socketPath: dir.appendingPathComponent("bridge.sock").path)
        func snapshot() throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: Data(contentsOf: signal)) as! [String: Any]
        }
        func check(_ yes: Bool, _ name: String) { precondition(yes, name); print("PASS \(name)") }
        check(ForegroundInputGap.available(delivery: "pid", elapsed: { _ in fatalError() }, held: { fatalError() }), "background input does not sample the user")
        check(!ForegroundInputGap.available(delivery: "hid", elapsed: { _ in 2 }, held: { true }), "held modifier or button prevents input")
        check(!ForegroundInputGap.available(delivery: "hid", elapsed: { $0 == .keyDown ? 0.1 : 2 }, held: { false }), "typing prevents input")
        check(!ForegroundInputGap.available(delivery: "hid", elapsed: { $0 == .mouseMoved ? 0.1 : 2 }, held: { false }), "pointer movement prevents input")
        check(!ForegroundInputGap.available(delivery: "hid", elapsed: { _ in .nan }, held: { false }), "invalid clock prevents input")
        check(ForegroundInputGap.available(delivery: "hid", elapsed: { _ in 1 }, held: { false }), "quiet desktop admits input")
        // `down` and `up` are the seconds since the last key press and the last key release.
        func gap(down: Double, up: Double, key: CGKeyCode? = 0, held: Bool = false) -> Bool {
            ForegroundInputGap.available(delivery: "hid", elapsed: { $0 == .keyDown ? down : $0 == .keyUp ? up : 900 },
                                         held: { held }, keyDown: { $0 == key })
        }
        check(!gap(down: 30, up: 31), "ordinary key held without repeat blocks input beyond the quiet interval")
        check(!gap(down: 30, up: 31, key: 127), "every key code counts as an ordinary key")
        check(gap(down: 30, up: 31, key: nil), "no key reported down admits input")
        check(gap(down: 698.27, up: 698.24), "key reported down admits input when the last release is newer than the last press")
        check(gap(down: 698.24, up: 698.24), "key reported down with equal press and release times admits input")
        // `pressed` and `released` are event times. The clock moves 0.1 ms on every read, as it does in production.
        func gapAt(pressed: Double, released: Double) -> Bool {
            var clock = 1000.0
            return ForegroundInputGap.available(delivery: "hid", elapsed: { type in
                clock += 0.0001
                return type == .keyDown ? clock - pressed : type == .keyUp ? clock - released : 900
            }, held: { false }, keyDown: { $0 == 0 })
        }
        check(gapAt(pressed: 990, released: 990), "press and release with the same timestamp admit input while the clock moves between reads")
        check(!gapAt(pressed: 990.001, released: 990), "key pressed 1 ms after another key was released counts as held")
        check(!gap(down: 0.2, up: 0.1), "typing still blocks input while a key is wrongly reported down")
        check(!gap(down: 698.27, up: 698.24, held: true), "held modifier or button blocks input while a key is wrongly reported down")
        for bad in [Double.nan, .infinity, -.infinity] {
            check(!gap(down: bad, up: 30) && !gap(down: 30, up: bad), "keyboard clock reading \(bad) prevents input")
        }
        check(gap(down: 5, up: 1), "known limit: a key still held after another key is released is not detected")
        check(ForegroundInputGap.waitUntilAvailable(delivery: "hid", timeout: 0, elapsed: { _ in 30 }, held: { false }, keyDown: { $0 == 0 }), "bounded wait admits input when a key is wrongly reported down")
        check(!ForegroundInputGap.waitUntilAvailable(delivery: "hid", timeout: 0, elapsed: { $0 == .keyUp ? 31 : 30 }, held: { false }, keyDown: { $0 == 0 }), "bounded wait refuses a held key")
        check(!ForegroundInputGap.available(delivery: "hid", elapsed: { $0 == .leftMouseDragged ? 0.01 : 1 }, held: { false }), "physical drag blocks input")
        check(ForegroundInputGap.waitUntilAvailable(delivery: "pid", timeout: 0, elapsed: { _ in fatalError() }, held: { fatalError() }), "background wait does not sample the user")
        check(ForegroundInputGap.waitUntilAvailable(delivery: "hid", timeout: 0, elapsed: { _ in 1 }, held: { false }), "quiet desktop passes bounded wait")
        check(!ForegroundInputGap.waitUntilAvailable(delivery: "hid", timeout: 0, elapsed: { _ in .nan }, held: { false }), "active desktop still refuses after bounded wait")
        var samples = 0
        check(ForegroundInputGap.waitUntilAvailable(delivery: "hid", timeout: 0.2, elapsed: { _ in samples += 1; return samples > 1 ? 1 : 0.1 }, held: { false }), "recent input gets a short quiet handoff")
        // A fake HID system: `post` is the helper, `user` is anyone else.
        final class Desk {
            var time = 1000.0, counts: [UInt32: UInt32] = [:], last: [UInt32: Double] = [:], held = false
            lazy var ledger = OwnInputLedger(count: { self.counts[$0.rawValue] ?? 0 }, now: { self.time })
            func user(_ type: CGEventType) { counts[type.rawValue, default: 0] &+= 1; last[type.rawValue] = time }
            func post(_ type: CGEventType, counted: Bool = true) { ledger.willPost(type); if counted { user(type) } }
            /// The system counts an event that was posted earlier with `counted: false`.
            func settle(_ type: CGEventType) { user(type) }
            func passes(after seconds: Double = 0.012) -> Bool {
                time += seconds
                return ForegroundInputGap.available(delivery: "hid", elapsed: { self.time - (self.last[$0.rawValue] ?? 0) },
                                                    held: { self.held }, keyDown: { _ in false }, ledger: ledger)
            }
        }
        func started() -> Desk { let desk = Desk(); precondition(desk.passes()); return desk }
        var desk = started()
        desk.post(.mouseMoved)
        check(desk.passes(), "own pointer move admits the click that follows")
        desk.post(.leftMouseDown); desk.held = true
        check(desk.passes(), "own button held down admits the drag that follows")
        desk.post(.leftMouseDragged)
        check(desk.passes(), "own drag step admits the next step")
        desk.post(.leftMouseUp); desk.held = false
        check(desk.passes(after: 0.07), "own click admits the second click of a double click")
        for _ in 0..<50 { desk.post(.keyDown); desk.post(.keyUp); precondition(desk.passes(after: 0.008)) }
        check(desk.passes(), "own typing admits the next key")
        desk.user(.keyDown)
        check(!desk.passes(), "one user key among own keys blocks input")
        for type in OwnInputLedger.types {
            desk = started(); desk.post(.mouseMoved); desk.user(type)
            check(!desk.passes(), "user event type \(type.rawValue) after an own move blocks input")
        }
        desk = started(); desk.post(.mouseMoved, counted: false)
        check(desk.passes(after: 0), "own event that is not counted yet admits input")
        desk.settle(.mouseMoved)
        check(desk.passes(), "own event counted after that check still admits input")
        desk.user(.mouseMoved)
        check(!desk.passes(), "user move after a late own event blocks input")
        desk = started(); desk.post(.keyDown); desk.post(.keyDown, counted: false)
        check(desk.passes(after: 0.001), "own event not counted yet after a counted one admits input")
        desk.settle(.keyDown)
        check(desk.passes(), "both own events counted still admit input")
        desk = started(); desk.post(.keyDown, counted: false); desk.user(.keyDown)
        check(desk.passes(after: 0.001), "known limit: a user key is hidden while an own key is not counted yet")
        desk.settle(.keyDown)
        check(!desk.passes(), "the hidden user key blocks input once the own key is counted")
        desk = started(); desk.post(.leftMouseDown); desk.held = true
        check(!desk.passes(after: OwnInputLedger.lifetime + 0.01), "a button held after the own events expire blocks input")
        desk = started(); desk.post(.mouseMoved); desk.time += 1; desk.user(.mouseMoved)
        check(!desk.passes(), "user input after the own events expire blocks input")
        check(desk.passes(after: 0.5), "a quiet desktop admits input again")
        desk.post(.mouseMoved)
        check(desk.passes(), "own move after a user takeover admits input")
        desk = Desk(); desk.user(.keyDown)
        check(!desk.passes(), "user input before any own event blocks input")
        desk.post(.mouseMoved)
        check(!desk.passes(), "own event without an earlier idle check does not admit input")
        desk = Desk(); desk.counts[CGEventType.mouseMoved.rawValue] = .max; precondition(desk.passes())
        desk.post(.keyDown); desk.post(.mouseMoved, counted: false)
        check(desk.passes(after: 0), "counter about to wrap admits an own event that is not counted yet")
        desk.settle(.mouseMoved)
        check(desk.passes(), "counter wraparound still admits own input")
        desk.user(.mouseMoved)
        check(!desk.passes(), "counter wraparound still detects user input")
        desk = started(); desk.post(.mouseMoved)
        check(ForegroundInputGap.waitUntilAvailable(delivery: "hid", timeout: 0, elapsed: { _ in 0.01 }, held: { false }, keyDown: { _ in false }, ledger: desk.ledger), "bounded wait admits input after own input")
        // A fake modifier state. `press` and `release` are a real modifier; `leftover` is a posted
        // Command+C pair, which changes the flags without a flagsChanged event.
        final class Modifiers {
            var time = 1000.0, flags: CGEventFlags = [], count: UInt32 = 7, last = 900.0, betweenReads: (() -> Void)?
            lazy var watch = ModifierWatch(flags: { defer { self.betweenReads?(); self.betweenReads = nil }; return self.flags },
                                           count: { self.count }, sinceChange: { self.time - self.last })
            func change(_ flags: CGEventFlags) { self.flags = flags; count &+= 1; last = time }
            func press(_ flags: CGEventFlags = .maskCommand) { change(flags) }
            func release() { change([]) }
            func leftover() { flags = [.maskCommand, .maskNonCoalesced] }
            func held(after seconds: Double = 1) -> Bool { time += seconds; return watch.held() }
        }
        func watched() -> Modifiers { let keys = Modifiers(); precondition(!keys.held()); return keys }
        var keys = watched(); keys.leftover()
        check(!keys.held() && !keys.held(after: 60), "a modifier reported down without a flagsChanged event is not held")
        keys.press()
        check(keys.held() && keys.held(after: 60), "a real modifier pressed over a leftover one is held")
        keys.release()
        check(!keys.held(), "a released modifier is not held")
        keys.leftover()
        check(!keys.held(), "a leftover modifier after a real one is not held")
        for modifier in [CGEventFlags.maskShift, .maskControl, .maskAlternate, .maskCommand] {
            keys = watched(); keys.press(modifier)
            check(keys.held(after: 0) && keys.held(after: 60), "modifier \(modifier.rawValue) held down blocks input for as long as it is held")
        }
        keys = watched(); keys.press(.maskAlphaShift)
        check(!keys.held(), "caps lock is not a held modifier")
        keys = Modifiers(); keys.leftover()
        check(keys.held(), "known limit: a modifier already reported down at the first check blocks input")
        keys = watched(); keys.press(); keys.release(); keys.leftover()
        check(keys.held(), "known limit: a leftover modifier blocks input when no check came after the last real one")
        keys.release()
        check(!keys.held(), "input is admitted again once the leftover modifier clears")
        // A press whose count is visible before its flags.
        keys = watched(); keys.press([])
        check(!keys.held(after: 0.01), "a press whose flags are not visible yet reads as not held")
        keys.flags = .maskCommand
        check(keys.held(after: 0.01), "that press is held once its flags are visible")
        keys = watched(); keys.release(); keys.betweenReads = { keys.count &+= 1 }
        check(!keys.held(), "a press between the two count reads is not seen by that check")
        keys.flags = .maskCommand
        check(keys.held(), "a press between the two count reads is held at the next check")
        keys = Modifiers(); keys.last = .nan; precondition(!keys.held()); keys.leftover()
        check(keys.held(), "an invalid clock never marks a count as clear")
        desk = started(); keys = watched(); keys.leftover()
        check(ForegroundInputGap.available(delivery: "hid", elapsed: { _ in 1 }, held: keys.watch.held, keyDown: { $0 == 55 }, ledger: desk.ledger), "a quiet desktop with a leftover Command admits input")
        check(!ForegroundInputGap.available(delivery: "hid", elapsed: { $0 == .keyDown ? 0.1 : 1 }, held: keys.watch.held, keyDown: { $0 == 55 }, ledger: desk.ledger), "typing with a leftover Command still blocks input")
        enum Stop: Error { case takeover }
        for stop in 0...4 {
            var checks = 0, events: [String] = []
            do {
                try DragSequence.run(points: [0, 1, 2].map { CGPoint(x: $0, y: 0) }, check: {
                    if checks == stop { throw Stop.takeover }
                    checks += 1
                }, down: { events.append("down") }, move: { events.append("move-\(Int($0.x))") },
                   release: { events.append("up-\(Int($0.x))-\($1)") })
            } catch Stop.takeover {}
            let expected = [[], ["down", "up-0-false"], ["down", "move-1", "up-1-false"],
                            ["down", "move-1", "move-2", "up-2-false"], ["down", "move-1", "move-2", "up-2-true"]]
            check(events == expected[stop], "drag boundary \(stop) stops movement and balances only an actual down")
        }
        activity.enter(); activity.leave()
        check(try snapshot()["active"] as? Bool == false, "AX/background scope does not activate")
        check(try snapshot()["expiresAt"] as? Double == 1000, "background scope does not extend lease")
        activity.enter(targetPid: 42, runId: "one"); activity.enter(); activity.physicalInput()
        check(try snapshot()["targetPid"] as? Int == 42 && snapshot()["runId"] as? String == "one", "foreground click identifies the run and app")
        check(try snapshot()["active"] as? Bool == true, "physical input activates before posting")
        activity.leave()
        check(try snapshot()["active"] as? Bool == true, "nested input keeps outer action active")
        now = 1200
        activity.leave()
        check(try snapshot()["active"] as? Bool == false, "completion clears active state")
        check(try snapshot()["expiresAt"] as? Double == 1550, "short click has bounded 350ms grace")
        activity.enter(); activity.leave()
        check(try snapshot()["expiresAt"] as? Double == 1550, "later background action never renews it")
        check(try snapshot()["helperPid"] as? Int == Int(ProcessInfo.processInfo.processIdentifier), "reader can detect dead helper")
        now = 3000
        activity.tookForeground(targetPid: 77, runId: "two")
        check(try snapshot()["targetPid"] as? Int == 77 && snapshot()["takeId"] as? Int == 2, "new foreground acquisition has a fresh identity")
        check(try snapshot()["active"] as? Bool == true && snapshot()["expiresAt"] as? Double == 4000 && snapshot()["updatedAt"] as? Double == 3000, "raising an app without input leaves a one-second lease")
        activity.enter(); activity.leave()
        check(try snapshot()["expiresAt"] as? Double == 4000, "a later background action neither renews nor cuts it")
        now = 3500
        activity.enter(); activity.physicalInput()
        now = 3600
        activity.tookForeground()
        check(try snapshot()["active"] as? Bool == true && snapshot()["expiresAt"] as? Double == 6000, "a raise during input does not shorten the input lease")
        activity.leave()
        check(try snapshot()["active"] as? Bool == false && snapshot()["expiresAt"] as? Double == 3950, "input after a raise ends the usual way")
        func reaches(quiet: Bool = false, sinceKey: Double = 9, sincePointer: Double = 0, front: Int32? = 1, under: UInt32? = 9) -> Bool {
            userInputReaches(pid: 42, window: 7, quiet: quiet, sinceKey: sinceKey, sincePointer: sincePointer, frontmost: front, under: { under })
        }
        check(reaches(under: 7), "pointer input over the window reaches it")
        check(!reaches(quiet: true, sinceKey: 0, front: 42, under: 7), "a resting pointer over the window is not input")
        check(reaches(sinceKey: 0.1, front: 42), "keys reach the app in front")
        check(!reaches(sinceKey: 0.1), "keys typed in another app do not count")
        check(!reaches(sinceKey: 0.1, sincePointer: 9, under: 7), "keys typed in another app do not count while the pointer rests over the window")
        check(!reaches(front: 42), "a pointer over another window does not count while this app is in front")
    }
}
