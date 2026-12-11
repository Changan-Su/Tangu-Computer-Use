// 虚拟屏的持有进程(虚拟屏探针用,见 docs/probes/virtual-display/)。
// 用私有的 CGVirtualDisplay(DeskPad / BetterDisplay 用的那个)建一块看不见的屏,活多久由本进程决定:
// 进程一退(正常退出、被杀、崩溃),WindowServer 就把这块屏收掉。
//
//   swiftc -O -import-objc-header scripts/vdisplay/CGVirtualDisplayPrivate.h scripts/vdisplay/vdisplay-owner.swift -o <out>/vdisplay-owner
//   <out>/vdisplay-owner [--ttl 90] [--width 1280] [--height 800] [--hidpi 1] [--place corner|none] [--serial 1]
//
// 自己会退:--ttl 秒到了、stdin 关了(父进程退出 / 关管道)、收到 SIGTERM / SIGINT / SIGHUP,
// 先放掉屏、等它从在线屏列表里消失(最多 3 秒)再退,保证不会留下一块看不见的屏。
// 只在 stdout 打 JSON 行:created / placement / ready / destroyed / error。坐标一律全局点、左上角原点(CGDisplayBounds)。
// 不需要任何隐私权限(辅助功能 / 录屏 / 输入监控都不要)。
import CoreGraphics
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

func emit(_ object: [String: Any]) {
	var line = object
	line["t"] = nowMs()
	guard let data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]),
		let text = String(data: data, encoding: .utf8) else { return }
	print(text)
	fflush(stdout)
}

func rectPayload(_ r: CGRect) -> [String: Double] { ["x": r.minX, "y": r.minY, "w": r.width, "h": r.height] }

func activeDisplays() -> [CGDirectDisplayID] {
	var ids = [CGDirectDisplayID](repeating: 0, count: 32)
	var count: UInt32 = 0
	guard CGGetActiveDisplayList(32, &ids, &count) == .success else { return [] }
	return Array(ids.prefix(Int(count)))
}

func displayPayload(_ id: CGDirectDisplayID) -> [String: Any] {
	var out: [String: Any] = ["id": Int(id), "main": CGDisplayIsMain(id) != 0, "builtin": CGDisplayIsBuiltin(id) != 0, "bounds": rectPayload(CGDisplayBounds(id))]
	if let mode = CGDisplayCopyDisplayMode(id) {
		out["mode"] = ["w": mode.width, "h": mode.height, "pixelW": mode.pixelWidth, "pixelH": mode.pixelHeight, "hz": mode.refreshRate]
		out["scale"] = mode.width > 0 ? Double(mode.pixelWidth) / Double(mode.width) : 0
	}
	return out
}

/// 两个矩形是什么关系:只碰一个角 / 共一段边 / 重叠 / 分开。
func relation(_ a: CGRect, _ b: CGRect) -> String {
	let overlapX = min(a.maxX, b.maxX) - max(a.minX, b.minX)
	let overlapY = min(a.maxY, b.maxY) - max(a.minY, b.minY)
	if overlapX > 0 && overlapY > 0 { return "overlap" }
	if overlapX < 0 || overlapY < 0 { return "apart" }
	if overlapX == 0 && overlapY == 0 { return "corner" }
	return "edge"
}

var options: [String: String] = [:]
do {
	var argv = Array(CommandLine.arguments.dropFirst())
	while let key = argv.first, key.hasPrefix("--") {
		argv.removeFirst()
		options[String(key.dropFirst(2))] = argv.isEmpty ? "1" : argv.removeFirst()
	}
}
let ttl = Double(options["ttl"] ?? "90") ?? 90
let width = UInt32(options["width"] ?? "1280") ?? 1280
let height = UInt32(options["height"] ?? "800") ?? 800
let hiDPI = (options["hidpi"] ?? "1") != "0"
let place = options["place"] ?? "corner"
let serial = UInt32(options["serial"] ?? "1") ?? 1

var display: CGVirtualDisplay?
var displayId: CGDirectDisplayID = 0
var finishing = false
var keepAlive: [AnyObject] = []

/// 放掉屏,等它离开在线列表(异步轮询:屏的增删要走主队列,不能在主线程上干等),然后退出。
func finish(_ reason: String, code: Int32 = 0) {
	guard !finishing else { return }
	finishing = true
	let id = displayId
	let started = nowMs()
	display = nil
	var polls = 0
	let timer = DispatchSource.makeTimerSource(queue: .main)
	timer.schedule(deadline: .now(), repeating: .milliseconds(50))
	timer.setEventHandler {
		polls += 1
		let gone = id == 0 || !activeDisplays().contains(id)
		if gone || polls > 60 {
			emit(["event": "destroyed", "reason": reason, "displayID": Int(id), "gone": gone, "goneAfterMs": nowMs() - started, "displays": activeDisplays().map(displayPayload)])
			exit(code)
		}
	}
	timer.resume()
	keepAlive.append(timer as AnyObject)
}

// 看门狗:TTL、stdin 关闭、信号。任何一条先到都收屏退出。
let ttlTimer = DispatchSource.makeTimerSource(queue: .main)
ttlTimer.schedule(deadline: .now() + ttl)
ttlTimer.setEventHandler { finish("ttl") }
ttlTimer.resume()
Thread.detachNewThread {
	while true {
		let data = FileHandle.standardInput.availableData
		if data.isEmpty { break }
	}
	DispatchQueue.main.async { finish("stdin_closed") }
}
for sig in [SIGTERM, SIGINT, SIGHUP] {
	signal(sig, SIG_IGN)
	let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
	source.setEventHandler { finish("signal_\(sig)") }
	source.resume()
	keepAlive.append(source as AnyObject)
}

let before = activeDisplays()
let descriptor = CGVirtualDisplayDescriptor()
descriptor.setDispatchQueue(DispatchQueue.main)
descriptor.name = "CU VD Probe"
let factor: UInt32 = hiDPI ? 2 : 1
descriptor.maxPixelsWide = width * factor
descriptor.maxPixelsHigh = height * factor
// 按约 110 点 / 英寸给物理尺寸:系统据此算缺省缩放,给得离谱会被当成电视 / 投影
descriptor.sizeInMillimeters = CGSize(width: Double(width) / 110 * 25.4, height: Double(height) / 110 * 25.4)
descriptor.productID = 0x5650
descriptor.vendorID = 0x3456
descriptor.serialNum = serial
descriptor.terminationHandler = { _, _ in emit(["event": "terminationHandler"]) }

let createStarted = nowMs()
// 只让 `display` 这一个变量持有它:顶层再有一个常量引用着,finish() 里置 nil 就放不掉,屏要等进程退出才消失(第一版就是这样)。
display = CGVirtualDisplay(descriptor: descriptor)
guard let createdId = display?.displayID else {
	emit(["event": "error", "stage": "init"])
	exit(2)
}
displayId = createdId
let settings = CGVirtualDisplaySettings()
settings.hiDPI = hiDPI ? 1 : 0
settings.modes = [CGVirtualDisplayMode(width: width, height: height, refreshRate: 60)]
let applied = display?.applySettings(settings) ?? false
emit(["event": "created", "displayID": Int(displayId), "applied": applied, "initMs": nowMs() - createStarted, "displaysBefore": before.map(displayPayload)])
if !applied {
	emit(["event": "error", "stage": "applySettings"])
	finish("apply_failed", code: 2)
}

/// 屏上线后再挪位置:想让它只在一个角上碰主屏(指针只有正好擦过那个角才会滑过去)。
func placeDisplay() {
	let main = CGDisplayBounds(CGMainDisplayID())
	let own = CGDisplayBounds(displayId)
	let others = activeDisplays().filter { $0 != displayId && $0 != CGMainDisplayID() }.map { CGDisplayBounds($0) }
	let candidates: [(String, CGPoint)] = [
		("bottomRight", CGPoint(x: main.maxX, y: main.maxY)),
		("bottomLeft", CGPoint(x: main.minX - own.width, y: main.maxY)),
		("topRight", CGPoint(x: main.maxX, y: main.minY - own.height)),
		("topLeft", CGPoint(x: main.minX - own.width, y: main.minY - own.height)),
	]
	guard let pick = candidates.first(where: { candidate in
		let rect = CGRect(origin: candidate.1, size: own.size)
		return others.allSatisfy { relation(rect, $0) == "apart" }
	}) else {
		emit(["event": "placement", "requested": NSNull(), "error": "no_free_corner", "bounds": rectPayload(own)])
		return
	}
	var config: CGDisplayConfigRef?
	let begin = CGBeginDisplayConfiguration(&config)
	let origin = CGConfigureDisplayOrigin(config, displayId, Int32(pick.1.x), Int32(pick.1.y))
	let complete = CGCompleteDisplayConfiguration(config, .forSession)
	let requested: [String: Any] = ["corner": pick.0, "x": pick.1.x, "y": pick.1.y]
	let codes: [String: Any] = ["begin": Int(begin.rawValue), "origin": Int(origin.rawValue), "complete": Int(complete.rawValue)]
	// 读回实际落点:系统可能把它吸到一条边上
	DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
		let actual = CGDisplayBounds(displayId)
		emit(["event": "placement", "requested": requested, "codes": codes, "bounds": rectPayload(actual),
			"relationToMain": relation(actual, CGDisplayBounds(CGMainDisplayID())),
			"relationToOthers": activeDisplays().filter { $0 != displayId && $0 != CGMainDisplayID() }.map { relation(actual, CGDisplayBounds($0)) }])
		ready()
	}
}

func ready() {
	emit(["event": "ready", "displayID": Int(displayId), "display": displayPayload(displayId), "displays": activeDisplays().map(displayPayload)])
}

// 等屏出现在在线列表里(最多 5 秒)
var waitPolls = 0
let onlineTimer = DispatchSource.makeTimerSource(queue: .main)
onlineTimer.schedule(deadline: .now(), repeating: .milliseconds(25))
onlineTimer.setEventHandler {
	waitPolls += 1
	if activeDisplays().contains(displayId) {
		onlineTimer.cancel()
		emit(["event": "online", "displayID": Int(displayId), "onlineMs": nowMs() - createStarted, "display": displayPayload(displayId)])
		if place == "corner" { placeDisplay() } else { ready() }
	} else if waitPolls > 200 {
		onlineTimer.cancel()
		emit(["event": "error", "stage": "online_timeout"])
		finish("online_timeout", code: 2)
	}
}
onlineTimer.resume()

dispatchMain()
