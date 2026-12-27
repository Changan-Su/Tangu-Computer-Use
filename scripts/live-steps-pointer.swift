// Prints "x y window" whenever the pointer moves: its place in global points and the id of the topmost window there.
// live-steps-native.check.mjs uses it to judge the helper's userInput answer without asking the helper.
import AppKit
setvbuf(stdout, nil, _IOLBF, 0)
var last = CGPoint(x: -1, y: -1)
while getppid() != 1 {
	let point = CGEvent(source: nil)?.location ?? .zero
	if point != last {
		last = point
		let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
		let top = rows.first { row in
			guard let box = row[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: box), frame.contains(point),
				(row[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { return false }
			// Clicks pass through what is drawn above every app: the menu bar, a screenshot tool's layer, the drawn pointer,
			// the helper's own overlays.
			return (row[kCGWindowLayer as String] as? Int ?? 0) < 24 && row[kCGWindowOwnerName as String] as? String != "tangu-computer-use"
		}
		print(Int(point.x.rounded()), Int(point.y.rounded()), top?[kCGWindowNumber as String] as? Int ?? 0)
	}
	usleep(8_000)
}
