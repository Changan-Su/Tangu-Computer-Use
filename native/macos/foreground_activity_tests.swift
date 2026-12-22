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
    }
}
