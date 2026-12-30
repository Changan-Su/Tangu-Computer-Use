import AppKit
import Observation
import SwiftUI

/// 画布记的是屏幕上的点。换轮、换窗口或窗口挪动后，旧点就不能再用。
struct CursorGeometry {
    let runId: String?
    let screens: [CGRect]
    let targetId: UInt32
    let targetFrame: CGRect?
    let anchorId: UInt32
    let anchorFrame: CGRect?

    func matches(_ other: CursorGeometry) -> Bool {
        func same(_ id: UInt32, _ before: CGRect?, _ after: CGRect?) -> Bool {
            if id == 0 { return true }
            guard let before, let after else { return false }
            return AgentHighlight.nearlyEqual(before, after)
        }
        return runId == other.runId && screens == other.screens
            && targetId == other.targetId && anchorId == other.anchorId
            && same(targetId, targetFrame, other.targetFrame)
            && same(anchorId, anchorFrame, other.anchorFrame)
    }
}

extension CursorScene {
    mutating func indicateClick(at tip: CGPoint, count: Int, now: Double, instant: Bool) {
        // 实时点击已经投递，点击环和箭尖要同时出现在落点。
        let jump = instant && !reduceMotion
        if jump { place(.resting(atTip: tip)) }
        let arrival = jump ? now : fly(toTip: tip, at: now)
        click(at: tip, count: count, time: arrival, withCursor: true)
    }
}

/// Visual-only cursor; native action delivery remains authoritative.
///
/// Tangu(协议 20):光标、点击环、拖动线、滚动箭头、输入框描边都画在这一张全屏画布上;画法是
/// (CursorScene, 配色, 时刻) 的纯函数(agent_overlay_paint.swift),这里只管窗口和计时器。
/// 出现 / 消失一律淡入淡出,放完就收窗口、停重绘 —— 不留常驻动画。
@MainActor
final class AgentCursor {
    typealias Scheduler = @MainActor (_ delay: TimeInterval, _ action: @escaping @MainActor () -> Void) -> Task<Void, Never>

    /// 屏上画什么。坐标一律是全局 CG 点 / 矩形(左上原点)。
    enum Cue: Equatable {
        case click(count: Int)
        case move
        case scroll(dx: Int, dy: Int)
        case drag(points: [CGPoint])
        /// 打字 / setText:光标停到输入框前缘中线 + 描边。
        case field(rect: CGRect)
        /// 抢前台(HID)的点击:不画光标(07-29 定的),只在落点画环。
        case ringOnly(count: Int)
        /// 抢前台的打字:不画光标,只描输入框。
        case fieldOnly(rect: CGRect)

        var drawsCursor: Bool {
            switch self {
            case .ringOnly, .fieldOnly: return false
            default: return true
            }
        }
    }

    static let shared: AgentCursor = {
        let cursor = AgentCursor(schedule: scheduleDefault)
        AgentHighlight.shared.onTargetFrame = { [weak cursor] id, frame in
            cursor?.follow(target: id, frame: frame)
        }
        return cursor
    }()
    /// 光标空闲多久收起(旧调用方、以及没有窗口可贴的光标;10-17 定的:不整轮盖着用户的窗口)。
    static let idleHideSeconds: TimeInterval = 8

    private var overlay: AgentCursorOverlayWindow?
    private var idleTask: Task<Void, Never>?
    private var idleGeneration: UInt = 0
    private var teardownTask: Task<Void, Never>?
    private var teardownGeneration: UInt = 0
    /// 光标钉着的那扇窗口(可能是目标弹出的下拉 / 菜单)和目标窗口本身;跟随 timer 用。
    private var anchorId: UInt32 = 0
    private var geometry: CursorGeometry?
    private var repinTimer: Timer?
    private let schedule: Scheduler
    /// 叠层时钟(缺省 OverlayClock;测试注入假时钟)。
    private let clock: () -> Double
    let renderer: AgentCursorRenderer

    /// 整轮模式(AgentOverlayTurn 设):光标钉着窗口时不按 8 s 收,等这一轮结束和边缘光一起淡出。
    /// 没有窗口可贴(anchorId == 0)时照旧 8 s 收。
    var holdForTurn = false {
        didSet { if holdForTurn, anchorId != 0 { cancelIdle() } }
    }

    init(schedule: @escaping Scheduler, renderer: AgentCursorRenderer? = nil, clock: @escaping () -> Double = OverlayClock.now) {
        self.schedule = schedule
        self.renderer = renderer ?? .shared
        self.clock = clock
    }

    var hasOverlay: Bool { overlay != nil }

    /// 上一次 perform 之前叠层窗口在不在屏上(先到再点用:刚拿到前面的窗口 occlusionState 还没更新,见 ArrivalWait)。
    private var wasOnScreenBeforePerform = false

    /// 先到再点:刚 perform 过的这段飞行什么时候到(没在飞 = now),以及叠层此刻看不看得见(看不见就不等)。
    func approachReport(now explicitNow: Double? = nil) -> (arrival: Double, onScreen: Bool) {
        let now = explicitNow ?? clock()
        let arrival = renderer.scene.segments.last.map { max(now, $0.end) } ?? now
        let onScreen = overlay.map {
            ArrivalWait.overlayOnScreen(isVisible: $0.isVisible, wasVisibleBefore: wasOnScreenBeforePerform, occlusionVisible: $0.occlusionState.contains(.visible))
        } ?? false
        return (arrival, onScreen)
    }

    func animate(to point: CGPoint, above windowId: UInt32, layer: Int? = nil, target: UInt32 = 0) {
        perform(.move, at: point, above: windowId, layer: layer, target: target)
    }

    /// above:点下去那一点上接住事件的窗口(目标本身,或它弹出的下拉 / 菜单),layer 是它的 window level。
    /// 光标钉在它正上方一层(pinOverlay):盖着它的窗口照样盖住光标,目标被挡住的地方用户看不到光标(10-17 用户定)。
    /// above = 0(没有锚点)才退回老办法:popUpMenu+1 压在一切之上。
    func perform(_ cue: Cue, at point: CGPoint, above windowId: UInt32, layer: Int? = nil, target: UInt32 = 0,
                 reduceMotion: Bool = false, now explicitNow: Double? = nil,
                 targetFrame: CGRect? = nil, anchorFrame: CGRect? = nil, instantClick: Bool = false) {
        let now = explicitNow ?? clock()
        let targetId = target != 0 ? target : windowId
        let frame = targetId == 0 ? nil : cgWindowBounds(windowId: targetId)
        let current = Self.captureGeometry(target: targetId, frame: frame, anchor: windowId)
        guard prepare(current, targetFrame: targetFrame, anchorFrame: anchorFrame) else { return }
        teardownGeneration &+= 1
        teardownTask?.cancel()
        teardownTask = nil

        wasOnScreenBeforePerform = overlay?.isVisible == true
        // Tangu 补丁:覆盖层必须横跨**所有**屏幕,并且每次都重新对齐 —— 显示器可能中途插拔/改摆位。
        // 上游只开主屏那么大(见 ensureWindow),于是副屏上的点击把光标画到了覆盖层之外 = 用户看不见,
        // 报上来就是"辅助鼠标还是没有出现"。渲染器吃的是画布局部坐标,所以点也要跟着换算。
        let bounds = Self.overlayBounds(current.screens)
        let window = ensureWindow(bounds.union)
        if window.frame != bounds.union { window.setFrame(bounds.union, display: false) }
        // 抢前台的点击(只画环)且这时没有光标在显示:这一刻叠层在最上层 —— 目标刚被激活,钉在它上面一层的叠层
        // 会被它压住,环在前 0.25 s(下一次重钉之前)可能看不见。这扇窗口环一放完就收,不会留在用户的窗口上面。
        // 光标还在显示时照旧钉着(不让一支后台留下的光标浮到用户的窗口上面,10-17 定的)。
        let floatRingOnTop = !cue.drawsCursor && renderer.scene.presence.to == 0
        anchorId = floatRingOnTop ? 0 : windowId
        if windowId != 0 && !floatRingOnTop {
            pinOverlay(window, above: windowId, layer: layer)
        } else {
            window.level = AgentCursorOverlayWindow.unanchoredLevel
            if !window.isVisible { window.orderFrontRegardless() }
        }
        if targetId != 0 { startRepinning() }

        func local(_ p: CGPoint) -> CGPoint {
            OverlayGeometry.canvasPoint(p, union: bounds.union, primaryHeight: bounds.primaryHeight)
        }
        func localRect(_ r: CGRect) -> CGRect { CGRect(origin: local(r.origin), size: r.size) }
        let tip = local(point)
        let canvas = CGRect(origin: .zero, size: bounds.union.size)

        renderer.update(now: now) { scene in
            scene.reduceMotion = reduceMotion
            switch cue {
            case .ringOnly(let count):
                scene.click(at: tip, count: count, time: now, withCursor: false)
                return
            case .fieldOnly(let rect):
                scene.field(localRect(rect), at: now)
                return
            default:
                break
            }
            if !scene.placed || (scene.presence.to == 0 && scene.presence.value(at: now) <= 0.001) {
                // 第一次出现:从落点左上 140pt 飞进来(和以前一样);减少动态时直接在目的地淡入。
                let start = reduceMotion ? tip : CGPoint(
                    x: min(max(tip.x - 140, canvas.minX + 2), canvas.maxX - 2),
                    y: min(max(tip.y - 140, canvas.minY + 2), canvas.maxY - 2)
                )
                scene.place(CursorPose.resting(atTip: start))
            }
            scene.show(at: now)
            switch cue {
            case .click(let count):
                scene.indicateClick(at: tip, count: count, now: now, instant: instantClick)
            case .move:
                scene.fly(toTip: tip, at: now)
            case .scroll(let dx, let dy):
                let arrival = scene.fly(toTip: tip, at: now)
                scene.scroll(at: tip, dx: dx, dy: dy, time: arrival)
            case .drag(let points):
                scene.drag(tips: points.map(local), at: now)
            case .field(let rect):
                let box = localRect(rect)
                scene.fly(toTip: CGPoint(x: box.minX, y: box.midY), at: now)
                scene.field(box, at: now)
            case .ringOnly, .fieldOnly:
                break
            }
        }

        if cue.drawsCursor {
            rescheduleIdle()
        } else if renderer.scene.presence.to == 0 {
            // 只画了环 / 描边、没有光标:放完就收窗口。
            scheduleTeardownWhenBlank(now: now)
        }
    }

    /// 在想:光标缩到 0.85、淡到 0.6、轻摆;动手时恢复。
    func setThinking(_ on: Bool, now explicitNow: Double? = nil) {
        let now = explicitNow ?? clock()
        guard overlay != nil else { return }
        renderer.update(now: now) { $0.setThinking(on, at: now) }
    }

    /// 淡出(0.4 s)后收窗口、停重绘。
    func fadeOut(now explicitNow: Double? = nil) {
        let now = explicitNow ?? clock()
        cancelIdle()
        guard overlay != nil else { return }
        renderer.update(now: now) { $0.hide(at: now) }
        scheduleTeardownWhenBlank(now: now)
    }

    /// 立刻收(「操作可视化」关了)。
    func hideNow() {
        teardown()
    }

    private func cancelIdle() {
        idleGeneration &+= 1
        idleTask?.cancel()
        idleTask = nil
    }

    private func rescheduleIdle() {
        cancelIdle()
        if holdForTurn && anchorId != 0 { return }
        let generation = idleGeneration
        idleTask = schedule(Self.idleHideSeconds) { [weak self] in
            guard let self, generation == self.idleGeneration, self.overlay != nil else { return }
            self.idleTask = nil
            self.fadeOut()
        }
    }

    private func scheduleTeardownWhenBlank(now: Double) {
        teardownGeneration &+= 1
        teardownTask?.cancel()
        let generation = teardownGeneration
        let delay = max(0, renderer.scene.transientEnd() - now) + 0.05
        teardownTask = schedule(delay) { [weak self] in
            guard let self, generation == self.teardownGeneration, self.overlay != nil else { return }
            self.teardownTask = nil
            let current = self.clock()
            // 光标又被叫出来了(presence 往 1 走)就不收;还有效果没放完就再等一轮。
            guard self.renderer.scene.presence.to == 0 else { return }
            if self.renderer.scene.isBlank(at: current) {
                self.teardown()
            } else {
                self.scheduleTeardownWhenBlank(now: current)
            }
        }
    }

    private func teardown() {
        cancelIdle()
        teardownGeneration &+= 1
        teardownTask?.cancel()
        teardownTask = nil
        renderer.reset()
        stopRepinning()
        geometry = nil
        anchorId = 0
        guard let window = overlay else { return }
        window.orderOut(nil)
        window.contentView = nil
        window.close()
        overlay = nil
    }

    /// 每 250ms 重钉一次。下拉框关闭时收起它上面的提示，避免把旧的点击环移到主窗口。
    private func startRepinning() {
        guard repinTimer == nil else { return }
        let timer = Timer(timeInterval: 0.25, repeats: true) { _ in
            Task { @MainActor in AgentCursor.shared.repinTick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        repinTimer = timer
    }

    private func stopRepinning() {
        repinTimer?.invalidate()
        repinTimer = nil
    }

    private func repinTick() {
        guard let geometry else { return stopRepinning() }
        follow(target: geometry.targetId, frame: cgWindowBounds(windowId: geometry.targetId))
        if let window = overlay, anchorId != 0 { pinOverlay(window, above: anchorId) }
    }

    private static func captureGeometry(target: UInt32, frame: CGRect?, anchor: UInt32) -> CursorGeometry {
        let popup = anchor == target ? frame : cgWindowBounds(windowId: anchor)
        return CursorGeometry(runId: AgentOverlayTurn.shared.currentRunId, screens: NSScreen.screens.map(\.frame),
                              targetId: target, targetFrame: frame, anchorId: anchor, anchorFrame: popup)
    }

    private func follow(target: UInt32, frame: CGRect?) {
        guard let geometry else { return }
        discardIfMoved(Self.captureGeometry(target: target, frame: frame, anchor: geometry.anchorId))
    }

    func discardIfMoved(_ current: CursorGeometry) {
        if let geometry, !geometry.matches(current) { hideNow() }
    }

    /// 主线程拿到提示时，投递时的窗口可能已经关掉或移动。
    func prepare(_ current: CursorGeometry, targetFrame: CGRect?, anchorFrame: CGRect?) -> Bool {
        let sent = CursorGeometry(runId: current.runId, screens: current.screens,
                                  targetId: current.targetId, targetFrame: targetFrame ?? current.targetFrame,
                                  anchorId: current.anchorId, anchorFrame: anchorFrame ?? current.anchorFrame)
        guard sent.matches(current) else {
            hideNow()
            return false
        }
        discardIfMoved(current)
        geometry = current
        return true
    }

    private static func scheduleDefault(_ delay: TimeInterval, _ action: @escaping @MainActor () -> Void) -> Task<Void, Never> {
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            action()
        }
    }

    /// 所有屏幕的并集 + 主屏高度(全局 CG 坐标换算要用)。没有屏幕时退化成零矩形。
    static func overlayBounds(_ frames: [CGRect] = NSScreen.screens.map(\.frame)) -> (union: CGRect, primaryHeight: CGFloat) {
        let union = OverlayGeometry.union(of: frames)
        // ⚠️主屏 = frame 原点在 (0,0) 的那块(全局 CG 坐标的原点就定在它的左上角),**不是** NSScreen.main
        // (那是"当前有 key window 的那块",会跟着焦点跑)、也不保证是 screens.first。
        return (union.isNull ? .zero : union, OverlayGeometry.primaryHeight(of: frames))
    }

    private func ensureWindow(_ frame: CGRect) -> AgentCursorOverlayWindow {
        if let overlay { return overlay }
        let window = AgentCursorOverlayWindow(
            contentRect: frame,
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )
        window.contentView = NSHostingView(rootView: AgentCursorView(renderer: renderer))
        overlay = window
        return window
    }
}

/// Click-through overlay spanning every display; can never take focus.
private final class AgentCursorOverlayWindow: NSWindow {
    /// 没有锚点窗口时:比目标 App 自己弹的菜单(.popUpMenu=101)高一档。
    /// ⚠️别调到 .screenSaver(1000):那会连屏保、系统警告一起盖住,而光标最长要停留 8 秒。
    static let unanchoredLevel = NSWindow.Level(rawValue: NSWindow.Level.popUpMenu.rawValue + 1)

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    override init(contentRect: NSRect, styleMask: NSWindow.StyleMask, backing: NSWindow.BackingStoreType, defer flag: Bool) {
        super.init(contentRect: contentRect, styleMask: styleMask, backing: backing, defer: flag)
        // AppKit 会在显示和收起时缩放整扇窗口。只在画布里做动画，保持屏幕坐标不变。
        animationBehavior = .none
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        // 有锚点时 level 由 pinOverlay 按接住事件的那扇窗口现定;这里只是没锚点时的缺省。
        level = Self.unanchoredLevel
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
    }
}

/// 光标画布的状态(主线程)。只存场景和配色;位置等一切都按时刻现算,重绘只是取样。
/// isAnimating:还有没放完的过渡(或在想时的轻摆)才让 TimelineView 跑,放完就停 —— 结束后不留常驻重绘。
@Observable
@MainActor
final class AgentCursorRenderer {
    static let shared = AgentCursorRenderer()

    private(set) var scene = CursorScene()
    var palette = OverlayPalette.standard
    private(set) var isAnimating = false
    /// 过渡期间 120fps;只剩在想时的轻摆就压到 30fps。
    private(set) var frameInterval: Double = 1.0 / 120.0

    @ObservationIgnored private var settleTask: Task<Void, Never>?
    @ObservationIgnored private var settleGeneration: UInt = 0

    init() {}

    func update(now: Double = OverlayClock.now(), _ change: (inout CursorScene) -> Void) {
        var next = scene
        change(&next)
        next.prune(at: now)
        scene = next
        refresh(now: now)
    }

    /// 重新算要不要继续重绘;过渡放完的那一刻再来一次(由计时器,不靠重绘回调)。
    func refresh(now: Double = OverlayClock.now()) {
        let end = scene.transientEnd()
        let transient = end > now
        let animating = transient || scene.wobbles
        if isAnimating != animating { isAnimating = animating }
        let interval = transient ? 1.0 / 120.0 : 1.0 / 30.0
        if frameInterval != interval { frameInterval = interval }
        settleGeneration &+= 1
        settleTask?.cancel()
        settleTask = nil
        guard transient else { return }
        let generation = settleGeneration
        settleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(end - now + 0.02))
            guard !Task.isCancelled, let self, generation == self.settleGeneration else { return }
            self.refresh()
        }
    }

    func reset() {
        settleGeneration &+= 1
        settleTask?.cancel()
        settleTask = nil
        scene = CursorScene()
        isAnimating = false
    }
}

@MainActor
private struct AgentCursorView: View {
    let renderer: AgentCursorRenderer

    var body: some View {
        let scene = renderer.scene
        let palette = renderer.palette
        // ⚠️Canvas 里必须用到 timeline 的时刻(OverlayFrameBeat.mark),否则 SwiftUI 不逐帧重画,见 OverlayFrameBeat。
        TimelineView(.animation(minimumInterval: renderer.frameInterval, paused: !renderer.isAnimating)) { timeline in
            Canvas { graphics, _ in
                OverlayFrameBeat.cursor.mark(timeline.date)
                graphics.withCGContext { ctx in
                    OverlayPaint.drawCursorScene(ctx, scene: scene, palette: palette, at: OverlayClock.now())
                }
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)
        }
    }
}
