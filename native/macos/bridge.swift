import CryptoKit
import Foundation
import AppKit
import ApplicationServices
import Darwin
import Vision
import ImageIO
import ScreenCaptureKit

struct BridgeFailure: Error {
	let message: String
	let code: String
	/// "none" when the refusal happened before any click, key, or scroll left the helper.
	var inputDispatch: String? = nil
	var delivery = "hid"

	/// The refusal as a normal step, so the caller can tell "not sent" from "maybe sent".
	var unsentStep: [String: Any]? {
		guard inputDispatch == "none" else { return nil }
		return ["outcome": "didnt", "performed": ["delivery": delivery, "inputDispatch": "none"], "error": ["code": code, "message": message]]
	}
}

final class AXRefStore {
	struct Snapshot {
		let role: String
		let identifier: String
		let label: String
		let rect: CGRect
		/// No other control in the same complete outline has this role, identifier and label.
		var unique = false
		/// When the look that produced this reference was requested. See WindowTouches.
		let observedAt: TimeInterval
	}

	private var nextId: UInt64 = 0
	private var windows: [String: AXUIElement] = [:]
	private var elements: [String: AXUIElement] = [:]
	private var snapshots: [String: Snapshot] = [:]
	private let lock = NSLock()

	func storeWindow(_ window: AXUIElement) -> String {
		lock.lock()
		defer { lock.unlock() }
		for (ref, existing) in windows {
			if CFEqual(existing, window) {
				return ref
			}
		}
		nextId += 1
		let ref = "w\(nextId)"
		windows[ref] = window
		return ref
	}

	func storeElement(_ element: AXUIElement, snapshot: Snapshot? = nil) -> String {
		lock.lock()
		defer { lock.unlock() }
		nextId += 1
		let ref = "e\(nextId)"
		elements[ref] = element
		snapshots[ref] = snapshot
		return ref
	}

	func window(for ref: String) -> AXUIElement? {
		lock.lock()
		defer { lock.unlock() }
		return windows[ref]
	}

	func element(for ref: String) -> AXUIElement? {
		lock.lock()
		defer { lock.unlock() }
		return elements[ref]
	}

	func snapshot(for ref: String) -> Snapshot? {
		lock.lock()
		defer { lock.unlock() }
		return snapshots[ref]
	}

	/// `refs` are all controls of one complete window outline.
	func markUnique(_ refs: [String]) {
		lock.lock()
		defer { lock.unlock() }
		for same in Dictionary(grouping: refs, by: { snapshots[$0].map { [$0.role, $0.identifier, $0.label] } ?? [] }).values where same.count == 1 {
			snapshots[same[0]]?.unique = true
		}
	}
}

private struct CGWindowCandidate {
	let windowId: UInt32
	let title: String
	let bounds: CGRect
	let isOnscreen: Bool
	let layer: Int
	let zOrder: Int
}

private struct CGWindowOwnerSummary {
	let pid: Int32
	let name: String
}

private struct AXDescendant {
	let element: AXUIElement
	let depth: Int
	let insideWebArea: Bool
	let axVisible: Bool
}

private struct WindowPairing {
	let candidate: CGWindowCandidate?
	let score: Double
	let confidence: String
}

/// The last ScreenCaptureKit list of all windows, with the window-server state it was taken in.
private final class ShareableCatalog: @unchecked Sendable {
	private let lock = NSLock()
	private var stored: (content: SCShareableContent, snapshot: WindowSnapshot, listedAt: Date)?

	func reusable(pid: Int32, current: WindowSnapshot) -> SCShareableContent? {
		lock.lock(); defer { lock.unlock() }
		guard let stored, WindowCatalogPolicy.reusable(pid: pid, stored: stored.snapshot, current: current, age: Date().timeIntervalSince(stored.listedAt)) else { return nil }
		return stored.content
	}

	func store(_ content: SCShareableContent, snapshot: WindowSnapshot, listedAt: Date) {
		lock.lock(); defer { lock.unlock() }
		stored = (content, snapshot, listedAt)
	}

	func discard() {
		lock.lock(); defer { lock.unlock() }
		stored = nil
	}
}

private struct CapturedWindowImage {
	let image: CGImage
	let windowId: UInt32
	let frame: CGRect
	/// 一起画进这张图的、同一个 App 叠在上面的窗口(全局屏幕点),见 capture_overlays.swift
	var overlays: [OverlayCandidate] = []
	var ownerPID: Int32? = nil
}

private struct LookRecord {
	let lookId: String
	let pid: Int32
	let windowId: UInt32
	let windowFrame: CGRect
	let imageWidth: Int
	let imageHeight: Int
	let hasImage: Bool
	var parentWindowId: UInt32? = nil
	var grid: WindowGrid? = nil
	var dshCapture = false
	var process: ProcessIdentity? = nil
	var maxDimension: Int? = nil
	var focusedElement: AXUIElement? = nil
	var textSelection: CFRange? = nil
	/// When the picture that coordinates refer to was requested. See WindowTouches.
	let observedAt: TimeInterval
	/// Voice only. The window list from before the first pixel was read.
	var voiceWindows: [Int]? = nil
	var overlays: [OverlayCandidate] = []
}

private struct WindowGrid {
	let cols: Int
	let rows: Int
	let cell: Int
	let bytes: Data

	var payload: [String: Any] {
		["cols": cols, "rows": rows, "cell": cell, "data": bytes.base64EncodedString()]
	}

	func resembles(_ other: WindowGrid) -> Bool {
		guard cols == other.cols, rows == other.rows, cell == other.cell else { return false }
		// A blinking insertion caret can cross several 8px cells. Changes over a larger area
		// require a fresh observation, even when they come from an animation.
		var changed = 0
		for (a, b) in zip(bytes, other.bytes) where abs(Int(a) - Int(b)) > 12 {
			changed += 1
			if changed > 6 { return false }
		}
		return true
	}
}

private struct RootAXEvent {
	let sequence: UInt64
	let timestamp: TimeInterval
	let notification: String
	let element: AXUIElement?
}

private final class RootAXObserverState {
	let pid: Int32
	let observer: AXObserver
	let change = NSCondition()
	var changeGeneration: UInt64 = 0
	var events: [RootAXEvent] = []
	var nextSequence: UInt64 = 1
	var lastUsed: TimeInterval = Date().timeIntervalSince1970

	init(pid: Int32, observer: AXObserver) {
		self.pid = pid
		self.observer = observer
	}
}

final class LookNode {
	let element: AXUIElement?
	let ref: String
	let role: String
	let subrole: String
	let identifier: String
	let title: String
	let description: String
	let value: String
	let actions: [String]
	let canPress: Bool
	let canFocus: Bool
	let canSetValue: Bool
	let canScroll: Bool
	let canIncrement: Bool
	let canDecrement: Bool
	let isTextInput: Bool
	let rect: CGRect
	let focused: Bool
	var offscreen: Bool
	var pictureOnly: Bool
	var truncated: Bool
	var scrollExtent: [String: Int]?
	var text: [[String: Any]]
	var children: [LookNode]

	init(element: AXUIElement?, ref: String, role: String, subrole: String, identifier: String, title: String, description: String, value: String, actions: [String], canPress: Bool, canFocus: Bool, canSetValue: Bool, canScroll: Bool, canIncrement: Bool, canDecrement: Bool, isTextInput: Bool, rect: CGRect, focused: Bool = false, offscreen: Bool = false, pictureOnly: Bool = false) {
		self.element = element
		self.ref = ref
		self.role = role
		self.subrole = subrole
		self.identifier = identifier
		self.title = title
		self.description = description
		self.value = value
		self.actions = actions
		self.canPress = canPress
		self.canFocus = canFocus
		self.canSetValue = canSetValue
		self.canScroll = canScroll
		self.canIncrement = canIncrement
		self.canDecrement = canDecrement
		self.isTextInput = isTextInput
		self.rect = rect
		self.focused = focused
		self.offscreen = offscreen
		self.pictureOnly = pictureOnly
		self.truncated = false
		self.text = []
		self.children = []
	}

	func payload() -> [String: Any] {
		var output: [String: Any] = [
			"ref": ref,
			"role": role,
			"subrole": subrole,
			"identifier": identifier,
			"title": title,
			"description": description,
			"value": value,
			"actions": actions,
			"canPress": canPress,
			"canFocus": canFocus,
			"canSetValue": canSetValue,
			"canScroll": canScroll,
			"canIncrement": canIncrement,
			"canDecrement": canDecrement,
			"isTextInput": isTextInput,
			"rect": ["x": rect.origin.x, "y": rect.origin.y, "w": rect.width, "h": rect.height],
			"children": children.map { $0.payload() },
		]
		if focused { output["focused"] = true }
		if offscreen { output["offscreen"] = true }
		if pictureOnly { output["pictureOnly"] = true }
		if truncated { output["truncated"] = true }
		if let scrollExtent { output["scrollExtent"] = scrollExtent }
		if !text.isEmpty { output["text"] = text }
		return output
	}

}

final class Box<T> {
	var value: T
	init(_ value: T) {
		self.value = value
	}
}

final class InputSuppressionGuard {
	static let maxSuppressionSeconds: TimeInterval = 30

	private let lock = NSLock()
	private var eventTap: CFMachPort?
	private var eventTapSource: CFRunLoopSource?
	private var tapRunLoop: CFRunLoop?
	private var tapThread: Thread?

	func begin() throws {
		lock.lock()
		if eventTap != nil {
			lock.unlock()
			return
		}
		lock.unlock()

		let eventTypes: [CGEventType] = [
			.keyDown,
			.keyUp,
			.flagsChanged,
			.leftMouseDown,
			.leftMouseUp,
			.rightMouseDown,
			.rightMouseUp,
			.otherMouseDown,
			.otherMouseUp,
			.mouseMoved,
			.leftMouseDragged,
			.rightMouseDragged,
			.otherMouseDragged,
			.scrollWheel,
			.tabletPointer,
			.tabletProximity,
		]
		let mask = eventTypes.reduce(CGEventMask(0)) { partial, type in
			partial | (CGEventMask(1) << CGEventMask(type.rawValue))
		}

		let callback: CGEventTapCallBack = { _proxy, type, event, userInfo in
			guard let userInfo else { return Unmanaged.passUnretained(event) }
			let inputGuard = Unmanaged<InputSuppressionGuard>.fromOpaque(userInfo).takeUnretainedValue()
			if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
				inputGuard.reenableTap()
				return Unmanaged.passUnretained(event)
			}
			return nil
		}

		guard let tap = CGEvent.tapCreate(
			tap: .cgSessionEventTap,
			place: .headInsertEventTap,
			options: .defaultTap,
			eventsOfInterest: mask,
			callback: callback,
			// passUnretained is only safe because Bridge owns this guard for the
			// whole process lifetime; do not give it a shorter-lived owner.
			userInfo: UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque())
		) else {
			throw BridgeFailure(message: "Failed to create input suppression event tap", code: "input_suppression_unavailable")
		}

		lock.lock()
		eventTap = tap
		lock.unlock()
		let thread = Thread { [weak self] in
			guard let self else { return }
			let runLoop = CFRunLoopGetCurrent()
			self.lock.lock()
			self.tapRunLoop = runLoop
			self.eventTapSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
			if let source = self.eventTapSource {
				CFRunLoopAddSource(runLoop, source, .commonModes)
			}
			// Watchdog: if end() never arrives (e.g. the parent process hangs
			// mid-action), release the tap so the user is not locked out of
			// keyboard and mouse input indefinitely.
			let watchdog = CFRunLoopTimerCreateWithHandler(
				kCFAllocatorDefault,
				CFAbsoluteTimeGetCurrent() + InputSuppressionGuard.maxSuppressionSeconds,
				0,
				0,
				0
			) { [weak self] _ in
				self?.end()
			}
			if let watchdog {
				CFRunLoopAddTimer(runLoop, watchdog, .commonModes)
			}
			CGEvent.tapEnable(tap: tap, enable: true)
			self.lock.unlock()
			CFRunLoopRun()
		}
		thread.name = "tangu-computer-use-input-suppression"
		lock.lock()
		tapThread = thread
		lock.unlock()
		thread.start()

		let deadline = Date().addingTimeInterval(1.0)
		while tapRunLoop == nil && Date() < deadline {
			Thread.sleep(forTimeInterval: 0.01)
		}
		if tapRunLoop == nil {
			end()
			throw BridgeFailure(message: "Timed out starting input suppression", code: "input_suppression_timeout")
		}
	}

	func end() {
		lock.lock()
		let tap = eventTap
		let source = eventTapSource
		let runLoop = tapRunLoop
		eventTap = nil
		eventTapSource = nil
		tapRunLoop = nil
		tapThread = nil
		lock.unlock()

		if let tap {
			CGEvent.tapEnable(tap: tap, enable: false)
		}
		if let source, let runLoop {
			CFRunLoopRemoveSource(runLoop, source, .commonModes)
			CFRunLoopStop(runLoop)
		}
	}

	func reenableTap() {
		lock.lock()
		let tap = eventTap
		lock.unlock()
		if let tap {
			CGEvent.tapEnable(tap: tap, enable: true)
		}
	}

}

/// pid 投递的鼠标事件要交给哪个窗口:窗口号 + 窗口左上角的全局坐标(点)。
/// 投给后台窗口之前的样子:隔 150ms 的两张截图(quiet 是先截的那张)和 App 当时在屏幕上的窗口
struct PixelsBefore {
	let quiet: CGImage
	let image: CGImage
	let windows: Set<UInt32>
	/// 点下去的位置,在截图像素里
	let focus: CGPoint?
}

struct PidWindow {
	let id: UInt32
	let origin: CGPoint
}

/// 先到再点(协议 20):主线程 perform 完光标的飞行后,把到达时刻和叠层看不看得见交回给 act 所在的线程。
final class ArrivalReply: @unchecked Sendable {
	private let lock = NSLock()
	private let done = DispatchSemaphore(value: 0)
	private var report: (arrival: Double, onScreen: Bool)?

	func fulfill(arrival: Double, onScreen: Bool) {
		lock.lock()
		report = (arrival, onScreen)
		lock.unlock()
		done.signal()
	}

	/// 最多等 timeout 秒;主线程没来得及回话就是 nil(那就不等光标)。
	func wait(timeout: Double) -> (arrival: Double, onScreen: Bool)? {
		guard done.wait(timeout: .now() + max(0, timeout)) == .success else { return nil }
		lock.lock()
		defer { lock.unlock() }
		return report
	}
}

/// 一批 act 共用的等光标预算(ArrivalBudget 是值类型,这里包一层给 actBatch 逐步传进 act)。只在一条连接线程上用。
final class ArrivalBudgetBox {
	var budget: ArrivalBudget
	init(seconds: Double = ArrivalWait.batchBudget) { budget = ArrivalBudget(seconds: seconds) }
}

final class Bridge {
	/// 截图里变了超过这么多像素(缩到最长边 800 后)才算「画面变了」:光标闪烁、JPEG 噪声在这之下。
	static let pixelChangeThreshold = 12
	/// NSEvent 带窗口号造出来的 CGEvent 里,窗口号在这个字段(CGEventTypes.h 没有它)。
	static let windowNumberField = CGEventField(rawValue: 51)!
	/// CoreGraphics 导出、头文件里没有。ponytail: 哪天系统去掉了这个符号,pid 投递就退回不带窗口号(= 原来的样子)。
	static let setWindowLocation: ((CGEvent, CGPoint) -> Void)? = dlsym(dlopen(nil, RTLD_NOW), "CGEventSetWindowLocation").map {
		let fn = unsafeBitCast($0, to: (@convention(c) (CGEvent, CGPoint) -> Void).self)
		return { fn($0, $1) }
	}
	// Match the accessibility window to its WindowServer id even during a Space transition.
	private static let axWindowNumber = dlsym(dlopen(nil, RTLD_NOW), "_AXUIElementGetWindow").map {
		unsafeBitCast($0, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> Int32).self)
	}
	private func exactWindowID(_ element: AXUIElement) -> UInt32? {
		var id: UInt32 = 0
		let scope = DSHReadScope.current
		if let scope, !scope.prepare(element) { return nil }
		defer { if scope != nil { AXUIElementSetMessagingTimeout(element, 0) } }
		guard Self.axWindowNumber?(element, &id) == 0, id != 0 else { return nil }
		return id
	}
	private let refStore = AXRefStore()
	private let inputSuppressionGuard = InputSuppressionGuard()
	private let physicalInputLock = NSRecursiveLock()
	private let shareableCatalog = ShareableCatalog()
	// Only focus-following keyboard actions use these receipts, under physicalInputLock.
	private struct AddressScope: Hashable {
		let run: String
		let pid: Int32
		let window: UInt32
	}
	private struct AddressAttempt {
		var tab: AXUIElement?
		var source: Data?
		var expected: Data?
		var lookupMisses = 0
		var writes = 0
		var submissions = 0
		var editing = false
		var typedURL = false
		var updated = Date()
	}
	private var addresses: [AddressScope: AddressAttempt] = [:]
	private let addressKey = SymmetricKey(size: .bits256)
	private let supportsAgentCursor = CommandLine.arguments.contains("serve")
	private let browserBundleIds: Set<String> = [
		"com.apple.Safari", "com.google.Chrome", "org.chromium.Chromium", "company.thebrowser.Browser", "com.brave.Browser", "com.microsoft.edgemac", "com.vivaldi.Vivaldi", "net.imput.helium", "org.mozilla.firefox",
	]
	private var enhancedAccessibilityPids = Set<Int32>()
	private let enhancedAccessibilityLock = NSLock()
	/// 每扇窗("pid:windowId")上一次完整走过时看到的顶层网页区域;空数组 = 那一遍里没有网页。见 flushPendingWebUpdates。
	private var webAreasByWindow: [String: [AXUIElement]] = [:]
	private let webAreasLock = NSLock()
	private var stdinBuffer = Data()
	private var output = FileHandle.standardOutput
	private var lookRecords: [String: LookRecord] = [:]
	private var lookRecordOrder: [String] = []
	private let lookRecordLock = NSLock()
	private let rootObserverLock = NSLock()
	private var rootObservers: [Int32: RootAXObserverState] = [:]
	private let maxRootObservers = 4
	private let permissionCacheLock = NSLock()
	private var grantedPermissionStatus: [String: Any]?
	private let completedRequestLock = NSLock()
	private var recentCompletedRequestIds: [String] = []
	// Tangu 新增:最近一次被操控的窗口(供边缘光效跟随 + liveView 取画面)。serve 线程写、主线程读。
	private let controlledLock = NSLock()
	private var controlledWindowId: UInt32 = 0
	private var controlledPid: Int32 = 0
	private var controlledAt: Date?
	/// 最后一条登记窗口的 act 带的 runId(旧调用方是 nil;look 不改它)。和窗口一起在 controlledLock 下读写,
	/// liveView 拿它和最近动作的归属比(见 LiveFrameOwner)。
	private var controlledRunId: String?
	private var highlightFollowTimer: Timer?
	// 协议 20:liveView 回包里的光标 / 最近动作 / 动作计数 / runId / 这一轮还在不在(见 LiveViewExtras)。
	// 和叠层开关无关:「操作可视化」关着也照记(整轮状态机在主线程那份会被开关清掉,这里另记一份,读的时候按时刻现算)。
	private let liveLock = NSLock()
	private var liveLastAction: LiveActionRecord?
	private var liveActionCount = 0
	private var liveRunId: String?
	private var liveTurn = OverlayTurnModel()

	func run() {
		if CommandLine.arguments.contains("serve") {
			let socketPath = argumentValue("--socket") ?? defaultSocketPath()
			WindowTouches.shared.listens = true
			WindowTouches.shared.windows = { [self] in onScreenWindows() }
			WindowTouches.shared.focusedWindow = { [self] pid in
				let app = AXUIElementCreateApplication(pid)
				AXUIElementSetMessagingTimeout(app, 0.08)
				return copyAttribute(app, attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement).flatMap(exactWindowID)
			}
			Thread.detachNewThread { [self] in runServer(socketPath: socketPath) }
			NSApp.run()
			return
		}
		while true {
			autoreleasepool {
				let data = FileHandle.standardInput.availableData
				if data.isEmpty {
					exit(0)
				}
				stdinBuffer.append(data)
				processBufferedInput()
			}
		}
	}

	private func argumentValue(_ name: String) -> String? {
		guard let index = CommandLine.arguments.firstIndex(of: name), CommandLine.arguments.indices.contains(index + 1) else { return nil }
		return CommandLine.arguments[index + 1]
	}

	private func defaultSocketPath() -> String {
		let home = FileManager.default.homeDirectoryForCurrentUser.path
		return "\(home)/Library/Caches/tangu-computer-use/bridge.sock"
	}

	private func runServer(socketPath: String) {
		_ = signal(SIGPIPE, SIG_IGN)
		try? FileManager.default.createDirectory(atPath: (socketPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
		// LaunchServices may race multiple `open -n` requests while the first
		// daemon is still binding. Keep process ownership separate from socket
		// cleanup so a late launcher can never unlink the live daemon's socket.
		let lockPath = "\(socketPath).lock"
		let lockFile = open(lockPath, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
		if lockFile < 0 || flock(lockFile, LOCK_EX | LOCK_NB) != 0 {
			if lockFile >= 0 { close(lockFile) }
			exit(0)
		}
		ForegroundActivity.shared.configure(socketPath: socketPath)
		unlink(socketPath)
		let server = socket(AF_UNIX, SOCK_STREAM, 0)
		if server < 0 { close(lockFile); exit(1) }
		var address = sockaddr_un()
		address.sun_family = sa_family_t(AF_UNIX)
		let sunPathCapacity = MemoryLayout.size(ofValue: address.sun_path)
		let bytes = Array(socketPath.utf8.prefix(sunPathCapacity - 1))
		withUnsafeMutablePointer(to: &address.sun_path) { pointer in
			pointer.withMemoryRebound(to: CChar.self, capacity: sunPathCapacity) { dest in
				for (index, byte) in bytes.enumerated() { dest[index] = CChar(bitPattern: byte) }
			}
		}
		let bindStatus = withUnsafePointer(to: &address) { pointer in
			pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
		}
		if bindStatus != 0 || listen(server, 8) != 0 { close(server); close(lockFile); exit(1) }
		while true {
			let client = accept(server, nil, nil)
			if client < 0 { continue }
			var noSigPipe: Int32 = 1
			_ = setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout.size(ofValue: noSigPipe)))
			// The outline is built and encoded recursively. The default 512 KB stack overflows on deep windows such as a mail list.
			let worker = Thread { [weak self] in self?.processClient(client) }
			worker.stackSize = 16 << 20
			worker.start()
		}
	}

	private func processClient(_ client: Int32) {
		let clientInput = FileHandle(fileDescriptor: client, closeOnDealloc: true)
		var buffer = Data()
		let newline = Data([0x0A])
		// Tangu:这条连接一旦成了订阅(电脑历史 recordSubscribe / 全局手势 hotkeySubscribe),之后只由订阅方的写队列写事件、
		// 这里只等 EOF —— 再处理别的请求,回包会和事件行在不同线程上交错写坏。
		var subscribed = false
		while true {
			let data = clientInput.availableData
			if data.isEmpty { break }
			if subscribed { continue }
			buffer.append(data)
			while let range = buffer.range(of: newline) {
				let lineData = buffer.subdata(in: 0..<range.lowerBound)
				buffer.removeSubrange(0..<range.upperBound)
				guard let line = String(data: lineData, encoding: .utf8), !line.isEmpty else { continue }
				if let subscribedNow = subscribeRecorder(line, client: client) ?? subscribeHotkey(line, client: client) {
					if subscribedNow { subscribed = true; buffer.removeAll(); break }
					continue
				}
				handleLine(line, to: client)
			}
		}
		// 先退订并排空它的写队列,再关 fd —— 否则排队中的写会落到被复用的 fd 上。两边对没订阅过的 fd 都是空操作。
		if subscribed {
			ActivityRecorder.shared.unsubscribe(fd: client)
			HotkeyMonitor.shared.unsubscribe(fd: client)
		}
		clientInput.closeFile()
	}

	/// Tangu:recordSubscribe(协议 13,见 activity_recorder.swift)。不是这条命令 → nil,照常走 handleLine;
	/// 订阅成功 → true(回包已由 recorder 排在这条连接写队列的第一位);失败 → 在这里回错误包,false。
	private func subscribeRecorder(_ line: String, client: Int32) -> Bool? {
		guard line.contains("recordSubscribe"),
			let data = line.data(using: .utf8),
			let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
			object["cmd"] as? String == "recordSubscribe"
		else { return nil }
		let id = (object["id"] as? String) ?? "invalid"
		guard let failure = ActivityRecorder.shared.subscribe(fd: client, id: id, policy: object["policy"], protocolVersion: MacosWireProtocol(request: object).rawValue, browserBundleIds: browserBundleIds) else {
			return true
		}
		send(["id": id, "ok": false, "error": ["message": failure.message, "code": failure.code]], to: client)
		recordCompletedRequest(id)
		return false
	}

	/// Tangu:hotkeySubscribe(协议 15,见 hotkey_monitor.swift)。返回值与 subscribeRecorder 同义。
	private func subscribeHotkey(_ line: String, client: Int32) -> Bool? {
		guard line.contains("hotkeySubscribe"),
			let data = line.data(using: .utf8),
			let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
			object["cmd"] as? String == "hotkeySubscribe"
		else { return nil }
		let id = (object["id"] as? String) ?? "invalid"
		// 订阅方自己的进程(Forsion 桌面端):它在前台时手势由它自己的窗口处理,这里再推一遍就重复了。
		let excludePids = Set(((object["excludePids"] as? [Any]) ?? []).compactMap { ($0 as? NSNumber)?.int32Value })
		guard let failure = HotkeyMonitor.shared.subscribe(fd: client, id: id, gesture: object["gesture"] as? String, excludePids: excludePids) else {
			return true
		}
		send(["id": id, "ok": false, "error": ["message": failure.message, "code": failure.code]], to: client)
		recordCompletedRequest(id)
		return false
	}

	private func processBufferedInput() {
		let newline = Data([0x0A])
		while let range = stdinBuffer.range(of: newline) {
			let lineData = stdinBuffer.subdata(in: 0..<range.lowerBound)
			stdinBuffer.removeSubrange(0..<range.upperBound)

			guard !lineData.isEmpty else { continue }
			guard let line = String(data: lineData, encoding: .utf8) else { continue }
			handleLine(line)
		}
	}

	private func handleLine(_ line: String, to responseSocket: Int32? = nil) {
		let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !trimmed.isEmpty else { return }

		let fallbackId = "invalid"
		var completionId: String?
		defer {
			if responseSocket != nil, let completionId { recordCompletedRequest(completionId) }
		}
		do {
			guard let jsonData = trimmed.data(using: .utf8) else {
				throw BridgeFailure(message: "Input was not valid UTF-8", code: "invalid_request")
			}
			guard let object = try JSONSerialization.jsonObject(with: jsonData) as? [String: Any] else {
				throw BridgeFailure(message: "Request must be a JSON object", code: "invalid_request")
			}
			let id = (object["id"] as? String) ?? fallbackId
			completionId = id

			do {
				let result = try handleRequest(object, client: responseSocket)
				send([
					"id": id,
					"ok": true,
					"result": result,
				], to: responseSocket)
			} catch let failure as NativeFailure {
				send(["id": id, "ok": false, "error": [
					"message": failure.message, "code": failure.code.lowercased(),
				]], to: responseSocket)
			} catch let failure as BridgeFailure {
				send([
					"id": id,
					"ok": false,
					"error": [
						"message": failure.message,
						"code": failure.code,
					],
				], to: responseSocket)
			} catch {
				send([
					"id": id,
					"ok": false,
					"error": [
						"message": error.localizedDescription,
						"code": "internal_error",
					],
				], to: responseSocket)
			}
		} catch let failure as BridgeFailure {
			send([
				"id": fallbackId,
				"ok": false,
				"error": [
					"message": failure.message,
					"code": failure.code,
				],
			], to: responseSocket)
		} catch {
			send([
				"id": fallbackId,
				"ok": false,
				"error": [
					"message": error.localizedDescription,
					"code": "internal_error",
				],
			], to: responseSocket)
		}
	}

	private func send(_ payload: [String: Any], to responseSocket: Int32? = nil) {
		guard JSONSerialization.isValidJSONObject(payload),
			let data = try? JSONSerialization.data(withJSONObject: payload),
			let line = String(data: data, encoding: .utf8),
			let out = (line + "\n").data(using: .utf8)
		else {
			return
		}

		guard let responseSocket else {
			try? output.write(contentsOf: out)
			return
		}
		out.withUnsafeBytes { raw in
			guard let base = raw.baseAddress else { return }
			var offset = 0
			while offset < raw.count {
				let sent = Darwin.send(responseSocket, base.advanced(by: offset), raw.count - offset, 0)
				if sent <= 0 { return }
				offset += sent
			}
		}
	}

	private func recordCompletedRequest(_ id: String) {
		completedRequestLock.lock()
		recentCompletedRequestIds.removeAll { $0 == id }
		recentCompletedRequestIds.append(id)
		if recentCompletedRequestIds.count > 32 {
			recentCompletedRequestIds.removeFirst(recentCompletedRequestIds.count - 32)
		}
		completedRequestLock.unlock()
	}

	private func completedRequestIds() -> [String] {
		completedRequestLock.lock()
		defer { completedRequestLock.unlock() }
		return recentCompletedRequestIds
	}

	// MARK: - Tangu 扩展:被操控窗口的边缘光效 + 实时画面(非上游)

	/// 记下"现在正被操控的是哪个窗口",并按需点亮边缘光效。每次 act 调一次。
	/// 记录与光效分开:即使用户关了光效,liveView 仍要知道该看哪个窗口。
	/// 协议 20:同时告诉整轮状态机「动手了」(带 runId 的 act 开一轮 / 续一轮,见 AgentOverlayTurn)。
	/// ⚠️一律 DispatchQueue.main.async 按顺序投(不用 Task { @MainActor }):act 开始 → 画光标 → act 结束 必须按这个先后到主线程。
	private func noteControlledWindow(windowId: UInt32, pid: Int32, overlay: OverlayActOptions) {
		controlledLock.lock()
		controlledWindowId = windowId
		controlledPid = pid
		controlledAt = Date()
		controlledRunId = overlay.runId
		controlledLock.unlock()
		liveLock.lock()
		liveTurn.actStarted(runId: overlay.runId, at: OverlayClock.now())
		if let runId = overlay.runId { liveRunId = runId }
		liveLock.unlock()
		guard supportsAgentCursor else { return }
		DispatchQueue.main.async { MainActor.assumeIsolated { AgentOverlayTurn.shared.actStarted(windowId: windowId, options: overlay) } }
	}

	/// 一条 act 做完(成功、失败、抛错都算):整轮状态机据此在 0.3 s 后转入「在想」。
	private func noteActFinished() {
		liveLock.lock()
		liveTurn.actEnded(at: OverlayClock.now())
		liveLock.unlock()
		guard supportsAgentCursor else { return }
		DispatchQueue.main.async { MainActor.assumeIsolated { AgentOverlayTurn.shared.actEnded() } }
	}

	/// 记下一个动作(找到目标之后、取证之前调;读元素名放在这里,不占「取证 → 投递」的间隔)。返回它的 seq。
	/// owner 从这条 act 自己的参数取(窗口、pid、runId),不读共享的「被操控窗口」—— 别的 act 可能已经改了它。
	private func noteLiveAction(kind: String, point: CGPoint?, label: String?, owner: LiveFrameOwner, windowFrame: CGRect) -> Int {
		liveLock.lock()
		defer { liveLock.unlock() }
		liveActionCount += 1
		liveLastAction = LiveActionRecord(kind: kind, seq: liveActionCount, at: OverlayClock.now(), point: point, cursor: nil, label: label, owner: owner, windowFrame: windowFrame)
		return liveActionCount
	}

	/// 这一下画了示意光标:记下它停的那一点(只改仍是这一个动作的那条记录)。
	private func noteLiveCursor(seq: Int, at point: CGPoint) {
		liveLock.lock()
		if liveLastAction?.seq == seq { liveLastAction?.cursor = point }
		liveLock.unlock()
	}

	/// 坐标点击命中了可按的元素(后台 AXPress):补上它的名字。
	private func noteLiveLabel(seq: Int, _ label: String?) {
		guard let label else { return }
		liveLock.lock()
		if liveLastAction?.seq == seq { liveLastAction?.label = label }
		liveLock.unlock()
	}

	private func elementLabel(_ element: AXUIElement) -> String? {
		LiveViewExtras.label(
			title: stringAttribute(element, attribute: kAXTitleAttribute as CFString),
			description: stringAttribute(element, attribute: kAXDescriptionAttribute as CFString)
		)
	}

	/// liveView 回包的五个字段(只在按窗口截图的那条路上并进去)。frame 是截图用的同一份快照。
	private func liveViewExtras(frame: LiveFrameOwner) -> [String: Any] {
		let bounds = windowInfo(windowId: frame.windowId)?.bounds
		liveLock.lock()
		defer { liveLock.unlock() }
		let now = OverlayClock.now()
		liveTurn.settle(at: now)
		let turnActive: Bool
		switch liveTurn.phase(at: now) {
		case .acting, .thinking: turnActive = true
		case .idle, .ending: turnActive = false
		}
		return LiveViewExtras.fields(last: liveLastAction, actionCount: liveActionCount, runId: liveRunId, turnActive: turnActive, frame: frame, windowBounds: bounds, now: now)
	}

	/// overlayTurn:只收 end。runId 对不上 / 没给 runId 而这一轮有 runId 时不做事,但照样回 ok(见 OverlayTurnModel)。
	private func overlayTurn(_ request: [String: Any]) throws -> [String: Any] {
		guard let command = OverlayTurnCommand.parse(request) else {
			throw BridgeFailure(message: "overlayTurn only accepts phase \"end\" with an optional string runId", code: "invalid_args")
		}
		if let run = command.runId {
			physicalInputLock.lock()
			addresses = addresses.filter { $0.key.run != run }
			physicalInputLock.unlock()
		}
		liveLock.lock()
		liveTurn.requestEnd(runId: command.runId, at: OverlayClock.now())
		liveLock.unlock()
		if supportsAgentCursor {
			DispatchQueue.main.async { MainActor.assumeIsolated { AgentOverlayTurn.shared.requestEnd(runId: command.runId) } }
		}
		return ["ok": true]
	}

	/// 先到再点:等主线程报回到达时刻(≤ 0.2 s),再睡掉还没飞完的那段。叠层看不见、主线程没回话、预算用完都不等。
	/// 花掉的时间(含等回话)记进这一批的预算;不算进 executeCoordinates 里那 1.5 s 的截图预算(那边从截第一张时才起算)。
	private func awaitApproach(_ reply: ArrivalReply, budget box: ArrivalBudgetBox) {
		let started = OverlayClock.now()
		defer { box.budget.spend(OverlayClock.now() - started) }
		let replyWait = box.budget.grant(ArrivalWait.replyTimeout)
		guard replyWait > 0, let report = reply.wait(timeout: replyWait), report.onScreen else { return }
		var left = box.budget
		let now = OverlayClock.now()
		left.spend(now - started)
		let sleep = left.grant(ArrivalWait.remaining(arrival: report.arrival, now: now))
		if sleep > 0 { usleep(useconds_t(sleep * 1_000_000)) }
	}

	private func controlledSnapshot() -> (windowId: UInt32, pid: Int32, at: Date, runId: String?)? {
		controlledLock.lock()
		defer { controlledLock.unlock() }
		guard controlledWindowId != 0, let at = controlledAt else { return nil }
		return (controlledWindowId, controlledPid, at, controlledRunId)
	}

	/// 最近被操控窗口的一帧画面。给 Forsion 桌面的"被操控窗口"视图轮询用(≤2fps)。
	/// 只读:**绝不**启动 helper、绝不改焦点。没有正在被操控的窗口就 active=false。
	/// 拿不到画面(如未授予录屏)也照实回 active=true + error,不编一张图。
	private func liveView(_ request: [String: Any]) throws -> [String: Any] {
		let activeWithinMs = optionalIntArg(request, "activeWithinMs") ?? 120_000
		guard let controlled = controlledSnapshot() else { return ["active": false] }
		let ageMs = Int(Date().timeIntervalSince(controlled.at) * 1000)
		if ageMs > max(0, activeWithinMs) { return ["active": false] }

		var payload: [String: Any] = ["active": true, "windowId": Int(controlled.windowId), "pid": Int(controlled.pid), "ageMs": ageMs]
		if let app = NSRunningApplication(processIdentifier: controlled.pid) {
			if let name = app.localizedName { payload["app"] = name }
			if let bundleId = app.bundleIdentifier { payload["bundleId"] = bundleId }
		}
		if let window = windowElement(pid: controlled.pid, windowId: controlled.windowId),
			let title = stringAttribute(window, attribute: kAXTitleAttribute as CFString) {
			payload["title"] = title
		}
		guard request["image"] as? Bool ?? true else { return payload }
		let maxDimension = optionalIntArg(request, "maxDimension") ?? 1280
		let quality = (request["quality"] as? NSNumber)?.doubleValue ?? 0.6
		// 先问常驻取景流要最新一帧(真·实时;见 live_stream.swift)。流还没起来 —— 首帧、刚换窗口 ——
		// 退到**同样按窗口尺寸出图**的单帧兜底,所以第一帧照样立刻有画面、也照样没有留白。
		// `source` 让调用方看得见走的哪条路。
		if #available(macOS 14.0, *) {
			// 协议 20:按窗口出图的这条路上带光标 / 最近动作(比例坐标 = 窗口 bounds 里的位置)。帧没变时也带:
			// 叠层不在画面里,光标和 seq 照样在动。整屏出图的老路(下面 legacy)几何不同,不带。
			payload.merge(liveViewExtras(frame: LiveFrameOwner(windowId: controlled.windowId, pid: controlled.pid, runId: controlled.runId))) { current, _ in current }
			let live = LiveWindowStream.shared
			var source = "stream"
			var image: CGImage?
			if let fresh = live.latestFrame(windowId: controlled.windowId, maxDimension: maxDimension) {
				payload["frameSeq"] = String(fresh.seq)
				// 静止的窗口不会有新帧。调用方带着上次见过的帧号来,一样就直接说"没变" ——
				// 否则同一张图会被每秒重编 8 次 JPEG + base64 + 过 socket + 换一次 <img src>,纯白烧。
				if let seen = optionalStringArg(request, "sinceFrame"), seen == String(fresh.seq) {
					payload["unchanged"] = true
					payload["source"] = source
					return payload
				}
				image = fresh.image
			} else {
				source = "snapshot"
				image = live.captureOnce(windowId: controlled.windowId, maxDimension: maxDimension)
			}
			if let image {
				guard let jpeg = jpegData(image: image, quality: quality) else {
					payload["error"] = "encode_failed"
					return payload
				}
				payload["width"] = image.width
				payload["height"] = image.height
				payload["jpegBase64"] = jpeg.base64EncodedString()
				payload["source"] = source
				return payload
			}
			// 两条按窗口的路都没出图,下面退到整屏出图:那边的比例坐标不对,收回这几个字段。
			for key in LiveViewExtras.fieldNames { payload.removeValue(forKey: key) }
		}
		// 最后一条老路(macOS <14,或上面两条都拿不到):上游的 captureWindow。它按整块屏幕出图,
		// 窗口缩在左上角、四周留白 —— 有画面总比没有强,但打上 legacy 标记别让人以为这是正常尺寸。
		do {
			let captured = try captureWindow(windowId: controlled.windowId)
			let image = try scaledImage(captured.image, maxDimension: maxDimension)
			guard let jpeg = jpegData(image: image, quality: quality) else {
				payload["error"] = "encode_failed"
				return payload
			}
			payload["width"] = image.width
			payload["height"] = image.height
			payload["jpegBase64"] = jpeg.base64EncodedString()
			payload["source"] = "legacy"
		} catch let failure as BridgeFailure {
			payload["error"] = failure.code
		} catch {
			payload["error"] = "capture_failed"
		}
		return payload
	}

	private func handleRequest(_ request: [String: Any], client: Int32?) throws -> Any {
		let cmd = try stringArg(request, "cmd")
		let wireProtocol = MacosWireProtocol(request: request)

		switch cmd {
		case "diagnostics":
			return diagnostics(wireProtocol: wireProtocol.rawValue)
		case "permissionStatus":
			return permissionStatus()
		case "checkPermissions":
			return checkPermissions(fresh: boolArg(request, "fresh") ?? false)
		case "registerPermissions":
			return try registerPermissions(request)
		case "openPermissionPane":
			return try openPermissionPane(request)
		case "shutdown":
			// Reply first, then exit: the caller relaunches the helper to get a
			// process with a fresh TCC client (grant answers are cached per
			// process, so a helper that saw "denied" keeps answering "denied"
			// after the user grants — only a new process re-queries tccd).
			// Background queue: the serve loop occupies the main thread, so a
			// main-queue timer would never fire.
			DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { exit(0) }
			return ["shuttingDown": true]
		case "voiceLabels":
			// Use only pixels from this request. Never recapture a different window or retain an extra image.
			guard let record = optionalStringArg(request, "lookId").flatMap(lookRecord), record.voiceWindows != nil,
				optionalIntArg(request, "pid") == Int(record.pid), optionalIntArg(request, "windowId") == Int(record.windowId),
				let encoded = optionalStringArg(request, "jpegBase64"), encoded.utf8.count <= 4_000_000,
				let bytes = Data(base64Encoded: encoded), let provider = CGDataProvider(data: bytes as CFData),
				let image = CGImage(jpegDataProviderSource: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent),
				image.width == record.imageWidth, image.height == record.imageHeight else {
				throw BridgeFailure(message: "Cannot read this voice observation.", code: "stale_look")
			}
			func read(_ part: CGImage) throws -> [OCRBox] {
				try recognizeText(in: part, outputWidth: part.width, outputHeight: part.height)
			}
			let full = try read(image)
			let labels = boolArg(request, "checkComposer") == true
				? try voiceComposerLabels(in: image, full: full, read: read) : full
			return labels.map { box -> [String: Any] in
				["text": box.string, "x": box.rect.midX, "y": box.rect.midY, "width": box.rect.width, "height": box.rect.height]
			}
		case "voiceAppIdentifiers":
			let name = try stringArg(request, "name")
			guard name.range(of: "^[a-zA-Z][a-zA-Z0-9_-]{1,47}$", options: .regularExpression) != nil else {
				throw BridgeFailure(message: "Expected a short app name.", code: "invalid_request")
			}
			do { return try VoiceAppNames.identifiers(name) }
			catch { throw BridgeFailure(message: "Could not check installed application names.", code: "read_failed") }
		case "listApps":
			return listApps()
		case "listWindows":
			let pid = Int32(try intArg(request, "pid"))
			return try withWindowCatalog(pid: pid, wire: wireProtocol, client: client) {
				try listWindows(pid: pid, catalog: $0)
			}
		case "listRoots":
			let pid = optionalIntArg(request, "pid").map { Int32($0) }
			return try withWindowCatalog(pid: pid, wire: wireProtocol, client: client) {
				try listRoots(pid: pid, title: optionalStringArg(request, "title"), catalog: $0)
			}
		case "getFrontmost":
			if boolArg(request, "pidOnly") == true { return ["pid": NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0] }
			return try getFrontmost(requireExactWindow: wireProtocol.windowBoundKeys && boolArg(request, "requireExactWindow") == true)
		case "reportLaunchForeground":
			let pid = Int32(try intArg(request, "pid"))
			guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return ["active": false] }
			ForegroundActivity.shared.tookForeground(targetPid: pid, runId: optionalStringArg(request, "runId"))
			return ["active": true]
		case "getUserContext":
			return try getUserContext()
		case "userInput":
			let windowId = UInt32(clamping: try intArg(request, "windowId"))
			var answer: [String: Any] = ["active": userInputReaches(pid: Int32(clamping: try intArg(request, "pid")), window: windowId,
				quiet: ForegroundInputGap.available(delivery: "hid"), sinceKey: ForegroundInputGap.secondsSinceLast(.keyDown),
				sincePointer: ForegroundInputGap.secondsSincePointer(),
				frontmost: NSWorkspace.shared.frontmostApplication?.processIdentifier,
				under: { topWindow(at: CGEvent(source: nil)?.location ?? .zero, candidates: onScreenWindows(), helperPid: getpid())?.id })]
			// Did anyone but this run use the window after an observation? `since` is the time given in an earlier answer: a run
			// that observes before each step outlives the few records kept here. No `used` in the answer means that nobody can tell.
			let observed = optionalStringArg(request, "lookId").flatMap(lookRecord).flatMap { $0.windowId == windowId ? $0.observedAt : nil }
			if let since = (request["since"] as? NSNumber)?.doubleValue ?? observed, WindowTouches.shared.knows(window: windowId, since: since) {
				answer["since"] = since
				answer["used"] = WindowTouches.shared.touched(window: windowId, since: since, agent: optionalStringArg(request, "runId"))
			}
			if boolArg(request, "windows") == true {
				let owner = Int32(clamping: try intArg(request, "pid"))
				if let id = optionalStringArg(request, "voiceLookId") {
					if let record = lookRecord(for: id), record.pid == owner, record.windowId == windowId {
						answer["windows"] = record.voiceWindows
					}
				} else if boolArg(request, "voiceSession") == true {
					answer["windows"] = openWindows(pid: owner, includeBackground: true)
				} else {
					answer["windows"] = openWindows(pid: owner) ?? []
				}
			}
			return answer
		case "beginInputSuppression":
			return try beginInputSuppression()
		case "endInputSuppression":
			return endInputSuppression()
		case "restoreUserFocus":
			// Tangu:agent 发起的界面改动期间,电脑历史把观测到的事件记成 origin:"agent"(深度计数,见 activity_recorder.swift)。
			ActivityRecorder.shared.agentEnter(); defer { ActivityRecorder.shared.agentLeave() }
			return try restoreUserFocus(request, client: client)
		case "focusWindow":
			ActivityRecorder.shared.agentEnter(); defer { ActivityRecorder.shared.agentLeave() }
			return try focusWindow(request)
		case "setWindowFrame":
			return try setWindowFrame(request)
		case "look":
			return try look(request, client: client, wire: wireProtocol)
		case "act":
			ActivityRecorder.shared.agentEnter(); defer { ActivityRecorder.shared.agentLeave() }
			return try measured {
				do { return try recordedAct(request, client: client, arrivalBudget: ArrivalBudgetBox(), wireProtocol: wireProtocol, mayWait: true) }
				catch let failure as BridgeFailure {
					guard let step = failure.unsentStep else { throw failure }
					return step
				}
			}
		case "actBatch":
			ActivityRecorder.shared.agentEnter(); defer { ActivityRecorder.shared.agentLeave() }
			return try measured { try actBatch(request, client: client, wireProtocol: wireProtocol) }
		case "liveView":
			return try liveView(request)
		case "overlayTurn":
			return try overlayTurn(request)
		case "windowImage":
			return try windowImage(request, client: client, dsh: wireProtocol.usesDSHObservation)
		case "hitTest":
			return try hitTest(request)
		case "axWaitFor":
			return try axWaitFor(request, client: client)
		case "focusedElement":
			return try focusedElement(request)
		case "axReadText":
			return try axReadText(request)
		case "getMousePosition":
			return getMousePosition()
		case "probeInput" where CommandLine.arguments.contains("--dev-probe"):
			ActivityRecorder.shared.agentEnter(); defer { ActivityRecorder.shared.agentLeave() }
			return try probeInput(request)
		case "dockCandidates":
			return dockCandidates(request)
		case "dockProbe":
			return try dockProbe(request)
		case "selection":
			return try selection(request)
		case "recordSubscribe":
			// 只在 serve socket 的专用连接上有意义(processClient 截走了那条路);stdin 模式没有能长开的连接。
			throw BridgeFailure(message: "recordSubscribe needs a dedicated connection to the serve socket", code: "unsupported")
		case "hotkeySubscribe":
			// 同上:全局监听挂在 NSApp 主线程的 run loop 上,stdin 模式没有。
			throw BridgeFailure(message: "hotkeySubscribe needs a dedicated connection to the serve socket", code: "unsupported")
		default:
			throw BridgeFailure(message: "Unknown command '\(cmd)'", code: "unknown_command")
		}
	}

	private func stringArg(_ request: [String: Any], _ key: String) throws -> String {
		if let value = request[key] as? String {
			return value
		}
		throw BridgeFailure(message: "Missing string argument '\(key)'", code: "invalid_args")
	}

	private func optionalStringArg(_ request: [String: Any], _ key: String) -> String? {
		if let value = request[key] as? String {
			return value
		}
		return nil
	}

	private func intArg(_ request: [String: Any], _ key: String) throws -> Int {
		if let value = request[key] as? Int {
			return value
		}
		if let value = request[key] as? NSNumber {
			return value.intValue
		}
		if let value = request[key] as? Double {
			return Int(value)
		}
		throw BridgeFailure(message: "Missing integer argument '\(key)'", code: "invalid_args")
	}

	private func optionalIntArg(_ request: [String: Any], _ key: String) -> Int? {
		if let value = request[key] as? Int {
			return value
		}
		if let value = request[key] as? NSNumber {
			return value.intValue
		}
		if let value = request[key] as? Double {
			return Int(value)
		}
		return nil
	}

	private func boolArg(_ request: [String: Any], _ key: String) -> Bool? {
		if let value = request[key] as? Bool { return value }
		if let value = request[key] as? NSNumber { return value.boolValue }
		return nil
	}

	private func doubleArg(_ request: [String: Any], _ key: String) throws -> Double {
		if let value = request[key] as? Double {
			return value
		}
		if let value = request[key] as? NSNumber {
			return value.doubleValue
		}
		if let value = request[key] as? Int {
			return Double(value)
		}
		throw BridgeFailure(message: "Missing numeric argument '\(key)'", code: "invalid_args")
	}

	private func processPath(pid: pid_t) -> String? {
		var buffer = [CChar](repeating: 0, count: 4096)
		let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
		return length > 0 ? String(cString: buffer) : nil
	}

	private func processName(pid: pid_t) -> String? {
		processPath(pid: pid).map { URL(fileURLWithPath: $0).deletingPathExtension().lastPathComponent }
	}

	private func diagnostics(wireProtocol: Int) -> [String: Any] {
		// Cheap booleans only — diagnostics doubles as the daemon liveness
		// probe (1s client timeout), so it must not run the ScreenCaptureKit
		// capturable check (up to 3s when ungranted). Permission truth comes
		// from checkPermissions.
		let permissions: [String: Any] = [
			"accessibility": AXIsProcessTrusted(),
			"screenRecording": {
				if #available(macOS 10.15, *) { return CGPreflightScreenCaptureAccess() }
				return true
			}(),
		]
		#if arch(arm64)
		let arch = "arm64"
		#elseif arch(x86_64)
		let arch = "x86_64"
		#else
		let arch = "unknown"
		#endif
		let parentPid = Int32(getppid())
		let parentApp = NSRunningApplication(processIdentifier: parentPid)
		let parentPath = processPath(pid: parentPid)
		var output: [String: Any] = [
			"protocolVersion": wireProtocol,
			"architectureVersion": 1,
			"invariants": ["state-scoped-observations", "bounded-observation-history", "multi-root-forest", "progressive-disclosure", "atomic-physical-input", "concurrent-requests", "transactional-batching"],
			"pid": Int32(getpid()),
			"parentPid": parentPid,
			"executablePath": CommandLine.arguments.first ?? "",
			"macOS": ProcessInfo.processInfo.operatingSystemVersionString,
			"arch": arch,
			"accessibility": permissions["accessibility"] ?? false,
			"screenRecording": permissions["screenRecording"] ?? false,
			"recentCompletedRequestIds": completedRequestIds(),
			"recorderSubscribers": ActivityRecorder.shared.subscriberCount,
			"hotkeySubscribers": HotkeyMonitor.shared.subscriberCount,
			// Tangu(协议 20):两扇叠层各画了多少帧,只增不减。真机检查据此断言动画在逐帧画(见 OverlayFrameBeat)。
			"overlayFrames": [
				"cursor": Int(clamping: OverlayFrameBeat.cursor.count),
				"highlight": Int(clamping: OverlayFrameBeat.highlight.count),
			],
		]
		// Tangu:电脑历史的无痕扫描计数(只有计数)—— 浏览器窗口的有上限遍历走了几次、几次没看完、各因什么停手。
		// 真机上据此判断「扫描不完整时仍按普通窗口记」要不要改(见 activity_recorder.swift RecorderScanStats)。
		let privateScan = ActivityRecorder.shared.scanStats.snapshot()
		output["recorderPrivateScans"] = privateScan.walks
		output["recorderPrivateScanIncomplete"] = privateScan.incomplete
		output["recorderPrivateScanStops"] = privateScan.stops
		if let parentPath {
			output["parentPath"] = parentPath
		}
		if let parentAppName = parentApp?.localizedName ?? parentPath.map({ URL(fileURLWithPath: $0).lastPathComponent }) {
			output["parentAppName"] = parentAppName
		}
		if let parentBundleId = parentApp?.bundleIdentifier {
			output["parentBundleId"] = parentBundleId
		}
		return output
	}

	/// Live Screen Recording probe. `CGPreflightScreenCaptureAccess()`
	/// answers from a per-process cache that goes stale after `tccutil
	/// reset` or a Settings toggle; a ScreenCaptureKit content fetch only
	/// succeeds when THIS process can genuinely capture right now. When the
	/// two disagree, the preflight boolean is the one lying.
	private func screenRecordingCapturable() -> Bool {
		if #available(macOS 14.0, *) {
			let sema = DispatchSemaphore(value: 0)
			let capturable = Box<Bool>(false)
			SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { shareable, error in
				if let shareable = shareable {
					capturable.value = !shareable.displays.isEmpty
				}
				sema.signal()
			}
			guard sema.wait(timeout: .now() + .seconds(5)) == .success else { return false }
			return capturable.value
		}
		if #available(macOS 10.15, *) {
			return CGPreflightScreenCaptureAccess()
		}
		return true
	}

	/// Which TCC identity the permission booleans reflect. macOS attributes
	/// grants to the *responsible process* (the LaunchServices launching
	/// app), so:
	///   - "helper-app": running from the installed bundle, launched via
	///     LaunchServices — grants belong to the canonical helper identity.
	///   - "caller": anything else (dev binary under a terminal, etc.) —
	///     the booleans reflect whatever app spawned us, NOT the canonical
	///     helper. The extension surfaces this instead of guessing.
	private func permissionSource() -> [String: Any] {
		let parentPid = Int32(getppid())
		let executable = CommandLine.arguments.first ?? ""
		var source: [String: Any] = [
			"pid": Int(getpid()),
			"parentPid": Int(parentPid),
			"executablePath": executable,
			"macOS": ProcessInfo.processInfo.operatingSystemVersionString,
		]
		if let parentPath = processPath(pid: parentPid) {
			source["parentPath"] = parentPath
		}
		if let parentBundleId = NSRunningApplication(processIdentifier: parentPid)?.bundleIdentifier {
			source["parentBundleId"] = parentBundleId
		}
		let attribution: String
		if executable.contains("/tangu-computer-use.app/Contents/MacOS/"), parentPid == 1 {
			// Non-spoofable signals only: installed-bundle executable path +
			// launchd parent (`open` handed us to LaunchServices). A dev
			// binary or a directly-spawned copy fails closed to "caller".
			attribution = "helper-app"
		} else {
			attribution = "caller"
		}
		source["attribution"] = attribution
		return source
	}

	/// Passive onboarding status only. Preflight is a hint, not capture proof;
	/// never call ScreenCaptureKit or prompt APIs here, even after a grant.
	private func permissionStatus() -> [String: Any] {
		var result: [String: Any] = [
			"accessibility": AXIsProcessTrusted(),
			"screenRecordingPreflight": CGPreflightScreenCaptureAccess(),
			"source": permissionSource(),
			"settingsFrontmost": NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.systempreferences",
		]
		if let bounds = systemSettingsWindowBounds() {
			// Quartz global coordinates: top-left origin, y increases downwards.
			result["settingsWindow"] = ["x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height]
		}
		return result
	}

	/// Window metadata remains available before AX / Screen Recording grants.
	/// Do not filter by window title (redacted without Screen Recording), query
	/// AX, or use the capture-backed windowInfo/currentWindowBounds helpers.
	private func systemSettingsWindowBounds() -> CGRect? {
		guard let settings = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.apple.systempreferences" }),
			let entries = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
		else { return nil }
		return entries.compactMap { entry -> CGRect? in
			guard (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == settings.processIdentifier,
				(entry[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
				(entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true,
				let dictionary = entry[kCGWindowBounds as String] as? [String: Any],
				let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary),
				bounds.origin.x.isFinite, bounds.origin.y.isFinite,
				bounds.width.isFinite, bounds.height.isFinite,
				bounds.width > 0, bounds.height > 0
			else { return nil }
			return bounds
		}.max(by: { $0.width * $0.height < $1.width * $1.height })
	}

	private func checkPermissions(fresh: Bool = false) -> [String: Any] {
		permissionCacheLock.lock()
		defer { permissionCacheLock.unlock() }
		// Serialize probes so an older in-flight success cannot repopulate the
		// cache after a fresh check detects revocation. A failed fresh check must
		// leave no old success behind. This does not reset macOS's own TCC cache.
		if fresh { grantedPermissionStatus = nil }
		if let cached = grantedPermissionStatus {
			return cached
		}
		let accessibility = AXIsProcessTrusted()
		let screenRecordingPreflight: Bool
		if #available(macOS 10.15, *) {
			screenRecordingPreflight = CGPreflightScreenCaptureAccess()
		} else {
			screenRecordingPreflight = true
		}
		let capturable = screenRecordingCapturable()
		let result: [String: Any] = [
			"accessibility": accessibility,
			// The live probe is authoritative; the preflight boolean is kept
			// for diagnostics (a true/false split identifies a stale cache or
			// a grant belonging to a different responsible process).
			"screenRecording": capturable,
			"screenRecordingPreflight": screenRecordingPreflight,
			"screenRecordingCapturable": capturable,
			"source": permissionSource(),
		]
		// A successful TCC grant is process-stable in practice. Cache only the
		// positive result so missing grants are always rechecked after the user
		// enables them, while fresh agent processes avoid repeating a multi-second
		// ScreenCaptureKit probe against the same long-lived helper daemon.
		if accessibility && capturable {
			grantedPermissionStatus = result
		}
		return result
	}

	/// Register this process's identity with TCC for both grants so the app
	/// appears in the Settings panes BEFORE the user is sent there. The AX
	/// request registers (and prompts for) Accessibility; on recent macOS an
	/// app only appears under Screen Recording after a real ScreenCaptureKit
	/// attempt, which the capturable probe performs.
	private func registerPermissions(_ request: [String: Any]) throws -> [String: Any] {
		// User-initiated, single-permission requests must not touch the other
		// permission or run a capturable probe. Omitted kind preserves legacy setup.
		if let rawKind = request["kind"] {
			guard let kind = rawKind as? String, kind == "accessibility" || kind == "screenRecording" else {
				throw BridgeFailure(message: "Permission kind must be 'accessibility' or 'screenRecording'", code: "invalid_args")
			}
			if kind == "accessibility" {
				let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
				return ["accessibility": AXIsProcessTrustedWithOptions(options)]
			}
			// Request result only; checkPermissions(fresh: true) verifies usability.
			return ["screenRecording": CGRequestScreenCaptureAccess()]
		}
		let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
		let accessibility = AXIsProcessTrustedWithOptions(options)
		if #available(macOS 10.15, *) {
			_ = CGRequestScreenCaptureAccess()
		}
		let capturable = screenRecordingCapturable()
		return [
			"accessibility": accessibility,
			"screenRecording": capturable,
			"screenRecordingCapturable": capturable,
		]
	}

	private func openPermissionPane(_ request: [String: Any]) throws -> [String: Any] {
		let kind = try stringArg(request, "kind")
		let urlString: String
		switch kind {
		case "accessibility":
			urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
		case "screenRecording", "screenrecording":
			urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
		default:
			throw BridgeFailure(message: "Unknown permission pane '\(kind)'", code: "invalid_args")
		}

		guard let url = URL(string: urlString) else {
			throw BridgeFailure(message: "Invalid permission pane URL", code: "internal_error")
		}
		let opened = NSWorkspace.shared.open(url)
		return ["opened": opened]
	}

	private func pidIsAlive(_ pid: pid_t) -> Bool {
		pid > 0 && kill(pid, 0) == 0
	}

	private func listApps(cgEntries: [[String: Any]]? = nil) -> [[String: Any]] {
		let frontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
		let apps = NSWorkspace.shared.runningApplications.filter { app in
			// Computer-use targets are windows, not Dock-visible applications. Some
			// benchmark/test apps and utility-style apps expose perfectly valid AX
			// windows while using an accessory/prohibited activation policy, so do not
			// gate discovery on `.regular` here. `listWindows` and the higher-level
			// window collector filter to actual controllable windows.
			app.processIdentifier != getpid() && pidIsAlive(app.processIdentifier)
		}
		var seen = Set<Int32>()
		var output = apps.map { app in
			seen.insert(app.processIdentifier)
			var data: [String: Any] = [
				"appName": app.localizedName ?? processName(pid: app.processIdentifier) ?? "Unknown App",
				"pid": Int(app.processIdentifier),
				"isFrontmost": app.processIdentifier == frontmostPid,
			]
			if let bundleId = app.bundleIdentifier {
				data["bundleId"] = bundleId
				if cgEntries == nil, app.activationPolicy == .regular, let bundle = app.bundleURL {
					let names = VoiceAppNames.runningNames(at: bundle, bundleId: bundleId)
					if !names.isEmpty { data["appNames"] = names }
				}
			}
			return data
		}

		// NSWorkspace can miss apps launched from ad-hoc bundles or test harnesses
		// even when their windows are visible and AX-controllable. Add CGWindow
		// owners as acquisition candidates so callers can still resolve by pid/title
		// and then build the normal AX scene through listWindows(pid:).
		for owner in cgWindowOwners(entries: cgEntries) where owner.pid != getpid() && !seen.contains(owner.pid) && pidIsAlive(owner.pid) {
			seen.insert(owner.pid)
			output.append([
				"appName": owner.name,
				"pid": Int(owner.pid),
				"isFrontmost": owner.pid == frontmostPid,
			])
		}
		return output
	}

	private func getFrontmost(requireExactWindow: Bool) throws -> [String: Any] {
		guard let app = NSWorkspace.shared.frontmostApplication else {
			throw BridgeFailure(message: "No frontmost app available", code: "frontmost_unavailable")
		}
		let pid = app.processIdentifier
		let windows = try listWindows(pid: pid)

		var result: [String: Any] = [
			"appName": app.localizedName ?? "Unknown App",
			"pid": Int(pid),
		]
		if let bundleId = app.bundleIdentifier {
			result["bundleId"] = bundleId
		}

		let focused = copyAttribute(AXUIElementCreateApplication(pid), attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement)
		let exact = focused.flatMap(exactWindowID)
		let focusedEntry = exact.flatMap { id in windows.first { ($0["windowId"] as? Int) == Int(id) } }
		// A guessed Chrome window must never authorize focus-following input. Other apps retain their acquisition fallback.
		let chosen = focusedEntry ?? (requireExactWindow || app.bundleIdentifier == "com.google.Chrome" ? nil : windows.sorted(by: { scoreWindow($0) > scoreWindow($1) }).first)
		if let chosen {
			result["windowTitle"] = (chosen["title"] as? String) ?? ""
			if let windowId = chosen["windowId"] {
				result["windowId"] = windowId
			}
			if let windowRef = chosen["windowRef"] as? String {
				result["windowRef"] = windowRef
			}
		}
		if requireExactWindow, NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
			return ["pid": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)]
		}
		return result
	}

	private func getUserContext() throws -> [String: Any] {
		guard let app = NSWorkspace.shared.frontmostApplication else {
			throw BridgeFailure(message: "No frontmost app available", code: "frontmost_unavailable")
		}
		let pid = app.processIdentifier
		ensureEnhancedAccessibility(pid: pid)
		let appElement = AXUIElementCreateApplication(pid)
		let focusedWindow = copyAttribute(appElement, attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement)
		let focusedElement = copyAttribute(appElement, attribute: kAXFocusedUIElementAttribute as CFString).flatMap(asAXElement)
		var result: [String: Any] = [
			"appName": app.localizedName ?? "Unknown App",
			"pid": Int(pid),
		]
		if let bundleId = app.bundleIdentifier {
			result["bundleId"] = bundleId
		}
		if let window = focusedWindow {
			result["window"] = [
				"title": stringAttribute(window, attribute: kAXTitleAttribute as CFString) ?? "",
				"role": stringAttribute(window, attribute: kAXRoleAttribute as CFString) ?? "",
				"subrole": stringAttribute(window, attribute: kAXSubroleAttribute as CFString) ?? "",
			]
		}
		if let element = focusedElement {
			let focusedRole = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
			let focusedSubrole = stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? ""
			result["focusedElement"] = [
				"role": focusedRole,
				"subrole": focusedSubrole,
				"title": stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? "",
				"description": stringAttribute(element, attribute: kAXDescriptionAttribute as CFString) ?? "",
				"value": displayValue(element, role: focusedRole, subrole: focusedSubrole),
			]
		}
		return result
	}

	private func beginInputSuppression() throws -> [String: Any] {
		try inputSuppressionGuard.begin()
		return ["active": true]
	}

	private func endInputSuppression() -> [String: Any] {
		inputSuppressionGuard.end()
		return ["active": false]
	}

	private func clientConnected(_ client: Int32?) -> Bool {
		guard let client else { return true }
		var byte: UInt8 = 0
		let received = recv(client, &byte, 1, MSG_DONTWAIT | MSG_PEEK)
		return received > 0 || (received == -1 && (errno == EAGAIN || errno == EINTR))
	}

	private func restoreUserFocus(_ request: [String: Any], client: Int32?) throws -> [String: Any] {
		let pid = Int32(try intArg(request, "pid"))
		let targetTitle = optionalStringArg(request, "windowTitle")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		guard let app = NSRunningApplication(processIdentifier: pid) else {
			throw BridgeFailure(message: "App with pid \(pid) is no longer running", code: "app_not_found")
		}

		if boolArg(request, "recoverBackgroundClick") == true {
			try requireUnlockedScreen()
			guard let raw = optionalIntArg(request, "windowId"), let id = UInt32(exactly: raw), id > 0,
				let run = optionalStringArg(request, "runId"), !run.isEmpty, !app.isHidden,
				windowInfo(windowId: id)?.pid == pid else { return ["appRestored": false] }
			let previous = NSWorkspace.shared.frontmostApplication

			let exact = exactWindow(pid: pid, id: id)
			let wasActive = app.isActive
			let wasOnscreen = appWindowIds(pid: pid).contains(id)
			if let exact {
				guard boolAttribute(exact, attribute: kAXMinimizedAttribute as CFString) == false else { return ["appRestored": false] }
			} else {
				// AppKit can withdraw every AXWindow on a different Space. Only activate by process when
				// the clicked window is its sole ordinary window assigned to a desktop. Never guess a sibling.
				guard !wasOnscreen, soleDesktopWindow(pid: pid, id: id) else { return ["appRestored": false] }
			}
			guard clientConnected(client) else { return ["appRestored": false] }
			// Publish the run owner before AppKit can switch Spaces. Desktop also verifies actual foreground ownership.
			if !wasActive || !wasOnscreen { ForegroundActivity.shared.tookForeground(targetPid: pid, runId: run) }
			if let exact { _ = AXUIElementPerformAction(exact, kAXRaiseAction as CFString) }
			if clientConnected(client) { _ = app.activate() }
			let end = Date().addingTimeInterval(1.8)
			var signalled = false
			repeat {
				if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
					let onscreen = appWindowIds(pid: pid).contains(id)
					if (!wasActive || (!wasOnscreen && onscreen)) && !signalled {
						ForegroundActivity.shared.tookForeground(targetPid: pid, runId: run)
						signalled = true
					}
					if !clientConnected(client) {
						if let previous, previous.processIdentifier != pid { _ = previous.activate() }
						return ["appRestored": false]
					}
					if onscreen,
						let focused = copyAttribute(AXUIElementCreateApplication(pid), attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement),
						exactWindowID(focused) == id { return ["appRestored": true] }
				} else if signalled { break }
				usleep(45_000)
			} while Date() < end
			if app.isActive, let previous, previous.processIdentifier != pid { _ = previous.activate() }
			return ["appRestored": false]
		}
		if let id = optionalIntArg(request, "windowId"), !appWindowIds(pid: pid).contains(UInt32(clamping: id)) {
			return ["appRestored": false, "offSpace": true]
		}
		// Tangu: only the adapter sends this (to bring a covered page forward); Desktop's own window switching uses
		// focusWindow. Putting an app the user was not in on top takes the screen like a real click does, so say so.
		let wasActive = app.isActive
		let appRestored = app.activate()
		if !wasActive && appRestored { ForegroundActivity.shared.tookForeground(targetPid: pid, runId: optionalStringArg(request, "runId")) }
		var restoredWindowTitle = ""
		var windowRestored = false

		if !targetTitle.isEmpty {
			let appElement = AXUIElementCreateApplication(pid)
			let windows = axElementArray(appElement, attribute: kAXWindowsAttribute as CFString)
			let normalizedTarget = targetTitle.lowercased()
			if let match = windows.first(where: {
				(stringAttribute($0, attribute: kAXTitleAttribute as CFString) ?? "")
					.trimmingCharacters(in: .whitespacesAndNewlines)
					.lowercased() == normalizedTarget
			}) {
				restoredWindowTitle = stringAttribute(match, attribute: kAXTitleAttribute as CFString) ?? ""
				let setMainStatus = AXUIElementSetAttributeValue(match, kAXMainAttribute as CFString, kCFBooleanTrue)
				let setFocusedStatus = AXUIElementSetAttributeValue(match, kAXFocusedAttribute as CFString, kCFBooleanTrue)
				let raiseStatus = AXUIElementPerformAction(match, kAXRaiseAction as CFString)
				windowRestored = setMainStatus == .success || setFocusedStatus == .success || raiseStatus == .success
			}
		}

		return [
			"restored": appRestored || windowRestored,
			"appRestored": appRestored,
			"windowRestored": windowRestored,
			"appName": app.localizedName ?? "Unknown App",
			"windowTitle": restoredWindowTitle,
		]
	}

	private func setWindowFrame(_ request: [String: Any]) throws -> [String: Any] {
		let pid = Int32(try intArg(request, "pid"))
		let windowId = optionalIntArg(request, "windowId").map { UInt32($0) }
		let windowRef = optionalStringArg(request, "windowRef")
		guard let window = windowElement(pid: pid, windowId: windowId, windowRef: windowRef) else {
			return ["ok": false, "reason": "window_not_found"]
		}
		let x = try doubleArg(request, "x")
		let y = try doubleArg(request, "y")
		// Tangu(协议 14):width/height 可一起省 = 只挪不缩放。贴边面板拖动时每帧都在挪目标窗口,
		// 同尺寸再写一遍 kAXSize 会让一些 App 每帧重排一次。参数全部校验完才动窗口:报错了就不该已经挪过。
		var size: CGSize?
		if request["width"] != nil || request["height"] != nil {
			size = CGSize(width: max(100.0, try doubleArg(request, "width")), height: max(80.0, try doubleArg(request, "height")))
		}
		var origin = CGPoint(x: x, y: y)
		guard let originValue = AXValueCreate(.cgPoint, &origin) else {
			throw BridgeFailure(message: "Failed to create AX frame values", code: "frame_value_failed")
		}
		let positionStatus = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, originValue)
		var sizeStatus: AXError?
		if var size {
			guard let sizeValue = AXValueCreate(.cgSize, &size) else {
				throw BridgeFailure(message: "Failed to create AX frame values", code: "frame_value_failed")
			}
			sizeStatus = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, sizeValue)
		}
		let frame = frameForWindow(window)
		return [
			"ok": positionStatus == .success || sizeStatus == .success,
			"positionStatus": Int(positionStatus.rawValue),
			"sizeStatus": sizeStatus.map { Int($0.rawValue) } ?? NSNull(),
			"framePoints": ["x": frame.origin.x, "y": frame.origin.y, "w": frame.width, "h": frame.height],
		]
	}

	private func focusWindow(_ request: [String: Any]) throws -> [String: Any] {
		let pid = Int32(try intArg(request, "pid"))
		let windowId = optionalIntArg(request, "windowId").map { UInt32($0) }
		let windowRef = optionalStringArg(request, "windowRef")
		if boolArg(request, "requireOnscreen") == true, let windowId, !appWindowIds(pid: pid).contains(windowId) {
			return ["focused": false, "reason": "off_space"]
		}
		guard let window = windowElement(pid: pid, windowId: windowId, windowRef: windowRef) else {
			return ["focused": false, "reason": "window_not_found"]
		}

		let appElement = AXUIElementCreateApplication(pid)
		if let focusedWindow = copyAttribute(appElement, attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement),
			sameElement(focusedWindow, window)
		{
			return ["focused": true, "alreadyFocused": true]
		}

		let setMainStatus = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
		let setFocusedStatus = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
		let raiseStatus = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
		let focused = setMainStatus == .success || setFocusedStatus == .success || raiseStatus == .success
		var result: [String: Any] = [
			"focused": focused,
			"setMain": setMainStatus == .success,
			"setFocused": setFocusedStatus == .success,
			"raised": raiseStatus == .success,
		]
		if !focused {
			result["reason"] = "focus_failed"
		}
		return result
	}

	private func scoreWindow(_ window: [String: Any]) -> Int {
		var score = 0
		if (window["isFocused"] as? Bool) == true { score += 100 }
		if (window["isMain"] as? Bool) == true { score += 80 }
		if (window["isMinimized"] as? Bool) == false { score += 40 }
		if (window["isOnscreen"] as? Bool) == true { score += 20 }
		if window["windowId"] != nil { score += 10 }
		return score
	}

	private func rootKind(role: String, subrole: String) -> String {
		if role == "AXSheet" { return "sheet" }
		if subrole.localizedCaseInsensitiveContains("popover") { return "popover" }
		if subrole.localizedCaseInsensitiveContains("dialog") || role == "AXDialog" { return "dialog" }
		return "window"
	}

	private func isDialogLikeRoot(role: String, subrole: String) -> Bool {
		let text = "\(role) \(subrole)"
		return text.range(of: "dialog", options: [.caseInsensitive]) != nil
			|| text.range(of: "modal", options: [.caseInsensitive]) != nil
			|| text.range(of: "sheet", options: [.caseInsensitive]) != nil
	}

	private func rootMetadata(pairing: WindowPairing, sheetCount: Int) -> [String: Any] {
		["pairing": ["confidence": pairing.confidence, "score": pairing.score], "sheetCount": sheetCount]
	}

	private func broadRootCandidateApps(entries: [[String: Any]]) -> [[String: Any]] {
		cgBroadRootOwners(entries: entries).compactMap { owner in
			guard owner.pid != getpid(), pidIsAlive(owner.pid) else { return nil }
			var app: [String: Any] = ["appName": owner.name, "pid": Int(owner.pid)]
			if let bundleId = NSRunningApplication(processIdentifier: owner.pid)?.bundleIdentifier {
				app["bundleId"] = bundleId
			}
			return app
		}
	}

	// Only a complete, single-process listing may establish that an app has exactly one window.
	// Desktop-wide discovery and internal focus checks keep their existing selection policies.
	private func withWindowCatalog<T>(pid: Int32?, wire: MacosWireProtocol, client: Int32?,
		read: (DSHWindowCatalog?) throws -> T) throws -> T {
		guard wire.usesDSHObservation else { return try read(nil) }
		func verifyConsole() throws {
			let locked = NativePlatform.sessionLocked()
			if locked == true {
				throw BridgeFailure(message: "The Mac is locked. Stop and wait for the user to unlock it before listing windows.", code: "screen_locked")
			}
			try NativePlatform.requireUnlocked(locked)
		}
		do {
			try verifyConsole()
			guard let pid else { return try read(nil) }
			let catalog = DSHWindowCatalog(owner: try NativePlatform.identity(pid), connected: { self.clientConnected(client) })
			let result = try read(catalog)
			try verifyConsole()
			try NativePlatform.verify(catalog.owner)
			return result
		} catch let failure as NativeFailure {
			if failure.code == "NATIVE_CANCELLED" || failure.code == "PERMISSION_DENIED" { throw failure }
			throw DSHWindowCatalog.unavailable()
		}
	}

	private func listRoots(pid: Int32?, title: String? = nil, catalog: DSHWindowCatalog? = nil) throws -> [String: Any] {
		let requestedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
		let entries = allCGWindowEntries()
		let isBroadDiscovery = pid == nil && requestedTitle.isEmpty
		let apps: [[String: Any]]
		if let pid {
			apps = [["pid": Int(pid)]]
		} else if !requestedTitle.isEmpty {
			let matchingPids = Set(entries.compactMap { entry -> Int32? in
				let candidate = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
				guard candidate == requestedTitle || candidate.contains(requestedTitle) else { return nil }
				return (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
			})
			apps = listApps(cgEntries: entries).filter { app in
				guard let rawPid = app["pid"] as? Int else { return false }
				return matchingPids.contains(Int32(rawPid))
			}
		} else {
			apps = broadRootCandidateApps(entries: entries)
		}
		var roots: [[String: Any]] = []
		for app in apps {
			guard let rawPid = app["pid"] as? Int else { continue }
			let appPid = Int32(rawPid)
			let appName = app["appName"] as? String ?? processName(pid: appPid) ?? "Unknown App"
			let bundleId = app["bundleId"] as? String
			for var root in try listWindows(pid: appPid, cgEntries: entries, messagingTimeout: isBroadDiscovery ? 0.25 : 1.0, catalog: catalog) {
				root["pid"] = rawPid
				root["appName"] = appName
				if let bundleId { root["bundleId"] = bundleId }
				roots.append(root)
			}
			if pid != nil && CGPreflightScreenCaptureAccess() && NSRunningApplication(processIdentifier: appPid)?.isHidden == false {
				let known = Set(roots.compactMap { ($0["windowId"] as? NSNumber)?.uint32Value })
				roots.append(contentsOf: try visualWindowRoots(pid: appPid, excluding: known, entries: entries, requireComplete: catalog != nil))
			}
			let popupCandidates = cgPopupMenuCandidates(pid: appPid, entries: entries)
			let menuScope = catalog != nil && !popupCandidates.isEmpty ? DSHReadScope(until: .now + .milliseconds(500)) : nil
			defer { menuScope?.end() }
			let menuElements = popupCandidates.isEmpty ? [] : openMenuElements(pid: appPid, messagingTimeout: isBroadDiscovery ? 0.25 : 1.0)
			for (index, candidate) in popupCandidates.enumerated() {
				let menuElement = index < menuElements.count ? menuElements[index] : nil
				let menuRef = menuElement.map { refStore.storeWindow($0) } ?? "cgmenu:\(candidate.windowId)"
				var menu: [String: Any] = [
					"kind": "menu",
					"rootRef": menuRef,
					"windowRef": menuRef,
					"windowId": Int(candidate.windowId),
					"zOrder": candidate.zOrder,
					"title": menuElement.flatMap { stringAttribute($0, attribute: kAXTitleAttribute as CFString) } ?? candidate.title,
					"role": "AXMenu",
					"subrole": "",
					"isModal": false,
					"framePoints": ["x": candidate.bounds.origin.x, "y": candidate.bounds.origin.y, "w": candidate.bounds.width, "h": candidate.bounds.height],
					"scaleFactor": displayScaleFactor(for: candidate.bounds),
					"isMinimized": false,
					"isOnscreen": candidate.isOnscreen,
					"isMain": false,
					"isFocused": true,
					"metadata": ["pairing": ["confidence": menuElement == nil ? "low" : "high", "score": menuElement == nil ? 0 : 100], "sheetCount": 0],
					"pid": rawPid,
					"appName": appName,
				]
				if let bundleId { menu["bundleId"] = bundleId }
				roots.append(menu)
			}
			if menuScope?.exhausted == true { throw DSHWindowCatalog.unavailable() }
		}
		roots.sort { (($0["zOrder"] as? Int) ?? Int.max) < (($1["zOrder"] as? Int) ?? Int.max) }
		return ["roots": roots]
	}

	// A new process, window or scope must never inherit another read's cooldown.
	private let slowOutlines: NSCache<NSString, NSNumber> = {
		let cache = NSCache<NSString, NSNumber>()
		cache.countLimit = 128
		return cache
	}()

	/// AXWindows can omit windows on inactive Spaces. Keep their window-server identities
	/// without raising the app or pairing them to an unrelated AX element by geometry.
	private let observedVisualWindows: NSCache<NSNumber, NSNumber> = {
		let cache = NSCache<NSNumber, NSNumber>()
		cache.countLimit = 128
		return cache
	}()

	private func visualWindowRoots(pid: Int32, excluding known: Set<UInt32>, entries: [[String: Any]], requireComplete: Bool) throws -> [[String: Any]] {
		guard #available(macOS 14.0, *) else { return [] }
		let observed = { (id: UInt32) in self.observedVisualWindows.object(forKey: NSNumber(value: id))?.int32Value == pid }
		let snapshot = windowSnapshot(entries: entries)
		guard WindowCatalogPolicy.mayHaveUnlistedWindow(pid: pid, rows: snapshot.rows, known: known, observed: observed) else { return [] }
		let windows: [SCWindow]
		if let content = shareableCatalog.reusable(pid: pid, current: snapshot) {
			windows = content.windows
		} else {
			let started = Date()
			let ready = DispatchSemaphore(value: 0)
			let found = Box<SCShareableContent?>(nil)
			SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, _ in
				found.value = content
				ready.signal()
			}
			let listed = ready.wait(timeout: .now() + 2) == .success
			WindowListingMeter.add(count: 1, milliseconds: Date().timeIntervalSince(started) * 1_000)
			guard listed, let content = found.value else {
				if requireComplete { throw DSHWindowCatalog.unavailable() }
				return []
			}
			shareableCatalog.store(content, snapshot: snapshot, listedAt: started)
			windows = content.windows
		}
		// A reused list can hold an older title; the window server has the current one.
		var titles: [UInt32: String] = [:]
		for entry in entries {
			if let id = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value, let title = entry[kCGWindowName as String] as? String { titles[id] = title }
		}
		return windows.compactMap { w in
			// During a Space transition the image can already be onscreen while AX still omits the window.
			guard w.owningApplication?.processID == pid, !w.isOnScreen || observed(w.windowID), w.windowLayer == 0,
				!known.contains(w.windowID), w.frame.width >= 100, w.frame.height >= 80 else { return nil }
			let ref = "cgwindow:\(pid):\(w.windowID)"
			return ["kind": "window", "windowRef": ref, "rootRef": ref, "windowId": Int(w.windowID), "pid": Int(pid),
				"appName": w.owningApplication?.applicationName ?? "", "bundleId": w.owningApplication?.bundleIdentifier ?? "",
				"title": titles[w.windowID] ?? w.title ?? "", "isOnscreen": w.isOnScreen, "role": "AXWindow", "zOrder": 9999,
				"framePoints": ["x": w.frame.minX, "y": w.frame.minY, "w": w.frame.width, "h": w.frame.height]]
		}
	}

	private func windowSnapshot(entries: [[String: Any]]? = nil) -> WindowSnapshot {
		var ids = [CGDirectDisplayID](repeating: 0, count: 16)
		var count: UInt32 = 0
		let listed = CGGetActiveDisplayList(UInt32(ids.count), &ids, &count) == .success
		return WindowSnapshot(rows: (entries ?? allCGWindowEntries()).compactMap(WindowRow.init), displays: listed ? ids.prefix(Int(count)).map(CGDisplayBounds) : [])
	}

	private func listWindows(pid: Int32, cgEntries: [[String: Any]]? = nil, messagingTimeout: Float = 1.0,
		catalog: DSHWindowCatalog? = nil) throws -> [[String: Any]] {
		let scope = catalog.map { DSHReadScope(until: $0.access.deadline) }
		defer { scope?.end() }
		ensureEnhancedAccessibility(pid: pid)
		let appElement = AXUIElementCreateApplication(pid)
		let windows: [AXUIElement]
		let fields: [AXUIElement: DSHWindowFields]
		if let catalog {
			(windows, fields) = try catalog.read(appElement)
		} else {
			AXUIElementSetMessagingTimeout(appElement, messagingTimeout)
			windows = Array(axElementArray(appElement, attribute: kAXWindowsAttribute as CFString).prefix(128))
			fields = [:]
		}
		let entries = cgEntries ?? allCGWindowEntries()
		let candidates = cgWindowCandidates(pid: pid, entries: entries)
		let pairings = windowPairings(windows: windows, candidates: candidates, fields: fields)
		// A nonstandard layer excludes a window from geometric pairing. It does
		// not make an exactly identified window disappear from its current Space.
		// Consult the same snapshot without broadening the set of candidates.
		let visibleIds: Set<UInt32> = catalog == nil ? [] : Set(entries.compactMap { entry in
			guard (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
				let row = WindowRow(entry), row.onScreen else { return nil }
			return row.id
		})

		var output: [[String: Any]] = []
		for (zIndex, window) in windows.enumerated() {
			try catalog?.check()
			let info = fields[window]
			let axTitle = info.map { $0.title ?? "" } ?? stringAttribute(window, attribute: kAXTitleAttribute as CFString) ?? ""
			let axRole = info?.role ?? stringAttribute(window, attribute: kAXRoleAttribute as CFString) ?? ""
			let axSubrole = info?.subrole ?? stringAttribute(window, attribute: kAXSubroleAttribute as CFString) ?? ""
			let axFrame = info?.frame ?? frameForWindow(window)
			let pairing = pairings[ObjectIdentifier(window)] ?? WindowPairing(candidate: nil, score: -Double.greatestFiniteMagnitude, confidence: "low")
			let candidate = pairing.candidate
			let isOnscreen = candidate.map {
				$0.isOnscreen || (pairing.confidence == "exact" && visibleIds.contains($0.windowId))
			} ?? false

			let effectiveFrame = axFrame.width > 1 && axFrame.height > 1 ? axFrame : (candidate?.bounds ?? axFrame)
			if catalog != nil && (effectiveFrame.width <= 0 || effectiveFrame.height <= 0) { throw DSHWindowCatalog.unavailable() }
			if effectiveFrame.width < 100 || effectiveFrame.height < 80 { continue }
			let hasUsableAXFrame = axFrame.width > 1 && axFrame.height > 1
			let title = hasUsableAXFrame && !axTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? axTitle : (candidate?.title.isEmpty == false ? candidate!.title : axTitle)
			let windowRef = refStore.storeWindow(window)
			let isMinimized = info?.minimized ?? boolAttribute(window, attribute: kAXMinimizedAttribute as CFString) ?? false
			let isMain = info?.main ?? boolAttribute(window, attribute: kAXMainAttribute as CFString) ?? false
			let isFocused = info?.focused ?? boolAttribute(window, attribute: kAXFocusedAttribute as CFString) ?? false
			let sheets = info?.sheets ?? sheetElements(of: window)
			let sheetCount = sheets.count
			let isModal = (info?.modal ?? boolAttribute(window, attribute: "AXModal" as CFString) ?? false) || sheetCount > 0 || isDialogLikeRoot(role: axRole, subrole: axSubrole)
			let scale = displayScaleFactor(for: effectiveFrame)

			var item: [String: Any] = [
				"kind": rootKind(role: axRole, subrole: axSubrole),
				"rootRef": windowRef,
				"windowRef": windowRef,
				"zOrder": candidate?.zOrder ?? zIndex,
				"title": title,
				"role": axRole,
				"subrole": axSubrole,
				"isModal": isModal,
				"framePoints": [
					"x": effectiveFrame.origin.x,
					"y": effectiveFrame.origin.y,
					"w": effectiveFrame.size.width,
					"h": effectiveFrame.size.height,
				],
				"scaleFactor": scale,
				"isMinimized": isMinimized,
				"isOnscreen": isOnscreen,
				"isMain": isMain,
				"isFocused": isFocused,
				"metadata": rootMetadata(pairing: pairing, sheetCount: sheetCount),
			]
			if let candidate {
				item["windowId"] = Int(candidate.windowId)
			}
			output.append(item)

			for sheet in sheets {
				let sheetRef = refStore.storeWindow(sheet)
				let sheetInfo = fields[sheet]
				let sheetTitle = sheetInfo == nil ? stringAttribute(sheet, attribute: kAXTitleAttribute as CFString) : sheetInfo?.title
				let sheetFrame = sheetInfo?.frame ?? frameForWindow(sheet)
				let sheetCandidate = bestCandidate(frame: sheetFrame, title: sheetTitle ?? "", candidates: candidates)
				var sheetItem: [String: Any] = [
					"kind": "sheet",
					"rootRef": sheetRef,
					"windowRef": sheetRef,
					"zOrder": sheetCandidate?.zOrder ?? candidate?.zOrder ?? zIndex,
					"title": sheetTitle ?? title,
					"role": sheetInfo?.role ?? stringAttribute(sheet, attribute: kAXRoleAttribute as CFString) ?? "AXSheet",
					"subrole": sheetInfo?.subrole ?? stringAttribute(sheet, attribute: kAXSubroleAttribute as CFString) ?? "",
					"isModal": true,
					"framePoints": ["x": sheetFrame.origin.x, "y": sheetFrame.origin.y, "w": sheetFrame.width, "h": sheetFrame.height],
					"scaleFactor": displayScaleFactor(for: sheetFrame),
					"isMinimized": false,
					"isOnscreen": sheetCandidate?.isOnscreen ?? isOnscreen,
					"isMain": false,
					"isFocused": isFocused,
					"metadata": ["pairing": ["confidence": sheetCandidate == nil ? pairing.confidence : "high", "score": sheetCandidate == nil ? pairing.score : 100], "sheetCount": 0],
				]
				if let sheetCandidate { sheetItem["windowId"] = Int(sheetCandidate.windowId) }
				output.append(sheetItem)
			}
		}
		try catalog?.check()
		return output
	}

	/// Tangu 新增(协议 16):一扇窗口此刻的画面(JPEG),给 Forsion「引用窗口」时附截图用。只截图 —— 不碰 AX、不开
	/// AXEnhancedUserInterface,窗口被挡住也截得到(ScreenCaptureKit 按窗口截)。没有屏幕录制授权时直接报
	/// screen_recording_denied,**不去碰** ScreenCaptureKit:那会弹系统授权框,而这条命令是按快捷键时调的。
	private func windowImage(_ request: [String: Any], client: Int32?, dsh: Bool) throws -> [String: Any] {
		guard let windowId = optionalIntArg(request, "windowId"), windowId > 0, windowId <= Int(UInt32.max) else {
			throw BridgeFailure(message: "windowImage needs a positive windowId", code: "invalid_args")
		}
		guard CGPreflightScreenCaptureAccess() else {
			throw BridgeFailure(message: "The helper does not have the Screen Recording permission", code: "screen_recording_denied")
		}
		let maxDimension = max(64, optionalIntArg(request, "maxDimension") ?? 1600)
		let capture = try observationCapture(windowId: UInt32(windowId), expectedPid: optionalIntArg(request, "expectedPid"), client: client, dsh: dsh)
		if let expectedPid = optionalIntArg(request, "expectedPid"),
			(capture.ownerPID ?? pidForWindowId(UInt32(windowId))).map(Int.init) != expectedPid {
			throw BridgeFailure(message: "The sampled window changed owner", code: "root_not_found")
		}
		let image = try scaledImage(capture.image, maxDimension: maxDimension)
		guard let jpeg = jpegData(image: image, quality: 0.8) else {
			throw BridgeFailure(message: "Failed to encode the window image as JPEG", code: "encoding_failed")
		}
		return ["jpegBase64": jpeg.base64EncodedString(), "width": image.width, "height": image.height]
	}

	private func look(_ request: [String: Any], client: Int32?, wire: MacosWireProtocol) throws -> [String: Any] {
		let dsh = wire.usesDSHObservation, captureTextFocus = wire.literalWindowKeys, captureSelection = wire.supportsCommittedWindowText
		let windowId = optionalIntArg(request, "windowId").map { UInt32($0) }
		let windowRef = optionalStringArg(request, "windowRef")
		let maxDimension = optionalIntArg(request, "maxDimension").map { max(1, $0) }
		let readText = optionalStringArg(request, "readText") ?? "auto"
		let baseLookId = optionalStringArg(request, "baseLookId")
		let includeImage = boolArg(request, "includeImage") ?? true
		let publishTarget = !(boolArg(request, "preserveLiveTarget") ?? false)
		guard readText == "auto" || readText == "always" || readText == "never" else {
			throw BridgeFailure(message: "readText must be auto, always, or never", code: "invalid_args")
		}

		let requestedRoot = windowRef.flatMap { refStore.window(for: $0) }
		// Bind both ends of observation to one process generation, even if a PID is recycled.
		let process: ProcessIdentity?
		if wire.usesDSHInput {
			guard let expected = optionalIntArg(request, "expectedPid").flatMap(Int32.init(exactly:))
				?? windowId.flatMap(pidForWindowId) ?? requestedRoot.flatMap(pidForElement),
				let owner = try? NativePlatform.identity(expected) else {
				throw BridgeFailure(message: "Cannot verify the observed application. Inspect the window again.", code: "stale_look")
			}
			process = owner
		} else { process = nil }
		let requestedRole = requestedRoot.flatMap { root in
			AXUIElementSetMessagingTimeout(root, 0.08)
			defer { AXUIElementSetMessagingTimeout(root, 0) }
			return stringAttribute(root, attribute: kAXRoleAttribute as CFString)
		} ?? ""
		let isMenuRoot = requestedRole == "AXMenu" || (windowRef?.hasPrefix("cgmenu:") == true)
		let voicePid = boolArg(request, "voiceSession") == true ? optionalIntArg(request, "expectedPid").flatMap(Int32.init(exactly:)) : nil
		let observedAt = WindowTouches.shared.beginObservation(window: windowId ?? 0, pid: voicePid)
		let voiceWindows = voicePid.flatMap { openWindows(pid: $0, includeBackground: true) }
		if voicePid != nil && voiceWindows?.contains(Int(windowId ?? 0)) != true {
			throw BridgeFailure(message: "Cannot verify the app's windows.", code: "window_list_unknown")
		}
		let captureStart = Date()
		let visualRoot = windowRef?.hasPrefix("cgwindow:") == true
		let screenshotOnly = dsh && boolArg(request, "screenshotOnly") == true && includeImage && readText == "never"
			&& optionalStringArg(request, "scopeRef") == nil && windowId != nil && !isMenuRoot
		let shouldCapture = !isMenuRoot && (includeImage || readText == "always")
		let capture = try shouldCapture ? windowId.map {
			try observationCapture(windowId: $0, expectedPid: optionalIntArg(request, "expectedPid"), client: client, dsh: dsh)
		} : nil
		let captureMs = capture.map { _ in elapsedMs(captureStart) } ?? 0

		let pid: Int32
		if let windowId, let ownerPid = capture?.ownerPID ?? pidForWindowId(windowId) {
			pid = ownerPid
		} else if let requestedRoot, let owner = pidForElement(requestedRoot) {
			pid = owner
		} else {
			throw BridgeFailure(message: "Root is not owned by a running app", code: "root_not_found")
		}
		if let expectedPid = optionalIntArg(request, "expectedPid"), Int(pid) != expectedPid {
			throw BridgeFailure(message: "The observed window changed owner", code: "root_not_found")
		}
		// The selection belongs to this observation, including a semantic ref-only observation.
		// Keep its range inside the helper. An unresponsive focus provider must not stall capture.
		let capturedFocus: AXUIElement?
		if captureSelection || (captureTextFocus && includeImage && capture != nil) {
			let app = AXUIElementCreateApplication(pid)
			AXUIElementSetMessagingTimeout(app, 0.08)
			capturedFocus = focusedInputElement(app)
		} else {
			capturedFocus = nil
		}
		let capturedSelection: CFRange? = capturedFocus.flatMap { field in
			guard captureSelection else { return nil }
			AXUIElementSetMessagingTimeout(field, 0.08)
			defer { AXUIElementSetMessagingTimeout(field, 0) }
			return isProtectedTextElement(field) ? nil : selectedTextRange(field)
		}
		if !screenshotOnly && !visualRoot { ensureEnhancedAccessibility(pid: pid) }
		if let windowRef, windowRef.hasPrefix("cgmenu:"), refStore.window(for: windowRef) == nil {
			let frame = windowId.flatMap { windowInfo(windowId: $0)?.bounds } ?? CGRect(x: 0, y: 0, width: 1, height: 1)
			let lookId = freshLookId()
			try storeLookRecord(LookRecord(lookId: lookId, pid: pid, windowId: windowId ?? 0, windowFrame: frame, imageWidth: max(1, Int(frame.width)), imageHeight: max(1, Int(frame.height)), hasImage: false, observedAt: observedAt, voiceWindows: voiceWindows), process: process, publishTarget: publishTarget)
			let outline = LookNode(element: nil, ref: windowRef, role: "AXMenu", subrole: "", identifier: "", title: "Menu", description: "", value: "", actions: [], canPress: false, canFocus: false, canSetValue: false, canScroll: false, canIncrement: false, canDecrement: false, isTextInput: false, rect: CGRect(x: 0, y: 0, width: max(1, frame.width), height: max(1, frame.height)), pictureOnly: true)
			return [
				"lookId": lookId,
				"capturedAt": captureStart.timeIntervalSince1970,
				"window": ["windowId": Int(windowId ?? 0), "rootRef": windowRef, "kind": "menu", "framePoints": ["x": frame.origin.x, "y": frame.origin.y, "w": frame.width, "h": frame.height], "scaleFactor": displayScaleFactor(for: frame), "isModal": false, "metadata": ["pairing": ["confidence": "low", "score": 0], "sheetCount": 0], "role": "AXMenu", "subrole": ""],
				"outline": outline.payload(),
				"timings": ["captureMs": 0, "describeMs": 0, "readTextMs": 0],
			]
		}
		if visualRoot || screenshotOnly {
			guard let capture, let windowId, capture.ownerPID == pid, optionalStringArg(request, "scopeRef") == nil,
				!visualRoot || windowRef == "cgwindow:\(pid):\(windowId)" else {
				throw BridgeFailure(message: "This window requires a fresh visual or pixels observation.", code: "root_not_found")
			}
			let exact: Bool
			if visualRoot {
				exact = true
				observedVisualWindows.setObject(NSNumber(value: pid), forKey: NSNumber(value: windowId))
			} else if let requestedRoot {
				AXUIElementSetMessagingTimeout(requestedRoot, 0.08)
				defer { AXUIElementSetMessagingTimeout(requestedRoot, 0) }
				let resolved = exactWindowID(requestedRoot)
				guard pidForElement(requestedRoot) == pid, resolved == nil || resolved == windowId else {
					throw BridgeFailure(message: "The picture target has changed", code: "stale_look")
				}
				exact = resolved == windowId
			} else {
				exact = windowRef == nil && optionalIntArg(request, "expectedPid") == Int(pid)
			}
			let ref = windowRef ?? ""
			let frame = capture.frame
			let image = try scaledImage(capture.image, maxDimension: maxDimension)
			guard let jpeg = jpegData(image: image, quality: 0.8) else { throw BridgeFailure(message: "Window image unavailable", code: "encoding_failed") }
			let width = image.width, height = image.height, lookId = freshLookId()
			let grid = pictureGrid(image)
			try storeLookRecord(LookRecord(lookId: lookId, pid: pid, windowId: windowId, windowFrame: frame, imageWidth: width, imageHeight: height, hasImage: true, grid: grid, dshCapture: dsh, maxDimension: maxDimension, focusedElement: capturedFocus, textSelection: capturedSelection, observedAt: observedAt, voiceWindows: voiceWindows, overlays: capture.overlays), process: process, publishTarget: publishTarget)
			let outline = LookNode(element: nil, ref: ref, role: "AXWindow", subrole: "", identifier: "", title: "", description: "", value: "", actions: [], canPress: false, canFocus: false, canSetValue: false, canScroll: false, canIncrement: false, canDecrement: false, isTextInput: false, rect: CGRect(x: 0, y: 0, width: width, height: height), pictureOnly: true)
			outline.truncated = dsh
			var picture: [String: Any] = ["jpegBase64": jpeg.base64EncodedString(), "width": width, "height": height]
			if let grid { picture["grid"] = grid.payload }
			if !capture.overlays.isEmpty { picture["overlays"] = capture.overlays.count }
			var response: [String: Any] = ["lookId": lookId, "capturedAt": captureStart.timeIntervalSince1970, "outline": outline.payload(), "image": picture,
				"window": ["windowId": Int(windowId), "rootRef": ref, "kind": "window", "role": "AXWindow", "isModal": false,
					"metadata": ["pairing": ["confidence": exact ? "exact" : "low", "score": exact ? 100 : 0]],
					"framePoints": ["x": frame.minX, "y": frame.minY, "w": frame.width, "h": frame.height], "scaleFactor": Double(width) / max(1, frame.width)],
				"timings": ["captureMs": captureMs, "describeMs": 0, "readTextMs": 0]]
			if dsh { response["observation"] = DSHObservation(reason: "pixels").status }
			return response
		}
		let outlineMs = includeImage ? optionalIntArg(request, "outlineMs") : nil
		let deadline = ContinuousClock.now + .milliseconds(max(0, min(1500, outlineMs ?? 1500)))
		let readScope = DSHReadScope(until: deadline)
		defer { readScope.end() }
		guard let window = windowElement(pid: pid, windowId: windowId, windowRef: windowRef) else {
			throw BridgeFailure(message: "Root is not available through Accessibility", code: "root_not_found")
		}
		let rootElement: AXUIElement
		if let scopeRef = optionalStringArg(request, "scopeRef") {
			guard let scoped = refStore.element(for: scopeRef), isElement(scoped, descendantOf: window) else {
				throw BridgeFailure(message: "Scope ref is stale or outside the target root", code: "element_ref_invalid")
			}
			rootElement = scoped
		} else {
			rootElement = window
		}

		let rootFrame = frameForWindow(window)
		let imageWidth: Int
		let imageHeight: Int
		let imagePayload: [String: Any]?
		var grid: WindowGrid?
		let transform: (CGRect) -> CGRect
		if let capture {
			let outputImage = try scaledImage(capture.image, maxDimension: maxDimension)
			imageWidth = outputImage.width
			imageHeight = outputImage.height
			transform = rectTransform(windowFrame: capture.frame, imageWidth: outputImage.width, imageHeight: outputImage.height)
			if includeImage {
				guard let jpeg = jpegData(image: outputImage, quality: 0.8) else {
					throw BridgeFailure(message: "Failed to encode look image as JPEG", code: "encoding_failed")
				}
				var payload: [String: Any] = ["jpegBase64": jpeg.base64EncodedString(), "width": outputImage.width, "height": outputImage.height]
				if !capture.overlays.isEmpty { payload["overlays"] = capture.overlays.count }
				grid = pictureGrid(outputImage)
				if let grid { payload["grid"] = grid.payload }
				imagePayload = payload
			} else {
				imagePayload = nil
			}
		} else {
			imageWidth = max(1, Int(rootFrame.width))
			imageHeight = max(1, Int(rootFrame.height))
			imagePayload = nil
			transform = rectTransform(windowFrame: rootFrame, imageWidth: imageWidth, imageHeight: imageHeight)
		}
		let slowKey = windowId.flatMap { id -> NSString? in
			guard id > 0, let owner = try? NativePlatform.identity(pid) else { return nil }
			return "\(pid):\(owner.startedSeconds).\(owner.startedMicroseconds):\(id):\(optionalStringArg(request, "scopeRef") ?? "")" as NSString
		}
		let skipOutline = slowKey.flatMap { slowOutlines.object(forKey: $0) }.map {
			ProcessInfo.processInfo.systemUptime - $0.doubleValue < 5
		} ?? false
		let describeStart = Date()
		let webFlush: [String: Any]? = !skipOutline && (boolArg(request, "flushWeb") ?? true)
			? flushPendingWebUpdates(pid: pid, window: window, windowId: windowId)
			: nil
		let observation = try skipOutline ? DSHObservation(reason: "slow") :
			DSHObservation.read(rootElement, until: deadline, connected: { self.clientConnected(client) })
		guard clientConnected(client) else { throw BridgeFailure(message: "Observation cancelled", code: "cancelled") }
		if dsh, let capture, let windowId {
			guard let current = windowInfo(windowId: windowId), current.pid == pid else {
				throw BridgeFailure(message: "The window changed during observation", code: "stale_look")
			}
			try WindowGeometry.validate(before: WindowBounds(capture.frame), after: WindowBounds(current.bounds),
				accessibility: WindowBounds(rootFrame))
		}
		let outline = observationOutline(observation, observedAt: observedAt, transform: transform, fallback: rootFrame)
		if !skipOutline, observation.reason == "deadline" || observation.reason == "slow", let slowKey {
			slowOutlines.setObject(NSNumber(value: ProcessInfo.processInfo.systemUptime), forKey: slowKey)
		}
		let describeMs = elapsedMs(describeStart)
		if observation.complete, let windowId, sameElement(rootElement, window) {
			rememberWebAreas(in: outline, pid: pid, windowId: windowId)
			markUniqueControls(in: outline)
		}

		var readTextMs = 0
		var readTextExecuted = false
		if let capture, readText == "always" {
			readTextExecuted = true
			let textStart = Date()
			let boxes = try recognizeText(in: capture.image, outputWidth: imageWidth, outputHeight: imageHeight)
			attachOCR(boxes, to: outline, overlays: capture.overlays.map { transform($0.frame) })
			readTextMs = elapsedMs(textStart)
		}

		let lookId = freshLookId()
		let baseRecord = baseLookId.flatMap { lookRecord(for: $0) }
		if let baseRecord, baseRecord.pid != pid || baseRecord.process != process || (windowId != nil && baseRecord.windowId != windowId) {
			throw BridgeFailure(message: "The base observation belongs to a different window.", code: "stale_look")
		}
		var parentWindowId = baseRecord?.parentWindowId
		if windowId == nil && parentWindowId == nil, let parent = parentElement(window),
			stringAttribute(parent, attribute: kAXRoleAttribute as CFString) == "AXWindow" {
			let pairing = pairingForWindow(parent, pid: pid)
			if pairing.confidence != "low" { parentWindowId = pairing.candidate?.windowId }
		}
		try storeLookRecord(LookRecord(
			lookId: lookId, pid: pid,
			windowId: windowId ?? baseRecord?.windowId ?? 0,
			windowFrame: baseRecord?.windowFrame ?? capture?.frame ?? rootFrame,
			imageWidth: baseRecord?.imageWidth ?? imageWidth,
			imageHeight: baseRecord?.imageHeight ?? imageHeight,
			hasImage: baseRecord?.hasImage ?? (capture != nil), parentWindowId: parentWindowId,
			grid: grid ?? baseRecord?.grid, dshCapture: grid == nil ? (baseRecord?.dshCapture ?? false) : dsh,
			maxDimension: grid == nil ? baseRecord?.maxDimension : maxDimension,
			focusedElement: grid == nil && baseRecord != nil ? baseRecord?.focusedElement : capturedFocus,
			textSelection: grid == nil && baseRecord != nil ? baseRecord?.textSelection : capturedSelection,
			observedAt: grid == nil ? baseRecord?.observedAt ?? observedAt : observedAt, voiceWindows: voiceWindows,
			overlays: baseRecord?.overlays ?? capture?.overlays ?? []
		), process: process, publishTarget: publishTarget)
		let scale = (capture?.frame.width ?? rootFrame.width) > 0 ? Double(imageWidth) / (capture?.frame.width ?? rootFrame.width) : displayScaleFactor(for: rootFrame)
		let pairing = pairingForWindow(window, pid: pid)
		let whole = sameElement(rootElement, window)
		let role = whole ? outline.role : stringAttribute(window, attribute: kAXRoleAttribute as CFString) ?? ""
		let subrole = whole ? outline.subrole : stringAttribute(window, attribute: kAXSubroleAttribute as CFString) ?? ""
		let sheetCount = whole ? max(axElementArray(window, attribute: "AXSheets" as CFString).count,
			outline.children.filter { $0.role == "AXSheet" }.count) : sheetElements(of: window).count
		var response: [String: Any] = [
			"lookId": lookId,
			"capturedAt": captureStart.timeIntervalSince1970,
			"window": [
				"windowId": Int(windowId ?? 0),
				"rootRef": windowRef ?? refStore.storeWindow(window),
				"kind": rootKind(role: role, subrole: subrole),
				"framePoints": ["x": (capture?.frame ?? rootFrame).origin.x, "y": (capture?.frame ?? rootFrame).origin.y, "w": (capture?.frame ?? rootFrame).width, "h": (capture?.frame ?? rootFrame).height],
				"scaleFactor": scale,
				"isModal": (boolAttribute(window, attribute: "AXModal" as CFString) ?? false) || sheetCount > 0 || isDialogLikeRoot(role: role, subrole: subrole),
				"metadata": rootMetadata(pairing: pairing, sheetCount: sheetCount),
				"role": role,
				"subrole": subrole,
			],
			"outline": outline.payload(),
			"timings": ["captureMs": captureMs, "describeMs": describeMs, "readTextMs": readTextMs],
			"readText": ["requested": readText, "executed": readTextExecuted],
		]
		if dsh { response["observation"] = observation.status }
		if let imagePayload { response["image"] = imagePayload }
		if let webFlush { response["webFlush"] = webFlush }
		return response
	}

	/// Forsion patch, see UPSTREAM.md. 截图的灰度缩略网格(每格 8 像素),给适配层比两张截图的某一块变没变:
	/// 不用解码 JPEG,同一份画面算出来逐字节相同。第 0 行是画面最上面一行。
	private func pictureGrid(_ image: CGImage, cell: Int = 8) -> WindowGrid? {
		let cols = max(1, (image.width + cell - 1) / cell)
		let rows = max(1, (image.height + cell - 1) / cell)
		var bytes = [UInt8](repeating: 0, count: cols * rows)
		let drawn = bytes.withUnsafeMutableBytes { buffer -> Bool in
			guard let context = CGContext(data: buffer.baseAddress, width: cols, height: rows, bitsPerComponent: 8, bytesPerRow: cols, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
			context.interpolationQuality = .high
			context.draw(image, in: CGRect(x: 0, y: 0, width: cols, height: rows))
			return true
		}
		guard drawn else { return nil }
		return WindowGrid(cols: cols, rows: rows, cell: cell, bytes: Data(bytes))
	}

	private func elapsedMs(_ start: Date) -> Int {
		max(0, Int(Date().timeIntervalSince(start) * 1000.0))
	}

	private func storeLookRecord(_ observed: LookRecord, process: ProcessIdentity?, publishTarget: Bool) throws {
		var record = observed
		if let process {
			guard process.pid == observed.pid, (try? NativePlatform.verify(process)) != nil else {
				throw BridgeFailure(message: "The application changed during observation. Inspect the window again.", code: "stale_look")
			}
			record.process = process
		}
		lookRecordLock.lock()
		lookRecords[record.lookId] = record
		lookRecordOrder.append(record.lookId)
		while lookRecordOrder.count > 8 {
			let oldest = lookRecordOrder.removeFirst()
			lookRecords.removeValue(forKey: oldest)
		}
		lookRecordLock.unlock()
		// A voice watch was installed before capture. Never backdate a replacement if it was evicted.
		if record.voiceWindows == nil { WindowTouches.shared.observed(window: record.windowId, pid: record.pid, at: record.observedAt) }
		// Tangu:每次观察也算"agent 正在看这个窗口",liveView 据此选画面(唯一的 look 收口点,
		// 比在 look() 的各个分支里各挂一次可靠)。**不点光效** —— 光效只表示"正在动手"。
		if publishTarget && record.windowId != 0 {
			controlledLock.lock()
			controlledWindowId = record.windowId
			controlledPid = pidForWindowId(record.windowId) ?? controlledPid
			controlledAt = Date()
			controlledLock.unlock()
		}
	}

	private func freshLookId() -> String {
		"look_\(UUID().uuidString)"
	}

	// Verify the grid with the same capture path that produced it. The two ScreenCaptureKit
	// configurations can render different grids even when the window has not changed.
	private func matchesPicture(_ record: LookRecord, client: Int32?, requireOrigin: Bool) -> Bool {
		guard let before = record.grid,
			let shot = try? observationCapture(windowId: record.windowId, expectedPid: Int(record.pid), client: client, dsh: record.dshCapture),
			shot.ownerPID == record.pid, shot.frame.size == record.windowFrame.size,
			!requireOrigin || shot.frame.origin == record.windowFrame.origin else { return false }
		guard let image = try? scaledImage(shot.image, maxDimension: record.maxDimension),
			image.width == record.imageWidth, image.height == record.imageHeight,
			let after = pictureGrid(image) else { return false }
		return before.resembles(after)
	}

	private func verifyTextScreenshot(_ record: LookRecord, client: Int32?, reportUnsent: Bool = false) throws {
		guard matchesPicture(record, client: client, requireOrigin: false) else {
			throw BridgeFailure(message: "No text sent. The window no longer matches the screenshot. Observe the intended recipient or field and its caret before typing. If the view keeps changing, stop and report the blocked draft.", code: "text_screenshot_changed",
				inputDispatch: reportUnsent ? "none" : nil, delivery: "none")
		}
	}

	private func lookRecord(for lookId: String) -> LookRecord? {
		lookRecordLock.lock()
		defer { lookRecordLock.unlock() }
		return lookRecords[lookId]
	}

	private func rectTransform(windowFrame: CGRect, imageWidth: Int, imageHeight: Int) -> (CGRect) -> CGRect {
		let sx = windowFrame.width > 0 ? Double(imageWidth) / windowFrame.width : 1.0
		let sy = windowFrame.height > 0 ? Double(imageHeight) / windowFrame.height : 1.0
		return { frame in
			let x = (frame.origin.x - windowFrame.origin.x) * sx
			let y = (frame.origin.y - windowFrame.origin.y) * sy
			let w = frame.width * sx
			let h = frame.height * sy
			return self.clampRect(CGRect(x: x, y: y, width: w, height: h), width: imageWidth, height: imageHeight)
		}
	}

	private func clampRect(_ rect: CGRect, width: Int, height: Int) -> CGRect {
		let maxX = Double(width)
		let maxY = Double(height)
		let x1 = min(max(rect.minX, 0), maxX)
		let y1 = min(max(rect.minY, 0), maxY)
		let x2 = min(max(rect.maxX, 0), maxX)
		let y2 = min(max(rect.maxY, 0), maxY)
		return CGRect(x: x1, y: y1, width: max(0, x2 - x1), height: max(0, y2 - y1))
	}

	private func observationOutline(_ observation: DSHObservation, observedAt: TimeInterval, transform: (CGRect) -> CGRect, fallback: CGRect) -> LookNode {
		var nodes: [LookNode] = []
		for item in observation.nodes {
			let t = item.text
			let identifier = t.identifier ?? ""
			let title = t.title ?? "", description = t.description ?? "", value = t.value ?? ""
			let screenRect = item.rect
			let snapshot = AXRefStore.Snapshot(role: t.role, identifier: identifier,
				label: normalizedLabel([title, description, value].joined(separator: " ")), rect: screenRect, observedAt: observedAt)
			let visible = item.parent.flatMap { observation.nodes[$0].visible[["AXRow", "AXColumn", "AXCell"].contains(t.role) ? t.role : "*"] }
			let node = LookNode(element: item.element, ref: refStore.storeElement(item.element, snapshot: snapshot),
				role: t.role, subrole: t.subrole ?? "", identifier: identifier, title: title, description: description, value: value,
				actions: t.actions, canPress: t.actions.contains(kAXPressAction as String), canFocus: item.canFocus,
				canSetValue: t.valueWritable == true,
				canScroll: t.actions.contains { ["AXScrollDown", "AXScrollUp", "AXScrollLeft", "AXScrollRight"].contains($0) },
				canIncrement: t.actions.contains(kAXIncrementAction as String), canDecrement: t.actions.contains(kAXDecrementAction as String),
				isTextInput: ["AXTextField", "AXTextArea", "AXTextView", "AXSearchField", "AXComboBox", "AXEditableText", "AXSecureTextField"].contains(t.role),
				rect: transform(screenRect), focused: t.focused == true,
				offscreen: visible.map { list in !list.contains { sameElement($0, item.element) } } ?? false)
			if let rows = item.rows, rows > 0, let seen = item.visible["AXRow"]?.count {
				node.scrollExtent = ["seen": seen, "total": rows]
			}
			if let parent = item.parent { nodes[parent].children.append(node) }
			nodes.append(node)
		}
		let root = nodes.first ?? LookNode(element: nil, ref: "", role: "AXWindow", subrole: "", identifier: "", title: "",
			description: "", value: "", actions: [], canPress: false, canFocus: false, canSetValue: false,
			canScroll: false, canIncrement: false, canDecrement: false, isTextInput: false, rect: transform(fallback))
		root.truncated = !observation.complete
		return root
	}

	private func lookNode(element: AXUIElement, observedAt: TimeInterval, transform: (CGRect) -> CGRect, offscreen: Bool) -> LookNode {
		let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let subrole = stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? ""
		let actions = actionNames(element)
		var valueSettable = DarwinBoolean(false)
		let valueStatus = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &valueSettable)
		var focusedSettable = DarwinBoolean(false)
		let focusedStatus = AXUIElementIsAttributeSettable(element, kAXFocusedAttribute as CFString, &focusedSettable)
		let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXTextView", "AXSearchField", "AXComboBox", "AXEditableText", "AXSecureTextField"]
		let title = stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? ""
		let description = stringAttribute(element, attribute: kAXDescriptionAttribute as CFString) ?? ""
		let value = displayValue(element, role: role, subrole: subrole)
		let screenRect = frameForElement(element) ?? .zero
		let node = LookNode(
			element: element,
			ref: refStore.storeElement(element, snapshot: AXRefStore.Snapshot(
				role: role,
				identifier: stringAttribute(element, attribute: "AXIdentifier" as CFString) ?? "",
				label: normalizedLabel([title, description, value].joined(separator: " ")),
				rect: screenRect,
				observedAt: observedAt
			)),
			role: role,
			subrole: subrole,
			identifier: stringAttribute(element, attribute: "AXIdentifier" as CFString) ?? "",
			title: title,
			description: description,
			value: value,
			actions: actions,
			canPress: actions.contains(kAXPressAction as String),
			canFocus: focusedStatus == .success && focusedSettable.boolValue,
			canSetValue: valueStatus == .success && valueSettable.boolValue,
			canScroll: supportsAnyScrollAction(element),
			canIncrement: actions.contains(kAXIncrementAction as String),
			canDecrement: actions.contains(kAXDecrementAction as String),
			isTextInput: textRoles.contains(role),
			rect: transform(screenRect),
			focused: boolAttribute(element, attribute: kAXFocusedAttribute as CFString) == true,
			offscreen: offscreen
		)
		if node.canScroll {
			let rows = axElementArray(element, attribute: kAXRowsAttribute as CFString)
			let visibleRows = axElementArrayIfPresent(element, attribute: kAXVisibleRowsAttribute as CFString)
			if !rows.isEmpty, let visibleRows {
				node.scrollExtent = ["seen": visibleRows.count, "total": rows.count]
			}
		}
		return node
	}

	private func recognizeText(in image: CGImage, outputWidth: Int, outputHeight: Int) throws -> [OCRBox] {
		let semaphore = DispatchSemaphore(value: 0)
		let recognized = Box<[OCRBox]>([])
		let recognizedError = Box<Error?>(nil)
		let request = VNRecognizeTextRequest { request, error in
			defer { semaphore.signal() }
			if let error {
				recognizedError.value = error
				return
			}
			let observations = (request.results as? [VNRecognizedTextObservation]) ?? []
			recognized.value = observations.compactMap { observation in
				guard let candidate = observation.topCandidates(1).first else { return nil }
				let string = foldFullwidthASCII(candidate.string)
				let box = observation.boundingBox
				let x = box.origin.x * Double(outputWidth)
				let y = (1.0 - box.origin.y - box.height) * Double(outputHeight)
				let w = box.width * Double(outputWidth)
				let h = box.height * Double(outputHeight)
				return OCRBox(string: string, confidence: Double(candidate.confidence), rect: CGRect(x: x, y: y, width: w, height: h))
			}
		}
		request.recognitionLevel = .accurate
		request.usesLanguageCorrection = false
		request.recognitionLanguages = ocrRecognitionLanguages
		try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
		if semaphore.wait(timeout: .now() + .seconds(8)) == .timedOut {
			throw BridgeFailure(message: "Text recognition timed out", code: "text_recognition_timeout")
		}
		if let error = recognizedError.value {
			throw BridgeFailure(message: "Text recognition failed: \(error.localizedDescription)", code: "text_recognition_failed")
		}
		return recognized.value
	}

	/// overlays:叠在上面、一起画进截图的窗口(图上的框)。那里的字属于上面那扇窗口,不是它下面被盖住的控件:
	/// 只当图上的字挂在根下(点它按坐标点,落到的是上面那扇),不挂进下面的节点、也不和下面的无障碍文字去重 ——
	/// 否则被盖住的那一行会带上弹层里的名字,按 ref 点就点到了被盖住的那一行。
	private func attachOCR(_ boxes: [OCRBox], to root: LookNode, overlays: [CGRect] = []) {
		var pictureOnlyIndex = 0
		for box in boxes {
			let center = CGPoint(x: box.rect.midX, y: box.rect.midY)
			if overlays.contains(where: { $0.contains(center) }) {
				pictureOnlyIndex += 1
				root.children.append(LookNode(element: nil, ref: "pic_\(pictureOnlyIndex)", role: "AXImage", subrole: "", identifier: "", title: box.string, description: "", value: "", actions: [], canPress: false, canFocus: false, canSetValue: false, canScroll: false, canIncrement: false, canDecrement: false, isTextInput: false, rect: box.rect, pictureOnly: true))
				continue
			}
			if ocrBoxDuplicatesAXLabel(box, in: root) { continue }
			if let node = deepestNode(containing: center, in: root) {
				node.text.append(["string": box.string, "confidence": box.confidence, "rect": ["x": box.rect.origin.x, "y": box.rect.origin.y, "w": box.rect.width, "h": box.rect.height]])
			} else {
				pictureOnlyIndex += 1
				let parent = deepestContainer(containing: center, in: root) ?? root
				parent.children.append(LookNode(element: nil, ref: "pic_\(pictureOnlyIndex)", role: "AXImage", subrole: "", identifier: "", title: box.string, description: "", value: "", actions: [], canPress: false, canFocus: false, canSetValue: false, canScroll: false, canIncrement: false, canDecrement: false, isTextInput: false, rect: box.rect, pictureOnly: true))
			}
		}
	}

	private func ocrBoxDuplicatesAXLabel(_ box: OCRBox, in root: LookNode) -> Bool {
		let boxLabel = normalizedLabel(box.string)
		if boxLabel.isEmpty { return true }
		var queue = [root]
		var index = 0
		while index < queue.count {
			let node = queue[index]
			index += 1
			if !node.pictureOnly, node.rect.intersects(box.rect) {
				let fields = [node.title, node.value, node.description]
				if fields.contains(where: { normalizedLabel($0) == boxLabel }) { return true }
			}
			queue.append(contentsOf: node.children)
		}
		return false
	}

	private func deepestNode(containing point: CGPoint, in root: LookNode) -> LookNode? {
		guard root.rect.contains(point), !root.pictureOnly else { return nil }
		for child in root.children.reversed() {
			if let match = deepestNode(containing: point, in: child) { return match }
		}
		return root
	}

	private func deepestContainer(containing point: CGPoint, in root: LookNode) -> LookNode? {
		guard root.rect.contains(point) else { return nil }
		for child in root.children.reversed() {
			if let match = deepestContainer(containing: point, in: child) { return match }
		}
		return root
	}

	private func lookPoint(record: LookRecord, x: Double, y: Double) -> CGPoint {
		let relX = min(max(x / max(1.0, Double(record.imageWidth)), 0), 1)
		let relY = min(max(y / max(1.0, Double(record.imageHeight)), 0), 1)
		return CGPoint(x: record.windowFrame.origin.x + record.windowFrame.width * relX, y: record.windowFrame.origin.y + record.windowFrame.height * relY)
	}

	private func payloadNode(element: AXUIElement) -> [String: Any] {
		let node = lookNode(element: element, observedAt: ProcessInfo.processInfo.systemUptime, transform: { $0 }, offscreen: false)
		var payload = node.payload()
		payload["children"] = []
		return payload
	}

	private func normalizedLabel(_ value: String) -> String {
		value.lowercased().components(separatedBy: CharacterSet.whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
	}

	private func ensureRootObserver(pid: Int32) -> Bool {
		rootObserverLock.lock()
		if let existing = rootObservers[pid] {
			existing.lastUsed = Date().timeIntervalSince1970
			rootObserverLock.unlock()
			return true
		}
		rootObserverLock.unlock()

		let appElement = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(appElement, 0.25)
		var observer: AXObserver?
		let createStatus = AXObserverCreate(pid, { observer, element, notification, refcon in
			guard let refcon else { return }
			let bridge = Unmanaged<Bridge>.fromOpaque(refcon).takeUnretainedValue()
			bridge.recordRootAXEvent(observer: observer, notification: notification as String, element: element)
		}, &observer)
		guard createStatus == .success, let observer else { return false }

		let state = RootAXObserverState(pid: pid, observer: observer)
		let context = UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque())
		let notifications: [CFString] = [
			"AXWindowCreated" as CFString,
			"AXSheetCreated" as CFString,
			"AXMenuOpened" as CFString,
			"AXMenuClosed" as CFString,
			"AXUIElementDestroyed" as CFString,
			"AXFocusedWindowChanged" as CFString,
			kAXValueChangedNotification as CFString,
			kAXTitleChangedNotification as CFString,
			kAXSelectedChildrenChangedNotification as CFString,
			kAXLayoutChangedNotification as CFString,
		]
		var registered = false
		let observedElements = [appElement] + axElementArray(appElement, attribute: kAXWindowsAttribute as CFString)
		for observed in observedElements {
			for notification in notifications {
				let status = AXObserverAddNotification(observer, observed, notification, context)
				if status == .success || status == .notificationAlreadyRegistered { registered = true }
			}
		}
		guard registered else { return false }

		rootObserverLock.lock()
		if rootObservers.count >= maxRootObservers,
			let evict = rootObservers.values.min(by: { $0.lastUsed < $1.lastUsed })?.pid
		{
			rootObservers.removeValue(forKey: evict)
		}
		rootObservers[pid] = state
		rootObserverLock.unlock()

		let source = AXObserverGetRunLoopSource(observer)
		Thread.detachNewThread {
			// Keep each AXObserver on its own run loop so its callbacks never compete
			// with AppKit rendering on the helper's main thread.
			CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
			CFRunLoopRun()
		}
		return true
	}

	private func recordRootAXEvent(observer: AXObserver, notification: String, element: AXUIElement) {
		rootObserverLock.lock()
		let state = rootObservers.values.first { CFEqual($0.observer, observer) }
		if let state {
			state.events.append(RootAXEvent(sequence: state.nextSequence, timestamp: Date().timeIntervalSince1970, notification: notification, element: element))
			state.nextSequence += 1
			if state.events.count > 64 { state.events.removeFirst(state.events.count - 64) }
		}
		rootObserverLock.unlock()
		if let state {
			state.change.lock()
			state.changeGeneration += 1
			state.change.broadcast()
			state.change.unlock()
		}
	}

	private func rootChangeGeneration(pid: Int32) -> UInt64 {
		rootObserverLock.lock()
		let state = rootObservers[pid]
		rootObserverLock.unlock()
		guard let state else { return 0 }
		state.change.lock()
		defer { state.change.unlock() }
		return state.changeGeneration
	}

	private func waitForRootChange(pid: Int32, since generation: UInt64, until deadline: Date) {
		rootObserverLock.lock()
		let state = rootObservers[pid]
		rootObserverLock.unlock()
		guard let state else {
			Thread.sleep(forTimeInterval: min(0.2, max(0, deadline.timeIntervalSinceNow)))
			return
		}
		state.change.lock()
		if state.changeGeneration == generation {
			_ = state.change.wait(until: min(deadline, Date().addingTimeInterval(0.2)))
		}
		state.change.unlock()
	}

	private func rootEventCursor(pid: Int32) -> UInt64 {
		rootObserverLock.lock()
		defer { rootObserverLock.unlock() }
		return rootObservers[pid]?.nextSequence ?? 1
	}

	private func rootEvents(pid: Int32, since cursor: UInt64) -> [RootAXEvent] {
		rootObserverLock.lock()
		defer { rootObserverLock.unlock() }
		guard let events = rootObservers[pid]?.events else { return [] }
		return events.filter { $0.sequence >= cursor }
	}

	// Onscreen CGWindowList id set for one pid: ~1-2ms per call, so it can be
	// polled tightly where a full AX enumeration cannot.
	/// The app's windows and dialogs on screen. Menus, tooltips and small panels are left out.
	private func openWindows(pid: Int32, includeBackground: Bool = false) -> [Int]? {
		guard let entries = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return nil }
		let layers = (includeBackground ? -1 : 0)...8
		return entries.compactMap { entry in
			guard (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
				let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue, layers.contains(layer),
				((entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0,
				let bounds = entry[kCGWindowBounds as String] as? [String: Any], let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
				rect.width >= 120, rect.height >= 80 else { return nil }
			return (entry[kCGWindowNumber as String] as? NSNumber)?.intValue
		}
	}

	private func cgRootSignature(pid: Int32) -> Set<UInt32> {
		guard let entries = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return [] }
		var ids = Set<UInt32>()
		for entry in entries {
			guard let owner = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, owner == pid else { continue }
			guard let windowId = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { continue }
			ids.insert(windowId)
		}
		return ids
	}

	private func refindElement(ref: String, pid: Int32, windowId: UInt32) -> AXUIElement? {
		guard let snapshot = refStore.snapshot(for: ref),
			let window = windowElement(pid: pid, windowId: windowId)
		else { return nil }
		let targetCenter = CGPoint(x: snapshot.rect.midX, y: snapshot.rect.midY)
		let candidates = collectDescendants(startingAt: window, maxDepth: 8).filter { candidate in
			let role = stringAttribute(candidate, attribute: kAXRoleAttribute as CFString) ?? ""
			guard role == snapshot.role else { return false }
			let identifier = stringAttribute(candidate, attribute: "AXIdentifier" as CFString) ?? ""
			if !snapshot.identifier.isEmpty { return identifier == snapshot.identifier }
			let subrole = stringAttribute(candidate, attribute: kAXSubroleAttribute as CFString) ?? ""
			let title = stringAttribute(candidate, attribute: kAXTitleAttribute as CFString) ?? ""
			let description = stringAttribute(candidate, attribute: kAXDescriptionAttribute as CFString) ?? ""
			let value = displayValue(candidate, role: role, subrole: subrole)
			return normalizedLabel([title, description, value].joined(separator: " ")) == snapshot.label
		}
		return candidates.min { left, right in
			let leftFrame = frameForElement(left) ?? .zero
			let rightFrame = frameForElement(right) ?? .zero
			let leftDistance = hypot(leftFrame.midX - targetCenter.x, leftFrame.midY - targetCenter.y)
			let rightDistance = hypot(rightFrame.midX - targetCenter.x, rightFrame.midY - targetCenter.y)
			return leftDistance < rightDistance
		}
	}

	/// Marks controls that can be recognized later by role, identifier and label alone.
	private func markUniqueControls(in outline: LookNode) {
		var refs: [String] = []
		var queue = [outline]
		while let node = queue.popLast() {
			if node.truncated { return }
			refs.append(node.ref)
			queue += node.children
		}
		refStore.markUnique(refs)
	}

	/// Is this still the control the agent saw? An application can reuse a control for other content,
	/// so a live reference alone does not show that.
	private func sameControlAsObserved(_ ref: String, record: LookRecord) -> Bool {
		guard let snapshot = refStore.snapshot(for: ref), snapshot.unique, !(snapshot.identifier + snapshot.label).isEmpty,
			let element = refStore.element(for: ref), frameForElement(element) != nil,
			let window = windowElement(pid: record.pid, windowId: record.windowId), isElement(element, descendantOf: window) else { return false }
		let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let label = [stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? "", stringAttribute(element, attribute: kAXDescriptionAttribute as CFString) ?? "",
			displayValue(element, role: role, subrole: stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? "")].joined(separator: " ")
		return role == snapshot.role && normalizedLabel(label) == snapshot.label
			&& (stringAttribute(element, attribute: "AXIdentifier" as CFString) ?? "") == snapshot.identifier
	}

	/// Refuses input that relies on an outdated view of the window, before anything is sent. Input that names a control
	/// still goes out when the control is recognizably the same. A key press does not: it acts on the focus and selection.
	private func requireCurrentView(_ record: LookRecord, action: String, target: [String: Any], agent: String?) throws {
		func outdated(_ reason: String) -> BridgeFailure {
			BridgeFailure(message: "No input sent for this step. \(reason) after your last observation. Check the window again before you continue, using the newest state.", code: "user_active", inputDispatch: "none", delivery: "none")
		}
		if let process = record.process, (try? NativePlatform.verify(process)) == nil {
			throw outdated("The application restarted or its identity could not be verified")
		}
		if let windows = record.voiceWindows {
			guard WindowTouches.shared.knows(window: record.windowId, since: record.observedAt),
				let current = openWindows(pid: record.pid, includeBackground: true),
				current.contains(Int(record.windowId)), Set(current).isSubset(of: Set(windows)) else { throw outdated("The app's windows changed or could not be verified") }
		}
		if record.hasImage, target["x"] != nil, ["press", "click", "scroll", "drag", "moveMouse"].contains(action) {
			guard let now = windowInfo(windowId: record.windowId), now.pid == record.pid else {
				throw outdated("The window owner could not be verified")
			}
			do { try WindowGeometry.validateObservedSize(observed: WindowBounds(record.windowFrame), current: WindowBounds(now.bounds)) }
			catch { throw outdated("The window changed size") }
			guard now.bounds.origin == record.windowFrame.origin else { throw outdated("The window moved") }
		}
		// Coordinates belong to the screenshot. A reference belongs to the look that returned it, which can be newer.
		let ref = target["ref"] as? String
		let since = ref.flatMap { refStore.snapshot(for: $0)?.observedAt } ?? record.observedAt
		guard WindowTouches.shared.touched(window: record.windowId, since: since, agent: agent) else { return }
		if action != "keypress", let ref, sameControlAsObserved(ref, record: record) { return }
		throw outdated("The user or another program used this window")
	}

	private func hitTest(_ request: [String: Any]) throws -> [String: Any] {
		let lookId = try stringArg(request, "lookId")
		guard let record = lookRecord(for: lookId) else {
			throw BridgeFailure(message: "Look id '\(lookId)' is no longer available", code: "stale_look")
		}
		let point = lookPoint(record: record, x: try doubleArg(request, "x"), y: try doubleArg(request, "y"))
		guard let element = hitTestElement(at: point) else {
			throw BridgeFailure(message: "No element at point", code: "hit_test_failed")
		}
		return payloadNode(element: element)
	}

	/// Adds how long the helper worked on an action and how often it listed every window meanwhile. Execution details only.
	private func measured(_ action: () throws -> [String: Any]) rethrows -> [String: Any] {
		let started = Date()
		let before = WindowListingMeter.current
		var response = try action()
		// Callers read a missing `performed` as "unknown whether input was sent", so never create one here.
		guard var performed = response["performed"] as? [String: Any] else { return response }
		let after = WindowListingMeter.current
		performed["helperTimings"] = [
			"totalMs": Int((Date().timeIntervalSince(started) * 1_000).rounded()),
			"windowLists": after.count - before.count,
			"windowListMs": Int((after.milliseconds - before.milliseconds).rounded()),
		]
		response["performed"] = performed
		return response
	}

	// A click within this batch can intentionally move the caret. Only trust a new
	// field that belongs to the same window and actually covers the click. Never
	// change the cached observation shared with other callers.
	private struct ClickedField {
		let element: AXUIElement?
		let selection: CFRange?
	}

	private func clickedField(_ action: [String: Any], record: LookRecord) -> ClickedField {
		let unverified = ClickedField(element: nil, selection: nil)
		let app = AXUIElementCreateApplication(record.pid)
		AXUIElementSetMessagingTimeout(app, 0.08)
		defer { AXUIElementSetMessagingTimeout(app, 0) }
		guard let target = action["target"] as? [String: Any], let field = try? focusedElementForText(app) else { return unverified }
		AXUIElementSetMessagingTimeout(field, 0.08)
		defer { AXUIElementSetMessagingTimeout(field, 0) }
		guard pidForElement(field) == record.pid,
			let window = copyAttribute(field, attribute: kAXWindowAttribute as CFString).flatMap(asAXElement),
			exactWindowID(window) == (record.parentWindowId ?? record.windowId) else { return unverified }
		if let ref = target["ref"] as? String {
			guard let element = refStore.element(for: ref), sameElement(element, field) || isElement(field, descendantOf: element) else { return unverified }
		} else {
			guard let x = target["x"] as? NSNumber, let y = target["y"] as? NSNumber, let frame = frameForElement(field),
				frame.contains(lookPoint(record: record, x: x.doubleValue, y: y.doubleValue)) else { return unverified }
		}
		return ClickedField(element: field, selection: isProtectedTextElement(field) ? nil : selectedTextRange(field))
	}

	/// Tells other agents that use the same window about input this act may have sent.
	private func recordedAct(_ request: [String: Any], client: Int32?, arrivalBudget: ArrivalBudgetBox, wireProtocol: MacosWireProtocol, mayWait: Bool, clicked: ClickedField? = nil) throws -> [String: Any] {
		var unsent = false
		defer {
			if !unsent, let record = (request["lookId"] as? String).flatMap(lookRecord) {
				WindowTouches.shared.acted(window: record.windowId, agent: OverlayActOptions.parse(request).runId)
			}
		}
		do {
			let response = try act(request, client: client, arrivalBudget: arrivalBudget, wireProtocol: wireProtocol, mayWait: mayWait, clicked: clicked)
			unsent = (response["performed"] as? [String: Any])?["inputDispatch"] as? String == "none"
			return response
		} catch let failure as BridgeFailure {
			unsent = failure.inputDispatch == "none"
			throw failure
		}
	}

	/// arrivalBudget:这一批为等光标还能花的时间(actBatch 传同一个进来;单条 act 自己开一个,见 ArrivalBudget)。
	private func act(_ request: [String: Any], client: Int32? = nil, arrivalBudget: ArrivalBudgetBox = ArrivalBudgetBox(), wireProtocol: MacosWireProtocol, mayWait: Bool = true, clicked: ClickedField? = nil) throws -> [String: Any] {
		let lookId = try stringArg(request, "lookId")
		guard let record = lookRecord(for: lookId) else {
			throw BridgeFailure(message: "Look id '\(lookId)' is no longer available", code: "stale_look")
		}
		let pid = Int32(try intArg(request, "pid"))
		guard wireProtocol.usesDSHInput == (record.process != nil) else {
			throw BridgeFailure(message: "The input protocol changed. Observe the target again.", code: "stale_look", inputDispatch: "none", delivery: "none")
		}
		if wireProtocol.literalWindowKeys {
			let expected = optionalIntArg(request, "expectedWindowId")
			guard record.pid == pid, expected == nil || expected == Int(record.windowId) else {
				throw BridgeFailure(message: "No input sent. This observation belongs to a different window. Observe the intended window again.", code: "stale_look")
			}
		}
		let action = try stringArg(request, "action")
		let target = request["target"] as? [String: Any] ?? [:]
		let params = request["params"] as? [String: Any] ?? [:]
		let inputWindowId = record.parentWindowId ?? record.windowId
		let onDesktop = appWindowIds(pid: pid).contains(inputWindowId)
		let policy = onDesktop ? (optionalStringArg(request, "policy") ?? "default") : "ax_only"
		if !onDesktop && ["keypress", "typeText", "drag", "moveMouse"].contains(action) {
			throw BridgeFailure(message: "This input needs a focused window. The target stayed in its Space.", code: "foreground_required")
		}
		// Tangu:登记"正在操控这个窗口"(供 liveView),并按设置点亮边缘光效。放在最前面 —— 后面任何
		// 一步抛错都不该让用户失去"agent 正在动这个窗口"的可见信号。
		// 复用 cursorOverlay 这一个开关(vendor 的 act 请求里本就带着它),不为光效另开配置键:
		// 二者是同一件事——"把 agent 的动作画出来给人看"。要拆开时再加键不迟。
		// 协议 20:overlayStyle / reduceMotion / runId / clickAfterArrival 都是可选的,缺了走缺省(柔蓝、旧时长)。
		var overlay = OverlayActOptions.parse(request)
		if !onDesktop { overlay.enabled = false }
		noteControlledWindow(windowId: record.windowId, pid: pid, overlay: overlay)
		var holdsPhysicalInput = false
		// 下面有一堆提前 return / throw 的路,act 结束一律从这里报。
		defer { noteActFinished() }
		func requireCurrentView() throws { try self.requireCurrentView(record, action: action, target: target, agent: overlay.runId) }
		try requireCurrentView()
		let livePace = boolArg(request, "livePace") ?? false
		let deferRootDelta = boolArg(request, "deferRootDelta") ?? false
		let delivery = !onDesktop || policy == "background" ? "pid" : ((params["delivery"] as? String) == "pid" ? "pid" : "hid")
		let useDSH = wireProtocol.usesDSHInput && delivery == "pid"
		// A title and a matching frame are useful for discovery only. A cached ref
		// can outlive its original window or come from a different look in this app.
		func ownsControl(_ control: AXUIElement) -> Bool {
			guard record.windowId != 0, pidForElement(control) == pid else { return false }
			if let root = copyAttribute(control, attribute: kAXWindowAttribute as CFString).flatMap(asAXElement),
				let id = exactWindowID(root) { return id == record.windowId }
			guard let window = exactWindow(pid: pid, id: record.windowId) else { return false }
			return isElement(control, descendantOf: window)
		}
		func requireControl(_ control: AXUIElement) throws {
			guard clientConnected(client), ownsControl(control) else {
				throw BridgeFailure(message: "The control could not be matched to the observed window. No input sent.", code: "stale_control", inputDispatch: "none", delivery: "none")
			}
		}
		if useDSH, let clicked, clicked.element == nil, action == "typeText" || action == "keypress" {
			throw BridgeFailure(message: "No keyboard input sent. Inspect the clicked field before continuing.", code: "keyboard_field_changed", inputDispatch: "none", delivery: "none")
		}
		let expectedField = clicked?.element ?? record.focusedElement
		// pid 投递的坐标点击 / 滚轮投完看画面:变了多少像素(-1 = 截不到图),nil = 没走这条路。
		var pixelsChanged: Int?
		var canWaitForUser = mayWait && ["press", "click", "moveMouse", "scroll"].contains(action)
		/// Pointer actions wait out a short burst of user input. A click then needs an unchanged picture,
		/// checked before activation because activation repaints the title bar. Without a picture to compare,
		/// a click does not wait.
		func requireFirstInputGap() throws {
			if canWaitForUser && !ForegroundInputGap.available(delivery: delivery) {
				canWaitForUser = false
				let clicks = action == "press" || action == "click"
				guard !clicks || record.grid != nil, ForegroundInputGap.waitUntilAvailable(delivery: delivery) else {
					throw userActiveBeforeInput()
				}
				if clicks { try requireSamePicture(record, client: client) }
			}
			try requireInputGap(delivery, beforeKey: action == "keypress", beforeInput: true)
		}
		func acquirePhysicalInputIfNeeded() throws {
			if delivery == "hid" && !holdsPhysicalInput {
				physicalInputLock.lock(); ForegroundActivity.shared.enter(targetPid: pid, runId: overlay.runId)
				holdsPhysicalInput = true
				try requireFirstInputGap()
			}
		}
		defer { if holdsPhysicalInput { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		var performed: [String: Any] = ["delivery": delivery]
		// An input has a single dispatch path. Losing the target after a down must
		// never produce a refusal that authorizes the caller to replay the action.
		func runDSH(windowId: UInt32, origin: CGPoint? = nil, typing: Bool = false,
					check: @escaping (Int) throws -> Void, send: (DSHWindowInput) throws -> Void) throws {
			guard let owner = record.process, windowId != 0,
				let current = self.windowInfo(windowId: windowId), current.pid == owner.pid,
				origin == nil || current.bounds.origin == origin else {
				throw BridgeFailure(message: "No input sent. Observe the target window again.", code: "stale_look", inputDispatch: "none", delivery: "none")
			}
			let route = WindowRoute(owner: owner, windowID: windowId, bounds: WindowBounds(current.bounds))
			let input = DSHWindowInput(route: route, verifyWindow: { target in
				try WindowPointerInput.validateWindow(target) { pid, id in
					guard let current = self.windowInfo(windowId: id), current.pid == pid else {
						throw BridgeFailure(message: "The target window changed owner.", code: "stale_look")
					}
					return WindowBounds(current.bounds)
				}
			}, beforeInput: { clicks in
				guard self.clientConnected(client) else { throw BridgeFailure(message: "Input cancelled.", code: "cancelled") }
				try self.requireCurrentView(record, action: action, target: target, agent: overlay.runId)
				try check(clicks)
				try self.requireInputGap("pid")
			})
			do {
				try send(input)
				if input.dispatched { performed["inputProvider"] = "deepseek-harness" }
			} catch {
				if input.dispatched {
					if typing {
						throw BridgeFailure(message: "Text delivery stopped after input began. Inspect the draft. Do not resend it.", code: "partial_text_input")
					}
					throw BridgeFailure(message: "Input stopped after an event was sent. Inspect the result before continuing. Do not repeat it.", code: "press_delivery_uncertain")
				}
				if var failure = error as? BridgeFailure {
					failure.inputDispatch = "none"
					failure.delivery = "none"
					throw failure
				}
				let cause = (error as? NativeFailure)?.code
				let code: String
				switch cause {
				case "SESSION_LOCKED": code = "screen_locked"
				case "WINDOW_CHANGED", "WINDOW_UNAVAILABLE", "STALE_APP": code = "stale_look"
				case "INVALID_ARGUMENT": code = "invalid_args"
				case "KEYBOARD_WINDOW_UNAVAILABLE": code = "keyboard_window_unavailable"
				default: code = "input_failed"
				}
				throw BridgeFailure(message: "No window input sent. Check the target and observe it again.", code: code, inputDispatch: "none", delivery: "none")
			}
		}

		func windowKeys(_ keys: [String], verifyFocus: @escaping () throws -> Void) throws {
			let sequence = try dshKeys(keys)
			try runDSH(windowId: inputWindowId, check: { _ in
				try self.verifyKeyboardWindow(pid: pid, windowId: inputWindowId)
				try verifyFocus()
			}) { try $0.send(sequence) }
		}
		func windowText(_ text: String, windowId: UInt32, verifyFocus: @escaping () throws -> Void) throws {
			if useDSH {
				try validateLiteralText(text)
				try runDSH(windowId: windowId, typing: true, check: { _ in try verifyFocus() }) { try $0.type(text) }
			} else {
				try postCommittedWindowText(text, pid: pid, windowId: windowId, delivery: delivery, verifyFocus: verifyFocus)
			}
		}
		let addressScope: AddressScope? = {
			guard delivery == "hid", params["preserveFocus"] as? Bool == true, let run = overlay.runId,
				NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.google.Chrome" else { return nil }
			return AddressScope(run: run, pid: pid, window: inputWindowId)
		}()

		// A coordinate names a window, never a field. macOS routes PID key events through the app's key window.
		let keyWindow = wireProtocol.windowBoundKeys && target["x"] != nil && (action == "keypress" || action == "typeText") ? inputWindowId : nil
		if keyWindow != nil && params["preserveFocus"] as? Bool != true && NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.google.Chrome" {
			throw BridgeFailure(message: "For native Chrome, use the focused window and send keys without coordinates. No input sent.", code: "chrome_focus_required")
		}
		var element: AXUIElement?
		var rawPoint: CGPoint?
		var preflightCapsUnknown = false
		/// liveView 的「最近动作」里这一下的序号(找到目标后才记;没记的动作是 nil)。
		var liveSeq: Int?

		/// `viaAx = true`:这一下是用 AX 直接按压 / 写值完成的,压根没发物理事件 —— 无论 delivery 名义上
		/// 是什么,系统指针都没动过,所以虚拟光标该画。否则前台策略下用 AX 打成的那一下毫无反馈。
		///
		/// 协议 20:抢前台(HID)的点击不画光标(07-29 定的),只在落点画一圈环;抢前台的打字只描输入框。
		/// 按键不画。cue 里的坐标一律是全局 CG 点 / 矩形。
		/// reply(先到再点):主线程 perform 完把这段飞行的到达时刻报回来。返回 false = 什么都没投(不画),别去等 reply。
		@discardableResult
		func cue(_ requested: AgentCursor.Cue, at point: CGPoint, viaAx: Bool = false, reply: ArrivalReply? = nil) -> Bool {
			guard onDesktop, supportsAgentCursor, overlay.enabled else { return false }
			var cue = requested
			if !viaAx && delivery == "hid" {
				switch cue {
				case .click(let count): cue = .ringOnly(count: count)
				case .field(let rect): cue = .fieldOnly(rect: rect)
				case .ringOnly, .fieldOnly: break
				default: return false
				}
			} else if !viaAx && policy == "ax_only" {
				return false
			}
			// 钉在这一点上接住事件的那扇窗口上方(目标,或它画进截图的下拉 / 菜单),而不是压在所有窗口之上。
			let candidates = onScreenWindows()
			let target = candidates.first { $0.id == record.windowId && $0.pid == pid }
			let anchor = target.map { pointerWindowId(target: $0, candidates: candidates, at: point) } ?? record.windowId
			let anchorWindow = candidates.first { $0.id == anchor }
			let windowId = record.windowId
			let requestReduce = overlay.reduceMotion
			DispatchQueue.main.async {
				MainActor.assumeIsolated {
					// 减少动态:宿主说的,或者系统设置里开着,任一为真。
					let reduce = requestReduce || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
					AgentCursor.shared.perform(cue, at: point, above: anchor, layer: anchorWindow?.layer, target: windowId,
						reduceMotion: reduce, targetFrame: target?.frame, anchorFrame: anchorWindow?.frame, instantClick: livePace)
					if let reply {
						let report = AgentCursor.shared.approachReport()
						reply.fulfill(arrival: report.arrival, onScreen: report.onScreen)
					}
				}
			}
			if cue.drawsCursor, let liveSeq {
				// 光标最后停在哪:拖动是松手那一点,其余就是这一下的落点(打字是输入框前缘)。
				if case .drag(let points) = cue, let last = points.last { noteLiveCursor(seq: liveSeq, at: last) } else { noteLiveCursor(seq: liveSeq, at: point) }
			}
			return true
		}

		// 先找到要动的那个元素 / 那一点。只读、不取证:按前证据(下面的 before 快照、beforeValue、pixelsBefore)
		// 一律放到「等光标飞到」之后再取,取证 → 投递的间隔和以前一样。
		if let ref = target["ref"] as? String {
			var refound = false
			let cached = refStore.element(for: ref)
			let cachedIsLive = cached.map {
				stringAttribute($0, attribute: kAXRoleAttribute as CFString) != nil && frameForElement($0) != nil
			} ?? false
			let resolved: AXUIElement?
			if cachedIsLive {
				resolved = cached
			} else {
				if wireProtocol.supportsCommittedWindowText && ["press", "click", "keypress", "setText"].contains(action) {
					throw BridgeFailure(message: "No input sent. The control is gone. Observe the window once to locate it again.", code: "stale_control")
				}
				if wireProtocol.supportsCommittedWindowText && action == "typeText" {
					throw BridgeFailure(message: "No text sent. The referenced control is stale. Observe the field again.", code: "stale_ref")
				}
				refound = true
				resolved = refindElement(ref: ref, pid: pid, windowId: record.windowId)
			}
			guard let stored = resolved else {
				throw BridgeFailure(message: "Element reference is stale", code: "stale_ref")
			}
			if useDSH { try requireControl(stored) }
			if refound { performed["refound"] = true }
			element = stored
		} else if let xNumber = target["x"] as? NSNumber, let yNumber = target["y"] as? NSNumber {
			guard record.hasImage else {
				throw BridgeFailure(message: "Coordinate targeting is unavailable for this outline-only root", code: "coordinate_unavailable_for_root")
			}
			rawPoint = lookPoint(record: record, x: xNumber.doubleValue, y: yNumber.doubleValue)
		} else {
			throw BridgeFailure(message: "act target must include ref or x/y", code: "invalid_args")
		}

		// A point belongs to the exact surface drawn in the screenshot. An app can move a
		// dropdown without any user input or change to the main window.
		let needsRecipient = onDesktop && rawPoint != nil && ["press", "click", "scroll", "drag", "moveMouse"].contains(action)
		@discardableResult
		func checkRecipient(_ point: CGPoint, windows: [OverlayCandidate]? = nil, clicksSent: Int = 0) throws -> OverlayCandidate? {
			guard needsRecipient else { return nil }
			guard let recipient = pictureRecipient(windowId: record.windowId, pid: pid, frame: record.windowFrame,
				drawn: record.overlays, at: point, in: windows ?? onScreenWindows()) else {
				if clicksSent > 0 {
					throw BridgeFailure(message: "The window changed after a click. The remaining clicks were stopped. Check the result before continuing.", code: "stale_recovery")
				}
				throw BridgeFailure(message: "No click, drag or scroll sent. The window at that point changed. Observe it again before acting.",
					code: "user_active", inputDispatch: "none", delivery: "none")
			}
			return recipient
		}
		let picturedRecipient = try rawPoint.flatMap { try checkRecipient($0) }

		// liveView 的「最近动作」:种类、落点(拖动记松手那一点)、被操作元素的名字。在取证之前读,不占取证 → 投递的间隔。
		if let kind = LiveViewExtras.kind(action: action, button: params["button"] as? String, clickCount: (params["clickCount"] as? NSNumber)?.intValue) {
			var point: CGPoint?
			if action == "drag", let last = (params["path"] as? [[String: Any]])?.last,
				let x = (last["x"] as? NSNumber)?.doubleValue, let y = (last["y"] as? NSNumber)?.doubleValue {
				point = lookPoint(record: record, x: x, y: y)
			} else if let element, let frame = frameForElement(element) {
				point = CGPoint(x: frame.midX, y: frame.midY)
			} else {
				point = rawPoint
			}
			let bounds = element == nil ? record.windowFrame : windowInfo(windowId: record.windowId)?.bounds ?? record.windowFrame
			liveSeq = noteLiveAction(kind: kind, point: point, label: element.flatMap(elementLabel), owner: LiveFrameOwner(windowId: record.windowId, pid: pid, runId: overlay.runId), windowFrame: bounds)
		}

		// 先到再点(协议 20):落点一算出来就让光标起飞,和下面的按前准备(装 AX 观察器)并行;取证之前只等还没飞完的那段。
		// 会不会画光标、要不要等,见 ArrivalWait.plan(和下面各条路的分支、cue 的守卫一一对应)。
		// 按 ref 找到的元素要不要真实指针(网页里 / 文本框)、支不支持 AXPress:每问一次是一到几十次同步 AX 往返。
		// 按需算、算一次:「先到再点」的判定和下面真去按的那条分支读同一份,判定用不上就一次都不问。
		// (refreshElement() 换了元素以后那次 supportsAction 问的是新元素,不走这份缓存。)
		let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXTextView", "AXSearchField", "AXComboBox", "AXEditableText", "AXSecureTextField"]
		var cachedNeedsPointer: Bool?
		var cachedPressable: Bool?
		var cachedRole: String?
		func elementRole(_ element: AXUIElement) -> String {
			if let cachedRole { return cachedRole }
			let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
			cachedRole = role
			return role
		}
		func elementNeedsPointer(_ element: AXUIElement) -> Bool {
			if let cachedNeedsPointer { return cachedNeedsPointer }
			let needs = hasAncestorRole(element, role: "AXWebArea") || textRoles.contains(elementRole(element))
			cachedNeedsPointer = needs
			return needs
		}
		func elementPressable(_ element: AXUIElement) -> Bool {
			if let cachedPressable { return cachedPressable }
			let pressable = supportsAction(element, action: kAXPressAction as CFString)
			cachedPressable = pressable
			return pressable
		}

		var approach: ArrivalReply?
		do {
			let isPress = action == "press" || action == "click"
			let leftSingleClick = (params["button"] as? String ?? "left") == "left" && ((params["clickCount"] as? NSNumber)?.intValue ?? 1) <= 1
			let pressElement = isPress ? element : nil
			let plan = ArrivalWait.plan(
				action: action, viaElement: element != nil,
				elementPressable: { pressElement.map(elementPressable) ?? false },
				elementNeedsPointer: { pressElement.map(elementNeedsPointer) ?? false },
				delivery: delivery, policy: policy, leftSingleClick: leftSingleClick,
				cursorEnabled: supportsAgentCursor && overlay.enabled, clickAfterArrival: overlay.clickAfterArrival, reduceMotion: overlay.reduceMotion
			)
			// 主线程上绝不等(常驻 helper 的 act 都在各连接自己的线程上跑,这里只是兜底)。落点只在真要起飞时才算(元素的
			// frame 也是一次 AX 往返):拖动先飞到起点;其余飞到元素中点 / 坐标点(和后面 cue 的落点同一个,到了那边 d = 0、不再飞)。
			if case .approach(let viaAx) = plan, !Thread.isMainThread {
				var point: CGPoint?
				if action == "drag", let first = (params["path"] as? [[String: Any]])?.first,
					let x = (first["x"] as? NSNumber)?.doubleValue, let y = (first["y"] as? NSNumber)?.doubleValue {
					point = lookPoint(record: record, x: x, y: y)
				} else if let element, let frame = frameForElement(element) {
					point = CGPoint(x: frame.midX, y: frame.midY)
				} else {
					point = rawPoint
				}
				if let point {
					let reply = ArrivalReply()
					if cue(.move, at: point, viaAx: viaAx, reply: reply) { approach = reply }
				}
			}
		}
		// Live control watches the picture itself: no baseline pictures, no wait for a change, a short look for new windows.
		let eventsLive = !deferRootDelta && ensureRootObserver(pid: pid)
		if let approach { awaitApproach(approach, budget: arrivalBudget) }
		let eventCursor = eventsLive ? rootEventCursor(pid: pid) : 0
		let beforeRootSnapshot = deferRootDelta ? [:] : rootMetadataSnapshot(pid: pid)
		let beforeCgSignature = deferRootDelta ? [] : cgRootSignature(pid: pid)
		let beforeFrontmostPid = deferRootDelta ? nil : NSWorkspace.shared.frontmostApplication?.processIdentifier
		let beforeSheetCount = windowElement(pid: pid, windowId: record.windowId).map { sheetElements(of: $0).count } ?? 0
		let beforeFocusedWindow = focusedWindowSummary(pid: pid)
		let committedText = action == "typeText" && wireProtocol.supportsCommittedWindowText
		let beforeValue = committedText ? nil : element.flatMap { stringAttribute($0, attribute: kAXValueAttribute as CFString) }
		let beforeSelected = committedText ? nil : element.flatMap { stringAttribute($0, attribute: kAXSelectedTextAttribute as CFString) }
		// The steps above can take most of a second.
		try requireCurrentView()
		func finish(_ response: [String: Any]) -> [String: Any] {
			if deferRootDelta { return response }
			return attachRootDelta(to: response, before: beforeRootSnapshot, beforeFrontmostPid: beforeFrontmostPid, pid: pid, eventsLive: eventsLive, eventCursor: eventCursor, beforeCgSignature: beforeCgSignature, wait: livePace ? 0.05 : 0.40)
		}

		func coordinatePoint() throws -> CGPoint {
			if let element, let frame = frameForElement(element) {
				return CGPoint(x: frame.midX, y: frame.midY)
			}
			if let rawPoint { return rawPoint }
			throw BridgeFailure(message: "No coordinate grounding is available", code: "coordinate_unavailable")
		}

		/// 打字 / setText 的目标输入框:光标停到它前缘中线、描一圈边。拿不到框就不画。
		func cueField(_ element: AXUIElement?, viaAx: Bool = false) {
			guard let element, let frame = frameForElement(element) else { return }
			cue(.field(rect: frame), at: CGPoint(x: frame.minX, y: frame.midY), viaAx: viaAx)
		}

		/// Tangu 新增:**纯坐标点击先做一次 AX 命中测试**。命中可按压元素就直接 AXPress ——
		/// 不抢前台、不动真鼠标、画虚拟光标。命不中再照上游回落物理事件。
		///
		/// 为什么需要它:物理事件那条后台路(CGEventPostToPid)对非 key 窗口的 App 会被直接丢掉,
		/// 所以上游对坐标点击一律直接判 `needsForeground`(actions.ts)走 HID 前台。于是"看着截图
		/// 盲点"必然抢前台 —— 这是用户实报的症结。AX 按压是唯一能在后台真正落下去的点击。
		///
		/// ⚠️命中测试的根**必须是目标 App**,不能用 systemWide:目标窗口在后台时,那个屏幕坐标上压着的
		/// 是别人的窗口,systemWide 会把别人窗口里的控件返回给我们 —— 那一下就点到别的 App 上了。
		/// 再加一道窗口子树校验:同一个 App 开多个窗口时,同样会点错窗口。
		func control(_ operation: DSHControlInput, _ targetElement: AXUIElement, before: () throws -> Void = {}) throws -> AXError {
			do {
				let status = try operation.deliver(to: targetElement) {
					try requireControl(targetElement)
					try self.requireCurrentView(record, action: action, target: target, agent: overlay.runId)
					try requireUnlockedScreen()
					try before()
				}
				if status == .success { performed["inputProvider"] = "deepseek-harness" }
				return status
			} catch is NativeFailure {
				throw BridgeFailure(message: "The control is disabled or could not be checked. No input sent.", code: "stale_control", inputDispatch: "none", delivery: "none")
			}
		}
		func press(_ element: AXUIElement) throws -> Bool {
			let wasActive = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
			let result: AXError
			if useDSH {
				result = try control(.press, element) {
					if let rawPoint {
						guard frameForElement(element)?.contains(rawPoint) == true else {
							throw BridgeFailure(message: "The button has moved. Inspect its new position before clicking.", code: "stale_control", inputDispatch: "none", delivery: "none")
						}
						try checkRecipient(rawPoint)
					}
				}
			} else { result = AXUIElementPerformAction(element, kAXPressAction as CFString) }
			if !wasActive && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
				ForegroundActivity.shared.tookForeground(targetPid: pid, runId: overlay.runId)
			}
			return try Self.pressAccepted(result)
		}
		func backgroundPressAtPoint(_ point: CGPoint) throws -> Bool {
			guard action == "press" || action == "click" else { return false }
			// 右键/中键/双击的语义 AXPress 表达不了,老实走物理事件。
			guard (params["button"] as? String ?? "left") == "left",
				((params["clickCount"] as? NSNumber)?.intValue ?? 1) <= 1
			else { return false }
			var hitRef: AXUIElement?
			let status = AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(point.x), Float(point.y), &hitRef)
			guard status == .success, let hit = hitRef else { return false }
			if onDesktop {
				if useDSH {
					guard ownsControl(hit) else { return false }
				} else {
					guard let root = windowElement(pid: pid, windowId: record.windowId), isElement(hit, descendantOf: root) else { return false }
				}
			} else {
				// AXWindows can omit the inactive window even when the hit element reports its own AXWindow.
				guard let window = copyAttribute(hit, attribute: kAXWindowAttribute as CFString).flatMap(asAXElement) ?? exactWindow(pid: pid, id: record.windowId),
					exactWindowID(window) == record.windowId, isElement(hit, descendantOf: window),
					offSpacePressRoles.contains(stringAttribute(hit, attribute: kAXRoleAttribute as CFString) ?? ""),
					boolAttribute(hit, attribute: kAXEnabledAttribute as CFString) != false else { return false }
			}
			// 与 ref 路径同一条规则:网页内容与文本框要的是真实指针焦点,AXPress 打不动。
			let hitRole = stringAttribute(hit, attribute: kAXRoleAttribute as CFString) ?? ""
			let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXTextView", "AXSearchField", "AXComboBox", "AXEditableText", "AXSecureTextField"]
			guard (!onDesktop || !hasAncestorRole(hit, role: "AXWebArea")), !textRoles.contains(hitRole) else { return false }
			guard supportsAction(hit, action: kAXPressAction as CFString) else { return false }
			try checkRecipient(point)
			guard try press(hit) else { return false }
			performed["grounding"] = "hit_test"
			performed["delivery"] = "ax"
			performed["hitRole"] = hitRole
			// 坐标点击没有 before/after 值可比,和后台物理事件一样无从自证 —— 如实说要调用方自己查。
			performed["verification"] = "caller_required"
			if let liveSeq { noteLiveLabel(seq: liveSeq, elementLabel(hit)) }
			cue(.click(count: 1), at: point, viaAx: true)
			return true
		}

		let recoveredWindow = optionalIntArg(request, "recoveredWindow")
		func focusTargetForPhysicalInput() throws {
			guard delivery == "hid", recoveredWindow == nil else { return }
			try requireFirstInputGap()
			guard appWindowIds(pid: pid).contains(inputWindowId) else { throw BridgeFailure(message: "The window left the current Space before input.", code: "foreground_required") }
			if let app = NSRunningApplication(processIdentifier: pid), !app.isActive {
				ForegroundActivity.shared.physicalInput()
				performed["activated"] = app.activate()
			}
			if let window = windowElement(pid: pid, windowId: record.windowId) {
				_ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
				_ = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
				performed["raised"] = AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success
			}
			usleep(20_000)
		}

		func preflight(_ point: CGPoint) throws {
			guard let element else { preflightCapsUnknown = true; return }
			for attempt in 0..<4 {
				guard let hit = hitTestElement(at: point) else { preflightCapsUnknown = true; return }
				if sameElement(hit, element) || isElement(hit, descendantOf: element) || isElement(element, descendantOf: hit) { return }
				let role = stringAttribute(hit, attribute: kAXRoleAttribute as CFString) ?? ""
				if role == "AXWindow" || role == "AXApplication" { preflightCapsUnknown = true; return }
				if delivery == "hid" && attempt < 3 {
					try focusTargetForPhysicalInput()
					usleep(20_000)
					continue
				}
				throw BridgeFailure(message: "Target is occluded by \(payloadNode(element: hit))", code: "occluded_target")
			}
		}

		/// 纯坐标的物理点击没有 AX 元素可比(上面的 preflight 直接放行):按窗口表看这一点最上面是不是目标 App 的窗口。
		/// 不是就先试着把目标拿到前面;系统不让(协作式激活)就不点 —— 点下去会落到挡着的那个 App 上(10-17 Codex 复核)。
		func requireUncovered(_ point: CGPoint) throws {
			try requireUnlockedScreen()
			let displays = displayAreas(), dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first?.processIdentifier
			var top: Int32?
			for attempt in 0..<3 {
				top = topWindowPid(at: point, candidates: onScreenWindows(), helperPid: getpid(), displays: displays, dockPid: dock)
				if top == pid { return }
				if attempt < 2 { try focusTargetForPhysicalInput(); usleep(80_000) }
			}
			let owner = top.flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName }.map { " (\($0))" } ?? ""
			throw BridgeFailure(message: "Another window\(owner) covers this point and macOS did not let the target app come forward, so the click was NOT sent (it would have hit that window). Bring the target window to the front, or use a point where it is not covered.", code: "occluded_target")
		}

		func executeCoordinates(_ point: CGPoint) throws {
			guard element != nil || record.hasImage else {
				throw BridgeFailure(message: "Coordinate grounding is unavailable for this outline-only root", code: "coordinate_unavailable_for_root")
			}
			// 纯坐标点击先试后台 AX 按压。带 element 的路径不试:那边刚判过 AXPress 支不支持,
			// 走到这里就是已经失败过一次,再试一遍只是重复同一个失败。
			// 走物理事件(前台)的不试:要的就是一次真实点击 —— 它让系统把目标 App 拿到前面,后面的打字才进得去(keysFollow)。
			// AX hit-testing a popup can return a button in the covered main window.
			if element == nil, delivery != "hid", picturedRecipient == nil || picturedRecipient?.id == record.windowId,
				try backgroundPressAtPoint(point) { return }
			performed["grounding"] = "coordinates"
			if delivery == "pid" { performed["verification"] = "caller_required" }
			// PID pointer events carry the window number. Protocol 24 also binds background drag to its starting window.
			let window: PidWindow?
			if delivery == "pid" && (action != "drag" || wireProtocol.windowBoundKeys) {
				if let picturedRecipient {
					guard Self.setWindowLocation != nil else {
						throw BridgeFailure(message: "Cannot address this window. No input sent.", code: "window_not_found", inputDispatch: "none", delivery: "none")
					}
					window = PidWindow(id: picturedRecipient.id, origin: picturedRecipient.frame.origin)
				} else {
					window = pointerWindow(target: record.windowId, pid: pid, at: point)
				}
			} else {
				window = nil
			}
			if delivery == "pid" && action == "drag" && wireProtocol.windowBoundKeys && window == nil {
				throw BridgeFailure(message: "Cannot address this window for a background drag. No input sent.", code: "window_not_found")
			}
			if let window { performed["window"] = Int(window.id) }
			// 投给后台窗口的点击 / 滚轮,App 不回话:投之前隔 150ms 截两张(两张之间就在变的格子 = 播放进度、动图,不算),
			// 再记下 App 有哪些窗口;投完比画面和窗口表(零位移的滚轮是垫的,不比)。截图慢(> 1.5s)就不判,免得拖过整个动作的超时。
			let scrolls = ((params["scrollX"] as? NSNumber)?.intValue ?? 0) != 0 || ((params["scrollY"] as? NSNumber)?.intValue ?? 0) != 0
			if !onDesktop && window == nil {
				throw BridgeFailure(message: "Cannot address this off-Space window. No input sent.", code: "window_not_found")
			}
			var pixelsBefore: PixelsBefore?
			if !livePace && window != nil && (action == "press" || action == "click" || (action == "scroll" && scrolls)) {
				let started = Date()
				if let quiet = try? captureWindow(windowId: record.windowId).image, Date().timeIntervalSince(started) < 1.0 {
					usleep(150_000)
					if let before = try? captureWindow(windowId: record.windowId).image, Date().timeIntervalSince(started) < 1.5 {
						let bounds = windowInfo(windowId: record.windowId)?.bounds
						let focus = bounds.map { b in
							CGPoint(x: (point.x - b.minX) * Double(before.width) / max(1, b.width), y: (point.y - b.minY) * Double(before.height) / max(1, b.height))
						}
						pixelsBefore = PixelsBefore(quiet: quiet, image: before, windows: appWindowIds(pid: pid), focus: focus)
					}
				}
			}
			try requireCurrentView()
			defer { if let pixelsBefore { pixelsChanged = pixelsChangedAfterInput(windowId: record.windowId, pid: pid, before: pixelsBefore) } }
			try acquirePhysicalInputIfNeeded()
			try focusTargetForPhysicalInput()
			if delivery == "hid" { try preflight(point); try requireUncovered(point) }
			try requireCurrentView()
			try checkRecipient(point)
			func pointer(_ send: (DSHWindowInput) throws -> Void) throws {
				guard let window else {
					throw BridgeFailure(message: "Cannot address this window. No input sent.", code: "window_not_found", inputDispatch: "none", delivery: "none")
				}
				try runDSH(windowId: window.id, origin: window.origin, check: { clicks in
					if let element { try requireControl(element) }
					if let element, self.frameForElement(element)?.contains(point) != true {
						throw BridgeFailure(message: "The control moved or disappeared. Inspect the window again.", code: "stale_control")
					}
					try checkRecipient(point, clicksSent: clicks)
				}, send: send)
			}
			switch action {
			case "press", "click":
				let clickCount = max(1, min(3, (params["clickCount"] as? NSNumber)?.intValue ?? 1))
				cue(.click(count: clickCount), at: point)
				func verifyClickTarget(_ clicksSent: Int) throws {
					guard delivery == "hid" else {
						try checkRecipient(point, clicksSent: clicksSent)
						return
					}
					try requireUnlockedScreen()
					if let element, frameForElement(element)?.contains(point) != true {
						throw BridgeFailure(message: "The control moved or disappeared. Inspect the original window before continuing.", code: "stale_recovery")
					}
					let displays = displayAreas(), dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first?.processIdentifier
					let windows = onScreenWindows()
					try checkRecipient(point, windows: windows, clicksSent: clicksSent)
					let front = topWindow(at: point, candidates: windows, helperPid: getpid(), displays: displays, dockPid: dock)
					guard clientConnected(client), recoveredWindow == nil || recoveredWindow == Int(record.windowId), NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
						let focused = copyAttribute(AXUIElementCreateApplication(pid), attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement),
						exactWindowID(focused) == inputWindowId, front?.pid == pid, front?.id == inputWindowId,
						record.parentWindowId != nil || front?.frame == record.windowFrame else {
						throw BridgeFailure(message: "The window moved, lost focus, or is covered. Click sequence stopped. Check the original window before continuing.", code: "stale_recovery")
					}
				}
				let button = mouseButton(params["button"] as? String ?? "left")
				if useDSH {
					let name = button == .center ? "middle" : (button == .right ? "right" : "left")
					try pointer { try $0.click(at: point, button: name, count: clickCount) }
				} else {
					try postMouseClick(at: point, pid: pid, button: button, clickCount: clickCount, delivery: delivery, window: window, beforeDown: verifyClickTarget)
				}
			case "moveMouse":
				cue(.move, at: point)
				if useDSH { try pointer { try $0.move(to: point) } }
				else { try postMouseMove(to: point, pid: pid, delivery: delivery, window: window) }
			case "scroll":
				let scrollX = (params["scrollX"] as? NSNumber)?.intValue ?? 0
				let scrollY = (params["scrollY"] as? NSNumber)?.intValue ?? 0
				cue(.scroll(dx: scrollX, dy: scrollY), at: point)
				if useDSH { try pointer { try $0.scroll(at: point, x: scrollX, y: scrollY) } }
				else {
					if delivery == "hid" { WindowTouches.shared.willScroll(window: record.windowId) }
					try postScrollWheel(at: point, deltaX: scrollX, deltaY: scrollY, pid: pid, delivery: delivery, window: window)
				}
			case "drag":
				guard let rawPath = params["path"] as? [[String: Any]], rawPath.count >= 2 else {
					throw BridgeFailure(message: "drag requires path", code: "invalid_args")
				}
				let points = try rawPath.map { raw -> CGPoint in
					guard let x = (raw["x"] as? NSNumber)?.doubleValue, let y = (raw["y"] as? NSNumber)?.doubleValue else {
						throw BridgeFailure(message: "drag path entries require x and y", code: "invalid_args")
					}
					return lookPoint(record: record, x: x, y: y)
				}
				cue(.drag(points: points), at: points.first ?? point)
				if useDSH {
					guard points.first == point else { throw BridgeFailure(message: "Drag must begin at its target.", code: "invalid_args") }
					try pointer { try $0.drag(points) }
				} else {
					try postMouseDrag(points: points, pid: pid, delivery: delivery, window: window, inputWindowId: inputWindowId)
				}
			default:
				throw BridgeFailure(message: "Action \(action) cannot use coordinate grounding", code: "invalid_args")
			}
		}

		func refreshElement() -> AXUIElement? {
			guard let ref = target["ref"] as? String,
				let refreshed = refindElement(ref: ref, pid: pid, windowId: record.windowId)
			else { return nil }
			element = refreshed
			performed["refound"] = true
			return refreshed
		}

		if let element, action == "press" || action == "click" {
			// 和上面「先到再点」的判定共用一份分类结果(那边问过就不再问)。
			if policy != "ax_only" && elementNeedsPointer(element) {
				if policy == "foreground" {
					try executeCoordinates(coordinatePoint())
				} else {
					throw BridgeFailure(message: "Web content requires pointer input", code: "foreground_required")
				}
			} else if elementPressable(element) {
				let cursorPoint = try? coordinatePoint()
				if try press(element) {
					performed["grounding"] = "description"
					performed["delivery"] = "ax"
					if let cursorPoint { cue(.click(count: 1), at: cursorPoint, viaAx: true) }
				} else {
					try executeCoordinates(coordinatePoint())
				}
			} else {
				try executeCoordinates(coordinatePoint())
			}
		} else if let element, action == "setText" {
			let text = params["text"] as? String ?? ""
			if hasAncestorRole(element, role: "AXWebArea") {
				guard onDesktop else { throw BridgeFailure(message: "This web field needs keyboard focus.", code: "foreground_required") }
				try acquirePhysicalInputIfNeeded()
				try focusTargetForPhysicalInput()
				// macOS routes pid key events to whichever window of this app holds keyboard focus, which can be
				// another window of the same app (e.g. its chat window). Bind every pid key event to the observed window.
				// In both deliveries, send a key only while this field (or a descendant) holds keyboard focus.
				let boundWindow: UInt32? = delivery == "pid" ? inputWindowId : nil
				let notTyped = BridgeFailure(message: "Nothing was typed. Keyboard input for this web field goes to the app's focused window, which is a different window or a different control.", code: "foreground_required")
				let app = AXUIElementCreateApplication(pid)
				func keyboardTargetHeld() -> Bool {
					if delivery == "pid" {
						do { try verifyKeyboardWindow(pid: pid, windowId: inputWindowId) } catch { return false }
					}
					guard let focus = focusedInputElement(app) else { return false }
					return sameElement(focus, element) || isElement(focus, descendantOf: element)
				}
				// Checked immediately before every key event. The AX read and the post are not atomic, so a page that
				// moves focus inside this window in between is not covered; pid window binding still keeps keys in this window.
				func requireKeyboardTarget() throws { guard keyboardTargetHeld() else { throw notTyped } }
				// Web focus and selection settle asynchronously after an AX write or Cmd+A: poll for up to ~120 ms.
				func settles(_ condition: () -> Bool) -> Bool {
					for attempt in 0..<7 {
						if condition() { return true }
						if attempt < 6 { usleep(20_000) }
					}
					return false
				}
				// Setting AXFocused can make the field's window key, so it goes before the window check. Its status alone
				// is not trusted: the field must then actually hold focus, or nothing is sent.
				_ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
				guard settles(keyboardTargetHeld) else { throw notTyped }
				cueField(element)
				performed["grounding"] = "keyboard-events"
				performed["delivery"] = delivery
				// nil = the value could not be read. That is unknown, never "empty".
				let currentValue = stringAttribute(element, attribute: kAXValueAttribute as CFString)
				let characterCount = (copyAttribute(element, attribute: kAXNumberOfCharactersAttribute as CFString) as? NSNumber)?.intValue
				guard let length = currentValue.map({ ($0 as NSString).length }) ?? characterCount else {
					throw BridgeFailure(message: "Nothing was typed. The field's existing text could not be read, so it could not be selected for replacement. Observe the field again before editing it.", code: "keyboard_selection_changed")
				}
				if let currentValue, currentValue == text {
					// Already the requested value: send nothing.
					return finish(["outcome": "worked", "performed": ["delivery": "none", "inputDispatch": "none", "grounding": "description"], "evidence": ["value": currentValue]])
				}
				if text.isEmpty && length == 0 {
					return finish(["outcome": "worked", "performed": ["delivery": "none", "inputDispatch": "none", "grounding": "description"], "evidence": ["value": ""]])
				}
				// Only an actual readback of the whole range counts. A field that does not report its selection is refused.
				func wholeValueSelected() -> Bool {
					guard let range = selectedTextRange(element) else { return false }
					return range.location == 0 && range.length == length
				}
				var selectionGrounding = "empty-field"
				if length > 0 {
					var range = CFRange(location: 0, length: length)
					let accepted = AXValueCreate(.cfRange, &range).map {
						AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, $0) == .success
					} ?? false
					// An accepted range write is not proof: a field that ignored it would get the text appended.
					selectionGrounding = "ax"
					if !(accepted && settles(wholeValueSelected)) {
						try requireKeyboardTarget()
						if useDSH { try windowKeys(["cmd", "a"], verifyFocus: requireKeyboardTarget) }
						else { try postKeyPress(keys: ["cmd", "a"], pid: pid, delivery: delivery, windowId: inputWindowId) }
						guard settles(wholeValueSelected) else {
							throw BridgeFailure(message: "Nothing was typed. The field's existing text could not be selected for replacement. Observe the field again before editing it.", code: "keyboard_selection_changed")
						}
						selectionGrounding = "keyboard"
					}
				}
				performed["selectionGrounding"] = selectionGrounding
				// Once a chunk has replaced the selection, a later stop must not read as "nothing typed": that would be
				// rolled back and escalated to a foreground retype. It is partial input instead.
				let partial = BridgeFailure(message: "Part of the text was entered into this web field before keyboard focus left it. Inspect the field before editing it. Do not resend the whole text.", code: "partial_text_input")
				if text.isEmpty {
					// Clear with a single Delete on the selection. A Unicode event with an empty string types "a".
					try requireKeyboardTarget()
					if useDSH { try windowKeys(["delete"], verifyFocus: requireKeyboardTarget) }
					else { try postKey("delete", flags: [], pid: pid, delivery: delivery, windowId: inputWindowId) }
					performed["textMethod"] = "delete-selection"
				} else if let boundWindow {
					// Checks the window and the field before every chunk; a failure after the first chunk is partial_text_input.
					do {
						try windowText(text, windowId: boundWindow, verifyFocus: requireKeyboardTarget)
					} catch let failure as BridgeFailure where failure.code == "partial_text_input" {
						throw partial
					}
					performed["textMethod"] = "window-unicode"
				} else {
					try requireKeyboardTarget()
					try postAtomicUnicodeText(text, pid: pid, delivery: delivery, windowId: inputWindowId)
					performed["textMethod"] = "atomic-unicode"
				}
				usleep(40_000)
				let verificationElement = refreshElement() ?? element
				var readback: String?
				_ = settles {
					readback = stringAttribute(verificationElement, attribute: kAXValueAttribute as CFString)
					return readback == text
				}
				// An unreadable value after input is unknown, never "worked".
				guard let value = readback else { return finish(["outcome": "unknown", "performed": performed]) }
				return finish(["outcome": value == text ? "worked" : "didnt", "performed": performed, "evidence": ["value": value]])
			}
			var targetElement = element
			var status: AXError
			if useDSH {
				status = try control(.replace(text), targetElement)
				guard status == .success else {
					throw BridgeFailure(message: "The application did not acknowledge the replacement. Inspect the field and do not repeat it.", code: "text_delivery_uncertain")
				}
			} else {
				status = AXUIElementSetAttributeValue(targetElement, kAXValueAttribute as CFString, text as CFTypeRef)
				if status != .success, let refreshed = refreshElement() {
					targetElement = refreshed
					status = AXUIElementSetAttributeValue(targetElement, kAXValueAttribute as CFString, text as CFTypeRef)
				}
			}
			if status == .success {
				performed["grounding"] = "description"
				performed["delivery"] = "ax"
				cueField(targetElement, viaAx: true)
				let reported = stringAttribute(targetElement, attribute: kAXValueAttribute as CFString)
				if useDSH, reported == nil { return finish(["outcome": "unknown", "performed": performed]) }
				let value = reported ?? ""
				if value != text && policy != "foreground" {
					throw BridgeFailure(message: "The background accessibility value write was accepted but did not take effect", code: "foreground_required")
				}
				return finish(["outcome": value == text ? "worked" : "didnt", "performed": performed, "evidence": ["value": value]])
			}
			try executeCoordinates(coordinatePoint())
		} else if action == "typeText" {
			let text = params["text"] as? String ?? ""
			if committedText {
				if text.isEmpty { return finish(["outcome": "unknown", "performed": ["delivery": "none", "inputDispatch": "none"]]) }
				try validateLiteralText(text, allowTextLayout: true)
				if delivery == "hid" { try requireFrontmostForKeys(pid: pid) }
				if let scope = addressScope, element == nil {
					try acquirePhysicalInputIfNeeded()
					if let result = try typeChromeAddress(text, scope: scope, client: client) { return finish(result) }
				}
				let app = AXUIElementCreateApplication(pid)
				let focus = try focusedElementForText(app)
				if focus == nil { try requireReadableFocus() }
				let changed = BridgeFailure(message: "No text sent. The requested control no longer has focus in this window. Observe the intended field and its caret before typing.", code: "keyboard_field_changed", inputDispatch: useDSH ? "none" : nil, delivery: "none")
				if let element, focus.map({ sameElement($0, element) }) != true { throw changed }
				if useDSH || boolArg(request, "verifyTextScreenshot") == true {
					if let previous = expectedField, focus.map({ sameElement($0, previous) }) != true { throw changed }
					if useDSH && expectedField == nil && focus != nil && element == nil { throw changed }
				}
				if boolArg(request, "verifyTextScreenshot") == true {
					try verifyTextScreenshot(record, client: client, reportUnsent: wireProtocol.usesDSHObservation && delivery == "pid")
				}
				func verifyFocus() throws {
					guard self.clientConnected(client) else { throw BridgeFailure(message: "Caller disconnected before text delivery.", code: "cancelled") }
					if let owner = record.process {
						guard (try? NativePlatform.verify(owner)) != nil else { throw changed }
						try self.requireUnlockedScreen()
					}
					try self.verifyKeyboardWindow(pid: pid, windowId: inputWindowId)
					if delivery == "hid" { try self.requireFrontmostForKeys(pid: pid) }
					switch (focus, try self.focusedElementForText(app)) {
					case (nil, nil): break
					case let (before?, now?) where self.sameElement(before, now): break
					default: throw changed
					}
				}
				try verifyFocus()
				try requireCurrentView()
				let observedSelection = focus.flatMap { current in
					expectedField.map { sameElement($0, current) } == true ? (clicked == nil ? record.textSelection : clicked?.selection) : nil
				}
				var firstPair = true
				func checkSelection() throws {
					guard useDSH, let focus, let observedSelection else { return }
					guard let now = self.selectedTextRange(focus), now.location == observedSelection.location,
						now.length == observedSelection.length else {
						throw BridgeFailure(message: "No text sent. The selection changed. Observe the intended caret again.", code: "keyboard_selection_changed", inputDispatch: "none", delivery: "none")
					}
				}
				func insert(_ field: AXUIElement, _ value: String) throws -> AXError {
					try control(.insert(value), field) { try verifyFocus(); try checkSelection() }
				}
				if let focus, let verified = try insertSelectedText(text, in: focus, pid: pid, windowId: inputWindowId, namedField: element != nil, observedSelection: observedSelection, write: useDSH ? insert : nil, verifyFocus: verifyFocus) {
					cueField(focus, viaAx: true)
					performed["grounding"] = "description"
					performed["delivery"] = "ax"
					performed["textMethod"] = "ax-selected-text"
					if verified { performed["verification"] = "selected-text" }
					return finish(["outcome": verified ? "worked" : "unknown", "performed": performed])
				}
				// An opaque canvas can accept a literal Unicode event via its own key window.
				// The receiver decides how to interpret it; delivery alone cannot confirm the edit.
				try validateLiteralText(text)
				try acquirePhysicalInputIfNeeded()
				try windowText(text, windowId: inputWindowId) {
					try verifyFocus()
					if firstPair { try checkSelection(); firstPair = false }
				}
				performed["grounding"] = element == nil ? "coordinates" : "description"
				performed["textMethod"] = "window-unicode"
				return finish(["outcome": "unknown", "performed": performed])
			}
			let preserveFocus = params["preserveFocus"] as? Bool ?? false
			try acquirePhysicalInputIfNeeded()
			if let element {
				let focused = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
				if focused == .success { performed["focused"] = true }
			}
			if delivery == "hid" && !preserveFocus { try focusTargetForPhysicalInput() }
			try requireCurrentView()
			if let scope = addressScope, let result = try typeChromeAddress(text, scope: scope, client: client) { return finish(result) }
			if !text.isEmpty { cueField(element) }
			let literal = wireProtocol.literalWindowKeys && keyWindow != nil && delivery == "pid"
			let app = AXUIElementCreateApplication(pid)
			let focus = literal ? focusedInputElement(app) : nil
			if literal && boolArg(request, "verifyTextScreenshot") == true {
				if let previous = record.focusedElement, focus.map({ sameElement(previous, $0) }) != true {
					throw BridgeFailure(message: "No text sent. The focused field changed since the screenshot. Observe the intended recipient or field and its caret before typing.", code: "keyboard_field_changed")
				}
				try verifyTextScreenshot(record, client: client)
			}
			try postUnicodeText(text, pid: pid, delivery: delivery, windowId: delivery == "hid" ? inputWindowId : keyWindow, literal: literal) {
				guard self.clientConnected(client) else {
					throw BridgeFailure(message: "Caller disconnected before text delivery.", code: "cancelled")
				}
				if let focus, self.focusedInputElement(app).map({ self.sameElement(focus, $0) }) != true {
					throw BridgeFailure(message: "The active field changed before text delivery. Observe the intended field again.", code: "keyboard_field_changed")
				}
			}
			performed["grounding"] = "coordinates"
			if let element, !text.isEmpty {
				usleep(30_000)
				let afterValue = stringAttribute(element, attribute: kAXValueAttribute as CFString) ?? ""
				let changed = afterValue != (beforeValue ?? "")
				return finish(["outcome": changed ? "worked" : "didnt", "performed": performed, "evidence": ["value": afterValue, "valueChanged": changed]])
			}
		} else if action == "keypress" {
			let preserveFocus = params["preserveFocus"] as? Bool ?? false
			guard let keys = params["keys"] as? [String], !keys.isEmpty else {
				throw BridgeFailure(message: "keypress requires keys", code: "invalid_args")
			}
			try acquirePhysicalInputIfNeeded()
			// A background key must not silently undo a focus change to make its
			// verification pass. DSH sends the chord to the already focused control.
			if let element, !useDSH {
				let focused = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
				if focused == .success { performed["focused"] = true }
				let normalizedKeys = keys.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
				if normalizedKeys.count == 2,
					normalizedKeys.last == "a",
					["cmd", "command", "meta"].contains(normalizedKeys.first ?? ""),
					let value = stringAttribute(element, attribute: kAXValueAttribute as CFString)
				{
					var range = CFRange(location: 0, length: (value as NSString).length)
					if let selection = AXValueCreate(.cfRange, &range),
						AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, selection) == .success
					{
						performed["selectionGrounding"] = "ax"
					}
				}
			}
			if delivery == "hid" && !preserveFocus { try focusTargetForPhysicalInput() }
			try requireCurrentView()
			if let scope = addressScope, let result = try chromeAddressKeys(keys, scope: scope, client: client) { return finish(result) }
			do {
				if useDSH {
					let app = AXUIElementCreateApplication(pid)
					let expected = try focusedElementForText(app)
					let changed = BridgeFailure(message: "No key sent. The focused control changed. Inspect the original window.", code: "focus_lost_before_key", inputDispatch: "none", delivery: "none")
					if let previous = expectedField {
						guard expected.map({ sameElement($0, previous) }) == true else { throw changed }
					} else if expected != nil { throw changed }
					if let element {
						guard let expected, sameElement(expected, element) || isElement(expected, descendantOf: element) else { throw changed }
					}
					try windowKeys(keys) {
						switch (expected, try self.focusedElementForText(app)) {
						case (nil, nil): break
						case let (before?, now?) where self.sameElement(before, now): break
						default: throw changed
						}
					}
				} else {
					try postKeyPress(keys: keys, pid: pid, delivery: delivery, windowId: delivery == "hid" ? inputWindowId : keyWindow)
				}
			} catch let failure as BridgeFailure where ["user_active", "keyboard_window_changed", "foreground_unavailable"].contains(failure.code) && keys.count == 1 &&
				["return", "enter"].contains(keys[0].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) {
				// A single Return has no checks after its key pair.
				if failure.code != "user_active" {
					throw BridgeFailure(message: "No key sent. The target lost focus. Observe the original window once.", code: "focus_lost_before_key")
				}
				throw BridgeFailure(message: "No key sent. User activity paused foreground input. Observe again after the user stops.", code: "user_active_before_key")
			}
			performed["grounding"] = "coordinates"
		} else if let element, action == "scroll" {
			let cursorPoint = try? coordinatePoint()
			let before = scrollPositionSignature(element)
			let result = performScrollActionOrAncestor(startingAt: element, targetPid: pid, scrollX: (params["scrollX"] as? NSNumber)?.intValue ?? 0, scrollY: (params["scrollY"] as? NSNumber)?.intValue ?? 0, steps: 1)
			if (result["scrolled"] as? Bool) == true {
				performed["grounding"] = "description"
				performed["delivery"] = "ax"
				// AX 滚动没发物理事件(和 AXPress 一样算 viaAx);以前没传,前台策略下这一下没有任何反馈。
				if let cursorPoint { cue(.scroll(dx: (params["scrollX"] as? NSNumber)?.intValue ?? 0, dy: (params["scrollY"] as? NSNumber)?.intValue ?? 0), at: cursorPoint, viaAx: true) }
				let after = scrollPositionSignature(element)
				return finish(["outcome": before != after ? "worked" : "unknown", "performed": performed])
			}
			try executeCoordinates(coordinatePoint())
		} else {
			try executeCoordinates(coordinatePoint())
		}

		let afterSheetCount = windowElement(pid: pid, windowId: record.windowId).map { sheetElements(of: $0).count } ?? beforeSheetCount
		let windowChanged = beforeFocusedWindow != focusedWindowSummary(pid: pid) || beforeSheetCount != afterSheetCount
		var outcome = preflightCapsUnknown ? "unknown" : "unknown"
		var evidence: [String: Any] = [:]
		if let element, action == "press" || action == "click" {
			let afterValue = stringAttribute(element, attribute: kAXValueAttribute as CFString)
			let afterSelected = stringAttribute(element, attribute: kAXSelectedTextAttribute as CFString)
			if (beforeValue != nil && afterValue != nil && beforeValue != afterValue) || (beforeSelected != nil && afterSelected != nil && beforeSelected != afterSelected) || windowChanged {
				outcome = "worked"
			}
		} else if windowChanged {
			outcome = "worked"
		}
		if windowChanged { evidence["windowChanged"] = true }
		if let pixelsChanged {
			// 画面变了 = 落下了;一直没变 = 没落下(落下了却什么都没变的,如滚到了头,前台再来一次也没坏处)。
			if pixelsChanged > Self.pixelChangeThreshold { outcome = "worked" } else if pixelsChanged >= 0, outcome != "worked" { outcome = "didnt" }
			evidence["pixelsChanged"] = pixelsChanged
			performed["verification"] = "pixels"
		}
		var response: [String: Any] = ["outcome": outcome, "performed": performed]
		if !evidence.isEmpty { response["evidence"] = evidence }
		return finish(response)
	}

	private func actBatch(_ request: [String: Any], client: Int32?, wireProtocol: MacosWireProtocol) throws -> [String: Any] {
		guard let actions = request["actions"] as? [[String: Any]], !actions.isEmpty, actions.count <= 20 else {
			throw BridgeFailure(message: "actBatch requires 1...20 actions", code: "invalid_args")
		}
		let pid = Int32(try intArg(actions[0], "pid"))
		let lookId = try stringArg(actions[0], "lookId")
		guard actions.allSatisfy({ ($0["pid"] as? NSNumber)?.int32Value == pid }) else {
			throw BridgeFailure(message: "actBatch actions must target one pid", code: "invalid_args")
		}
		guard actions.allSatisfy({ ($0["lookId"] as? String) == lookId }) else {
			throw BridgeFailure(message: "actBatch actions must belong to one look", code: "invalid_args")
		}
		let eventsLive = ensureRootObserver(pid: pid)
		let eventCursor = eventsLive ? rootEventCursor(pid: pid) : 0
		let beforeRootSnapshot = rootMetadataSnapshot(pid: pid)
		let beforeCgSignature = cgRootSignature(pid: pid)
		let beforeFrontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
		let mayUsePhysicalInput = actions.contains { action in
			(optionalStringArg(action, "policy") ?? "default") != "ax_only"
		}
		if mayUsePhysicalInput { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if mayUsePhysicalInput { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }

		var steps: [[String: Any]] = []
		var stoppedAt: Int?
		// 先到再点:整批为等光标最多多花 2.0 s,用完后面的步骤照旧边飞边点。
		let arrivalBudget = ArrivalBudgetBox()
		var clicked: ClickedField?
		for (index, action) in actions.enumerated() {
			var deferred = action
			deferred["deferRootDelta"] = true
			// 协议 20:叠层字段先认每一步自己的,没有再用整批顶层的(TS 现在把 cursorOverlay 放在每一步上)。
			for key in OverlayActOptions.keys where deferred[key] == nil {
				if let value = request[key] { deferred[key] = value }
			}
			do {
				let step = try recordedAct(deferred, client: client, arrivalBudget: arrivalBudget, wireProtocol: wireProtocol, mayWait: index == 0, clicked: clicked)
				steps.append(step)
				if (step["outcome"] as? String) == "didnt" { stoppedAt = index; break }
				if wireProtocol.usesDSHInput, index + 1 < actions.count,
					["click", "press"].contains(action["action"] as? String ?? "") {
					// A later click invalidates the first click's field, even if it was
					// handled by AX or is followed by another non-keyboard action.
					clicked = ClickedField(element: nil, selection: nil)
					if ["typeText", "keypress"].contains(actions[index + 1]["action"] as? String ?? ""),
						let delivered = step["performed"] as? [String: Any], delivered["delivery"] as? String == "pid",
						let record = lookRecord(for: lookId) {
						clicked = clickedField(action, record: record)
					}
				}
				if index + 1 < actions.count, step["outcome"] as? String == "unknown",
					let performed = step["performed"] as? [String: Any], performed["textMethod"] != nil {
					stoppedAt = index
					break
				}
			} catch let failure as BridgeFailure {
				steps.append(failure.unsentStep ?? ["outcome": "didnt", "error": ["code": failure.code, "message": failure.message]])
				stoppedAt = index
				break
			}
		}
		let outcomes = steps.compactMap { $0["outcome"] as? String }
		let outcome = outcomes.contains("didnt") ? "didnt" : (outcomes.contains("unknown") ? "unknown" : "worked")
		var response: [String: Any] = ["outcome": outcome, "performed": ["transaction": true, "actionCount": steps.count], "steps": steps]
		if let stoppedAt { response["stoppedAt"] = stoppedAt }
		let liveStep = actions.count == 1 && boolArg(actions[0], "livePace") == true
		return attachRootDelta(to: response, before: beforeRootSnapshot, beforeFrontmostPid: beforeFrontmostPid, pid: pid, eventsLive: eventsLive, eventCursor: eventCursor, beforeCgSignature: beforeCgSignature, wait: liveStep ? 0.05 : 0.40)
	}

	private func rootIdentity(_ root: [String: Any]) -> String {
		if let windowId = root["windowId"] as? Int, windowId > 0 { return "window:\(windowId)" }
		// AXUIElement CFEqual/CFHash are not stable after re-enumeration for all
		// transient roots; use the metadata tuple that comes from the cheap pass.
		let kind = root["kind"] as? String ?? "window"
		let title = root["title"] as? String ?? ""
		let role = root["role"] as? String ?? ""
		let frame = root["framePoints"] as? [String: Any] ?? [:]
		let x = Int((frame["x"] as? NSNumber)?.doubleValue ?? 0)
		let y = Int((frame["y"] as? NSNumber)?.doubleValue ?? 0)
		let w = Int((frame["w"] as? NSNumber)?.doubleValue ?? 0)
		let h = Int((frame["h"] as? NSNumber)?.doubleValue ?? 0)
		return "meta:\(kind):\(role):\(title):\(x),\(y),\(w),\(h)"
	}

	private func rootMetadataSnapshot(pid: Int32) -> [String: [String: Any]] {
		let roots = ((try? listRoots(pid: pid)["roots"] as? [[String: Any]]) ?? [])
		return Dictionary(uniqueKeysWithValues: roots.map { (rootIdentity($0), $0) })
	}

	private func rootDelta(before: [String: [String: Any]], beforeFrontmostPid: pid_t?, pid: Int32) -> [[String: Any]] {
		let after = rootMetadataSnapshot(pid: pid)
		var delta: [[String: Any]] = []
		for (key, root) in after where before[key] == nil {
			delta.append(rootDeltaItem(change: "appeared", root: root, pid: pid))
		}
		for (key, root) in before where after[key] == nil {
			delta.append(rootDeltaItem(change: "closed", root: root, pid: pid))
		}
		for (key, root) in after {
			if (root["isFocused"] as? Bool) == true && (before[key]?["isFocused"] as? Bool) != true {
				delta.append(rootDeltaItem(change: "focused", root: root, pid: pid))
			}
		}
		if let beforeFrontmostPid, beforeFrontmostPid != NSWorkspace.shared.frontmostApplication?.processIdentifier {
			if let frontmost = NSWorkspace.shared.frontmostApplication {
				delta.append(["change": "focused", "kind": "app", "title": frontmost.localizedName ?? processName(pid: frontmost.processIdentifier) ?? "Unknown App", "pid": Int(frontmost.processIdentifier)])
			}
		}
		return delta
	}

	private func rootDeltaItem(change: String, root: [String: Any], pid: Int32) -> [String: Any] {
		var item: [String: Any] = ["change": change, "kind": root["kind"] as? String ?? "window", "title": root["title"] as? String ?? "", "pid": root["pid"] as? Int ?? Int(pid)]
		if let isModal = root["isModal"] as? Bool { item["isModal"] = isModal }
		if let metadata = root["metadata"] as? [String: Any] { item["metadata"] = metadata }
		if let ref = root["rootRef"] as? String ?? root["windowRef"] as? String { item["ref"] = ref }
		return item
	}

	// The AX snapshot diff is authoritative: macOS emits no AXObserver
	// notification at all when a sheet appears (verified on macOS 26), so
	// events can only accelerate the decision, never make it. A cheap
	// CGWindowList id-set poll detects real-window appearance/closure early;
	// the AX diff runs once at the first signal or at timeout.
	private func attachRootDelta(to response: [String: Any], before: [String: [String: Any]], beforeFrontmostPid: pid_t?, pid: Int32, eventsLive: Bool, eventCursor: UInt64, beforeCgSignature: Set<UInt32>, wait: Double = 0.40) -> [String: Any] {
		var output = response
		var performed = output["performed"] as? [String: Any] ?? [:]

		// AXUIElementDestroyed is deliberately not a signal: it fires for every
		// rebuilt list row; a genuinely closed root also leaves the CG set.
		let signalNotifications: Set<String> = ["AXWindowCreated", "AXSheetCreated", "AXMenuOpened", "AXMenuClosed", "AXFocusedWindowChanged"]
		var source = "snapshot"
		let deadline = Date().addingTimeInterval(wait)
		while Date() < deadline {
			if cgRootSignature(pid: pid) != beforeCgSignature { source = "cg-poll"; break }
			if let beforeFrontmostPid, NSWorkspace.shared.frontmostApplication?.processIdentifier != beforeFrontmostPid { source = "cg-poll"; break }
			if eventsLive && rootEvents(pid: pid, since: eventCursor).contains(where: { signalNotifications.contains($0.notification) }) { source = "events"; break }
			usleep(30_000)
		}

		var delta = rootDelta(before: before, beforeFrontmostPid: beforeFrontmostPid, pid: pid)
		if delta.isEmpty && source != "snapshot" {
			// A signal fired but the AX tree can lag the CG window; give it a
			// bounded moment to catch up.
			for _ in 0..<3 where delta.isEmpty {
				usleep(80_000)
				delta = rootDelta(before: before, beforeFrontmostPid: beforeFrontmostPid, pid: pid)
			}
		}
		performed["deltaSource"] = source
		output["performed"] = performed
		if !delta.isEmpty { output["rootDelta"] = delta }
		return output
	}

	private func focusedWindowSummary(pid: Int32) -> String {
		let app = AXUIElementCreateApplication(pid)
		guard let element = copyAttribute(app, attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement) else { return "none" }
		let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let title = stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? ""
		return "\(role):\(title)"
	}

	private func scrollPositionSignature(_ element: AXUIElement) -> String {
		let names: [CFString] = ["AXVerticalScrollBar" as CFString, "AXHorizontalScrollBar" as CFString, kAXValueAttribute as CFString]
		return names.map { String(describing: copyAttribute(element, attribute: $0) ?? "" as CFTypeRef) }.joined(separator: "|")
	}

	private func axWaitFor(_ request: [String: Any], client: Int32?) throws -> [String: Any] {
		let pid = Int32(try intArg(request, "pid"))
		ensureEnhancedAccessibility(pid: pid)
		let windowId = optionalIntArg(request, "windowId").map { UInt32($0) }
		let windowRef = optionalStringArg(request, "windowRef")
		let role = optionalStringArg(request, "role")?.trimmingCharacters(in: .whitespacesAndNewlines)
		let text = optionalStringArg(request, "text")?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		let expectedValue = optionalStringArg(request, "value")?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		let waitForGone = boolArg(request, "gone") ?? false
		let scopeExact = boolArg(request, "scopeExact") ?? false
		let timeoutMs = max(100, min(60_000, optionalIntArg(request, "timeoutMs") ?? 10_000))
		let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
		guard role?.isEmpty == false || text?.isEmpty == false || expectedValue?.isEmpty == false else {
			throw BridgeFailure(message: "axWaitFor requires role, text, or value", code: "invalid_args")
		}
		let overall = ContinuousClock.now + .milliseconds(timeoutMs)
		let window: AXUIElement, rootElement: AXUIElement
		do {
			let discovery = DSHReadScope(until: min(overall, .now + .milliseconds(1500)))
			defer { discovery.end() }
			guard let found = windowElement(pid: pid, windowId: windowId, windowRef: windowRef) else {
				return ["found": false, "reason": "window_not_found"]
			}
			window = found
			if let scopeRef = optionalStringArg(request, "scopeRef") {
				guard let scoped = refStore.element(for: scopeRef), isElement(scoped, descendantOf: window) else {
					throw BridgeFailure(message: "Condition scope ref is stale or outside the target root", code: "element_ref_invalid")
				}
				rootElement = scoped
			} else {
				rootElement = window
			}
		}
		_ = ensureRootObserver(pid: pid)

		func matches(_ node: DSHNode) -> Bool {
			let candidate = node.text
			if let role, !role.isEmpty, candidate.role != role { return false }
			if let text, !text.isEmpty {
				let haystack = [candidate.title, candidate.description, candidate.value].compactMap { $0 }.joined(separator: "\n").lowercased()
				if !haystack.contains(text) { return false }
			}
			if let expectedValue, !expectedValue.isEmpty,
				candidate.value?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != expectedValue { return false }
			return true
		}

		// 页面不可见时变化攒着不发,也就没有通知来叫醒这个循环:每一轮读之前都问。这扇窗没有网页就不再试(免得每一轮都去找);
		// 别的原因没问成(位置查询一时没答、网页区域一时没有尺寸)下一轮照问。
		var flushWeb = boolArg(request, "flushWeb") ?? true
		var lastCount = 0
		repeat {
			let changeGeneration = rootChangeGeneration(pid: pid)
			if flushWeb, (flushPendingWebUpdates(pid: pid, window: window, windowId: windowId)["reason"] as? String) == "no_web_area" { flushWeb = false }
			let observed = try DSHObservation.read(rootElement, until: min(overall, .now + .milliseconds(1500)),
				exact: scopeExact, connected: { self.clientConnected(client) })
			lastCount = observed.nodes.count
			let match = observed.nodes.first(where: matches)
			if let match, !waitForGone {
				let containsWeb = observed.nodes.contains { $0.text.role == "AXWebArea" }
				let source = axSource(role: match.text.role, insideWebArea: match.insideWebArea,
					isBrowser: isBrowser(pid: pid), containsWebArea: containsWeb)
				let node = observationOutline(DSHObservation(nodes: [match.asRoot]), observedAt: ProcessInfo.processInfo.systemUptime,
					transform: { $0 }, fallback: .zero)
				var payload = node.payload()
				payload["target"] = true
				payload["elementRef"] = node.ref
				payload["source"] = source
				payload["axVisible"] = true
				payload["x"] = node.rect.midX
				payload["y"] = node.rect.midY
				payload["frame"] = payload["rect"]
				if let parent = match.parent {
					let frame = observed.nodes[parent].rect
					payload["parentFrame"] = ["x": frame.minX, "y": frame.minY, "w": frame.width, "h": frame.height]
				}
				return ["found": true, "target": payload, "nodeCount": lastCount]
			}
			if waitForGone && observed.confirmedGone(matched: match != nil) {
				return ["found": true, "gone": true, "nodeCount": lastCount]
			}
			if !observed.complete {
				return ["found": false, "reason": "incomplete_observation", "nodeCount": lastCount, "observation": observed.status]
			}
			waitForRootChange(pid: pid, since: changeGeneration, until: deadline)
		} while Date() < deadline

		return ["found": false, "timedOut": true, "nodeCount": lastCount]
	}

	private func hitTestElement(at point: CGPoint) -> AXUIElement? {
		let systemWide = AXUIElementCreateSystemWide()
		var hitElement: AXUIElement?
		let status = AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &hitElement)
		guard status == .success, let hitElement else { return nil }
		return hitElement
	}

	private let axScrollDownAction = "AXScrollDown" as CFString
	private let axScrollUpAction = "AXScrollUp" as CFString
	private let axScrollLeftAction = "AXScrollLeft" as CFString
	private let axScrollRightAction = "AXScrollRight" as CFString

	private func scrollActionNames(scrollX: Int, scrollY: Int) -> [CFString] {
		var actions: [CFString] = []
		if scrollY > 0 { actions.append(axScrollDownAction) }
		if scrollY < 0 { actions.append(axScrollUpAction) }
		if scrollX > 0 { actions.append(axScrollRightAction) }
		if scrollX < 0 { actions.append(axScrollLeftAction) }
		return actions
	}

	private func supportsAnyScrollAction(_ element: AXUIElement) -> Bool {
		let actions = Set(actionNames(element))
		return actions.contains(axScrollDownAction as String) || actions.contains(axScrollUpAction as String) || actions.contains(axScrollLeftAction as String) || actions.contains(axScrollRightAction as String)
	}

	private func performScrollActionOrAncestor(startingAt element: AXUIElement, targetPid: Int32, scrollX: Int, scrollY: Int, steps: Int) -> [String: Any] {
		let actions = scrollActionNames(scrollX: scrollX, scrollY: scrollY)
		guard !actions.isEmpty else { return ["scrolled": false, "reason": "zero_delta"] }
		var current: AXUIElement? = element
		var depth = 0

		while let candidate = current, depth < 10 {
			if let pid = pidForElement(candidate), pid != targetPid {
				return ["scrolled": false, "reason": "pid_mismatch", "ownerPid": Int(pid)]
			}
			var didScroll = false
			for _ in 0..<steps {
				for action in actions where supportsAction(candidate, action: action) {
					let status = AXUIElementPerformAction(candidate, action)
					if status == .success { didScroll = true }
				}
			}
			if didScroll { return ["scrolled": true] }
			current = parentElement(candidate)
			depth += 1
		}

		return ["scrolled": false, "reason": "no_scroll_action"]
	}

	private func performActionOrAncestor(startingAt element: AXUIElement, action: CFString, targetPid: Int32) -> [String: Any] {
		var current: AXUIElement? = element
		var depth = 0

		while let candidate = current, depth < 10 {
			if let pid = pidForElement(candidate), pid != targetPid {
				return ["performed": false, "reason": "pid_mismatch", "ownerPid": Int(pid)]
			}

			if supportsAction(candidate, action: action) {
				let actionStatus = AXUIElementPerformAction(candidate, action)
				if actionStatus == .success {
					return ["performed": true]
				}
			}

			current = parentElement(candidate)
			depth += 1
		}

		return ["performed": false, "reason": "no_matching_action"]
	}

	private let offSpacePressRoles: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXPopUpButton"]

	private let knownAXWindows: NSCache<NSNumber, AXUIElement> = {
		let cache = NSCache<NSNumber, AXUIElement>()
		cache.countLimit = 128
		return cache
	}()

	private func exactWindow(pid: Int32, id: UInt32) -> AXUIElement? {
		if let known = knownAXWindows.object(forKey: NSNumber(value: id)) {
			var owner: pid_t = 0
			if AXUIElementGetPid(known, &owner) == .success, owner == pid, exactWindowID(known) == id { return known }
		}
		let app = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(app, 0.25)
		for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
			if let window = copyAttribute(app, attribute: attr as CFString).flatMap(asAXElement), exactWindowID(window) == id { return window }
		}
		return axElementArray(app, attribute: kAXWindowsAttribute as CFString).prefix(128).first { exactWindowID($0) == id }
	}

	/// Some apps keep invisible staging windows alive with no Space membership. They cannot be an activation target.
	private func soleDesktopWindow(pid: Int32, id: UInt32) -> Bool {
		guard let lib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY) else { return false }
		defer { dlclose(lib) }
		guard let connection = dlsym(lib, "SLSMainConnectionID"), let membership = dlsym(lib, "SLSCopySpacesForWindows") else { return false }
		let cid = unsafeBitCast(connection, to: (@convention(c) () -> Int32).self)()
		let copySpaces = unsafeBitCast(membership, to: (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self)
		let candidates = cgWindowCandidates(pid: pid)
		let placed = candidates.filter { window in
			guard window.layer == 0, window.bounds.width >= 100, window.bounds.height >= 80 else { return false }
			guard let spaces = copySpaces(cid, 7, [NSNumber(value: window.windowId)] as CFArray)?.takeRetainedValue() else { return false }
			return CFArrayGetCount(spaces) > 0
		}
		return placed.count == 1 && placed[0].windowId == id
	}

	private func windowElement(pid: Int32, windowId: UInt32?, windowRef: String? = nil) -> AXUIElement? {
		if let windowRef, let stored = refStore.window(for: windowRef) {
			AXUIElementSetMessagingTimeout(stored, 1.0)
			var ownerPid: pid_t = 0
			if AXUIElementGetPid(stored, &ownerPid) == .success, ownerPid == pid,
				windowId == nil || exactWindowID(stored) == windowId {
				return stored
			}
		}

		let appElement = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(appElement, 1.0)
		let windows = Array(axElementArray(appElement, attribute: kAXWindowsAttribute as CFString).prefix(128))
		guard !windows.isEmpty else { return nil }
		guard let windowId else {
			return windows.first
		}
		let candidates = cgWindowCandidates(pid: pid)
		let pairings = windowPairings(windows: windows, candidates: candidates)
		if let exact = windows.first(where: { pairings[ObjectIdentifier($0)]?.candidate?.windowId == windowId }) {
			return exact
		}
		for window in windows {
			if DSHReadScope.current?.exhausted == true { return nil }
			for sheet in sheetElements(of: window) {
				if bestCandidate(for: sheet, candidates: candidates)?.windowId == windowId {
					return sheet
				}
			}
		}
		return nil
	}

	private func findDescendant(startingAt root: AXUIElement, maxDepth: Int, predicate: (AXUIElement) -> Bool) -> AXUIElement? {
		collectDescendants(startingAt: root, maxDepth: maxDepth).first(where: predicate)
	}

	private func ensureEnhancedAccessibility(pid: Int32) {
		enhancedAccessibilityLock.lock()
		let inserted = enhancedAccessibilityPids.insert(pid).inserted
		enhancedAccessibilityLock.unlock()
		if !inserted { return }
		let appElement = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(appElement, 0.25)
		let enhancedStatus = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
		let manualStatus = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
		// Chromium-family apps often materialize web-content AX asynchronously
		// after these toggles. Pay a small one-time settle cost per pid so the
		// first tree walk is less likely to see browser chrome only.
		if isBrowser(pid: pid) && (enhancedStatus == .success || manualStatus == .success) {
			Thread.sleep(forTimeInterval: 0.35)
		}
	}

	/// Forsion patch, see UPSTREAM.md. 窗口下第一个 AXWebArea,有界地按层找(工具栏节点多,按层比按深度先到页面)。
	private func firstWebArea(under window: AXUIElement, visits: inout Int, maxDepth: Int = 14, maxVisits: Int = 400) -> AXUIElement? {
		var queue: [(AXUIElement, Int)] = axElementArray(window, attribute: kAXChildrenAttribute as CFString).map { ($0, 1) }
		var index = 0
		while index < queue.count && visits < maxVisits && DSHReadScope.current?.exhausted != true {
			let (element, depth) = queue[index]
			index += 1
			visits += 1
			let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
			if role == "AXWebArea" { return element }
			if role == "AXMenuBar" || depth >= maxDepth { continue }
			for child in axElementArray(element, attribute: kAXChildrenAttribute as CFString) where queue.count < maxVisits * 4 {
				queue.append((child, depth + 1))
			}
		}
		return nil
	}

	/// Forsion patch, see UPSTREAM.md. 读网页窗口之前先问页面一次。
	///
	/// 窗口被完全盖住时页面进 hidden,Chromium 不再把页面的无障碍变化送到浏览器进程:后台 AXPress 照样落地,
	/// 但这扇窗的树一直停在按之前,直到页面被问到别的什么。位置查询会转给页面,页面先把积压的变化送出来再答,
	/// 查询本身不改页面。必须按 App 限定:窗口被盖住时全系统范围的查询答的是盖在上面的那个 App。
	/// 做法来自 cua-driver 5debb0dc5(MIT)。探针(scripts/web-flush.probe.mjs,docs/probes/web-flush/):
	/// 不问 30 轮 3 秒内全是旧的,问了 60 轮紧接着那一遍读全是新的,一次约 2 毫秒;问完没有变化通知可等。
	///
	/// 问哪里:这扇窗上一次完整走过时看到的顶层网页区域(look 走完会记下,最多 4 个;嵌在页面里的 iframe 不单独问);
	/// 这扇窗还没走过就有界地找第一个。记下的是空 = 这扇窗没有网页,不问也不找,原生窗口每次读不多花钱。
	///
	/// 返回这次问的证据,调用方据此决定信不信随后读到的树:没问成时 `asked` 为 false 并带 `reason`;
	/// `hitInWindow` 为 false = 同一个 App 的另一扇窗挡在这个点上,问到的不是这扇窗的页面。
	private func flushPendingWebUpdates(pid: Int32, window: AXUIElement, windowId: UInt32?) -> [String: Any] {
		let scope = DSHReadScope(until: .now + .milliseconds(250))
		defer { scope.end() }
		let start = Date()
		let key = windowId.map { "\(pid):\($0)" }
		webAreasLock.lock()
		let remembered = key.flatMap { webAreasByWindow[$0] }
		webAreasLock.unlock()
		if let remembered, remembered.isEmpty {
			return ["asked": false, "reason": "no_web_area", "remembered": true, "ms": 0]
		}
		var visits = 0
		var areas = (remembered ?? []).filter { stringAttribute($0, attribute: kAXRoleAttribute as CFString) == "AXWebArea" }
		if areas.isEmpty {
			// 没找到不记:有界查找可能没走到页面,这扇窗有没有网页由随后完整走的那一遍说了算。
			guard let found = firstWebArea(under: window, visits: &visits) else {
				return ["asked": false, "reason": scope.exhausted ? "deadline" : "no_web_area", "visits": visits, "ms": elapsedMs(start)]
			}
			areas = [found]
		}
		let windowFrame = frameForWindow(window)
		let app = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(app, 0.12)
		var asked = 0
		var inWindow = 0
		var inWebArea = 0
		var hitRoles: [String] = []
		var reason = "no_frame"
		for area in areas {
			if scope.exhausted { reason = "deadline"; break }
			guard let frame = frameForElement(area) else { continue }
			let overlap = frame.intersection(windowFrame)
			let target = !overlap.isNull && overlap.width >= 1 && overlap.height >= 1 ? overlap : frame
			var hitRef: AXUIElement?
			guard AXUIElementCopyElementAtPosition(app, Float(target.midX), Float(target.midY), &hitRef) == .success, let hit = hitRef else {
				reason = "hit_test_failed"
				continue
			}
			asked += 1
			let hitRole = stringAttribute(hit, attribute: kAXRoleAttribute as CFString) ?? ""
			hitRoles.append(hitRole)
			let hitWindow = copyAttribute(hit, attribute: kAXWindowAttribute as CFString).flatMap(asAXElement)
			if hitWindow.map({ sameElement($0, window) }) ?? (sameElement(hit, window) || isElement(hit, descendantOf: window)) { inWindow += 1 }
			if hitRole == "AXWebArea" || hasAncestorRole(hit, role: "AXWebArea") { inWebArea += 1 }
		}
		var evidence: [String: Any] = ["asked": asked > 0, "areas": areas.count, "ms": elapsedMs(start)]
		if visits > 0 { evidence["visits"] = visits }
		if asked == 0 {
			evidence["reason"] = reason
			return evidence
		}
		evidence["hitInWindow"] = inWindow == asked
		evidence["hitInWebArea"] = inWebArea == asked
		evidence["hitRoles"] = hitRoles
		return evidence
	}

	/// look 完整走过一扇窗之后记下它的顶层网页区域,下一次读之前直接问这几个。走的那一遍被截断又一个都没看到时不记。
	private func rememberWebAreas(in outline: LookNode, pid: Int32, windowId: UInt32) {
		var areas: [AXUIElement] = []
		var truncated = false
		var queue = [outline]
		var index = 0
		while index < queue.count {
			let node = queue[index]
			index += 1
			if node.truncated { truncated = true }
			if node.role == "AXWebArea" {
				if let element = node.element, areas.count < 4 { areas.append(element) }
				continue
			}
			queue.append(contentsOf: node.children)
		}
		if areas.isEmpty && truncated { return }
		webAreasLock.lock()
		if webAreasByWindow.count >= 64 { webAreasByWindow.removeAll() }
		webAreasByWindow["\(pid):\(windowId)"] = areas
		webAreasLock.unlock()
	}

	private func isBrowser(pid: Int32) -> Bool {
		let app = NSRunningApplication(processIdentifier: pid)
		if browserBundleIds.contains(app?.bundleIdentifier ?? "") { return true }
		let name = (app?.localizedName ?? processName(pid: pid) ?? "").lowercased()
		return ["chrome", "chromium", "brave", "edge", "vivaldi", "opera", "firefox", "helium"].contains { name.contains($0) }
	}

	private func collectDescendants(startingAt root: AXUIElement, maxDepth: Int, maxNodes: Int = 5000) -> [AXUIElement] {
		collectDescendantsWithContext(startingAt: root, maxDepth: maxDepth, maxNodes: maxNodes).map(\.element)
	}

	private func collectDescendantsWithContext(startingAt root: AXUIElement, maxDepth: Int, maxNodes: Int = 5000) -> [AXDescendant] {
		let nodeLimit = max(1, maxNodes)
		var queue: [(AXUIElement, Int, Bool, Bool)] = [(root, 0, false, true)]
		var seen = Set<ObjectIdentifier>()
		var index = 0
		var output: [AXDescendant] = []
		while index < queue.count && output.count < nodeLimit {
			let (element, depth, parentInsideWebArea, inheritedVisible) = queue[index]
			index += 1
			let identity = ObjectIdentifier(element)
			if seen.contains(identity) { continue }
			seen.insert(identity)
			let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
			let insideWebArea = parentInsideWebArea || role == "AXWebArea"
			output.append(AXDescendant(element: element, depth: depth, insideWebArea: insideWebArea, axVisible: inheritedVisible))
			if depth >= maxDepth { continue }
			let children = axElementArray(element, attribute: kAXChildrenAttribute as CFString)
			let visibleChildren = visibleAXChildren(element)
			for child in children {
				if queue.count >= nodeLimit { break }
				let childVisible = inheritedVisible && (visibleChildren.map { set in set.contains { self.sameElement($0, child) } } ?? true)
				queue.append((child, depth + 1, insideWebArea, childVisible))
			}
		}
		return output
	}

	private func visibleAXChildren(_ element: AXUIElement) -> [AXUIElement]? {
		let attributes: [CFString] = [
			kAXVisibleChildrenAttribute as CFString,
			kAXVisibleRowsAttribute as CFString,
			kAXVisibleColumnsAttribute as CFString,
			kAXVisibleCellsAttribute as CFString,
		]
		let visible = attributes.flatMap { axElementArray(element, attribute: $0) }
		return visible.isEmpty ? nil : visible
	}

	private func insideWebAreaMap(_ descendants: [AXDescendant]) -> [ObjectIdentifier: Bool] {
		var output: [ObjectIdentifier: Bool] = [:]
		for descendant in descendants {
			let key = ObjectIdentifier(descendant.element)
			output[key] = (output[key] ?? false) || descendant.insideWebArea
		}
		return output
	}

	private func axSource(role: String, insideWebArea: Bool, isBrowser: Bool, containsWebArea: Bool) -> String {
		if insideWebArea || role == "AXWebArea" { return "web_content_ax" }
		if isBrowser || containsWebArea { return "browser_chrome_ax" }
		return "desktop_ax"
	}

	private func frameForElement(_ element: AXUIElement) -> CGRect? {
		let origin = pointAttribute(element, attribute: kAXPositionAttribute as CFString)
		let size = sizeAttribute(element, attribute: kAXSizeAttribute as CFString)
		guard let origin, let size, size.width > 0, size.height > 0 else { return nil }
		return CGRect(origin: origin, size: size)
	}

	private func elementPayload(element: AXUIElement, key: String, score: Double? = nil, source: String? = nil, axVisible: Bool = true) -> [String: Any] {
		let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let subrole = stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? ""
		let title = stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? ""
		let description = stringAttribute(element, attribute: kAXDescriptionAttribute as CFString) ?? ""
		let identifier = stringAttribute(element, attribute: "AXIdentifier" as CFString) ?? ""
		let value = displayValue(element, role: role, subrole: subrole)
		let frame = frameForElement(element)
		let parentFrame = copyAttribute(element, attribute: kAXParentAttribute as CFString).flatMap(asAXElement).flatMap(frameForElement)
		let centerX = frame.map { $0.midX } ?? 0
		let centerY = frame.map { $0.midY } ?? 0
		var valueSettable = DarwinBoolean(false)
		let valueStatus = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &valueSettable)
		var focusedSettable = DarwinBoolean(false)
		let focusedStatus = AXUIElementIsAttributeSettable(element, kAXFocusedAttribute as CFString, &focusedSettable)
		let actions = actionNames(element)
		let canSetValue = valueStatus == .success && valueSettable.boolValue
		let textRoles: Set<String> = [
			"AXTextField", "AXTextArea", "AXTextView", "AXSearchField", "AXComboBox", "AXEditableText", "AXSecureTextField",
		]
		var payload: [String: Any] = [
			key: true,
			"elementRef": refStore.storeElement(element),
			"role": role,
			"subrole": subrole,
			"title": title,
			"description": description,
			"identifier": identifier,
			"value": value,
			"actions": actions,
			"isTextInput": textRoles.contains(role),
			"canSetValue": canSetValue,
			"canFocus": focusedStatus == .success && focusedSettable.boolValue,
			"canPress": actions.contains(kAXPressAction as String),
			"canScroll": supportsAnyScrollAction(element),
			"canIncrement": actions.contains(kAXIncrementAction as String),
			"canDecrement": actions.contains(kAXDecrementAction as String),
			"axVisible": axVisible,
			"x": centerX,
			"y": centerY,
		]
		if let frame {
			payload["frame"] = ["x": frame.origin.x, "y": frame.origin.y, "w": frame.width, "h": frame.height]
		}
		if let parentFrame {
			payload["parentFrame"] = ["x": parentFrame.origin.x, "y": parentFrame.origin.y, "w": parentFrame.width, "h": parentFrame.height]
		}
		if let score {
			payload["score"] = score
		}
		if let source {
			payload["source"] = source
		}
		return payload
	}

	private func pidForElement(_ element: AXUIElement) -> Int32? {
		var pid: pid_t = 0
		let status = AXUIElementGetPid(element, &pid)
		guard status == .success else { return nil }
		return Int32(pid)
	}

	private func parentElement(_ element: AXUIElement) -> AXUIElement? {
		guard let value = copyAttribute(element, attribute: kAXParentAttribute as CFString) else {
			return nil
		}
		return asAXElement(value)
	}

	private func sameElement(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool {
		CFEqual(lhs as CFTypeRef, rhs as CFTypeRef)
	}

	private func isElement(_ element: AXUIElement, descendantOf ancestor: AXUIElement) -> Bool {
		var current: AXUIElement? = element
		var depth = 0
		while let candidate = current, depth < 20 {
			if sameElement(candidate, ancestor) {
				return true
			}
			current = parentElement(candidate)
			depth += 1
		}
		return false
	}

	private func hasAncestorRole(_ element: AXUIElement, role: String) -> Bool {
		var current: AXUIElement? = element
		var depth = 0
		while let candidate = current, depth < 30 {
			if stringAttribute(candidate, attribute: kAXRoleAttribute as CFString) == role { return true }
			current = parentElement(candidate)
			depth += 1
		}
		return false
	}

	private func actionNames(_ element: AXUIElement) -> [String] {
		var actionsValue: CFArray?
		let status = AXUIElementCopyActionNames(element, &actionsValue)
		guard status == .success else { return [] }
		guard let actionsArray = actionsValue as? [AnyObject] else { return [] }
		return actionsArray.compactMap { $0 as? String }
	}

	private func supportsAction(_ element: AXUIElement, action: CFString) -> Bool {
		actionNames(element).contains(action as String)
	}

	private func focusedElement(_ request: [String: Any]) throws -> [String: Any] {
		let pid = Int32(try intArg(request, "pid"))
		let windowId = optionalIntArg(request, "windowId").map { UInt32($0) }
		let windowRef = optionalStringArg(request, "windowRef")
		let app = AXUIElementCreateApplication(pid)
		guard let focusedValue = copyAttribute(app, attribute: kAXFocusedUIElementAttribute as CFString),
			let element = asAXElement(focusedValue)
		else {
			return ["exists": false]
		}
		if windowId != nil || windowRef != nil {
			guard let window = windowElement(pid: pid, windowId: windowId, windowRef: windowRef) else {
				return ["exists": false, "reason": "window_not_found"]
			}
			guard isElement(element, descendantOf: window) else {
				return ["exists": false, "reason": "focused_element_outside_window"]
			}
		}

		let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let subrole = stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? ""
		let secure = isProtectedTextElement(element, role: role, subrole: subrole)

		var settable = DarwinBoolean(false)
		let settableStatus = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
		let canSetValue = settableStatus == .success && settable.boolValue

		let textRoles: Set<String> = [
			"AXTextField",
			"AXTextArea",
			"AXTextView",
			"AXSearchField",
			"AXComboBox",
			"AXEditableText",
			"AXSecureTextField",
		]

		let isTextInput = textRoles.contains(role) || canSetValue
		let elementRef = refStore.storeElement(element)

		return [
			"exists": true,
			"elementRef": elementRef,
			"role": role,
			"subrole": subrole,
			"isTextInput": isTextInput,
			"isSecure": secure,
			"canSetValue": canSetValue,
		]
	}

	private func axReadText(_ request: [String: Any]) throws -> [String: Any] {
		let elementRef = try stringArg(request, "elementRef")
		let offset = max(0, optionalIntArg(request, "offset") ?? 0)
		let limit = max(1, min(100_000, optionalIntArg(request, "limit") ?? 4_000))
		guard let element = refStore.element(for: elementRef) else {
			throw BridgeFailure(message: "Element reference is no longer valid", code: "element_ref_invalid")
		}
		let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let subrole = stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? ""
		guard !isProtectedTextElement(element, role: role, subrole: subrole) else {
			throw BridgeFailure(message: "Refers to a secure text field; refusing to read its value", code: "secure_text_unreadable")
		}
		guard let value = copyAttribute(element, attribute: kAXValueAttribute as CFString) as? String else {
			throw BridgeFailure(message: "Element has no readable AXValue. Call snapshot/screenshot and choose a text-bearing ref.", code: "text_unavailable")
		}
		let characters = Array(value)
		if offset >= characters.count {
			return ["text": "", "offset": offset, "limit": limit, "totalChars": characters.count, "hasMore": false]
		}
		let end = min(characters.count, offset + limit)
		return [
			"text": String(characters[offset..<end]),
			"offset": offset,
			"limit": limit,
			"totalChars": characters.count,
			"hasMore": end < characters.count,
		]
	}

	/// 只在 `serve --dev-probe` 下认:不经 look,按全局坐标(点、左上角原点)直接给 pid 投鼠标 / 滚轮事件,
	/// 和 act 的 pid 路径是同一组 post* 函数。给没有录屏授权的开发证书 helper 跑探针用(act 的坐标点击要求
	/// look 带了截图)。windowId 不给 = 上游那样不填窗口号。
	private func probeInput(_ request: [String: Any]) throws -> [String: Any] {
		let pid = Int32(try intArg(request, "pid"))
		guard let x = (request["x"] as? NSNumber)?.doubleValue, let y = (request["y"] as? NSNumber)?.doubleValue else {
			throw BridgeFailure(message: "probeInput needs x and y", code: "invalid_args")
		}
		let point = CGPoint(x: x, y: y)
		let window = try optionalIntArg(request, "windowId").map { id -> PidWindow in
			guard let frame = windowInfo(windowId: UInt32(id))?.bounds else {
				throw BridgeFailure(message: "Window \(id) is not on screen", code: "invalid_args")
			}
			return PidWindow(id: UInt32(id), origin: frame.origin)
		}
		switch try stringArg(request, "kind") {
		case "click":
			try postMouseClick(at: point, pid: pid, button: mouseButton(optionalStringArg(request, "button") ?? "left"), clickCount: max(1, min(3, optionalIntArg(request, "clickCount") ?? 1)), delivery: "pid", window: window)
		case "scroll":
			try postScrollWheel(at: point, deltaX: optionalIntArg(request, "scrollX") ?? 0, deltaY: optionalIntArg(request, "scrollY") ?? 0, pid: pid, delivery: "pid", window: window)
		case "move":
			try postMouseMove(to: point, pid: pid, delivery: "pid", window: window)
		default:
			throw BridgeFailure(message: "probeInput kind must be click, scroll or move", code: "invalid_args")
		}
		return ["posted": true, "windowFields": window != nil]
	}

	private func getMousePosition() -> [String: Any] {
		let position = NSEvent.mouseLocation
		return ["x": position.x, "y": position.y]
	}

	// MARK: - Tangu:App 侧边拼接(协议 14)
	// Forsion 的对话面板贴在某个 App 窗口旁边、像一个窗口那样一起动。跟随走 CGWindowList —— WindowServer 的
	// 实时 bounds,用户拖窗口的过程中也在变(AX 的 kAXPosition 不保证拖动中更新);一次 ~0.1ms、零 AX 往返,
	// 桌面端按 60Hz 轮询 dockProbe。反方向(拖面板带着目标走)复用 setWindowFrame。

	/// 可贴靠的窗口,前→后(z 序:最上面那个多半就是用户刚在用的)。只收普通 App(.regular)的屏上 layer-0 窗口;
	/// excludePids = 调用方自己(Forsion 的窗口不该出现在候选里)。
	private func dockCandidates(_ request: [String: Any]) -> [String: Any] {
		let excluded = Set(((request["excludePids"] as? [Any]) ?? []).compactMap { ($0 as? NSNumber)?.int32Value } + [getpid()])
		var regular: [Int32: NSRunningApplication] = [:]
		for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
			regular[app.processIdentifier] = app
		}
		let entries = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
		var windows: [[String: Any]] = []
		for entry in entries {
			guard let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
				!excluded.contains(pid), let app = regular[pid],
				((entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0) == 0,
				let windowId = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
				let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
				let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
				bounds.width >= 200, bounds.height >= 150
			else { continue }
			// kCGWindowName 要屏幕录制权限;没有就退到 AX 标题(只要辅助功能)。
			var title = (entry[kCGWindowName as String] as? String) ?? ""
			if title.isEmpty, let window = windowElement(pid: pid, windowId: windowId) {
				title = stringAttribute(window, attribute: kAXTitleAttribute as CFString) ?? ""
			}
			var item: [String: Any] = [
				"pid": Int(pid), "windowId": Int(windowId), "app": app.localizedName ?? processName(pid: pid) ?? "", "title": title,
				"x": bounds.origin.x, "y": bounds.origin.y, "w": bounds.width, "h": bounds.height,
			]
			if let bundleId = app.bundleIdentifier { item["bundleId"] = bundleId }
			windows.append(item)
			if windows.count == 24 { break }
		}
		return ["windows": windows]
	}

	/// 一个窗口此刻的位置/在不在屏上 + 前台 App 的 pid。只读 CGWindowList,不碰 AX。
	/// onScreen=false:最小化、App 被隐藏、在别的桌面(Space)。exists=false:窗口已关。
	private func dockProbe(_ request: [String: Any]) throws -> [String: Any] {
		let windowId = UInt32(try intArg(request, "windowId"))
		let frontPid = Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)
		// ⚠️别用 CGWindowListCreateDescriptionFromArray:对别的进程的窗口恒返回空数组(07-29 实测)。
		// ⚠️.optionIncludingWindow 单用只回**屏上**的窗口:最小化 / App 被隐藏 / 在别的桌面时回空(10-02 实测),
		// 拿空当「窗口关了」会把贴边面板一并关掉。回空时再到全量表里找一次(几 ms,只在窗口不在屏上时走;桌面端此时也降频)。
		let match = { (list: [[String: Any]]?) in list?.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowId }) }
		guard let entry = match(CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]])
			?? match(CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]),
			let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
			let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary)
		else {
			return ["exists": false, "frontPid": frontPid]
		}
		return [
			"exists": true,
			"onScreen": (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false,
			"x": bounds.origin.x, "y": bounds.origin.y, "w": bounds.width, "h": bounds.height,
			"frontPid": frontPid,
		]
	}

	/// 目标 App 此刻的划线文本,没有就给选中项(列表/表格里选中的行:Finder 里的文件、邮件列表里的邮件)。只读。
	/// App 失去前台后焦点元素与选区仍在,所以用户点进 Forsion 面板那一刻再读也来得及。密码框一律不读。
	private func selection(_ request: [String: Any]) throws -> [String: Any] {
		let pid = Int32(try intArg(request, "pid"))
		ensureEnhancedAccessibility(pid: pid)
		let app = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(app, 1.0)
		var result: [String: Any] = [:]
		let focusedWindow = copyAttribute(app, attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement)
		// 给了 windowId(贴边面板总会给)就只读那一扇窗:同一 App 的另一扇窗里的选区不属于这段对话。
		// 对不上(或配不出 AX 窗口)一律不读 —— 宁可漏引用,不可张冠李戴。
		if let windowId = optionalIntArg(request, "windowId").map({ UInt32($0) }) {
			guard let expected = windowElement(pid: pid, windowId: windowId), let focusedWindow, CFEqual(expected, focusedWindow) else {
				return ["otherWindow": true]
			}
		}
		if let focusedWindow {
			result["windowTitle"] = stringAttribute(focusedWindow, attribute: kAXTitleAttribute as CFString) ?? ""
		}
		guard let element = copyAttribute(app, attribute: kAXFocusedUIElementAttribute as CFString).flatMap(asAXElement) else {
			return result
		}
		let role = stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let subrole = stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? ""
		if isProtectedTextElement(element, role: role, subrole: subrole) {
			result["element"] = ["role": role, "secure": true]
			return result
		}
		result["element"] = [
			"role": role,
			"subrole": subrole,
			"title": stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? "",
			"description": stringAttribute(element, attribute: kAXDescriptionAttribute as CFString) ?? "",
			"value": String(displayValue(element, role: role, subrole: subrole).prefix(200)),
		]
		if let text = selectedText(around: element), !text.isEmpty {
			result["text"] = String(text.prefix(20_000))
			return result
		}
		let rows = axElementArrayIfPresent(element, attribute: kAXSelectedRowsAttribute as CFString)
			?? axElementArrayIfPresent(element, attribute: kAXSelectedChildrenAttribute as CFString) ?? []
		let items = rows.prefix(20).map(describeSelected).filter { !$0.isEmpty }
		if !items.isEmpty { result["items"] = Array(items) }
		return result
	}

	/// 焦点元素自己没有选区时往上找(网页里焦点常落在链接/段落上,选区挂在 AXWebArea)。
	/// 原生控件给 kAXSelectedText;WebKit/Chromium 的正文选区只认 text marker。
	private func selectedText(around start: AXUIElement) -> String? {
		var current: AXUIElement? = start
		for _ in 0..<8 {
			guard let element = current, !isProtectedTextElement(element) else { return nil }
			if let text = copyAttribute(element, attribute: kAXSelectedTextAttribute as CFString) as? String, !text.isEmpty { return text }
			if let range = copyAttribute(element, attribute: "AXSelectedTextMarkerRange" as CFString) {
				var value: AnyObject?
				if AXUIElementCopyParameterizedAttributeValue(element, "AXStringForTextMarkerRange" as CFString, range, &value) == .success,
					let text = value as? String, !text.isEmpty
				{
					return text
				}
			}
			current = copyAttribute(element, attribute: kAXParentAttribute as CFString).flatMap(asAXElement)
		}
		return nil
	}

	/// 选中行 → 一行人话:自己的标题/值/描述,没有就拼前几个子孙里的文字(表格行的文字在单元格里)。
	/// 密码框一律跳过(行本身、以及行里的每个子孙):第三方 App 可能把明文挂在 AX value 上。
	private func describeSelected(_ element: AXUIElement) -> String {
		if isProtectedTextElement(element) { return "" }
		for attribute in [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute] {
			if let text = copyAttribute(element, attribute: attribute as CFString) as? String, !text.isEmpty { return String(text.prefix(200)) }
		}
		let texts = collectDescendants(startingAt: element, maxDepth: 3).compactMap { child -> String? in
			let role = stringAttribute(child, attribute: kAXRoleAttribute as CFString) ?? ""
			guard role == "AXStaticText" || role == "AXTextField" else { return nil }
			let value = displayValue(child, role: role, subrole: stringAttribute(child, attribute: kAXSubroleAttribute as CFString) ?? "")
			return value.isEmpty ? nil : value
		}
		return String(texts.prefix(4).joined(separator: " · ").prefix(200))
	}

	private func copyAttribute(_ element: AXUIElement, attribute: CFString) -> AnyObject? {
		let scope = DSHReadScope.current
		if let scope, !scope.prepare(element) { return nil }
		defer { if scope != nil { AXUIElementSetMessagingTimeout(element, 0) } }
		var value: AnyObject?
		let status = AXUIElementCopyAttributeValue(element, attribute, &value)
		guard status == .success else { return nil }
		return value
	}

	private func boolAttribute(_ element: AXUIElement, attribute: CFString) -> Bool? {
		guard let value = copyAttribute(element, attribute: attribute) else { return nil }
		if let boolValue = value as? Bool {
			return boolValue
		}
		if let number = value as? NSNumber {
			return number.boolValue
		}
		return nil
	}

	private func stringAttribute(_ element: AXUIElement, attribute: CFString) -> String? {
		if attribute as String == kAXValueAttribute || attribute as String == kAXSelectedTextAttribute {
			guard !isProtectedTextElement(element) else { return nil }
		}
		return copyAttribute(element, attribute: attribute) as? String
	}

	// Secure fields can expose plaintext through AX value in non-native apps,
	// and serialized values flow into the model conversation. Never emit them.
	private func isSecureTextElement(role: String, subrole: String) -> Bool {
		role == "AXSecureTextField" || subrole == "AXSecureTextField"
	}

	private func isProtectedTextElement(_ element: AXUIElement, role: String? = nil, subrole: String? = nil) -> Bool {
		let role = role ?? stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
		let subrole = subrole ?? stringAttribute(element, attribute: kAXSubroleAttribute as CFString) ?? ""
		return isSecureTextElement(role: role, subrole: subrole) || boolAttribute(element, attribute: "AXProtectedContent" as CFString) == true
	}

	private func displayValue(_ element: AXUIElement, role: String, subrole: String) -> String {
		guard !isProtectedTextElement(element, role: role, subrole: subrole) else { return "" }
		return copyAttribute(element, attribute: kAXValueAttribute as CFString) as? String ?? ""
	}

	// kAXSheetsAttribute is unsupported (-25205) on recent macOS; sheets are
	// exposed only as AXSheet-role children. Merge both sources so sheet
	// discovery works across versions.
	private func sheetElements(of window: AXUIElement) -> [AXUIElement] {
		var sheets = axElementArray(window, attribute: "AXSheets" as CFString)
		for child in axElementArray(window, attribute: kAXChildrenAttribute as CFString) {
			if DSHReadScope.current?.exhausted == true { break }
			guard (stringAttribute(child, attribute: kAXRoleAttribute as CFString) ?? "") == "AXSheet" else { continue }
			if !sheets.contains(where: { CFEqual($0, child) }) { sheets.append(child) }
		}
		return sheets
	}

	private func axElementArray(_ element: AXUIElement, attribute: CFString) -> [AXUIElement] {
		guard let value = copyAttribute(element, attribute: attribute) else { return [] }
		if let array = value as? [AXUIElement] {
			return array
		}
		if let anyArray = value as? [AnyObject] {
			return anyArray.compactMap(asAXElement)
		}
		return []
	}

	private func axElementArrayIfPresent(_ element: AXUIElement, attribute: CFString) -> [AXUIElement]? {
		var value: CFTypeRef?
		let status = AXUIElementCopyAttributeValue(element, attribute, &value)
		guard status == .success, let value else { return nil }
		if let array = value as? [AXUIElement] {
			return array
		}
		if let anyArray = value as? [AnyObject] {
			return anyArray.compactMap(asAXElement)
		}
		return []
	}

	private func asAXElement(_ value: AnyObject) -> AXUIElement? {
		let cfValue = value as CFTypeRef
		guard CFGetTypeID(cfValue) == AXUIElementGetTypeID() else { return nil }
		return unsafeBitCast(cfValue, to: AXUIElement.self)
	}

	private func pointAttribute(_ element: AXUIElement, attribute: CFString) -> CGPoint? {
		guard let value = copyAttribute(element, attribute: attribute) else { return nil }
		let cfValue = value as CFTypeRef
		guard CFGetTypeID(cfValue) == AXValueGetTypeID() else { return nil }
		let axValue = unsafeBitCast(cfValue, to: AXValue.self)
		guard AXValueGetType(axValue) == .cgPoint else { return nil }
		var point = CGPoint.zero
		guard AXValueGetValue(axValue, .cgPoint, &point) else { return nil }
		return point
	}

	private func sizeAttribute(_ element: AXUIElement, attribute: CFString) -> CGSize? {
		guard let value = copyAttribute(element, attribute: attribute) else { return nil }
		let cfValue = value as CFTypeRef
		guard CFGetTypeID(cfValue) == AXValueGetTypeID() else { return nil }
		let axValue = unsafeBitCast(cfValue, to: AXValue.self)
		guard AXValueGetType(axValue) == .cgSize else { return nil }
		var size = CGSize.zero
		guard AXValueGetValue(axValue, .cgSize, &size) else { return nil }
		return size
	}

	private func frameForWindow(_ window: AXUIElement) -> CGRect {
		let origin = pointAttribute(window, attribute: kAXPositionAttribute as CFString) ?? .zero
		let size = sizeAttribute(window, attribute: kAXSizeAttribute as CFString) ?? .zero
		return CGRect(origin: origin, size: size)
	}

	private func allCGWindowEntries() -> [[String: Any]] {
		(CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
	}

	private func cgWindowOwners(entries suppliedEntries: [[String: Any]]? = nil) -> [CGWindowOwnerSummary] {
		let entries = suppliedEntries ?? allCGWindowEntries()
		var seen = Set<Int32>()
		var owners: [CGWindowOwnerSummary] = []
		for entry in entries {
			guard let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { continue }
			let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
			if layer != 0 || seen.contains(ownerPid) { continue }
			guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
				let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
				bounds.width >= 100,
				bounds.height >= 80
			else {
				continue
			}
			let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? processName(pid: ownerPid) ?? "Unknown App"
			seen.insert(ownerPid)
			owners.append(CGWindowOwnerSummary(pid: ownerPid, name: ownerName))
		}
		return owners
	}

	private func pidForWindowId(_ windowId: UInt32) -> Int32? {
		windowInfo(windowId: windowId)?.pid
	}

	private func cgWindowCandidates(pid: Int32, entries suppliedEntries: [[String: Any]]? = nil) -> [CGWindowCandidate] {
		let entries = suppliedEntries ?? allCGWindowEntries()
		var candidates: [CGWindowCandidate] = []
		for (zOrder, entry) in entries.enumerated() {
			guard let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
				ownerPid == pid
			else {
				continue
			}
			let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
			if layer != 0 { continue }

			guard let windowNumber = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value else {
				continue
			}
			guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
				let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary)
			else {
				continue
			}

			let title = (entry[kCGWindowName as String] as? String) ?? ""
			let isOnscreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
			candidates.append(
				CGWindowCandidate(
					windowId: windowNumber,
					title: title,
					bounds: bounds,
					isOnscreen: isOnscreen,
					layer: layer,
					zOrder: zOrder
				)
			)
			if candidates.count == 128 { break }
		}
		return candidates
	}

	private func cgBroadRootOwners(entries: [[String: Any]]) -> [CGWindowOwnerSummary] {
		let popupLevel = Int(CGWindowLevelForKey(.popUpMenuWindow))
		var seen = Set<Int32>()
		return entries.compactMap { entry -> CGWindowOwnerSummary? in
			let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
			guard layer == 0 || layer == popupLevel,
				let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
			else { return nil }
			if layer == popupLevel {
				guard (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true else { return nil }
			} else {
				guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
					let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
					bounds.width >= 100,
					bounds.height >= 80
				else { return nil }
			}
			guard seen.insert(pid).inserted else { return nil }
			let name = (entry[kCGWindowOwnerName as String] as? String) ?? processName(pid: pid) ?? "Unknown App"
			return CGWindowOwnerSummary(pid: pid, name: name)
		}
	}

	private func cgPopupMenuCandidates(pid: Int32?, entries: [[String: Any]]) -> [CGWindowCandidate] {
		let popupLevel = Int(CGWindowLevelForKey(.popUpMenuWindow))
		var candidates: [CGWindowCandidate] = []
		for (zOrder, entry) in entries.enumerated() {
			guard let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { continue }
			if let pid, ownerPid != pid { continue }
			let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
			if layer != popupLevel { continue }
			guard let windowNumber = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
				let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
				let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary)
			else { continue }
			let title = (entry[kCGWindowName as String] as? String) ?? ""
			let isOnscreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
			guard isOnscreen else { continue }
			candidates.append(CGWindowCandidate(windowId: windowNumber, title: title, bounds: bounds, isOnscreen: isOnscreen, layer: layer, zOrder: zOrder))
			if candidates.count == 128 { break }
		}
		return candidates
	}

	private func openMenuElements(pid: Int32, messagingTimeout: Float = 1.0) -> [AXUIElement] {
		let app = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(app, messagingTimeout)
		let descendants = collectDescendants(startingAt: app, maxDepth: 6)
		var menus = descendants.filter { (stringAttribute($0, attribute: kAXRoleAttribute as CFString) ?? "") == "AXMenu" }
		if menus.isEmpty,
			let focused = copyAttribute(app, attribute: kAXFocusedUIElementAttribute as CFString).flatMap(asAXElement)
		{
			var current: AXUIElement? = focused
			while let element = current {
				if (stringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? "") == "AXMenu" {
					menus.append(element)
					break
				}
				current = copyAttribute(element, attribute: kAXParentAttribute as CFString).flatMap(asAXElement)
			}
		}
		return menus
	}

	private func bestCandidate(for element: AXUIElement, candidates: [CGWindowCandidate]) -> CGWindowCandidate? {
		let title = stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? ""
		return bestCandidate(frame: frameForWindow(element), title: title, candidates: candidates)
	}

	private func bestCandidate(frame: CGRect, title: String, candidates: [CGWindowCandidate]) -> CGWindowCandidate? {
		return candidates.max { left, right in
			windowPairScore(frame: frame, title: title, candidate: left) < windowPairScore(frame: frame, title: title, candidate: right)
		}
	}

	private func pairingForWindow(_ window: AXUIElement, pid: Int32) -> WindowPairing {
		windowPairings(windows: [window], candidates: cgWindowCandidates(pid: pid))[ObjectIdentifier(window)] ?? WindowPairing(candidate: nil, score: -Double.greatestFiniteMagnitude, confidence: "low")
	}

	private func windowPairings(windows: [AXUIElement], candidates: [CGWindowCandidate],
		fields: [AXUIElement: DSHWindowFields] = [:]) -> [ObjectIdentifier: WindowPairing] {
		func titleFor(_ element: AXUIElement) -> String {
			if let info = fields[element] { return info.title ?? "" }
			return stringAttribute(element, attribute: kAXTitleAttribute as CFString) ?? ""
		}
		func frameFor(_ element: AXUIElement) -> CGRect { fields[element]?.frame ?? frameForWindow(element) }
		var output: [ObjectIdentifier: WindowPairing] = [:]
		var usedCandidateIds = Set<UInt32>()
		var unmatched: [AXUIElement] = []
		for window in windows {
			guard let id = exactWindowID(window) else { unmatched.append(window); continue }
			if usedCandidateIds.contains(id) { continue }
			knownAXWindows.setObject(window, forKey: NSNumber(value: id))
			// Only reuse this window's id. AX can report it before CG publishes its bounds again.
			let candidate = candidates.first { $0.windowId == id } ?? CGWindowCandidate(windowId: id,
				title: "", bounds: frameFor(window), isOnscreen: false, layer: 0, zOrder: 9999)
			output[ObjectIdentifier(window)] = WindowPairing(candidate: candidate, score: 100, confidence: "exact")
			usedCandidateIds.insert(id)
		}
		var pairs: [(window: AXUIElement, candidate: CGWindowCandidate, score: Double)] = []
		for window in unmatched {
			let title = titleFor(window)
			let frame = frameFor(window)
			for candidate in candidates {
				pairs.append((window, candidate, windowPairScore(frame: frame, title: title, candidate: candidate)))
			}
		}
		pairs.sort { $0.score > $1.score }
		var usedWindows = Set<ObjectIdentifier>()
		for pair in pairs {
			let key = ObjectIdentifier(pair.window)
			if usedWindows.contains(key) || usedCandidateIds.contains(pair.candidate.windowId) { continue }
			usedWindows.insert(key)
			usedCandidateIds.insert(pair.candidate.windowId)
			let frame = frameFor(pair.window)
			let title = titleFor(pair.window)
			output[key] = WindowPairing(candidate: pair.score >= 0 ? pair.candidate : nil, score: pair.score, confidence: pairingConfidence(frame: frame, title: title, candidate: pair.candidate, score: pair.score))
		}
		for window in windows {
			let key = ObjectIdentifier(window)
			if output[key] == nil {
				output[key] = WindowPairing(candidate: nil, score: -Double.greatestFiniteMagnitude, confidence: "low")
			}
		}
		return output
	}

	private func windowPairScore(frame: CGRect, title: String, candidate: CGWindowCandidate) -> Double {
		var score = 0.0
		let normalizedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		let candidateTitle = candidate.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		if !normalizedTitle.isEmpty && !candidateTitle.isEmpty {
			if normalizedTitle == candidateTitle {
				score += 100
			} else if normalizedTitle.contains(candidateTitle) || candidateTitle.contains(normalizedTitle) {
				score += 50
			}
		}
		if frame.width > 1 && frame.height > 1 {
			let dx = abs(candidate.bounds.origin.x - frame.origin.x)
			let dy = abs(candidate.bounds.origin.y - frame.origin.y)
			let dw = abs(candidate.bounds.size.width - frame.size.width)
			let dh = abs(candidate.bounds.size.height - frame.size.height)
			score -= Double(dx + dy + dw + dh) / 20.0
		}
		if candidate.isOnscreen { score += 10 }
		return score
	}

	private func pairingConfidence(frame: CGRect, title: String, candidate: CGWindowCandidate, score: Double) -> String {
		guard frame.width > 1 && frame.height > 1 else { return "low" }
		let normalizedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		let candidateTitle = candidate.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		let titleEqual = !normalizedTitle.isEmpty && !candidateTitle.isEmpty && normalizedTitle == candidateTitle
		let geometryExact = abs(frame.origin.x - candidate.bounds.origin.x) <= 2 && abs(frame.origin.y - candidate.bounds.origin.y) <= 2 && abs(frame.width - candidate.bounds.width) <= 2 && abs(frame.height - candidate.bounds.height) <= 2
		if titleEqual && geometryExact { return "exact" }
		if score >= 50 { return "high" }
		return "low"
	}

	private func displayScaleFactor(for frame: CGRect) -> Double {
		var displayCount: UInt32 = 0
		guard CGGetOnlineDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
			return Double(NSScreen.main?.backingScaleFactor ?? 1.0)
		}

		var displays = Array(repeating: CGDirectDisplayID(), count: Int(displayCount))
		guard CGGetOnlineDisplayList(displayCount, &displays, &displayCount) == .success else {
			return Double(NSScreen.main?.backingScaleFactor ?? 1.0)
		}

		var chosenDisplay: CGDirectDisplayID?
		var chosenArea: CGFloat = -1
		for display in displays {
			let bounds = CGDisplayBounds(display)
			let overlap = bounds.intersection(frame)
			let area = overlap.isNull ? 0 : overlap.width * overlap.height
			if area > chosenArea {
				chosenArea = area
				chosenDisplay = display
			}
		}

		guard let display = chosenDisplay, let mode = CGDisplayCopyDisplayMode(display) else {
			return Double(NSScreen.main?.backingScaleFactor ?? 1.0)
		}

		let width = Double(mode.width)
		guard width > 0 else { return 1.0 }
		let scale = Double(mode.pixelWidth) / width
		return scale > 0 ? scale : 1.0
	}

	/// Takes one picture of a window from a list of all windows. The target's frame and the windows drawn over it come from that list.
	@available(macOS 14.0, *)
	private func screenshot(windowId: UInt32, from shareable: SCShareableContent) async throws -> CapturedWindowImage {
		guard let window = shareable.windows.first(where: { $0.windowID == windowId }) else {
			throw BridgeFailure(message: "Window \(windowId) is not available for capture", code: "window_not_found")
		}
		let config = SCStreamConfiguration()
		// Avoid ScreenCaptureKit's default 1920x1080 canvas for window captures.
		let scale = displayScaleFactor(for: window.frame)
		config.width = max(1, Int((window.frame.width * scale).rounded()))
		config.height = max(1, Int((window.frame.height * scale).rounded()))
		config.showsCursor = false
		// 同一个 App 叠在上面的窗口(搜索下拉、浮层)一起画进来:按屏幕截、只留这几扇、裁成目标窗口那块,
		// 图的大小和坐标与单窗口截图完全一样。窗口跨屏时没法这么裁,照旧只截它自己(overlays 为空)。
		let candidate = { (w: SCWindow) in
			OverlayCandidate(id: w.windowID, pid: w.owningApplication?.processID ?? -1, layer: w.windowLayer, frame: w.frame, onScreen: w.isOnScreen)
		}
		let overlayIds = overlayWindowIds(target: candidate(window), candidates: shareable.windows.map(candidate))
		let overlays = shareable.windows.filter { overlayIds.contains($0.windowID) }
		var drawn: [OverlayCandidate] = []
		let filter: SCContentFilter
		if !overlays.isEmpty, let display = shareable.displays.first(where: { $0.frame.contains(window.frame) }) {
			filter = SCContentFilter(display: display, including: [window] + overlays)
			config.sourceRect = window.frame.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
			config.ignoreShadowsDisplay = true
			// 按屏幕截时系统缺省会把这几扇的子窗口也画进来(单窗口截图不会):只画挑出来的这几扇,OCR 分流才对得上
			if #available(macOS 14.2, *) { config.includeChildWindows = false }
			drawn = overlays.map(candidate)
		} else {
			filter = SCContentFilter(desktopIndependentWindow: window)
			config.ignoreShadowsSingleWindow = true
		}

		let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
		return CapturedWindowImage(image: image, windowId: windowId, frame: window.frame, overlays: drawn, ownerPID: window.owningApplication?.processID)
	}

	// Single-window observation uses DSH. Existing multi-window composition keeps a popup and
	// the eventual recipient in the same coordinate space. No identity error retries another window.
	private func observationCapture(windowId: UInt32, expectedPid: Int?, client: Int32?, dsh: Bool) throws -> CapturedWindowImage {
		guard dsh else { return try captureWindow(windowId: windowId) }
		let windows = windowSnapshot().rows.map {
			OverlayCandidate(id: $0.id, pid: $0.pid, layer: $0.layer, frame: $0.frame, onScreen: $0.onScreen)
		}
		guard let target = windows.first(where: { $0.id == windowId }), expectedPid.map({ $0 == Int(target.pid) }) != false else {
			throw BridgeFailure(message: "The observed window changed owner", code: "root_not_found")
		}
		do {
			if !overlayWindowIds(target: target, candidates: windows).isEmpty {
				try NativePlatform.requireUnlocked(NativePlatform.sessionLocked())
				try NativePlatform.requireScreenRecording()
				let owner = try NativePlatform.identity(target.pid)
				let composed = try captureWindow(windowId: windowId)
				try NativePlatform.verify(owner)
				try NativePlatform.requireUnlocked(NativePlatform.sessionLocked())
				try NativePlatform.requireScreenRecording()
				guard let current = windowInfo(windowId: windowId), current.pid == target.pid, current.bounds == target.frame,
					composed.ownerPID == target.pid, composed.frame == target.frame else {
					throw BridgeFailure(message: "The window moved during capture", code: "stale_look")
				}
				return composed
			}
			let image = try DSHCapture.shared.capture(windowId: windowId, pid: target.pid, frame: target.frame, connected: { self.clientConnected(client) })
			return CapturedWindowImage(image: image, windowId: windowId, frame: target.frame, ownerPID: target.pid)
		} catch let failure as NativeFailure {
			throw BridgeFailure(message: failure.message, code: failure.code.lowercased())
		}
	}

	private func captureWindow(windowId: UInt32) throws -> CapturedWindowImage {
		if #available(macOS 14.0, *) {
			let semaphore = DispatchSemaphore(value: 0)
			let captured = Box<CapturedWindowImage?>(nil)
			let capturedError = Box<Error?>(nil)
			let listing = Box<Double?>(nil)
			let snapshot = windowSnapshot()
			let owner = snapshot.rows.first { $0.id == windowId }?.pid
			defer { if let milliseconds = listing.value { WindowListingMeter.add(count: 1, milliseconds: milliseconds) } }

			let task = Task {
				defer { semaphore.signal() }
				do {
					if Task.isCancelled { return }
					if let owner, let stored = shareableCatalog.reusable(pid: owner, current: snapshot) {
						do {
							captured.value = try await screenshot(windowId: windowId, from: stored)
							return
						} catch {
							// The stored list no longer yields a picture. List the windows again before reporting a failure.
							shareableCatalog.discard()
							if Task.isCancelled { return }
						}
					}
					let started = Date()
					let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
					listing.value = Date().timeIntervalSince(started) * 1_000
					shareableCatalog.store(shareable, snapshot: snapshot, listedAt: started)
					captured.value = try await screenshot(windowId: windowId, from: shareable)
				} catch {
					capturedError.value = error
				}
			}

			if semaphore.wait(timeout: .now() + .seconds(8)) == .timedOut {
				task.cancel()
				if let payload = try cgWindowScreenshotFallback(windowId: windowId) {
					return payload
				}
				throw BridgeFailure(message: "Capture timed out while capturing window \(windowId)", code: "capture_timeout")
			}

			if let error = capturedError.value {
				if let payload = try cgWindowScreenshotFallback(windowId: windowId) {
					return payload
				}
				if let failure = error as? BridgeFailure {
					throw failure
				}
				throw BridgeFailure(message: "Capture failed: \(error.localizedDescription)", code: "capture_failed")
			}

			guard let result = captured.value else {
				if let payload = try cgWindowScreenshotFallback(windowId: windowId) {
					return payload
				}
				throw BridgeFailure(message: "Capture failed", code: "capture_failed")
			}

			return result
		}
		if let payload = try cgWindowScreenshotFallback(windowId: windowId) {
			return payload
		}
		throw BridgeFailure(message: "Capture failed", code: "capture_failed")
	}

	private func jpegData(image: CGImage, quality: Double) -> Data? {
		let data = NSMutableData()
		guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { return nil }
		CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
		guard CGImageDestinationFinalize(destination) else { return nil }
		return data as Data
	}

	private func scaledImage(_ image: CGImage, maxDimension: Int?) throws -> CGImage {
		guard let maxDimension, max(image.width, image.height) > maxDimension else { return image }
		let scale = Double(maxDimension) / Double(max(image.width, image.height))
		let width = max(1, Int(Double(image.width) * scale))
		let height = max(1, Int(Double(image.height) * scale))
		// A decoded image can have an alpha layout that a bitmap context cannot draw into.
		// Use a writable RGB format and never silently return coordinates on an oversized image.
		let space = image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpaceCreateDeviceRGB()
		let failure = BridgeFailure(message: "Failed to scale the window image", code: "encoding_failed")
		guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
			bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw failure }
		context.interpolationQuality = .medium
		context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
		guard let output = context.makeImage() else { throw failure }
		return output
	}

	private func cgWindowScreenshotFallback(windowId: UInt32) throws -> CapturedWindowImage? {
		if let payload = try systemScreenshotWindow(windowId: windowId) {
			return payload
		}
		return nil
	}

	private func systemScreenshotWindow(windowId: UInt32) throws -> CapturedWindowImage? {
		let tempUrl = FileManager.default.temporaryDirectory.appendingPathComponent("pi-cu-\(UUID().uuidString).png")
		defer { try? FileManager.default.removeItem(at: tempUrl) }
		// Owner-only perms in case TMPDIR ever resolves to a shared directory.
		FileManager.default.createFile(atPath: tempUrl.path, contents: nil, attributes: [.posixPermissions: 0o600])

		let process = Process()
		process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
		process.arguments = ["-x", "-l", String(windowId), tempUrl.path]
		try process.run()
		let deadline = Date().addingTimeInterval(5)
		while process.isRunning && Date() < deadline {
			Thread.sleep(forTimeInterval: 0.05)
		}
		if process.isRunning {
			process.terminate()
			Thread.sleep(forTimeInterval: 0.1)
			if process.isRunning { process.interrupt() }
			return nil
		}
		guard process.terminationStatus == 0 else { return nil }
		guard let data = try? Data(contentsOf: tempUrl), !data.isEmpty else { return nil }
		guard let imageRep = NSBitmapImageRep(data: data), let cgImage = imageRep.cgImage else { return nil }
		return CapturedWindowImage(image: cgImage, windowId: windowId, frame: currentWindowBounds(windowId: windowId) ?? CGRect(x: 0, y: 0, width: cgImage.width, height: cgImage.height))
	}

	private func currentWindowBounds(windowId: UInt32) -> CGRect? {
		// Both sources use global points with a top-left origin. ScreenCaptureKit lists every window to answer, so it goes second.
		if let bounds = windowInfo(windowId: windowId)?.bounds { return bounds }
		if #available(macOS 14.0, *) { return currentWindowBoundsViaScreenCaptureKit(windowId: windowId) }
		return nil
	}

	/// pid 投递的指针事件交给哪扇窗口:点上最上面那扇「目标自己,或叠在它上面、截图里也画进去的同进程窗口」
	/// (微信的搜索下拉是单独一扇窗口,点下拉里的行要交给它)。目标不在屏幕上就不带窗口号(= 原来的样子,事件被丢)。
	/// 屏幕上的窗口,最前在先;全透明的不算(点不中它)
	/// 每块屏的整块和 visibleFrame,换成全局点、左上角原点(和 CGWindowList 的窗口位置一样)
	private func displayAreas() -> [DisplayArea] {
		let top = NSScreen.screens.first?.frame.maxY ?? 0
		let flip = { (r: CGRect) in CGRect(x: r.minX, y: top - r.maxY, width: r.width, height: r.height) }
		return NSScreen.screens.map { DisplayArea(frame: flip($0.frame), visible: flip($0.visibleFrame)) }
	}

	/// 锁屏时最前面的只能是 loginwindow:物理点击、按键一个都到不了 App(按键会打进锁屏的密码框),pid 投递的照样能到。
	/// 10-17 凌晨那几轮 live 就是锁着屏跑的(launchservicesd:fPermittedFrontApps 只有 loginwindow)。
	private func screenLocked() -> Bool {
		(CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true
	}

	/// While the screen is locked, macOS reports no focused window or control for any app. Looking again cannot help.
	private func requireReadableFocus() throws {
		if screenLocked() {
			throw BridgeFailure(message: "The screen is locked, so this window cannot receive keyboard input. Stop and ask the user to unlock the Mac.", code: "screen_locked")
		}
	}

	private func requireUnlockedScreen() throws {
		if screenLocked() {
			throw BridgeFailure(message: "The screen is locked, so no click or key can reach the app; nothing was sent. Ask the user to unlock the Mac.", code: "screen_locked")
		}
	}

	private func onScreenWindows() -> [OverlayCandidate] {
		let entries = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
		return entries.compactMap { entry -> OverlayCandidate? in
			guard let id = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
				let owner = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
				let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
				let frame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
				((entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0
			else { return nil }
			return OverlayCandidate(id: id, pid: owner, layer: (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0, frame: frame, onScreen: true)
		}
	}

	private func pointerWindow(target windowId: UInt32, pid: Int32, at point: CGPoint) -> PidWindow? {
		guard Self.setWindowLocation != nil else { return nil }
		let candidates = onScreenWindows()
		guard let target = candidates.first(where: { $0.id == windowId && $0.pid == pid }) else {
			guard let owned = windowInfo(windowId: windowId), owned.pid == pid else { return nil }
			return PidWindow(id: windowId, origin: owned.bounds.origin)
		}
		let id = pointerWindowId(target: target, candidates: candidates, at: point)
		return candidates.first { $0.id == id }.map { PidWindow(id: id, origin: $0.frame.origin) }
	}

	/// 投完 1s 内每 120ms 看一次:App 的窗口表变了(点开的是弹出层 / 新窗口)= Int.max;截不到图或一张截了 1s 以上 = -1;
	/// 点下去的地方本来就在动 = -2(看不出来);否则是安静格子里变了的像素数,一过阈值就返回。
	private func pixelsChangedAfterInput(windowId: UInt32, pid: Int32, before: PixelsBefore) -> Int {
		let deadline = Date().addingTimeInterval(1.0)
		var changed = 0
		repeat {
			usleep(120_000)
			if appWindowIds(pid: pid) != before.windows { return Int.max }
			let shot = Date()
			guard let after = try? captureWindow(windowId: windowId).image, Date().timeIntervalSince(shot) < 1.0 else { return -1 }
			changed = changedPixels(before.image, after, quiet: before.quiet, focus: before.focus)
			if changed > Self.pixelChangeThreshold || changed == -2 { return changed }
		} while Date() < deadline
		return changed
	}

	private func appWindowIds(pid: Int32) -> Set<UInt32> {
		let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
		return Set(windows.compactMap { entry -> UInt32? in
			guard (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid else { return nil }
			return (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value
		})
	}

	private func windowInfo(windowId: UInt32) -> (pid: Int32, bounds: CGRect)? {
		func matchingEntry(_ entries: [[String: Any]]?) -> [String: Any]? {
			entries?.first {
				($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowId
			}
		}

		let requestedIds = [NSNumber(value: windowId)] as CFArray
		let targetedEntries = CGWindowListCreateDescriptionFromArray(requestedIds) as? [[String: Any]]
		let entry = matchingEntry(targetedEntries) ?? matchingEntry(
			CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]
		)
		guard let entry,
			let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
			let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
			let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary)
		else {
			return nil
		}
		return (pid, bounds)
	}

	@available(macOS 14.0, *)
	private func currentWindowBoundsViaScreenCaptureKit(windowId: UInt32) -> CGRect? {
		let semaphore = DispatchSemaphore(value: 0)
		let output = Box<CGRect?>(nil)

		let task = Task {
			defer { semaphore.signal() }
			do {
				if Task.isCancelled {
					return
				}
				let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
				if let window = shareable.windows.first(where: { $0.windowID == windowId }) {
					output.value = window.frame
				}
			} catch {
				output.value = nil
			}
		}

		if semaphore.wait(timeout: .now() + .seconds(2)) == .timedOut {
			task.cancel()
			return nil
		}
		return output.value
	}

	private func eventDelivery(_ request: [String: Any]) -> String {
		optionalStringArg(request, "delivery") == "pid" ? "pid" : "hid"
	}

	// AX can return cannotComplete after the receiver has already acted. Only
	// unsupported actions may fall back to coordinates, never ambiguous failures.
	static func pressAccepted(_ status: AXError) throws -> Bool {
		switch status {
		case .success: return true
		case .actionUnsupported: return false
		case .invalidUIElement:
			throw BridgeFailure(message: "The control disappeared. Observe the window again before acting.", code: "stale_control")
		default:
			throw BridgeFailure(message: "The application did not acknowledge the press. Check the recipient or original window. Do not repeat the action.", code: "press_delivery_uncertain")
		}
	}

	private func requireSamePicture(_ record: LookRecord, client: Int32?) throws {
		if matchesPicture(record, client: client, requireOrigin: true) { return }
		throw BridgeFailure(message: "No input sent for this step. The window changed while the user was using this Mac. Observe it again, then continue.", code: "user_active", inputDispatch: "none")
	}

	private func userActiveBeforeInput() -> BridgeFailure {
		BridgeFailure(message: "No input sent for this step. The user is using this Mac. Observe the window again after the user stops, then continue.", code: "user_active", inputDispatch: "none")
	}

	/// `beforeInput` marks checks that run before the step's first click, key, or scroll.
	private func requireInputGap(_ delivery: String, beforeKey: Bool = false, beforeInput: Bool = false) throws {
		guard ForegroundInputGap.available(delivery: delivery) else {
			if beforeKey {
				throw BridgeFailure(message: "No key sent. User activity paused foreground input. Observe again after the user stops.", code: "user_active_before_key")
			}
			if beforeInput {
				throw userActiveBeforeInput()
			}
			throw BridgeFailure(message: "Foreground input paused for user activity. Earlier steps may have taken effect. Observe the target before continuing. Do not repeat a submission.", code: "user_active")
		}
	}

	/// `window`:只对 pid 投递的鼠标 / 滚轮事件有意义。没带窗口号的鼠标事件投给进程,App 的事件队列里收得到,
	/// 但 NSEvent.window 是 nil,AppKit 直接丢掉 —— 上游记的「postToPid 对非 key 窗口会被丢掉」其实连 key 窗口也丢
	/// (macOS 27 实测,scripts/pid-window.probe.mjs)。AppKit 认的是事件记录里的窗口号(字段 51,NSEvent 带窗口号
	/// 造事件时写的就是它;公开的 91 / 92 填了不认)和另一份窗口内坐标(windowLocation,左上角原点),
	/// 后者只能用未公开的 CGEventSetWindowLocation 写。⚠️顺序:改 location 会把 windowLocation 作废成 (-1,-1)。
	private func postEvent(_ event: CGEvent, pid: Int32, delivery: String = "hid", window: PidWindow? = nil) {
		// Pointer actions have no modifier argument. CGEvent(source: nil) otherwise copies the user's live
		// modifiers, turning a plain click into e.g. Command-click even when sent to a background window.
		if event.type != .keyDown && event.type != .keyUp && event.type != .flagsChanged { event.flags = [] }
		if delivery == "pid" {
			if let window, let setWindowLocation = Self.setWindowLocation {
				setWindowLocation(event, CGPoint(x: event.location.x - window.origin.x, y: event.location.y - window.origin.y))
				event.setIntegerValueField(Self.windowNumberField, value: Int64(window.id))
			}
			event.postToPid(pid)
			return
		}
		ForegroundActivity.shared.physicalInput()
		// Focus was checked by the caller. Never reactivate between a down and its paired up.
		OwnInputLedger.shared.willPost(event.type)
		event.post(tap: .cghidEventTap)
	}

	private func postMouseMove(to point: CGPoint, pid: Int32, delivery: String = "hid", window: PidWindow? = nil) throws {
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		guard let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) else {
			throw BridgeFailure(message: "Failed to create mouse move event", code: "input_failed")
		}
		try requireInputGap(delivery, beforeInput: true)
		postEvent(move, pid: pid, delivery: delivery, window: window)
	}

	private func mouseButton(_ name: String) -> CGMouseButton {
		switch name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
		case "right":
			return .right
		case "middle", "center":
			return .center
		default:
			return .left
		}
	}

	private func mouseDownType(for button: CGMouseButton) -> CGEventType {
		switch button {
		case .right:
			return .rightMouseDown
		case .center:
			return .otherMouseDown
		default:
			return .leftMouseDown
		}
	}

	private func mouseUpType(for button: CGMouseButton) -> CGEventType {
		switch button {
		case .right:
			return .rightMouseUp
		case .center:
			return .otherMouseUp
		default:
			return .leftMouseUp
		}
	}

	private func mouseDraggedType(for button: CGMouseButton) -> CGEventType {
		switch button {
		case .right:
			return .rightMouseDragged
		case .center:
			return .otherMouseDragged
		default:
			return .leftMouseDragged
		}
	}

	private func postMouseClick(at point: CGPoint, pid: Int32, button: CGMouseButton = .left, clickCount: Int = 1, delivery: String = "hid", window: PidWindow? = nil, moveBeforeDown: Bool = true, beforeDown: ((Int) throws -> Void)? = nil) throws {
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		// Tangu:HID 点击会把**用户的实物指针**挪到目标处并留在那里 —— 前台被抢已经够烦,
		// 鼠标还被丢在别处就更糟。点完把指针还回原位。
		// 后台(pid)路径不需要:那条本来就不动系统指针(只画 AgentCursor 虚拟光标)。
		// 守卫:只有指针仍停在我们投递的位置(= 这期间用户没自己动鼠标)才还原,绝不跟用户抢。
		let savedCursor: CGPoint? = delivery == "hid" ? CGEvent(source: nil)?.location : nil
		defer {
			// defer 里不能 return,只能靠嵌套 if
			if let savedCursor, let now = CGEvent(source: nil)?.location,
				abs(now.x - point.x) < 2, abs(now.y - point.y) < 2 {
				CGWarpMouseCursorPosition(savedCursor)
				// warp 之后必须重新关联,否则系统会短暂忽略真实鼠标移动(指针像卡住)。
				CGAssociateMouseAndMouseCursorPosition(1)
			}
		}
		if moveBeforeDown {
			try beforeDown?(0)
			try postMouseMove(to: point, pid: pid, delivery: delivery, window: window)
		}
		for index in 1...max(1, clickCount) {
			guard let down = CGEvent(mouseEventSource: nil, mouseType: mouseDownType(for: button), mouseCursorPosition: point, mouseButton: button),
				let up = CGEvent(mouseEventSource: nil, mouseType: mouseUpType(for: button), mouseCursorPosition: point, mouseButton: button)
			else {
				throw BridgeFailure(message: "Failed to create mouse click event", code: "input_failed")
			}
			down.setIntegerValueField(.mouseEventClickState, value: Int64(index))
			up.setIntegerValueField(.mouseEventClickState, value: Int64(index))
			try beforeDown?(index - 1)
			try requireInputGap(delivery, beforeInput: index == 1)
			postEvent(down, pid: pid, delivery: delivery, window: window)
			usleep(moveBeforeDown ? 12_000 : 30_000)
			postEvent(up, pid: pid, delivery: delivery, window: window)
			if index < clickCount {
				usleep(70_000)
			}
		}
	}

	private func postMouseDrag(points: [CGPoint], pid: Int32, delivery: String, window: PidWindow?, inputWindowId: UInt32) throws {
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		guard points.count >= 2, let first = points.first else {
			throw BridgeFailure(message: "Drag requires at least two points", code: "invalid_args")
		}
		guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: first, mouseButton: .left),
			let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: first, mouseButton: .left) else {
			throw BridgeFailure(message: "Failed to create drag button events", code: "input_failed")
		}
		func checkDrag() throws {
			guard delivery == "hid" else { return }
			try verifyKeyboardWindow(pid: pid, windowId: inputWindowId)
			try requireInputGap(delivery)
			guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
				throw BridgeFailure(message: "The target lost focus. Drag stopped. Observe the current state before continuing.", code: "user_active")
			}
		}
		try checkDrag()
		try postMouseMove(to: first, pid: pid, delivery: delivery, window: window)
		try DragSequence.run(points: points, check: checkDrag, down: {
			postEvent(down, pid: pid, delivery: delivery, window: window)
			usleep(12_000)
		}, move: { point in
			guard let drag = CGEvent(mouseEventSource: nil, mouseType: mouseDraggedType(for: .left), mouseCursorPosition: point, mouseButton: .left) else {
				throw BridgeFailure(message: "Failed to create mouse drag event", code: "input_failed")
			}
			postEvent(drag, pid: pid, delivery: delivery, window: window)
			usleep(8_000)
		}, release: { last, completed in
			// During takeover, release where the pointer is now without pulling it back.
			up.location = !completed && delivery == "hid" ? (CGEvent(source: nil)?.location ?? last) : last
			postEvent(up, pid: pid, delivery: delivery, window: window)
		})
	}

	private func postScrollWheel(at point: CGPoint, deltaX: Int, deltaY: Int, pid: Int32, delivery: String = "hid", window: PidWindow? = nil) throws {
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		try postMouseMove(to: point, pid: pid, delivery: delivery, window: window)
		guard let event = CGEvent(
			scrollWheelEvent2Source: nil,
			units: .pixel,
			wheelCount: 2,
			wheel1: Int32(-deltaY),
			wheel2: Int32(deltaX),
			wheel3: 0
		) else {
			throw BridgeFailure(message: "Failed to create scroll event", code: "input_failed")
		}
		event.location = point
		try requireInputGap(delivery, beforeInput: true)
		postEvent(event, pid: pid, delivery: delivery, window: window)
	}

	private func modifierFlag(_ key: String) -> CGEventFlags? {
		switch key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
		case "cmd", "command", "meta":
			return .maskCommand
		case "ctrl", "control":
			return .maskControl
		case "shift":
			return .maskShift
		case "option", "alt":
			return .maskAlternate
		default:
			return nil
		}
	}

	private func keyCode(_ key: String) -> CGKeyCode? {
		let normalized = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		let table: [String: CGKeyCode] = [
			"a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
			"q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
			"6": 22, "5": 23, "=": 24, "+": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
			"]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36,
			"l": 37, "j": 38, "'": 39, "\"": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
			"n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, " ": 49, "`": 50, "~": 50,
			"backspace": 51, "delete": 51, "del": 51, "esc": 53, "escape": 53,
			"f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
			"f9": 101, "f10": 109, "f11": 103, "f12": 111,
			"home": 115, "pageup": 116, "page_up": 116, "page down": 121, "pagedown": 121, "page_down": 121,
			"forwarddelete": 117, "forward_delete": 117, "end": 119,
			"left": 123, "arrowleft": 123, "arrow_left": 123,
			"right": 124, "arrowright": 124, "arrow_right": 124,
			"down": 125, "arrowdown": 125, "arrow_down": 125,
			"up": 126, "arrowup": 126, "arrow_up": 126,
		]
		return table[normalized]
	}

	private func keyChord(_ keys: [String]) -> (flags: CGEventFlags, key: String)? {
		guard keys.count >= 2 else { return nil }
		var flags = CGEventFlags()
		for key in keys.dropLast() {
			guard let flag = modifierFlag(key) else {
				return nil
			}
			flags.insert(flag)
		}
		return (flags, keys.last ?? "")
	}

	/// 物理按键只会落到最前面的 App。目标不在最前就不发:helper 自己是后台 App,系统(协作式激活)常拒绝它去激活别的 App,
	/// 拒了还照发,字就打进了用户正在用的那个 App(10-17 live 实际发生过)。鼠标那边有 preflight 查遮挡,键盘这边就靠这一道。
	private func requireFrontmostForKeys(pid: Int32) throws {
		try requireUnlockedScreen()
		let deadline = Date().addingTimeInterval(0.5)
		while NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
			guard Date() < deadline else {
				throw BridgeFailure(message: "The target app is not frontmost and macOS did not let it come forward, so the keys were NOT sent (they would have gone to another app). Click a visible point of the target window in the same act_ui call before typing.", code: "foreground_unavailable")
			}
			usleep(30_000)
		}
	}

	// Only the browser's own toolbar can authorize an address submission. Web content may expose an identically named field.
	private func chromeAddressField(pid: Int32, windowId: UInt32) -> (field: AXUIElement, window: AXUIElement)? {
		guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
		let app = AXUIElementCreateApplication(pid)
		guard let window = copyAttribute(app, attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement),
			exactWindowID(window) == windowId,
			let field = copyAttribute(app, attribute: kAXFocusedUIElementAttribute as CFString).flatMap(asAXElement),
			stringAttribute(field, attribute: kAXRoleAttribute as CFString) == "AXTextField",
			!hasAncestorRole(field, role: "AXWebArea"), hasAncestorRole(field, role: "AXToolbar"),
			isElement(field, descendantOf: window) else { return nil }
		return (field, window)
	}

	private func addressURL(_ text: String?) -> URL? {
		guard let text, !text.isEmpty, !text.contains(where: { $0.isWhitespace }),
			var url = URLComponents(string: text), let scheme = url.scheme?.lowercased(),
			["http", "https"].contains(scheme), let host = url.host, !host.isEmpty else { return nil }
		url.scheme = scheme
		url.host = host.lowercased()
		if url.percentEncodedPath.isEmpty { url.percentEncodedPath = "/" }
		return url.url
	}

	private func documentAddress(_ window: AXUIElement) -> String? {
		let value = copyAttribute(window, attribute: kAXDocumentAttribute as CFString)
		return (value as? URL)?.absoluteString ?? value as? String
	}

	// Chrome's native tab strip has selected AXTabButtons. Do not search inside page content.
	private func selectedChromeTab(_ window: AXUIElement) -> AXUIElement? {
		var stack = [window]
		var visited = 0
		while let node = stack.popLast(), visited < 200 {
			visited += 1
			let role = stringAttribute(node, attribute: kAXRoleAttribute as CFString)
			if role == "AXRadioButton", stringAttribute(node, attribute: kAXSubroleAttribute as CFString) == "AXTabButton",
				boolAttribute(node, attribute: kAXSelectedAttribute as CFString) == true { return node }
			if ["AXWindow", "AXGroup", "AXTabGroup", "AXScrollArea", "AXSplitGroup"].contains(role ?? "") {
				stack.append(contentsOf: (copyAttribute(node, attribute: kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []).reversed())
			}
		}
		return nil
	}

	private func sameChromeTab(_ tab: AXUIElement?, window: AXUIElement) -> Bool {
		guard let tab, let current = selectedChromeTab(window) else { return false }
		return sameElement(current, tab)
	}

	private func tabChanged() -> BridgeFailure {
		BridgeFailure(message: "The original Chrome tab could not be verified. Stop this navigation and inspect the current tab.", code: "computer_use_recovery_exhausted")
	}

	private func addressDigest(_ value: String) -> Data {
		Data(HMAC<SHA256>.authenticationCode(for: Data(value.utf8), using: addressKey))
	}

	private func exactChromeWindow(_ scope: AddressScope) -> AXUIElement? {
		guard NSWorkspace.shared.frontmostApplication?.processIdentifier == scope.pid,
			let window = copyAttribute(AXUIElementCreateApplication(scope.pid), attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement),
			exactWindowID(window) == scope.window else { return nil }
		return window
	}

	// Chrome's WebUI suggestion list is a separate, same-layer native window. Verify the hit, the exact URL
	// and the browser-owned WebUI before sending anything. A hit on the underlying page cannot pass.
	private func chromeURLSuggestion(_ scope: AddressScope, field: AXUIElement, text: String) -> (window: PidWindow, point: CGPoint)? {
		guard let rect = frameForElement(field), let expected = addressURL(text), Self.setWindowLocation != nil else { return nil }
		let point = CGPoint(x: rect.midX, y: rect.maxY + 18)
		var hit: AXUIElement?
		guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(scope.pid), Float(point.x), Float(point.y), &hit) == .success else { return nil }
		var node = hit, matched = false, popup = false
		for _ in 0..<20 {
			guard let current = node else { break }
			let role = stringAttribute(current, attribute: kAXRoleAttribute as CFString)
			if role == "AXStaticText", let label = stringAttribute(current, attribute: kAXValueAttribute as CFString) {
				// Chromium appends an accessibility position to the URL. Never accept a prefix of a different URL.
				let labelURL = label.range(of: #"(?:,\s+|，|、)(?=[^,，、]*\p{Nd}[^,，、]*$)"#, options: .regularExpression)
					.map { String(label[..<$0.lowerBound]) } ?? label
				matched = addressURL(labelURL) == expected
			}
			if role == "AXWebArea" {
				let value = copyAttribute(current, attribute: kAXURLAttribute as CFString)
				let url = (value as? URL) ?? (value as? String).flatMap(URL.init(string:))
				popup = url?.scheme == "chrome" && url?.host == "omnibox-popup.top-chrome"
				if !popup { return nil }
			}
			if role == "AXWindow" {
				guard matched, popup, let id = exactWindowID(current), id != scope.window,
					let info = windowInfo(windowId: id), info.pid == scope.pid, info.bounds.contains(point) else { return nil }
				guard let top = onScreenWindows().first(where: { $0.pid == scope.pid && $0.frame.contains(point) }), top.id == id else { return nil }
				return (PidWindow(id: id, origin: info.bounds.origin), point)
			}
			node = parentElement(current)
		}
		return nil
	}

	private func addressReceipt(_ outcome: String, _ verification: String, _ delivery: String) -> [String: Any] {
		["outcome": outcome, "performed": ["delivery": delivery, "verification": verification]]
	}

	private func addressExhausted() -> BridgeFailure {
		BridgeFailure(message: "The same Chrome destination still has no verified navigation. Stop this route and report the blocked step.", code: "computer_use_recovery_exhausted")
	}

	private func currentAddressAttempt(_ scope: AddressScope) -> AddressAttempt? {
		addresses = addresses.filter { Date().timeIntervalSince($0.value.updated) < 300 }
		if addresses[scope] == nil, addresses.count >= 128, let oldest = addresses.min(by: { $0.value.updated < $1.value.updated })?.key {
			addresses.removeValue(forKey: oldest)
		}
		return addresses[scope]
	}

	private func typeChromeAddress(_ text: String, scope: AddressScope, client: Int32?) throws -> [String: Any]? {
		let previous = currentAddressAttempt(scope)
		guard let expected = addressURL(text), let last = text.last else {
			if var goal = previous {
				goal.typedURL = false
				addresses[scope] = goal
			}
			return nil
		}
		guard let bar = chromeAddressField(pid: scope.pid, windowId: scope.window), let source = documentAddress(bar.window) else {
			if previous?.editing == true {
				throw BridgeFailure(message: "No URL sent. The original Chrome address field lost focus. Inspect the window.", code: "address_focus_changed")
			}
			return nil
		}
		// A screenshot click can select the address field without a preceding Cmd+L. Bind that route as well.
		guard let tab = selectedChromeTab(bar.window) else { throw tabChanged() }
		var goal = previous ?? AddressAttempt(tab: tab, editing: true)
		if let original = goal.tab, !sameElement(original, tab) { throw tabChanged() }
		let destination = addressDigest(expected.absoluteString)
		let sourceDigest = addressDigest(source)
		if goal.expected != destination || goal.source != sourceDigest {
			goal = AddressAttempt(tab: goal.tab, source: sourceDigest, expected: destination, editing: true)
		}
		guard goal.submissions == 0 else { throw addressExhausted() }
		goal.typedURL = true
		addresses[scope] = goal
		let before = stringAttribute(bar.field, attribute: kAXValueAttribute as CFString)
		guard clientConnected(client) else { throw BridgeFailure(message: "Input cancelled.", code: "cancelled") }
		if before != text {
			guard goal.writes < 2 else { throw addressExhausted() }
			guard let before, stringAttribute(bar.field, attribute: kAXSelectedTextAttribute as CFString) == before else {
				return addressReceipt("unknown", "address_mismatch", "none")
			}
			goal.writes += 1
			goal.updated = Date()
			addresses[scope] = goal
			// AX insertion alone changes the displayed value but leaves Chromium's suggestion model on the old page.
			// Replacing the selection with the prefix and typing the final character produces a normal Chrome edit.
			let prefix = String(text.dropLast())
			guard AXUIElementSetAttributeValue(bar.field, kAXSelectedTextAttribute as CFString, prefix as CFString) == .success,
				clientConnected(client), let current = chromeAddressField(pid: scope.pid, windowId: scope.window),
				sameElement(current.field, bar.field), sameChromeTab(goal.tab, window: current.window),
				stringAttribute(current.field, attribute: kAXValueAttribute as CFString) == prefix else {
				return addressReceipt("unknown", "address_mismatch", "ax")
			}
			try postUnicodeText(String(last), pid: scope.pid, delivery: "pid")
		}
		let until = Date().addingTimeInterval(0.45)
		repeat {
			guard clientConnected(client), let current = chromeAddressField(pid: scope.pid, windowId: scope.window), sameElement(current.field, bar.field) else { break }
			if stringAttribute(current.field, attribute: kAXValueAttribute as CFString) == text {
				return addressReceipt("worked", "address_value", before == text ? "none" : "pid")
			}
			usleep(30_000)
		} while Date() < until
		return addressReceipt("unknown", "address_mismatch", "pid")
	}

	private func focusChromeAddress(_ scope: AddressScope) throws {
		// A modified letter alone never sends Command-up. Chromium may then interpret the next pointer event as Cmd-click.
		guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 55, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: 55, keyDown: false) else {
			throw BridgeFailure(message: "Could not create Command key events.", code: "input_failed")
		}
		down.type = .flagsChanged
		down.flags = .maskCommand
		up.type = .flagsChanged
		up.flags = []
		down.postToPid(scope.pid)
		defer { up.postToPid(scope.pid) }
		try postKey("l", flags: .maskCommand, pid: scope.pid, delivery: "pid")
	}

	private func chromeAddressKeys(_ keys: [String], scope: AddressScope, client: Int32?) throws -> [String: Any]? {
		let chord = keys.joined(separator: "+").lowercased()
		if ["cmd+l", "command+l", "meta+l"].contains(chord) {
			var goal = currentAddressAttempt(scope) ?? AddressAttempt()
			goal.editing = true
			goal.typedURL = false
			goal.updated = Date()
			addresses[scope] = goal
			guard clientConnected(client), let focused = exactChromeWindow(scope), let original = selectedChromeTab(focused) else { throw tabChanged() }
			try focusChromeAddress(scope)
			let until = Date().addingTimeInterval(0.45)
			repeat {
				if let bar = chromeAddressField(pid: scope.pid, windowId: scope.window), let tab = selectedChromeTab(bar.window) {
					guard sameElement(original, tab) else { throw tabChanged() }
					if let old = goal.tab, !sameElement(old, tab) { goal = AddressAttempt(editing: true) }
					goal.tab = tab
					addresses[scope] = goal
					return addressReceipt("worked", "address_focus", "pid")
				}
				usleep(25_000)
			} while Date() < until && clientConnected(client)
			return addressReceipt("unknown", "address_focus_unconfirmed", "pid")
		}
		guard var goal = addresses[scope], goal.editing, Date().timeIntervalSince(goal.updated) < 300 else { return nil }
		guard ["return", "enter"].contains(chord), let expected = goal.expected, let source = goal.source else { return nil }
		if !goal.typedURL {
			guard let bar = chromeAddressField(pid: scope.pid, windowId: scope.window),
				let url = addressURL(stringAttribute(bar.field, attribute: kAXValueAttribute as CFString)),
				addressDigest(url.absoluteString) == expected else { return nil }
		}
		guard let window = exactChromeWindow(scope), sameChromeTab(goal.tab, window: window) else { throw tabChanged() }
		func committed(_ delivery: String) throws -> [String: Any]? {
			guard let document = documentAddress(window), addressDigest(document) != source else { return nil }
			guard sameChromeTab(goal.tab, window: window) else { throw tabChanged() }
			addresses.removeValue(forKey: scope)
			let reached = addressURL(document).map { addressDigest($0.absoluteString) } == expected
			return addressReceipt(reached ? "worked" : "unknown", reached ? "document_url" : "document_changed", delivery)
		}
		func awaitCommit(_ delivery: String) throws -> [String: Any]? {
			let until = Date().addingTimeInterval(1.5)
			repeat {
				if let changed = try committed(delivery) { return changed }
				usleep(75_000)
			} while Date() < until && clientConnected(client)
			return nil
		}
		if goal.submissions > 0 {
			if let late = try awaitCommit("none") { return late }
			throw addressExhausted()
		}
		guard let baseline = documentAddress(window), addressDigest(baseline) == source else { throw tabChanged() }
		if addressURL(baseline).map({ addressDigest($0.absoluteString) }) == expected {
			addresses.removeValue(forKey: scope)
			return addressReceipt("worked", "document_already_open", "none")
		}
		guard clientConnected(client), let bar = chromeAddressField(pid: scope.pid, windowId: scope.window),
			let text = stringAttribute(bar.field, attribute: kAXValueAttribute as CFString),
			addressURL(text).map({ addressDigest($0.absoluteString) }) == expected else {
			goal.typedURL = false
			addresses[scope] = goal
			throw BridgeFailure(message: "No Return sent. The original address field no longer has the verified URL and focus.", code: "address_focus_changed")
		}
		guard let suggestion = chromeURLSuggestion(scope, field: bar.field, text: text) else {
			goal.lookupMisses += 1
			addresses[scope] = goal
			if goal.lookupMisses >= 2 { throw addressExhausted() }
			return addressReceipt("unknown", "address_waiting_for_match", "none")
		}
		try postMouseClick(at: suggestion.point, pid: scope.pid, delivery: "pid", window: suggestion.window, moveBeforeDown: false) { _ in
			guard self.clientConnected(client), let current = self.chromeAddressField(pid: scope.pid, windowId: scope.window),
				self.sameChromeTab(goal.tab, window: current.window), self.sameElement(current.field, bar.field),
				self.stringAttribute(current.field, attribute: kAXValueAttribute as CFString) == text,
				let live = self.chromeURLSuggestion(scope, field: current.field, text: text),
				live.window.id == suggestion.window.id, live.point == suggestion.point else { throw self.tabChanged() }
		}
		goal.submissions = 1
		goal.updated = Date()
		addresses[scope] = goal
		if let changed = try awaitCommit("pid") { return changed }
		return addressReceipt("unknown", "address_pending", "pid")
	}

	private func focusedInputElement(_ app: AXUIElement) -> AXUIElement? {
		copyAttribute(app, attribute: kAXFocusedUIElementAttribute as CFString).flatMap(asAXElement)
	}

	// A canvas can legitimately expose no focused AX element. A timed-out AX server
	// cannot tell us whether its field or window has changed.
	private func focusedElementForText(_ app: AXUIElement) throws -> AXUIElement? {
		var raw: CFTypeRef?
		let status = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &raw)
		if status == .noValue || status == .attributeUnsupported || status == .notImplemented { return nil }
		guard status == .success, let raw, let field = asAXElement(raw) else {
			throw BridgeFailure(message: "No more text sent. The application could not report its focused control.", code: "keyboard_field_changed")
		}
		return field
	}

	// nil means the control does not support direct insertion and no write was attempted.
	// A successful AX write replaces only the selection (or inserts at the caret).
	private func insertSelectedText(_ text: String, in field: AXUIElement, pid: Int32, windowId: UInt32, namedField: Bool, observedSelection: CFRange?, write: ((AXUIElement, String) throws -> AXError)? = nil, verifyFocus: () throws -> Void) throws -> Bool? {
		guard let role = stringAttribute(field, attribute: kAXRoleAttribute as CFString) else {
			throw BridgeFailure(message: "No text sent. The focused control could not be identified.", code: "keyboard_field_changed")
		}
		let subrole = stringAttribute(field, attribute: kAXSubroleAttribute as CFString) ?? ""
		guard pidForElement(field) == pid else {
			throw BridgeFailure(message: "No text sent. The focused control belongs to a different application.", code: "keyboard_field_changed")
		}
		let secure = isProtectedTextElement(field, role: role, subrole: subrole)
		let editable = boolAttribute(field, attribute: "AXEditable" as CFString)
		let textRoles = ["AXTextField", "AXTextArea", "AXTextView", "AXSearchField", "AXComboBox", "AXEditableText"]
		let window = role == "AXWindow" ? field : copyAttribute(field, attribute: kAXWindowAttribute as CFString).flatMap(asAXElement)
		let ownerWindow = window.flatMap(exactWindowID)
		if let ownerWindow, ownerWindow != windowId {
			throw BridgeFailure(message: "No text sent. The focused control belongs to another window.", code: "keyboard_window_changed")
		}
		guard secure || textRoles.contains(role) || editable == true else {
			// An accessible container may wrap the whole custom canvas. A focused button
			// or selectable label, on the other hand, is not an opaque text surface.
			let containers = ["AXApplication", "AXWindow", "AXGroup", "AXUnknown", "AXWebArea", "AXLayoutArea", "AXScrollArea", "AXImage"]
			if !namedField && containers.contains(role) { return nil }
			throw BridgeFailure(message: "No text sent. The focused control is not editable.", code: "unwritable_text_field")
		}
		guard editable != false, boolAttribute(field, attribute: kAXEnabledAttribute as CFString) != false else {
			throw BridgeFailure(message: "No text sent. The focused control is read-only.", code: "unwritable_text_field")
		}
		guard ownerWindow == windowId else {
			throw BridgeFailure(message: "No text sent. The focused control could not be matched to the observed window.", code: "keyboard_window_changed")
		}
		if secure {
			guard namedField else {
				throw BridgeFailure(message: "No text sent. Target the protected field explicitly to enter text.", code: "protected_text_field")
			}
			return nil // Keep explicit entry available without inspecting its value or selection.
		}
		var writable = DarwinBoolean(false)
		let capability = AXUIElementIsAttributeSettable(field, kAXSelectedTextAttribute as CFString, &writable)
		guard capability == .success || capability == .attributeUnsupported || capability == .notImplemented else {
			throw BridgeFailure(message: "No text sent. The focused control could not report its editing capabilities.", code: "unwritable_text_field")
		}
		if !writable.boolValue {
			var valueWritable = DarwinBoolean(false)
			if editable == true || (AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &valueWritable) == .success && valueWritable.boolValue) { return nil }
			throw BridgeFailure(message: "No text sent. The focused control does not report an editable value.", code: "unwritable_text_field")
		}
		try verifyFocus()
		guard let selection = observedSelection, let current = selectedTextRange(field),
			selection.location == current.location, selection.length == current.length else {
			throw BridgeFailure(message: "No text sent. The caret or selection could not be matched to the observation. Observe the intended selection again.", code: "keyboard_selection_changed")
		}
		let status: AXError
		if let write { status = try write(field, text) }
		else { status = AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, text as CFString) }
		guard status == .success else {
			// AX messaging can time out after the application has already edited its text.
			throw BridgeFailure(message: "The application did not acknowledge the text edit. Inspect the draft before editing further. Do not repeat this insertion.", code: "text_delivery_uncertain")
		}
		// Verify only the newly inserted UTF-16 range. Field contents stay inside the helper.
		let length = text.utf16.count
		guard selection.location <= Int.max - length, let caret = selectedTextRange(field),
			caret.location == selection.location + length, caret.length == 0 else { return false }
		var inserted = CFRange(location: selection.location, length: length)
		var readback: CFTypeRef?
		guard let range = AXValueCreate(.cfRange, &inserted),
			AXUIElementCopyParameterizedAttributeValue(field, kAXStringForRangeParameterizedAttribute as CFString, range, &readback) == .success,
			let value = readback as? String else { return false }
		return value.utf16.elementsEqual(text.utf16)
	}

	private func selectedTextRange(_ field: AXUIElement) -> CFRange? {
		guard let raw = copyAttribute(field, attribute: kAXSelectedTextRangeAttribute as CFString),
			CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
		let value = unsafeBitCast(raw, to: AXValue.self)
		var range = CFRange()
		guard AXValueGetType(value) == .cfRange, AXValueGetValue(value, .cfRange, &range),
			range.location >= 0, range.length >= 0 else { return nil }
		return range
	}

	private func verifyKeyboardWindow(pid: Int32, windowId: UInt32?) throws {
		guard let windowId else { return }
		let app = AXUIElementCreateApplication(pid)
		guard let focused = copyAttribute(app, attribute: kAXFocusedWindowAttribute as CFString).flatMap(asAXElement),
			exactWindowID(focused) == windowId else {
			try requireReadableFocus()
			throw BridgeFailure(message: "Keyboard delivery stopped because the exact window does not hold keyboard focus. Check the screenshot before retrying.", code: "keyboard_window_changed")
		}
	}

	// AppKit reads the destination window number from both halves of a keyboard event.
	// Send both events exactly as the caller built them, and avoid reactivation for focus-following input.
	private func postWindowKeyPair(_ down: CGEvent, _ up: CGEvent, pid: Int32, delivery: String, windowId: UInt32?) throws {
		if let windowId {
			for event in [down, up] {
				event.setIntegerValueField(Self.windowNumberField, value: Int64(windowId))
				guard NSEvent(cgEvent: event)?.windowNumber == Int(windowId) else {
					throw BridgeFailure(message: "Keyboard event could not be bound to the requested window.", code: "keyboard_window_unavailable")
				}
			}
		}
		if delivery == "hid" { try requireFrontmostForKeys(pid: pid) }
		try verifyKeyboardWindow(pid: pid, windowId: windowId)
		try requireInputGap(delivery)
		if delivery == "hid" && NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
			throw BridgeFailure(message: "The foreground changed before the key. Check the intended window.", code: "foreground_unavailable")
		}
		postEvent(down, pid: pid, delivery: delivery)
		postEvent(up, pid: pid, delivery: delivery)
	}

	// Keep Tangu's accepted names and physical key codes. DSH also knows keys the
	// client cannot request, and its "Del" is forward delete, not backspace.
	private func dshKeys(_ keys: [String]) throws -> [DSHWindowInput.Key] {
		func key(_ raw: String, flags: CGEventFlags) throws -> DSHWindowInput.Key {
			guard let code = keyCode(raw) else {
				if raw.count == 1 && flags.isEmpty {
					try validateLiteralText(raw)
					return .literal(raw)
				}
				throw BridgeFailure(message: "Unsupported window key.", code: "invalid_args", inputDispatch: "none", delivery: "none")
			}
			let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
			let aliases = ["del": "Backspace", "page down": "PageDown", "arrow_left": "ArrowLeft", "arrow_right": "ArrowRight",
				"arrow_up": "ArrowUp", "arrow_down": "ArrowDown", "+": "=", "~": "`", "\"": "'"]
			let name = aliases[normalized] ?? normalized
			guard (try? KeyboardInput.keyCode(name)) == code else {
				throw BridgeFailure(message: "Window key mapping changed.", code: "invalid_args", inputDispatch: "none", delivery: "none")
			}
			let modifiers: [(CGEventFlags, String)] = [(.maskCommand, "command"), (.maskControl, "ctrl"), (.maskShift, "shift"), (.maskAlternate, "alt")]
			return .press(name, modifiers.compactMap { flags.contains($0.0) ? $0.1 : nil })
		}
		if let chord = keyChord(keys) { return [try key(chord.key, flags: chord.flags)] }
		return try keys.map { raw in
			let parts = raw.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
			if let chord = keyChord(parts) { return try key(chord.key, flags: chord.flags) }
			return try key(raw, flags: [])
		}
	}

	private func postKeyPress(keys: [String], pid: Int32, delivery: String = "hid", windowId: UInt32? = nil) throws {
		if delivery == "hid" { try requireFrontmostForKeys(pid: pid) }
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		if let chord = keyChord(keys) {
			try postKey(chord.key, flags: chord.flags, pid: pid, delivery: delivery, windowId: windowId)
			return
		}

		for key in keys {
			let parts = key
				.split(separator: "+")
				.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
				.filter { !$0.isEmpty }
			if let chord = keyChord(parts) {
				try postKey(chord.key, flags: chord.flags, pid: pid, delivery: delivery, windowId: windowId)
			} else {
				try postKey(key, flags: [], pid: pid, delivery: delivery, windowId: windowId)
			}
		}
	}

	private func postKey(_ key: String, flags: CGEventFlags, pid: Int32, delivery: String = "hid", windowId: UInt32? = nil) throws {
		// 每个键都再核一次:打到一半用户切走了 App,剩下的键不能跟过去
		if delivery == "hid" { try requireFrontmostForKeys(pid: pid) }
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		guard let code = keyCode(key) else {
			if key.count == 1 {
				try postUnicodeText(key, pid: pid, delivery: delivery, windowId: windowId)
				return
			}
			throw BridgeFailure(message: "Unsupported key '\(key)'", code: "invalid_args")
		}
		guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
		else {
			throw BridgeFailure(message: "Failed to create key event", code: "input_failed")
		}
		down.flags = flags
		// A HID key-up that carries modifiers leaves them reported as held for the whole system until
		// the next event without them. The next foreground check would then refuse input.
		up.flags = delivery == "hid" ? [] : flags
		try postWindowKeyPair(down, up, pid: pid, delivery: delivery, windowId: windowId)
		usleep(8_000)
	}

	private func validateLiteralText(_ text: String, allowTextLayout: Bool = false) throws {
		if DSHWindowInput.containsCommand(text, allowTextLayout: allowTextLayout) {
			throw BridgeFailure(message: "No text sent. This window may interpret control characters as commands. Use a writable text field or enter a single-line draft.", code: "unsafe_text_control")
		}
	}

	private func postCommittedWindowText(_ text: String, pid: Int32, windowId: UInt32, delivery: String, verifyFocus: () throws -> Void) throws {
		for (index, chunk) in DSHWindowInput.textChunks(text).enumerated() {
			do {
				guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
					let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
					throw BridgeFailure(message: "Unable to create a Unicode text event.", code: "input_failed")
				}
				setUnicodeString(event: down, text: chunk)
				setUnicodeString(event: up, text: chunk)
				try verifyFocus()
				try postWindowKeyPair(down, up, pid: pid, delivery: delivery, windowId: windowId)
			} catch where index > 0 {
				throw BridgeFailure(message: "Background text delivery stopped after part of the draft was sent. Inspect the draft before editing further. Do not resend it.", code: "partial_text_input")
			}
			usleep(8_000)
		}
	}

	private func postUnicodeText(_ text: String, pid: Int32, delivery: String = "hid", windowId: UInt32? = nil, literal: Bool = false, verifyLiteral: (() throws -> Void)? = nil) throws {
		if delivery == "hid" { try requireFrontmostForKeys(pid: pid) }
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		if literal { try validateLiteralText(text) }
		for (index, scalar) in text.unicodeScalars.enumerated() {
			let char = String(scalar)
			do {
				if !literal, let stroke = physicalKeyStroke(for: char) {
					try postKey(stroke.key, flags: stroke.flags, pid: pid, delivery: delivery, windowId: windowId)
					continue
				}
				guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
					let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
				else {
					throw BridgeFailure(message: "Failed to create unicode key event", code: "input_failed")
				}
				setUnicodeString(event: down, text: char)
				setUnicodeString(event: up, text: char)
				if delivery == "hid" { try requireFrontmostForKeys(pid: pid) }
				if literal { try verifyLiteral?() }
				try postWindowKeyPair(down, up, pid: pid, delivery: delivery, windowId: windowId)
			} catch where index > 0 {
				throw BridgeFailure(message: "Typing stopped after part of the text was sent. Inspect the draft before editing further. Do not resend the whole text.", code: "partial_text_input")
			}
			usleep(8_000)
		}
	}

	private func postAtomicUnicodeText(_ text: String, pid: Int32, delivery: String, windowId: UInt32) throws {
		if delivery == "hid" { try requireFrontmostForKeys(pid: pid) }
		if delivery == "hid" { physicalInputLock.lock(); ForegroundActivity.shared.enter() }
		defer { if delivery == "hid" { ForegroundActivity.shared.leave(); physicalInputLock.unlock() } }
		guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
		else { throw BridgeFailure(message: "Failed to create unicode text event", code: "input_failed") }
		setUnicodeString(event: down, text: text)
		setUnicodeString(event: up, text: text)
		try postWindowKeyPair(down, up, pid: pid, delivery: delivery, windowId: windowId)
	}

	/// Prefer physical key codes for characters represented by the US layout.
	/// AppKit field editors can observe synthetic Unicode events without applying
	/// them to the backing value, while normal key codes follow the same input
	/// path as a user keystroke. Unicode synthesis remains the fallback for text
	/// that has no direct key representation.
	private func physicalKeyStroke(for character: String) -> (key: String, flags: CGEventFlags)? {
		guard character.count == 1 else { return nil }
		if character >= "a" && character <= "z" { return (character, []) }
		if character >= "A" && character <= "Z" { return (character.lowercased(), [.maskShift]) }
		if character >= "0" && character <= "9" { return (character, []) }
		switch character {
		case " ": return ("space", [])
		case ".", ",", "/", "-", "=", ";", "'", "[", "]", "\\", "`": return (character, [])
		case "_": return ("-", [.maskShift])
		case "+": return ("=", [.maskShift])
		case ":": return (";", [.maskShift])
		case "\"": return ("'", [.maskShift])
		case "?": return ("/", [.maskShift])
		case "<": return (",", [.maskShift])
		case ">": return (".", [.maskShift])
		default: return nil
		}
	}

	private func setUnicodeString(event: CGEvent, text: String) {
		event.flags = []
		var utf16 = Array(text.utf16)
		utf16.withUnsafeMutableBufferPointer { buffer in
			guard let base = buffer.baseAddress else { return }
			event.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: base)
		}
	}

}

@main
struct PiComputerUseHelper {
	static func main() {
		_ = NSApplication.shared
		NSApp.setActivationPolicy(CommandLine.arguments.contains("serve") ? .accessory : .prohibited)
		Bridge().run()
	}
}
