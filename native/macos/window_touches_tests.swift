import AppKit
import Foundation

@main struct WindowTouchesTests {
	static func check(_ yes: Bool, _ name: String) { precondition(yes, name); print("PASS \(name)") }
	static func win(_ id: UInt32, pid: Int32, layer: Int = 0, _ x: Double, _ y: Double, _ w: Double, _ h: Double) -> OverlayCandidate {
		OverlayCandidate(id: id, pid: pid, layer: layer, frame: CGRect(x: x, y: y, width: w, height: h), onScreen: true)
	}

	static func main() {
		var clock = 100.0
		var focused: [Int32: UInt32] = [7: 1]
		var lookups = 0
		// Front to back: another app over the corner of window 1, a dropdown of app 7, then both windows of app 7.
		let screen = [win(9, pid: 8, 0, 0, 50, 50), win(5, pid: 7, layer: 101, 100, 100, 80, 80),
		              win(1, pid: 7, 0, 0, 400, 400), win(2, pid: 7, 500, 0, 400, 400)]
		func touches() -> WindowTouches {
			let t = WindowTouches(now: { clock })
			t.windows = { lookups += 1; return screen }
			t.focusedWindow = { focused[$0] }
			clock = 100
			t.listenForTests()
			t.observed(window: 1, pid: 7, at: 101)
			t.observed(window: 2, pid: 7, at: 101)
			return t
		}
		let inside = CGPoint(x: 200, y: 300)

		var t = touches()
		check(!t.touched(window: 1, since: 101, agent: "a"), "an unused window is current")
		t.input(isKey: false, pid: 0, window: 1, point: inside, at: 102)
		check(t.touched(window: 1, since: 101, agent: "a"), "input after the observation outdates it")
		check(t.touched(window: 1, since: 101, agent: "a"), "an outdated observation stays blocked, however often it is used")
		check(!t.touched(window: 2, since: 101, agent: "a"), "another window of the same app is not affected")
		check(!t.touched(window: 1, since: 103, agent: "a"), "a new observation clears the block")
		_ = { clock = 103 }()
		t.observed(window: 1, pid: 7, at: t.beginObservation(window: 1))
		check(!t.touched(window: 1, since: 103, agent: "a"), "the same input does not block the new observation")
		t.input(isKey: false, pid: 0, window: 1, point: inside, at: 104)
		check(t.touched(window: 1, since: 103, agent: "a"), "a second change blocks again")

		t = touches()
		t.input(isKey: false, pid: 0, window: 1, point: inside, at: 100.5)
		check(!t.touched(window: 1, since: 101, agent: "a"), "input before the observation is part of it")

		t = touches()
		clock = 105
		check(t.beginObservation(window: 1) == 105, "an observation starts when it is requested")
		t.input(isKey: false, pid: 0, window: 1, point: inside, at: 105.5)
		t.observed(window: 1, pid: 7, at: 105)
		check(t.touched(window: 1, since: 105, agent: "a"), "input while the window is being read counts")

		t = touches()
		t.input(isKey: false, pid: 0, window: 0, point: inside, at: 102)
		check(t.touched(window: 1, since: 101, agent: "a"), "an event without a window is matched by position")
		t = touches()
		t.input(isKey: false, pid: 0, window: 0, point: CGPoint(x: 20, y: 20), at: 102)
		check(!t.touched(window: 1, since: 101, agent: "a"), "a click on another app's window over this one does not count")
		t = touches()
		t.input(isKey: false, pid: 0, window: 5, point: CGPoint(x: 120, y: 120), at: 102)
		check(t.touched(window: 1, since: 101, agent: "a"), "a click in the window's dropdown counts")
		check(!t.touched(window: 2, since: 101, agent: "a"), "a dropdown over one window does not affect the other")
		t = touches()
		t.input(isKey: false, pid: 0, window: 9, point: CGPoint(x: 20, y: 20), at: 102)
		check(!t.touched(window: 1, since: 101, agent: "a"), "input in another app does not count")

		t = touches()
		t.input(isKey: true, pid: 7, window: 0, point: .zero, at: 102)
		check(t.touched(window: 1, since: 101, agent: "a") && !t.touched(window: 2, since: 101, agent: "a"), "a key counts for the focused window only")
		focused = [:]
		t = touches()
		t.input(isKey: true, pid: 7, window: 0, point: .zero, at: 102)
		check(!t.touched(window: 1, since: 101, agent: "a") && !t.touched(window: 2, since: 101, agent: "a"), "a key without a known window is not judged when its app has several")
		t = touches()
		t.windows = { [win(1, pid: 7, 0, 0, 400, 400), win(5, pid: 7, layer: 101, 0, 0, 80, 80)] }
		t.input(isKey: true, pid: 7, window: 0, point: .zero, at: 102)
		check(t.touched(window: 1, since: 101, agent: "a"), "it counts when that is the app's only window")
		focused = [7: 3]
		t = touches()
		t.input(isKey: true, pid: 7, window: 0, point: .zero, at: 102)
		check(!t.touched(window: 1, since: 101, agent: "a"), "a key in a window nobody observed does not count")

		// Events as a global monitor delivers them: the target process is the monitoring process itself.
		func monitored(_ type: CGEventType, window: UInt32, sender: Int64, deltaY: Int32 = 0, target: Int64 = Int64(getpid())) -> NSEvent {
			let event = type == .scrollWheel
				? CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: deltaY, wheel2: 0, wheel3: 0)!
				: type == .keyDown ? CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)!
				: CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: inside, mouseButton: .left)!
			event.location = inside
			event.setIntegerValueField(.eventSourceUnixProcessID, value: sender)
			event.setIntegerValueField(.eventTargetUnixProcessID, value: target)
			event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window))
			return NSEvent(cgEvent: event)!
		}
		focused = [7: 1]
		for (name, event) in [("click", monitored(.leftMouseDown, window: 1, sender: 0)), ("click by another program", monitored(.leftMouseDown, window: 1, sender: 4242)),
		                      ("scroll", monitored(.scrollWheel, window: 0, sender: 0, deltaY: -30)), ("key", monitored(.keyDown, window: 0, sender: 0))] {
			t = touches()
			t.frontmost = { 7 }
			t.handle(event, at: 102)
			check(t.touched(window: 1, since: 101, agent: "a"), "a monitored \(name) outdates the observation")
			check(!t.touched(window: 2, since: 101, agent: "a"), "a monitored \(name) leaves the other window alone")
		}
		for (name, event) in [("click", monitored(.leftMouseDown, window: 1, sender: Int64(getpid()))), ("key", monitored(.keyDown, window: 0, sender: Int64(getpid()))),
		                      ("resting finger", monitored(.scrollWheel, window: 0, sender: 0))] {
			t = touches()
			t.frontmost = { 7 }
			t.handle(event, at: 102)
			check(!t.touched(window: 1, since: 101, agent: "a"), "our own input or a scroll of nothing does not count: \(name)")
		}
		t = touches()
		t.frontmost = { 8 }
		t.handle(monitored(.keyDown, window: 0, sender: 0), at: 102)
		check(!t.touched(window: 1, since: 101, agent: "a"), "a key for another app in front does not count")

		t = touches()
		clock = 102
		t.acted(window: 1, agent: "a")
		check(!t.touched(window: 1, since: 101, agent: "a"), "an agent's own action does not outdate its observation")
		check(t.touched(window: 1, since: 101, agent: "b"), "another agent's action does")
		check(!t.touched(window: 1, since: 103, agent: "b"), "a new observation clears another agent's action")
		t.acted(window: 2, agent: nil)
		check(t.touched(window: 2, since: 101, agent: "a"), "an unnamed agent's action counts for a named one")
		check(!t.touched(window: 1, since: 101, agent: nil), "an unnamed caller is not blocked, since its own actions cannot be told apart")

		t = touches()
		t.input(isKey: false, pid: 0, window: 1, point: inside, at: 102)
		check(!t.touched(window: 1, since: 99, agent: "a"), "an observation from before listening started is not judged")
		check(!t.touched(window: 77, since: 101, agent: "a"), "an unknown window is not judged")

		t = touches()
		clock = 110
		t.willScroll(window: 1)
		t.input(isKey: false, replaced: true, pid: 0, window: 1, point: inside, at: 111)
		check(!t.touched(window: 1, since: 101, agent: "a"), "a utility's replacement of our own scroll does not count")
		t.input(isKey: false, replaced: true, pid: 0, window: 2, point: CGPoint(x: 600, y: 300), at: 111)
		check(t.touched(window: 2, since: 101, agent: "a"), "a program's scroll in another window counts")
		t.input(isKey: false, pid: 0, window: 1, point: inside, at: 111)
		check(t.touched(window: 1, since: 101, agent: "a"), "a hardware event right after our own scroll counts")
		t = touches()
		clock = 110
		t.willScroll(window: 1)
		t.input(isKey: false, replaced: true, pid: 0, window: 1, point: inside, at: 112)
		check(t.touched(window: 1, since: 101, agent: "a"), "a later scroll by another program counts")

		t = touches()
		lookups = 0
		for i in 0..<200 { t.input(isKey: false, pid: 0, window: 0, point: inside, at: 102 + Double(i) / 100) }
		check(t.touched(window: 1, since: 101, agent: "a"), "a long scroll counts")
		t = touches()
		t.observed(window: 2, pid: 7, at: 101)
		t.input(isKey: false, pid: 0, window: 1, point: inside, at: 102)
		t.input(isKey: false, pid: 0, window: 2, point: CGPoint(x: 600, y: 300), at: 102)
		_ = t.touched(window: 1, since: 101, agent: "a")
		lookups = 0
		for i in 0..<200 { t.input(isKey: false, pid: 0, window: 0, point: inside, at: 103 + Double(i) / 100) }
		check(t.touched(window: 1, since: 101, agent: "a") && lookups == 0, "no window lookups once every observed window has newer input")
		t.observed(window: 1, pid: 12, at: 101)
		check(!t.touched(window: 1, since: 101, agent: "a"), "a reused window id starts fresh")
	}
}
