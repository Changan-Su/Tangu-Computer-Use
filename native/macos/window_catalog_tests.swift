import CoreGraphics
import Foundation

@main struct WindowCatalogTests {
	static func main() throws {
		func check(_ yes: Bool, _ name: String) { precondition(yes, name); print("PASS \(name)") }
		func row(_ id: UInt32, pid: Int32 = 10, layer: Int = 0, x: CGFloat = 0, width: CGFloat = 400, onScreen: Bool = true) -> WindowRow {
			WindowRow(id: id, pid: pid, layer: layer, frame: CGRect(x: x, y: 0, width: width, height: 300), onScreen: onScreen)
		}
		let displays = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
		func snapshot(_ rows: [WindowRow], _ screens: [CGRect]? = nil) -> WindowSnapshot { WindowSnapshot(rows: rows, displays: screens ?? displays) }
		func reusable(_ stored: WindowSnapshot, _ current: WindowSnapshot, age: TimeInterval = 1, pid: Int32 = 10) -> Bool {
			WindowCatalogPolicy.reusable(pid: pid, stored: stored, current: current, age: age)
		}
		let base = snapshot([row(1), row(2, pid: 20)])

		check(reusable(base, snapshot([row(2, pid: 20), row(1)])), "an unchanged process reuses the list, whatever the order")
		check(reusable(base, snapshot([row(1), row(2, pid: 20, x: 50), row(3, pid: 30)])), "another process moving or opening a window does not matter")
		check(!reusable(base, snapshot([row(1, x: 1), row(2, pid: 20)])), "a moved window needs a new list")
		check(!reusable(base, snapshot([row(1, width: 401), row(2, pid: 20)])), "a resized window needs a new list")
		check(!reusable(base, snapshot([row(1, onScreen: false), row(2, pid: 20)])), "a window that left the screen needs a new list")
		check(!reusable(base, snapshot([row(1, layer: 3), row(2, pid: 20)])), "a window on another layer needs a new list")
		check(!reusable(base, snapshot([row(1), row(4, layer: 101), row(2, pid: 20)])), "a new pop-up needs a new list")
		check(!reusable(base, snapshot([row(2, pid: 20)])), "a closed window needs a new list")
		check(!reusable(base, snapshot([row(1), row(2, pid: 20)], displays + [CGRect(x: 1440, y: 0, width: 800, height: 600)])), "another display needs a new list")
		check(!reusable(base, base, age: WindowCatalogPolicy.maxAge), "an old list is not reused")
		check(!reusable(base, base, age: -1), "a list from the future is not reused")
		check(!reusable(base, base, pid: 99), "a process that was not listed is not reused")

		func unlisted(_ rows: [WindowRow], known: Set<UInt32> = [], observed: Set<UInt32> = []) -> Bool {
			WindowCatalogPolicy.mayHaveUnlistedWindow(pid: 10, rows: rows, known: known, observed: observed.contains)
		}
		check(unlisted([row(1), row(5, onScreen: false)], known: [1]), "an off-Space window that Accessibility omits is looked up")
		check(!unlisted([row(1), row(5, onScreen: false)], known: [1, 5]), "a window Accessibility already gave is not looked up")
		check(!unlisted([row(1), row(6)], known: [1]), "an onscreen window that was never observed is not looked up")
		check(unlisted([row(1), row(6)], known: [1], observed: [6]), "a window observed before stays visible during a Space change")
		check(!unlisted([row(5, layer: 25, onScreen: false), row(7, width: 40, onScreen: false), row(8, pid: 20, onScreen: false)]), "menu-bar items, tiny windows and other processes are not looked up")

		let entry: [String: Any] = [
			kCGWindowNumber as String: 7, kCGWindowOwnerPID as String: 10, kCGWindowLayer as String: 0,
			kCGWindowBounds as String: ["X": 5, "Y": 6, "Width": 400, "Height": 300], kCGWindowIsOnscreen as String: true,
		]
		check(WindowRow(entry) == WindowRow(id: 7, pid: 10, layer: 0, frame: CGRect(x: 5, y: 6, width: 400, height: 300), onScreen: true), "a window-server entry is read")
		check(WindowRow(entry.filter { $0.key != kCGWindowIsOnscreen as String })?.onScreen == false, "a missing onscreen flag means offscreen")
		check(WindowRow(entry.filter { $0.key != kCGWindowBounds as String }) == nil, "an entry without bounds is not a row")

		let start = WindowListingMeter.current
		WindowListingMeter.add(count: 1, milliseconds: 5)
		let done = DispatchSemaphore(value: 0)
		Thread.detachNewThread { WindowListingMeter.add(count: 9, milliseconds: 9); done.signal() }
		done.wait()
		check(WindowListingMeter.current.count - start.count == 1, "a listing on another thread is not counted here")
	}
}
