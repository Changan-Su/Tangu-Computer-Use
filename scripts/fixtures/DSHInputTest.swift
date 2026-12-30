import AppKit

// The fixture only records events. No application, window lookup, system delivery or clipboard.
enum DSHInputTest {
	private static func check(_ ok: Bool, _ label: String) throws {
		if !ok { throw NativeFailure(code: "TEST_FAILURE", message: label) }
	}

	private static func refused(_ code: String, _ action: () throws -> Void) throws {
		do { try action() }
		catch let failure as NativeFailure where failure.code == code { return }
		throw NativeFailure(code: "TEST_FAILURE", message: "Expected \(code)")
	}

	private static func unicode(_ event: CGEvent) -> [UInt16] {
		var units = [UInt16](repeating: 0, count: 64)
		var count = 0
		event.keyboardGetUnicodeString(maxStringLength: units.count, actualStringLength: &count, unicodeString: &units)
		return Array(units.prefix(count))
	}

	static func run() throws {
		let owner = ProcessIdentity(pid: Int32.max, startedSeconds: 42, startedMicroseconds: 1)
		let route = WindowRoute(owner: owner, windowID: 81531, bounds: WindowBounds(x: -350, y: 90, width: 300, height: 180))
		let point = CGPoint(x: -270, y: 150)
		var events: [CGEvent] = [], checks: [Int] = []
		var addressed = true, verified = false
		func make(stopAfter: Int? = nil) -> DSHWindowInput {
			events = []
			checks = []
			return DSHWindowInput(route: route, verifyWindow: { target in
				try check(target.owner == owner && target.windowID == route.windowID && target.bounds == route.bounds, "verified route")
				verified = true
			}, beforeInput: { clicks in
				try check(verified, "verify the window before each input check")
				verified = false
				checks.append(clicks)
				if let stopAfter, events.count >= stopAfter { throw NativeFailure(code: "NATIVE_CANCELLED", message: "Fixture") }
			}, sink: { event, pid in
				if pid != owner.pid || NSEvent(cgEvent: event)?.windowNumber != Int(route.windowID) { addressed = false }
				events.append(event)
			})
		}
		func pointer(_ types: [CGEventType], _ points: [CGPoint]? = nil) throws {
			try check(events.map(\.type) == types, "pointer sequence \(types)")
			try check(events.map(\.location) == (points ?? Array(repeating: point, count: types.count)), "pointer positions")
			try check(events.allSatisfy { $0.flags.isEmpty }, "unexpected pointer modifiers")
		}

		let triple = make()
		try triple.click(at: point, button: "left", count: 3)
		try pointer([.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp])
		try check(triple.dispatched && triple.clicks == 3 && checks == [0, 0, 1, 2], "recheck before each press")
		try check(events.map { $0.getIntegerValueField(.mouseEventClickState) } == [0, 1, 1, 2, 2, 3, 3], "click count")
		try make().click(at: point, button: "right", count: 1)
		try pointer([.mouseMoved, .rightMouseDown, .rightMouseUp])
		try make().click(at: point, button: "middle", count: 1)
		try pointer([.mouseMoved, .otherMouseDown, .otherMouseUp])
		let stopped = make(stopAfter: 1)
		try refused("NATIVE_CANCELLED") { try stopped.click(at: point, button: "left", count: 1) }
		try pointer([.mouseMoved])
		try check(!stopped.dispatched && stopped.clicks == 0, "primer is not a click")
		let once = make(stopAfter: 2) // The first down must still get its up.
		try refused("NATIVE_CANCELLED") { try once.click(at: point, button: "left", count: 2) }
		try pointer([.mouseMoved, .leftMouseDown, .leftMouseUp])
		try check(once.dispatched && once.clicks == 1, "one completed click before cancellation")

		for (x, y) in [(0, 0), (127, -450), (-80, 210)] {
			try make().scroll(at: point, x: x, y: y)
			try pointer([.mouseMoved, .scrollWheel])
			let wheel = events[1]
			try check(wheel.getIntegerValueField(.scrollWheelEventPointDeltaAxis1) == -y &&
				wheel.getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == x, "pixel wheel axes and signs")
		}
		let noWheel = make(stopAfter: 1)
		try refused("NATIVE_CANCELLED") { try noWheel.scroll(at: point, x: 0, y: 400) }
		try pointer([.mouseMoved])
		try check(!noWheel.dispatched, "scroll cancelled after the tracking primer")
		let move = make()
		try move.move(to: point)
		try pointer([.mouseMoved])
		try check(move.dispatched, "standalone move")
		let path = [point, CGPoint(x: -240, y: 122), CGPoint(x: -200, y: 175)]
		try make().drag(path)
		try pointer([.leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp], path + [path[2]])
		try refused("NATIVE_CANCELLED") { try make(stopAfter: 2).drag(path) }
		try pointer([.leftMouseDown, .leftMouseDragged, .leftMouseUp], [point, path[1], path[1]])
		try refused("INVALID_ARGUMENT") { try make().drag(path + [.zero]) }
		try check(events.isEmpty, "invalid path must fail before mouse down")

		let text = String(repeating: "abcdefghijklmnopqrstuvwxyz👩🏽‍💻e\u{301}中文", count: 3)
		try make().type(text)
		try check(events.count > 2 && events.count.isMultiple(of: 2), "multiple text pairs")
		try check(unicode(events[0]).count == 26, "do not split the emoji across the 32-unit boundary")
		let longCluster = "a" + String(repeating: "\u{301}", count: 64) + "🎼"
		let chunks = DSHWindowInput.textChunks(longCluster)
		try check(chunks.map { $0.utf16.count } == [32, 32, 3] && chunks.joined().utf16.elementsEqual(longCluster.utf16), "oversized cluster")
		var received: [UInt16] = []
		for index in stride(from: 0, to: events.count, by: 2) {
			let down = events[index], up = events[index + 1]
			let chunk = unicode(down)
			try check(down.type == .keyDown && up.type == .keyUp && down.flags.isEmpty && up.flags.isEmpty &&
				chunk == unicode(up), "balanced Unicode pair")
			try check((1...32).contains(chunk.count) && Array(String(decoding: chunk, as: UTF16.self).utf16) == chunk, "intact UTF-16 chunk")
			received += chunk
		}
		try check(received == Array(text.utf16), "exact text including combining characters")
		try refused("NATIVE_CANCELLED") { try make(stopAfter: 1).type(text) }
		try check(events.map(\.type) == [.keyDown, .keyUp], "stop between text pairs")

		let chord = DSHWindowInput.Key.press("a", ["command", "shift"])
		try make().send([chord])
		try check(events.map { $0.getIntegerValueField(.keyboardEventKeycode) } == [55, 56, 0, 0, 56, 55], "release chord in reverse order")
		try check(events[2].flags == [.maskCommand, .maskShift] && events.last?.flags == [], "balanced modifiers")
		try refused("NATIVE_CANCELLED") { try make(stopAfter: 2).send([chord]) }
		try check(events.map { $0.getIntegerValueField(.keyboardEventKeycode) } == [55, 56, 56, 55] && events.last?.flags == [], "release held modifiers on cancellation")
		for invalid in ["", "\r", "\n", "\t", "\u{0}", "\u{85}", "\u{2028}", "\u{F700}"] {
			try refused("INVALID_ARGUMENT") { try make().send([chord, .literal(invalid)]) }
			try check(events.isEmpty, "control text must reject the complete sequence")
		}
		try refused("INVALID_ARGUMENT") { try make().send([.literal("ok"), .press("unknown-key", [])]) }
		try check(events.isEmpty && addressed, "invalid sequence or wrong target PID/window")
		print("PASS DSH window input, balanced releases and cancellation")
	}
}
