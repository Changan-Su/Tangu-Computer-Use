import CoreGraphics
import Foundation

/// One window-server row. A stored ScreenCaptureKit window carries the frame and visibility it had when it was
/// listed, so these are the fields that must still match before that window may be used again.
struct WindowRow: Hashable {
	let id: UInt32
	let pid: Int32
	let layer: Int
	let frame: CGRect
	let onScreen: Bool

	func hash(into hasher: inout Hasher) { hasher.combine(id) }

	/// nil when a field is missing: an incomplete row cannot prove that nothing changed.
	init?(_ entry: [String: Any]) {
		guard let id = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
			let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
			let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue,
			let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
			let frame = CGRect(dictionaryRepresentation: bounds) else { return nil }
		self.init(id: id, pid: pid, layer: layer, frame: frame, onScreen: (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false)
	}

	init(id: UInt32, pid: Int32, layer: Int, frame: CGRect, onScreen: Bool) {
		self.id = id
		self.pid = pid
		self.layer = layer
		self.frame = frame
		self.onScreen = onScreen
	}
}

/// Window-server state read just before ScreenCaptureKit listed every window. Listing takes most of a second;
/// reading this takes milliseconds.
struct WindowSnapshot {
	let rows: [WindowRow]
	let displays: [CGRect]
}

enum WindowCatalogPolicy {
	/// The snapshot comparison decides reuse. The age limit only bounds how long the list is trusted for anything
	/// the window server does not report.
	static let maxAge: TimeInterval = 10

	/// A capture draws the target and windows of the same process above it, so only that process has to be unchanged.
	static func reusable(pid: Int32, stored: WindowSnapshot, current: WindowSnapshot, age: TimeInterval) -> Bool {
		guard age >= 0, age < maxAge, stored.displays == current.displays else { return false }
		let before = Set(stored.rows.filter { $0.pid == pid })
		return !before.isEmpty && before == Set(current.rows.filter { $0.pid == pid })
	}

	/// Whether listing windows could add a root that Accessibility left out. The conditions match the filter that is
	/// applied to the ScreenCaptureKit list afterwards.
	static func mayHaveUnlistedWindow(pid: Int32, rows: [WindowRow], known: Set<UInt32>, observed: (UInt32) -> Bool) -> Bool {
		rows.contains { row in
			row.pid == pid && row.layer == 0 && row.frame.width >= 100 && row.frame.height >= 80
				&& !known.contains(row.id) && (!row.onScreen || observed(row.id))
		}
	}
}

/// How many times the current thread listed every window, and how long that took. An action runs on one thread,
/// so the difference across it belongs to that action and not to a live view running beside it.
enum WindowListingMeter {
	private static let key = "tangu.window-listing"

	static var current: (count: Int, milliseconds: Double) {
		(Thread.current.threadDictionary[key] as? (count: Int, milliseconds: Double)) ?? (0, 0)
	}

	static func add(count: Int, milliseconds: Double) {
		let now = current
		Thread.current.threadDictionary[key] = (count: now.count + count, milliseconds: now.milliseconds + milliseconds)
	}
}
