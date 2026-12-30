import AppKit

/// When a window that an agent has observed was last used by anyone else: the user, another
/// program, or another agent. An action compares that time with the time of its observation, so
/// a new observation clears the block without any reset.
///
/// Keeps only the window, its process and the time, in memory. The pointer position is used once to
/// find the window. Key codes and characters are never read, and nothing is written to disk or logged.
///
/// Not seen: input that another process sends straight to the target process, content that
/// changes by itself, and input while a password field blocks global event monitors. Input within
/// a few milliseconds of the check can be missed, the same as input just after it.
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
		/// The observation that started this watch. Input before it is not known.
		let since: TimeInterval
		var observedAt: TimeInterval
		var inputAt: TimeInterval?
		var agents: [String: TimeInterval] = [:]
	}

	/// The process in front, which receives the keys. Called on the main thread.
	var frontmost: () -> Int32 = { NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0 }
	/// The window of a process that receives its key events. nil = the process did not say.
	var focusedWindow: (Int32) -> UInt32? = { _ in nil }
	/// On-screen windows, front to back.
	var windows: () -> [OverlayCandidate] = { [] }

	private let queue = DispatchQueue(label: "forsion.window-touches")
	private let now: () -> TimeInterval
	private var watches: [UInt32: Watch] = [:]
	private var listeningSince: TimeInterval?
	private var lastUse: TimeInterval = 0
	/// `last` = when its latest replacement event arrived.
	private var ownScroll: (window: UInt32, at: TimeInterval, last: TimeInterval)?
	/// Set in the process that runs the main event loop. Without that loop no monitor reports anything.
	var listens = false
	private var monitor: Any? // main thread only

	init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) { self.now = now }

	/// Call before reading the window, so that input during the read counts as later than it.
	func beginObservation(window: UInt32, pid: Int32? = nil) -> TimeInterval {
		if queue.sync(execute: { listeningSince }) == nil, listens, !Thread.isMainThread {
			let ready = DispatchSemaphore(value: 0)
			DispatchQueue.main.async { [self] in install(); ready.signal() }
			_ = ready.wait(timeout: .now() + 0.5)
		}
		return queue.sync {
			let start = now()
			if window != 0, let pid, pid > 0 { watch(window, pid: pid, at: start) }
			watches[window]?.observedAt = start
			return start
		}
	}

	func observed(window: UInt32, pid: Int32, at time: TimeInterval) {
		guard window != 0 else { return }
		queue.sync { watch(window, pid: pid, at: time) }
	}

	/// Already on the event queue. A window id can be reused by another process.
	private func watch(_ window: UInt32, pid: Int32, at time: TimeInterval) {
		lastUse = now()
		if watches[window]?.pid != pid { watches[window] = Watch(pid: pid, since: time, observedAt: time) }
		if watches.count > Self.maxWindows, let oldest = watches.min(by: { $0.value.observedAt < $1.value.observedAt }) { watches[oldest.key] = nil }
	}

	/// `agent` sent input to this window.
	func acted(window: UInt32, agent: String?) {
		queue.sync {
			lastUse = now()
			watches[window]?.agents[agent ?? ""] = lastUse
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

	/// Would `touched` know about all input since `time`? Not before the monitor or the watch of this window started. A watch
	/// starts over when it was dropped for newer windows, or when another process has the window id.
	func knows(window: UInt32, since time: TimeInterval) -> Bool {
		queue.sync { watches[window].map { $0.since <= time } == true && listeningSince.map { $0 <= time } == true }
	}

	/// Call before posting a scroll at the HID tap. A smooth-scrolling utility replaces it with about a second of its own
	/// scroll events. Those must not count as someone else using this window. They follow at once and without a pause, so
	/// a scroll after a pause counts. Another program's scroll that overlaps ours cannot be told apart and does not count.
	func willScroll(window: UInt32) { queue.sync { let start = now(); ownScroll = (window, start, start) } }
	private static let replacementPause: TimeInterval = 0.25

	/// Record a monitored event. Input that this process posted is skipped.
	func handle(_ event: NSEvent, at time: TimeInterval) {
		let source = event.cgEvent
		let sender = source?.getIntegerValueField(.eventSourceUnixProcessID) ?? 0
		guard sender != Int64(getpid()) else { return }
		// eventTargetUnixProcessID is always this process here, because this process is the one that monitors. A pointer
		// event names the window it is for. A key goes to the app in front.
		if event.type == .keyDown { return input(isKey: true, pid: frontmost(), window: 0, point: .zero, at: time) }
		// A resting finger sends scroll events that scroll nothing.
		if event.type == .scrollWheel && event.scrollingDeltaX == 0 && event.scrollingDeltaY == 0 { return }
		// This field is 0 for a scroll. The event's window number names the window for both.
		let named = source?.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent) ?? 0
		input(isKey: false, replaced: event.type == .scrollWheel && sender != 0, pid: 0,
		      window: UInt32(truncatingIfNeeded: named != 0 ? named : Int64(max(0, event.windowNumber))), point: source?.location ?? .zero, at: time)
	}

	/// One input event from outside this process. `pid` = the app that receives a key, 0 for a pointer event.
	/// `window` is 0 when the event does not name one.
	/// `replaced` = a scroll that names another process as its source. Hardware names none.
	func input(isKey: Bool, replaced: Bool = false, pid: Int32, window: UInt32, point: CGPoint, at time: TimeInterval) {
		queue.async { [self] in
			// A long scroll sends many events. Look a window up only until it has input after its latest observation.
			let open = watches.filter { (pid == 0 || $0.value.pid == pid) && ($0.value.inputAt ?? -1) < $0.value.observedAt }
			guard !open.isEmpty else { return }
			for id in Self.targets(among: open.mapValues(\.pid), isKey: isKey, pid: pid, window: window, point: point, windows: windows, focusedWindow: focusedWindow) {
				if replaced, let own = ownScroll, own.window == id, time - own.at < 1.5, time - own.last < Self.replacementPause {
					ownScroll?.last = time
					continue
				}
				watches[id]!.inputAt = time
				lastUse = now()
			}
		}
	}

	/// Which observed windows an event reaches. A click in a menu or dropdown reaches the window whose screenshot shows it.
	/// A sheet is a separate window on the same layer and is not matched to its parent.
	static func targets(among observed: [UInt32: Int32], isKey: Bool, pid: Int32, window: UInt32, point: CGPoint,
	                    windows: () -> [OverlayCandidate], focusedWindow: (Int32) -> UInt32?) -> [UInt32] {
		if !isKey, observed[window] != nil { return [window] }
		if isKey {
			guard pid != 0 else { return [] }
			// When the app does not answer, its front window is the one that takes keys.
			let focused = focusedWindow(pid) ?? windows().first { $0.pid == pid && $0.layer == 0 }?.id
			return focused.map { observed[$0] != nil ? [$0] : [] } ?? []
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
			handle(event, at: event.timestamp)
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
