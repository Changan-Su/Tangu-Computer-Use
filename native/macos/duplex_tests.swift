// Compiled as main.swift by check-duplex.sh. A synthetic image avoids TCC entirely.
import AppKit
typealias Message = [String: Any]
final class FixtureVoice: DuplexVoice {
    let activity = MicActivity()
    var input: ((Data, Float) -> Void)?
    var playing = 0, stops = 0, cuts = 0
    func start(_ input: @escaping (Data, Float) -> Void) throws { self.input = input }
    func play(_ pcm: Data) { precondition(pcm.count == 4); playing += 1 }
    func interrupt() { cuts += 1 }
    func stop() { stops += 1; input = nil }
}
let pixels = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 420, pixelsHigh: 280, bitsPerSample: 8, samplesPerPixel: 4,
                             hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
memset(pixels.bitmapData!, 255, pixels.bytesPerRow * pixels.pixelsHigh)
let image = pixels.representation(using: .jpeg, properties: [:])!
let transport = LiveSocket()
transport.useFixture(Int(CommandLine.arguments[1])!)
let voice = FixtureVoice()
var result = ""
var actions: [String] = []
var confirm = false
let start = ProcessInfo.processInfo.systemUptime
let session = DuplexSession(link: transport, voice: voice, clock: { ProcessInfo.processInfo.systemUptime },
    current: { true }, capture: { image }, notice: { _, _ in },
    suggest: { step, frame in
        precondition(frame == image)
        let action = step["action"] as! String
        actions.append(action)
        if action == "down" { confirm = true }
        return true
    }, clear: { confirm = false }, ended: { result = $0 })
session.open(key: "synthetic-test")
while result.isEmpty && ProcessInfo.processInfo.systemUptime - start < 9 {
    voice.input?(Data(count: 1280), 0)
    session.tick()
    if confirm {
        let now = ProcessInfo.processInfo.systemUptime
        precondition(session.canSendInput(confirmedAt: now))
        confirm = false
        session.complete("sent")
    }
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.04))
}
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.25))
precondition(result == "stopped", "Unexpected termination " + result)
precondition(actions == ["click","point","down"])
precondition(voice.playing == 1 && voice.cuts >= 3 && voice.stops == 1 && voice.input == nil)

final class CheckLink: DuplexLink {
    var emit: ((Message) -> Void)?
    var writes = 0, closed = 0, pings = 0
    func open(_ key: String, receive: @escaping (Message) -> Void, failed: @escaping () -> Void) { emit = receive }
    func write(_ message: Message) { writes += 1 }
    func checkTransport() { pings += 1 }
    func close() { closed += 1 }
}
let link = CheckLink(), mic = FixtureVoice()
var now = 1.0, focus = true, ended = "", marked = false
let gated = DuplexSession(link: link, voice: mic, clock: { now }, current: { focus },
    capture: { image }, notice: { _, _ in }, suggest: { _, _ in marked = true; return true },
    clear: { marked = false }, ended: { ended = $0 })
gated.open(key: "synthetic")
link.emit?(["event_type": "interaction.created"])
link.emit?(["event_type": "output.audio.append", "stream_id": "first", "data": "AAAAAA=="])
link.emit?(["event_type": "output.transcript.start", "source": "user", "transcript_id": "a"])
link.emit?(["event_type": "output.audio.append", "stream_id": "second", "data": "AAAAAA=="])
precondition(mic.playing == 2) // new segment starts immediately
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
let count = link.writes
now += 0.21
gated.tick()
precondition(link.writes == count) // no timer-generated duplicate PCM
link.emit?(["event_type": "output.audio.append", "stream_id": "first", "data": "AAAAAA=="])
precondition(mic.playing == 2) // old audio even outside the previous cut-off
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.06))
link.emit?(["event_type": "function_call", "call_id": "check", "name": "window_step",
            "arguments": ["frame": 1000, "action": "click", "x": 300, "y": 402, "label": "Save"]])
let approved = now
precondition(marked && gated.canSendInput(confirmedAt: approved))
now += 0.01
mic.activity.observe(0.05, at: now) // arrives before the main-queue callback
precondition(!gated.canSendInput(confirmedAt: approved))
gated.cancelStep()
precondition(!marked)
for _ in 1...30 {
    now += 1
    mic.input?(Data(count: 640), 0)
    gated.tick()
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.012))
}
precondition(ended.isEmpty && link.pings >= 4)
focus = false
let before = link.writes
mic.input?(Data(count: 640), 0)
precondition(ended == "focus" && link.writes == before && link.closed == 1 && mic.stops == 1)
link.emit?(["event_type": "output.audio.append", "data": "AAAAAA=="])
precondition(mic.playing == 2)
print("PASS same-app focus gate, interrupt during approval, audio segments, delayed PCM, idle and shutdown")
