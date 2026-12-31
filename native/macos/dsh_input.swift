import AppKit
import Foundation

enum DSHControlInput {
	case press
	case insert(String)
	case replace(String)

	// Only dispatch failures can authorize the old actionUnsupported fallback.
	// Keep an AX timeout after a mutation distinct from a failed preflight.
	func deliver(to element: AXUIElement, before: () throws -> Void) throws -> AXError {
		let access = AXAccess(deadline: .now + .milliseconds(650), timeout: 0.4, cancellation: CancellationLatch())
		defer { AXUIElementSetMessagingTimeout(element, 0) }
		let change: AXAccess.ElementChange
		switch self {
		case .press: change = .perform(element, action: "AXPress")
		case .insert(let text): change = .set(element, attribute: "AXSelectedText", value: text as CFString)
		case .replace(let text):
			try access.requireEnabled(element)
			guard try access.writable(element, "AXValue") == true else {
				throw NativeFailure(code: "NOT_WRITABLE", message: "The value is not writable")
			}
			change = .set(element, attribute: "AXValue", value: text as CFString)
		}
		var started = false
		do {
			try access.apply(change) {
				try before()
				started = true
			}
			return .success
		} catch let error as NativeFailure {
			guard started else { throw error }
			return error.accessibilityError.flatMap(AXError.init(rawValue:)) ?? .cannotComplete
		}
	}
}

// One instance per action. Only the selected window can receive events. There is no
// system-input or paste fallback after a failed or unconfirmed PID delivery.
final class DSHWindowInput {
	enum Key {
		case press(String, [String])
		case literal(String)
	}

	let route: WindowRoute
	private let poster = PIDEventPoster()
	private let verifyWindow: (WindowRoute) throws -> Void
	private let beforeInput: (Int) throws -> Void
	private let sink: ((CGEvent, Int32) -> Void)?
	private(set) var dispatched = false
	private(set) var clicks = 0

	init(route: WindowRoute, verifyWindow: @escaping (WindowRoute) throws -> Void = { try WindowPointerInput.validateWindow($0) },
		 beforeInput: @escaping (Int) throws -> Void, sink: ((CGEvent, Int32) -> Void)? = nil) {
		self.route = route
		self.verifyWindow = verifyWindow
		self.beforeInput = beforeInput
		self.sink = sink
	}

	func checkTarget() throws {
		try verifyWindow(route)
		try beforeInput(clicks)
	}

	func post(_ event: CGEvent, to pid: Int32) {
		switch event.type {
		case .mouseMoved: break // A tracking primer is not a click or scroll.
		case .leftMouseDown, .rightMouseDown, .otherMouseDown:
			clicks += 1
			dispatched = true
		default: dispatched = true
		}
		if let sink { sink(event, pid) }
		else { poster.post(event, to: pid) }
	}

	func stampWindow(_ event: CGEvent, pid: Int32, windowID: UInt32, point: WindowPoint) throws {
		try poster.stampWindow(event, pid: pid, windowID: windowID, point: point)
	}

	func stamp(_ event: CGEvent, field: UInt32, value: Int64) throws {
		try poster.stamp(event, field: field, value: value)
	}

	private func local(_ point: CGPoint) throws -> WindowPoint {
		let local = WindowPoint(x: point.x - route.bounds.x, y: point.y - route.bounds.y)
		try WindowPointerInput.validate(local, in: route)
		return local
	}

	// The synchronous socket worker transfers exclusive use to one task and joins it.
	// Never time out the join: a pressed button must be released before replying.
	private final class Gesture: @unchecked Sendable {
		let ready = DispatchSemaphore(value: 0)
		let run: () async throws -> Void
		var failure: Error?
		init(_ run: @escaping () async throws -> Void) { self.run = run }
	}

	private func perform(_ action: @escaping () async throws -> Void) throws {
		guard !Thread.isMainThread else {
			throw NativeFailure(code: "INPUT_BUSY", message: "Window gestures require a background worker")
		}
		let gesture = Gesture(action)
		Task.detached(priority: .userInitiated) {
			defer { gesture.ready.signal() }
			do { try await gesture.run() }
			catch { gesture.failure = error }
		}
		gesture.ready.wait()
		if let failure = gesture.failure { throw failure }
	}

	func click(at point: CGPoint, button: String, count: Int) throws {
		let target = try local(point)
		try perform { [self] in
			try await WindowPointerInput(poster: self).click(in: route, at: target, button: button, count: count)
		}
	}

	func scroll(at point: CGPoint, x: Int, y: Int) throws {
		guard let dx = Int32(exactly: x), let dy = Int32(exactly: y), dy != Int32.min else {
			throw RequestParameters.invalid("Scroll delta outside the supported pixel range")
		}
		try WindowPointerInput(poster: self).scroll(in: route, at: local(point), deltaLinesX: dx, deltaLinesY: -dy)
	}

	private func pointerEvent(_ type: CGEventType, at point: CGPoint, source: CGEventSource) throws -> CGEvent {
		try WindowPointerInput(poster: self).mouseEvent(source: source, route: route, screen: point, local: local(point),
			type: type, button: .left, clickState: type == .mouseMoved ? 0 : 1, subtype: type == .mouseMoved ? 3 : 0, group: nil)
	}

	func move(to point: CGPoint) throws {
		let move = try pointerEvent(.mouseMoved, at: point, source: CGEventSource.agentInput())
		try checkTarget()
		post(move, to: route.owner.pid)
		dispatched = true
	}

	// Tangu supplies a path rather than endpoints. Prebuild every release and use
	// DSH's own drag loop so cancellation releases at the last posted point.
	func drag(_ points: [CGPoint]) throws {
		guard (2...241).contains(points.count), let first = points.first else {
			throw RequestParameters.invalid("Drag requires 2 to 241 points")
		}
		let source = try CGEventSource.agentInput()
		let down = try pointerEvent(.leftMouseDown, at: first, source: source)
		let up = try pointerEvent(.leftMouseUp, at: first, source: source)
		let path = try points.dropFirst().map { point in
			try WindowPointerInput.DragStep(movement: pointerEvent(.leftMouseDragged, at: point, source: source),
				release: pointerEvent(.leftMouseUp, at: point, source: source))
		}
		try perform { [self] in
			try await WindowPointerInput.postDrag(down: down, initialRelease: up, path: path, interval: 0.008,
				validate: { _, _ in try self.checkTarget() },
				post: { event in self.post(event, to: self.route.owner.pid) })
		}
	}

	private func keyboard() -> KeyboardInput {
		let keyboard = KeyboardInput(post: { [self] event, pid in post(event, to: pid) }, textEventInterval: 0.00025)
		keyboard.preparePair = { [self] down, up in
			for event in [down, up] {
				try poster.stamp(event, field: 51, value: Int64(route.windowID))
				guard NSEvent(cgEvent: event)?.windowNumber == Int(route.windowID) else {
					throw NativeFailure(code: "KEYBOARD_WINDOW_UNAVAILABLE", message: "Could not bind a key to the requested window")
				}
			}
			try checkTarget()
		}
		return keyboard
	}

	// DSH treats CR, LF and Tab as physical keys. Only an explicit key action can send them.
	static func containsCommand(_ text: String, allowTextLayout: Bool = false) -> Bool {
		text.unicodeScalars.contains {
			if allowTextLayout && [9, 10, 13, 0x2028, 0x2029].contains($0.value) { return false }
			return $0.value < 0x20 || (0x7F...0x9F).contains($0.value) || $0.value == 0x2028 ||
				$0.value == 0x2029 || (0xF700...0xF8FF).contains($0.value)
		}
	}

	// Keep short drafts together and let long drafts stop between bounded payloads.
	// A single oversized grapheme (e.g. many combining marks) still fits by splitting
	// only that cluster at Unicode scalar boundaries. Never split a surrogate pair.
	static func textChunks(_ text: String) -> [String] {
		let limit = 32
		var chunks: [String] = []
		var chunk = ""
		var units = 0
		func append(_ fragment: String, units count: Int) {
			if units + count > limit {
				chunks.append(chunk)
				chunk = ""
				units = 0
			}
			chunk.append(fragment)
			units += count
		}
		for character in text {
			let fragment = String(character)
			let count = fragment.utf16.count
			if count <= limit { append(fragment, units: count) }
			else {
				for scalar in fragment.unicodeScalars { append(String(scalar), units: scalar.value > 0xFFFF ? 2 : 1) }
			}
		}
		if !chunk.isEmpty { chunks.append(chunk) }
		return chunks
	}

	func type(_ text: String) throws {
		try send([.literal(text)])
	}

	func send(_ keys: [Key]) throws {
		let keyboard = keyboard()
		// Resolve the full sequence before pressing its first key.
		let sends = try keys.map { key -> () throws -> Void in
			switch key {
			case let .press(name, modifiers):
				let press = try keyboard.resolvePress(name, modifiers: modifiers, to: route.owner.pid)
				return { try keyboard.post(press) }
			case let .literal(text):
				guard !text.isEmpty, !Self.containsCommand(text) else {
					throw RequestParameters.invalid("Window text must be nonempty literal text")
				}
				let input = try keyboard.resolveText(text, to: route.owner.pid)
				return { try keyboard.post(input) }
			}
		}
		for send in sends { try send() }
	}
}
