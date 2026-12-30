import Foundation
import CoreGraphics
import ImageIO

/// Only the socket worker waits. ScreenCaptureKit keeps its own slot until its callback arrives.
struct DSHCapture: Sendable {
	static let shared = DSHCapture(
		source: WindowCapture(), timeout: .milliseconds(2500),
		checkAccess: {
			try NativePlatform.requireUnlocked(NativePlatform.sessionLocked())
			try NativePlatform.requireScreenRecording()
		},
		identity: { try NativePlatform.identity($0) },
		readWindow: { try NativePlatform.ownedWindow($0, $1) },
		verify: { try NativePlatform.verify($0) }
	)

	let source: WindowCapture
	let timeout: DispatchTimeInterval
	let checkAccess: @Sendable () throws -> Void
	let identity: @Sendable (Int32) throws -> ProcessIdentity
	let readWindow: @Sendable (Int32, UInt32) throws -> WindowInfo
	let verify: @Sendable (ProcessIdentity) throws -> Void

	// The worker reads the result only after the producer signals. A timed-out caller never reads it.
	private final class Reply: @unchecked Sendable {
		let ready = DispatchSemaphore(value: 0)
		var result: Result<CGImage, NativeFailure>?
	}

	func capture(windowId: UInt32, pid: Int32, frame: CGRect, cancellation: CancellationLatch = CancellationLatch(),
				 connected: () -> Bool = { true }) throws -> CGImage {
		guard !Thread.isMainThread else {
			throw NativeFailure(code: "CAPTURE_BUSY", message: "Synchronous capture requires a background worker")
		}
		try cancellation.check()
		try source.requireAvailable()
		let deadline = DispatchTime.now() + timeout
		let reply = Reply()
		let task = Task.detached(priority: .userInitiated) {
			defer { reply.ready.signal() }
			do {
				reply.result = .success(try await self.image(windowId: windowId, pid: pid, frame: frame, cancellation: cancellation))
			} catch let error as NativeFailure {
				reply.result = .failure(error)
			} catch is CancellationError {
				reply.result = .failure(NativeFailure(code: "NATIVE_CANCELLED", message: "Capture cancelled"))
			} catch {
				reply.result = .failure(NativeFailure(code: "NATIVE_ERROR", message: error.localizedDescription))
			}
		}
		defer { task.cancel() }
		repeat {
			if !connected() { cancellation.cancel() }
			try cancellation.check()
			if reply.ready.wait(timeout: min(deadline, .now() + .milliseconds(20))) == .success, let result = reply.result {
				let image = try result.get()
				if !connected() { cancellation.cancel() }
				try cancellation.check()
				return image
			}
		} while DispatchTime.now() < deadline
		try cancellation.check()
		throw NativeFailure(code: "CAPTURE_TIMEOUT", message: "Window capture exceeded the time limit")
	}

	private func image(windowId: UInt32, pid: Int32, frame: CGRect, cancellation: CancellationLatch) async throws -> CGImage {
		try cancellation.check()
		try checkAccess()
		let owner = try identity(pid)
		let expected = WindowBounds(frame)
		func checkedWindow() throws -> WindowInfo {
			let window = try readWindow(pid, windowId)
			try verify(owner)
			guard owner.pid == pid, window.pid == pid, window.windowID == windowId else {
				throw NativeFailure(code: "WINDOW_UNAVAILABLE", message: "The selected window no longer belongs to the application")
			}
			try WindowGeometry.validate(before: expected, after: window.bounds, accessibility: nil)
			return window
		}

		let target = CaptureTarget(
			appHandle: String(pid), process: owner, window: try checkedWindow(),
			recovery: AXChildRecoveryBudget(maxElements: 0, timeout: 0)
		)
		let png = try await source.capture(target, cancellation: cancellation)
		try cancellation.check()
		let image = try Self.decode(png)
		try cancellation.check()
		try checkAccess()
		_ = try checkedWindow()
		return image
	}

	private static func decode(_ png: CapturedPNG) throws -> CGImage {
		guard let data = CGImageSourceCreateWithData(png.bytes as CFData, nil),
			  let image = CGImageSourceCreateImageAtIndex(data, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) else {
			throw NativeFailure(code: "NATIVE_ERROR", message: "Could not decode the captured PNG")
		}
		guard image.width == png.width, image.height == png.height else {
			throw NativeFailure(code: "WINDOW_CHANGED", message: "Decoded image dimensions differ from the captured surface")
		}
		return image
	}
}
