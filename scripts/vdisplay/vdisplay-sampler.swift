// 虚拟屏探针的采样器(见 docs/probes/virtual-display/)。不要任何隐私权限:只读 CGWindowList 的位置、
// NSWorkspace 的前台 App、指针位置、键鼠空闲秒数和在线屏列表。窗口标题要录屏权限,这里不读。
//
//   vdisplay-sampler snapshot              打一行 JSON:在线屏、所有屏上窗口(属主、pid、窗口号、layer、位置)、前台、指针、空闲
//   vdisplay-sampler stream [--interval-ms 10]
//       每 interval 打一行 {t,f,x,y,ih,ic,nd,lk[,w]}:lk = 屏幕锁着,f = 前台 pid,x/y = 指针(全局点、左上角原点),
//       ih / ic = HID 层 / 合并会话层的「距上一次任意键鼠输入」秒数,nd = 在线屏数,w = 盯着的窗口的位置。
//       另外有事件行 {t,ev:"activate",pid} / {t,ev:"space"}(NSWorkspace 通知)。
//       stdin 命令(一行一条):watch <窗口号> / unwatch / snap <tag> / warp <x> <y> / quit。stdin 关了就退出。
//
// 前台 pid 靠 NSWorkspace 的通知更新,所以采样跑在主 run loop 的定时器上,不能是 usleep 循环。
import AppKit
import CoreGraphics

setvbuf(stdout, nil, _IOLBF, 0)

func nowMs() -> Double { (Date().timeIntervalSince1970 * 1000 * 10).rounded() / 10 }

func emit(_ object: [String: Any]) {
	guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
		let text = String(data: data, encoding: .utf8) else { return }
	print(text)
	fflush(stdout)
}

func rectPayload(_ r: CGRect) -> [String: Double] { ["x": r.minX, "y": r.minY, "w": r.width, "h": r.height] }

let anyInput = CGEventType(rawValue: ~0)!
func idleSeconds(_ state: CGEventSourceStateID) -> Double {
	(CGEventSource.secondsSinceLastEventType(state, eventType: anyInput) * 1000).rounded() / 1000
}

func activeDisplays() -> [CGDirectDisplayID] {
	var ids = [CGDirectDisplayID](repeating: 0, count: 32)
	var count: UInt32 = 0
	guard CGGetActiveDisplayList(32, &ids, &count) == .success else { return [] }
	return Array(ids.prefix(Int(count)))
}

func displayPayload(_ id: CGDirectDisplayID) -> [String: Any] {
	var out: [String: Any] = ["id": Int(id), "main": CGDisplayIsMain(id) != 0, "builtin": CGDisplayIsBuiltin(id) != 0, "bounds": rectPayload(CGDisplayBounds(id))]
	if let mode = CGDisplayCopyDisplayMode(id) {
		out["scale"] = mode.width > 0 ? Double(mode.pixelWidth) / Double(mode.width) : 0
	}
	return out
}

func mouse() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }

/// 屏幕锁着没有(锁着的时候窗口挪不动、物理输入也到不了 App,这段时间的数据不算)
func screenLocked() -> Bool {
	(CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false
}

func windows() -> [[String: Any]] {
	let entries = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
	return entries.compactMap { entry in
		guard let number = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue,
			let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
			let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
			let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else { return nil }
		return [
			"n": number, "pid": pid, "owner": (entry[kCGWindowOwnerName as String] as? String) ?? "",
			"layer": (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
			"alpha": (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1,
			"b": [bounds.minX, bounds.minY, bounds.width, bounds.height],
		]
	}
}

func snapshot(tag: String) -> [String: Any] {
	let p = mouse()
	return [
		"t": nowMs(), "ev": "snap", "tag": tag,
		"displays": activeDisplays().map(displayPayload),
		"windows": windows(),
		"f": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
		"x": p.x, "y": p.y, "ih": idleSeconds(.hidSystemState), "ic": idleSeconds(.combinedSessionState), "lk": screenLocked() ? 1 : 0,
	]
}

func windowBounds(_ id: Int) -> [Double]? {
	// 不用 CGWindowListCreateDescriptionFromArray:它要的是裸 CGWindowID 数组,传 NSNumber 数组拿不到东西(第一版 step 3 就是这样全空)
	let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(id)) as? [[String: Any]]
	guard let entry = list?.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.intValue == id }), let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
		let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else { return nil }
	let onscreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
	return [bounds.minX, bounds.minY, bounds.width, bounds.height, onscreen ? 1 : 0]
}

let argv = Array(CommandLine.arguments.dropFirst())
let mode = argv.first ?? "snapshot"

if mode == "snapshot" {
	emit(snapshot(tag: argv.count > 1 ? argv[1] : ""))
	exit(0)
}

guard mode == "stream" else {
	FileHandle.standardError.write("unknown mode \(mode)\n".data(using: .utf8)!)
	exit(64)
}

let interval = (argv.firstIndex(of: "--interval-ms").flatMap { argv.indices.contains($0 + 1) ? Double(argv[$0 + 1]) : nil } ?? 10) / 1000
var watched: Int?

let center = NSWorkspace.shared.notificationCenter
center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
	let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
	emit(["t": nowMs(), "ev": "activate", "pid": Int(app?.processIdentifier ?? -1)])
}
center.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { _ in
	emit(["t": nowMs(), "ev": "space"])
}

let timer = Timer(timeInterval: interval, repeats: true) { _ in
	let p = mouse()
	var line: [String: Any] = [
		"t": nowMs(), "f": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
		"x": p.x, "y": p.y, "ih": idleSeconds(.hidSystemState), "ic": idleSeconds(.combinedSessionState),
		"nd": activeDisplays().count, "lk": screenLocked() ? 1 : 0,
	]
	if let watched { line["w"] = windowBounds(watched) ?? NSNull() }
	emit(line)
}
RunLoop.main.add(timer, forMode: .common)

Thread.detachNewThread {
	while let raw = readLine() {
		let parts = raw.split(separator: " ").map(String.init)
		DispatchQueue.main.async {
			switch parts.first ?? "" {
			case "watch": watched = parts.count > 1 ? Int(parts[1]) : nil
			case "unwatch": watched = nil
			case "snap": emit(snapshot(tag: parts.count > 1 ? parts[1] : ""))
			case "warp":
				if parts.count > 2, let x = Double(parts[1]), let y = Double(parts[2]) {
					let code = CGWarpMouseCursorPosition(CGPoint(x: x, y: y))
					CGAssociateMouseAndMouseCursorPosition(1)
					emit(["t": nowMs(), "ev": "warp", "code": Int(code.rawValue), "x": x, "y": y])
				}
			case "quit": exit(0)
			default: break
			}
		}
	}
	DispatchQueue.main.async { exit(0) }
}

RunLoop.main.run()
