import AppKit

/// When a window that an agent has observed was last used by anyone else: the user, another
/// program, or another agent. An action compares that time with the time of its observation, so
/// a new observation clears the block without any reset.
///
/// Reads only the event type, the window and the time. Key codes, characters and pointer
/// positions are never stored, written to disk or logged.
///
/// Not seen: input that another process sends straight to the target process, content that
/// changes by itself, and input while a password field blocks global event monitors. A click
/// that arrives within a few milliseconds of the check can be missed.
final class WindowTouches {
	static let shared = WindowTouches()
	/// Stop listening after this long without an observation or an action.
	static let lifetime: TimeInterval = 30 * 60
	private static let maxWindows = 64
	private static let events: NSEvent.EventTypeMask = [
		.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
		.scrollWheel, .magnify, .keyDown,
	]

	private struct Watch {
		let pid: Int32
		var observedAt: TimeInterval
		var inputAt: TimeInterval?
		var agents: [String: TimeInterval] = [:]
	}

	/// The window of a process that receives its key events. nil = the process did not say.
	var focusedWindow: (Int32) -> UInt32? = { _ in nil }
	/// On-screen windows, front to back.
	var windows: () -> [OverlayCandidate] = { [] }

	private let queue = DispatchQueue(label: "forsion.window-touches")
	private let now: () -> TimeInterval
	private var watches: [UInt32: Watch] = [:]
	private var listeningSince: TimeInterval?
	private var lastUse: TimeInterval = 0
	private var ownScroll = -TimeInterval.infinity
	private var ownOther = -TimeInterval.infinity
	private var monitor: Any? // main thread only

	init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) { self.now = now }

	/// Call before reading the window, so that input during the read counts as later than it.
	func beginObservation(window: UInt32) -> TimeInterval {
		if queue.sync(execute: { listeningSince }) == nil, NSApp?.isRunning == true, !Thread.isMainThread {
			let ready = DispatchSemaphore(value: 0)
			DispatchQueue.main.async { [self] in install(); ready.signal() }
			_ = ready.wait(timeout: .now() + 0.5)
		}
		return queue.sync {
			let start = now()
			watches[window]?.observedAt = start
			return start
		}
	}

	func observed(window: UInt32, pid: Int32, at time: TimeInterval) {
		guard window != 0 else { return }
		queue.sync {
			lastUse = now()
			// A window id can be reused by another process.
			if watches[window]?.pid != pid { watches[window] = Watch(pid: pid, observedAt: time) }
			if watches.count > Self.maxWindows, let oldest = watches.min(by: { $0.value.observedAt < $1.value.observedAt }) { watches[oldest.key] = nil }
		}
	}

	/// `agent` sent input to this window. Without a name, its own later actions would look like someone else's.
	func acted(window: UInt32, agent: String?) {
		guard let agent else { return }
		queue.sync {
			lastUse = now()
			watches[window]?.agents[agent] = lastUse
		}
	}

	/// Did anyone other than `agent` use this window after `time`? false also means "cannot tell".
	func touched(window: UInt32, since time: TimeInterval, agent: String?) -> Bool {
		queue.sync {
			lastUse = now()
			guard let watch = watches[window] else { return false }
			if let agent, watch.agents.contains(where: { $0.key != agent && $0.value >= time }) { return true }
			guard let listeningSince, listeningSince <= time, let inputAt = watch.inputAt else { return false }
			return inputAt >= time
		}
	}

	/// Call before this process posts an event at the HID tap.
	func willPost(_ type: CGEventType) {
		queue.sync { if type == .scrollWheel { ownScroll = now() } else { ownOther = now() } }
	}

	/// Mouse and keyboard utilities can replace an event with their own. A smooth-scrolling utility turns one posted
	/// scroll into about a second of new ones. Shortly after this process posted, events from another process may be such
	/// replacements. Hardware events name no source process and always count.
	func mayBeReplacement(isScroll: Bool, source: Int64, at time: TimeInterval) -> Bool {
		guard source != 0 else { return false }
		return queue.sync { isScroll ? time - ownScroll < 1.5 : time - ownOther < 0.2 }
	}

	/// One input event from outside this process. `pid` and `window` are 0 when the event does not name them.
	func input(isKey: Bool, pid: Int32, window: UInt32, point: CGPoint, at time: TimeInterval) {
		queue.async { [self] in
			// A long scroll sends many events. Look a window up only until it has input after its latest observation.
			let open = watches.filter { (pid == 0 || $0.value.pid == pid) && ($0.value.inputAt ?? -1) < $0.value.observedAt }
			guard !open.isEmpty else { return }
			for id in Self.targets(among: open.mapValues(\.pid), isKey: isKey, pid: pid, window: window, point: point, windows: windows, focusedWindow: focusedWindow) {
				watches[id]!.inputAt = time
			}
		}
	}

	/// Which observed windows an event reaches. A click in a menu or dropdown reaches the window whose screenshot shows it.
	/// ponytail: a sheet is a separate window on the same layer and is not matched to its parent.
	static func targets(among observed: [UInt32: Int32], isKey: Bool, pid: Int32, window: UInt32, point: CGPoint,
	                    windows: () -> [OverlayCandidate], focusedWindow: (Int32) -> UInt32?) -> [UInt32] {
		if observed[window] != nil { return [window] }
		if isKey {
			guard pid != 0 else { return [] }
			// The process got the key but does not name a window: any of its observed windows may have changed.
			guard let focused = window != 0 ? window : focusedWindow(pid) else { return Array(observed.keys) }
			return observed[focused] != nil ? [focused] : []
		}
		let candidates = windows()
		let hit = window != 0 ? window : topWindow(at: point, candidates: candidates, helperPid: getpid())?.id
		return observed.keys.filter { id in
			guard let hit, let target = candidates.first(where: { $0.id == id }) else { return false }
			return pointerWindowId(target: target, candidates: candidates, at: point) == hit
		}
	}

	private func install() {
		guard monitor == nil else { return }
		monitor = NSEvent.addGlobalMonitorForEvents(matching: Self.events) { [self] event in
			let source = event.cgEvent
			let sender = source?.getIntegerValueField(.eventSourceUnixProcessID) ?? 0
			guard sender != Int64(getpid()), !mayBeReplacement(isScroll: event.type == .scrollWheel, source: sender, at: event.timestamp) else { return }
			// A resting finger sends scroll events that scroll nothing.
			if event.type == .scrollWheel && event.scrollingDeltaX == 0 && event.scrollingDeltaY == 0 { return }
			input(isKey: event.type == .keyDown,
			      pid: Int32(truncatingIfNeeded: source?.getIntegerValueField(.eventTargetUnixProcessID) ?? 0),
			      window: UInt32(truncatingIfNeeded: event.type == .keyDown ? Int64(max(0, event.windowNumber)) : source?.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent) ?? 0),
			      point: source?.location ?? .zero, at: event.timestamp)
		}
		guard monitor != nil else { return }
		queue.sync { listeningSince = now(); lastUse = now() }
		scheduleStop(after: Self.lifetime)
	}

	private func scheduleStop(after delay: TimeInterval) {
		DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [self] in
			let left = queue.sync { lastUse + Self.lifetime - now() }
			if left > 0 { return scheduleStop(after: left) }
			if let monitor { NSEvent.removeMonitor(monitor) }
			monitor = nil
			queue.sync { listeningSince = nil; watches = [:] }
		}
	}

	/// Tests drive `input` directly and have no event monitor.
	func listenForTests() { queue.sync { listeningSince = now() } }
}
