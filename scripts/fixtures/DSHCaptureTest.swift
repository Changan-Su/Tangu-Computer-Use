import Foundation
import CoreGraphics

private func expectCaptureFailure(_ code: String, _ operation: () throws -> CGImage) throws {
	do { _ = try operation() }
	catch let error as NativeFailure where error.code == code { return }
	throw NativeFailure(code: "TEST_FAILURE", message: "Capture unexpectedly succeeded, expected \(code)")
}

private enum CaptureFault: Sendable { case moved, resized, replaced, otherPID, denied, revoked }

private final class CaptureMarker: @unchecked Sendable {
	private let lock = NSLock()
	private var didCapture = false
	func mark() { lock.withLock { didCapture = true } }
	var completed: Bool { lock.withLock { didCapture } }
}

private func captureTestsOnWorker() throws {
	let owner = ProcessIdentity(pid: 71, startedSeconds: 3, startedMicroseconds: 8)
	let frame = CGRect(x: -70, y: 100, width: 1, height: 1)
	let pixels = CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 0,
		space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!.makeImage()!
	func fixture(_ source: WindowCapture? = nil, timeout: DispatchTimeInterval = .seconds(1), fault: CaptureFault? = nil) -> DSHCapture {
		let marker = CaptureMarker()
		let source = source ?? WindowCapture { _, _, _, _, finish in
			marker.mark()
			finish(.success(pixels))
		}
		return DSHCapture(source: source, timeout: timeout, checkAccess: {
			if fault == .denied || (fault == .revoked && marker.completed) {
				throw NativeFailure(code: "PERMISSION_DENIED", message: "Fixture")
			}
		}, identity: { _ in owner }, readWindow: { pid, id in
			let x = fault == .moved && marker.completed ? -71.0 : -70.0
			let width = fault == .resized && marker.completed ? 2.0 : 1.0
			let bounds = WindowBounds(x: x, y: 100, width: width, height: 1)
			return WindowInfo(windowID: id, pid: fault == .otherPID ? pid + 1 : pid,
				appName: "", title: "", bounds: bounds, isOnScreen: true, onCurrentSpace: true)
		}, verify: { identity in
			if identity != owner || (fault == .replaced && marker.completed) {
				throw NativeFailure(code: "STALE_APP", message: "Fixture")
			}
		})
	}
	func take(_ adapter: DSHCapture, at rect: CGRect? = nil) throws -> CGImage {
		try adapter.capture(windowId: 22, pid: owner.pid, frame: rect ?? frame)
	}
	let forbidden = WindowCapture { _, _, _, _, _ in fatalError("Capture must not start after a failed preflight") }
	try expectCaptureFailure("WINDOW_CHANGED") { try take(fixture(forbidden), at: frame.offsetBy(dx: 0, dy: 1)) }
	try expectCaptureFailure("WINDOW_UNAVAILABLE") { try take(fixture(forbidden, fault: .otherPID)) }
	try expectCaptureFailure("PERMISSION_DENIED") { try take(fixture(forbidden, fault: .denied)) }
	try expectCaptureFailure("WINDOW_CHANGED") { try take(fixture(fault: .moved)) }
	try expectCaptureFailure("WINDOW_CHANGED") { try take(fixture(fault: .resized)) }
	try expectCaptureFailure("STALE_APP") { try take(fixture(fault: .replaced)) }
	try expectCaptureFailure("PERMISSION_DENIED") { try take(fixture(fault: .revoked)) }
	try expectCaptureFailure("NATIVE_CANCELLED") {
		try fixture().capture(windowId: 22, pid: owner.pid, frame: frame, connected: { false })
	}
	let image = try take(fixture())
	precondition(image === pixels && image.width == 1 && image.height == 1)

	for code in ["WINDOW_CHANGED", "WINDOW_UNAVAILABLE", "PERMISSION_DENIED", "NATIVE_CANCELLED"] {
		let source = WindowCapture { _, _, _, _, finish in finish(.failure(NativeFailure(code: code, message: "Fixture"))) }
		try expectCaptureFailure(code) { try take(fixture(source)) }
	}
	for cancel in [false, true] {
		let release = DispatchSemaphore(value: 0)
		let finished = DispatchSemaphore(value: 0)
		let source = WindowCapture { _, latch, _, isCancelled, finish in
			if cancel { latch.cancel() }
			DispatchQueue.global().async {
				_ = release.wait(timeout: .now() + 3)
				precondition(isCancelled(), "The outstanding system callback must see cancellation")
				finish(.success(pixels))
				finished.signal()
			}
		}
		let adapter = fixture(source, timeout: .milliseconds(cancel ? 1200 : 160))
		let start = DispatchTime.now().uptimeNanoseconds
		try expectCaptureFailure(cancel ? "NATIVE_CANCELLED" : "CAPTURE_TIMEOUT") { try take(adapter) }
		let elapsed = (DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
		precondition(cancel ? elapsed < 1000 : (150...1500).contains(elapsed))
		try expectCaptureFailure("CAPTURE_BUSY") { try take(adapter) }
		release.signal()
		precondition(finished.wait(timeout: .now() + 1) == .success)
		try source.requireAvailable()
		print("PASS DSH \(cancel ? "cancel" : "timeout") after \(elapsed)ms, late callback released the capture slot")
	}
}

func runDSHCaptureTests() throws {
	if Thread.isMainThread {
		try expectCaptureFailure("CAPTURE_BUSY") {
			try DSHCapture.shared.capture(windowId: 0, pid: 0, frame: .zero)
		}
	}
	final class Probe: @unchecked Sendable {
		let done = DispatchSemaphore(value: 0)
		var error: Error?
	}
	let probe = Probe()
	Thread.detachNewThread {
		do { try captureTestsOnWorker() } catch { probe.error = error }
		probe.done.signal()
	}
	guard probe.done.wait(timeout: .now() + 6) == .success else {
		throw NativeFailure(code: "TEST_FAILURE", message: "Capture probe timed out")
	}
	if let error = probe.error { throw error }
	print("PASS DSH in-memory capture, geometry, identity and error propagation")
}
