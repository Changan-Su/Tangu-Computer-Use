import AppKit
import Observation
import SwiftUI

/// 被操控窗口的边缘光效(Tangu 新增,非上游)。
///
/// 为什么放在 helper 里:光效必须画在**别人的 App 窗口**上,只有这个常驻的辅助进程能建一个悬在目标
/// 窗口之上的覆盖层。Forsion 自己的窗口画不到别人身上。
///
/// 三条纪律:
///  1. **绝不抢焦点、绝不吃事件** —— canBecomeKey=false + ignoresMouseEvents,与 AgentCursor 同款。
///     否则「后台操控」这个前提就没了。
///  2. **不做常驻动画** —— 上游刚修过「光标空闲期一直重绘」(c089b30/5943c16)。不做呼吸灯;只有亮起 0.2 s、
///     在想时降到 0.45(0.4 s)、淡出 0.4 s 这几段过渡期间才重绘,放完就停(协议 20)。不透明度画在内容上、
///     不动窗口的 alphaValue:check:overlay 只把 alpha > 0.5 的窗口算可见,0.45 那档用窗口 alpha 会被判成没光效。
///  3. **跟随窗口**:可见期间自己跑一个 8Hz 的 timer 拉 CGWindowList 的矩形(同步、便宜),几何没变
///     就什么都不做。窗口没了(拿不到矩形)直接熄灯。

/// 光效在最后一次动作后继续亮多久(秒)。短了会在连续动作之间闪烁,长了显得 agent 还在动。
/// 顶层常量而非 static:@MainActor 类型的 static 不能当非隔离上下文里的默认参数(Swift 6 会报错)。
private let highlightLingerSeconds: TimeInterval = 2.0
private let highlightFollowInterval: TimeInterval = 0.125

/// 覆盖层几何(光效与示意光标共用)。抽成顶层纯函数是为了可单测 —— 算错了不会报错,
/// 只会"光标/光效画在看不见的地方",而那种错误只在特定的多屏摆位下出现,人工点验抓不住。
enum OverlayGeometry {
    static func primaryHeight(of frames: [CGRect]) -> CGFloat {
        (frames.first { $0.origin == .zero } ?? frames.first)?.height ?? 0
    }

    /// 所有屏幕的并集(AppKit 坐标,主屏左下为原点)。覆盖层必须按它开,否则副屏上的点画在窗口之外。
    static func union(of screenFrames: [CGRect]) -> CGRect {
        screenFrames.reduce(CGRect.null) { $0.union($1) }
    }

    /// 全局 CG 点(左上原点,y 向下)→ 覆盖层内的画布坐标(窗口左上原点,y 向下)。
    ///
    /// 单显示器时 union=(0,0,W,H)、primaryHeight=H,结果**恒等于输入** —— 与只有主屏时的老行为一致。
    /// 多显示器时:副屏在主屏上方 → union.maxY > primaryHeight,y 要相应下移;副屏在左侧 →
    /// union.minX < 0,x 要相应右移。
    static func canvasPoint(_ point: CGPoint, union: CGRect, primaryHeight: CGFloat) -> CGPoint {
        CGPoint(x: point.x - union.minX, y: point.y + union.maxY - primaryHeight)
    }
}

@MainActor
final class AgentHighlight {
    static let shared = AgentHighlight()

    private var overlay: HighlightOverlayWindow?
    private var hideTask: Task<Void, Never>?
    private var followTimer: Timer?
    private var generation: UInt = 0
    private(set) var currentWindowId: UInt32 = 0
    private var currentFrame: CGRect = .zero
    /// 光标沿用边框每次跟随时拿到的窗口位置，窗口消失时传 nil。
    var onTargetFrame: ((UInt32, CGRect?) -> Void)?

    /// 光效外扩多少点(辉光要向外晕开,覆盖层比目标窗口大一圈)。
    private static let pad: CGFloat = 12

    /// 画法的状态(配色 + 不透明度过渡),SwiftUI 那边读它。
    let model = AgentHighlightModel()

    /// 点亮 / 续期(每次 act 调一次)。窗口矩形现查现用,调用方不必提供。
    /// turn = true(整轮模式):不按 linger 熄,亮度由 AgentOverlayTurn 按「动手 / 在想 / 结束」来定。
    /// turn = false(旧调用方,没有 runId):亮起 0.2 s,最后一次动作后 linger 秒淡出 0.4 s(以前是硬切)。
    func show(windowId: UInt32, turn: Bool = false, linger: TimeInterval = highlightLingerSeconds, now: Double = OverlayClock.now()) {
        guard let cgFrame = observe(windowId) else {
            // 新目标定位不到(窗口刚关、或是没有 CG 窗口的菜单根)。**不能默默返回** ——
            // 那会把光效留在上一个窗口上直到它自己的 linger 到期,等于指着错的窗口说"正在操作这里"。
            if currentWindowId != 0 { hide() }
            return
        }
        place(windowId: windowId, cgFrame: cgFrame)
        setLevel(HighlightScene.actingLevel, duration: HighlightScene.riseDuration, now: now)

        generation &+= 1
        let mine = generation
        hideTask?.cancel()
        hideTask = nil
        if !turn {
            hideTask = Task { @MainActor in
                try? await Task.sleep(for: .seconds(linger))
                guard !Task.isCancelled, mine == self.generation else { return }
                self.fadeOut()
            }
        }
        startFollowing()
    }

    /// 动手 1.0 / 在想 0.45。只在光效亮着时有意义。
    func setLevel(_ level: Double, duration: Double, now: Double = OverlayClock.now()) {
        guard overlay != nil else { return }
        model.update(now: now) { $0.level.set(level, at: now, duration: duration) }
    }

    /// 淡出 0.4 s,放完再收窗口(期间又来一次 show 就接着亮)。
    func fadeOut(now: Double = OverlayClock.now()) {
        guard overlay != nil else { return }
        generation &+= 1
        let mine = generation
        hideTask?.cancel()
        model.update(now: now) { $0.level.set(0, at: now, duration: HighlightScene.fadeDuration) }
        let delay = max(0, model.scene.level.end - now) + 0.05
        hideTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, mine == self.generation else { return }
            self.hide()
        }
    }

    func hide() {
        hideTask?.cancel()
        hideTask = nil
        followTimer?.invalidate()
        followTimer = nil
        generation &+= 1
        currentWindowId = 0
        currentFrame = .zero
        model.reset()
        guard let window = overlay else { return }
        window.orderOut(nil)
        window.contentView = nil
        window.close()
        overlay = nil
    }

    /// 摆位(不续期):show 与跟随 timer 共用。
    private func place(windowId: UInt32, cgFrame: CGRect) {
        guard cgFrame.width > 1, cgFrame.height > 1 else { return }
        let appKitFrame = AgentHighlight.toAppKit(cgFrame).insetBy(dx: -AgentHighlight.pad, dy: -AgentHighlight.pad)
        let window = ensureWindow()
        // 只有几何真变了才动窗口 —— 不变时 setFrame 也会触发一次重绘。
        if currentWindowId != windowId || !AgentHighlight.nearlyEqual(currentFrame, appKitFrame) {
            currentWindowId = windowId
            currentFrame = appKitFrame
            window.setFrame(appKitFrame, display: true, animate: false)
            // 拖动期间更快采样，几何一旦稳定就恢复原来的低频跟随。
            followTimer?.fireDate = Date(timeIntervalSinceNow: 1.0 / 30.0)
        }
        pinOverlay(window, above: windowId)
    }

    private func observe(_ id: UInt32) -> CGRect? {
        let frame = cgWindowBounds(windowId: id)
        onTargetFrame?(id, frame)
        return frame
    }

    private func startFollowing() {
        guard followTimer == nil else { return }
        let timer = Timer(timeInterval: highlightFollowInterval, repeats: true) { _ in
            Task { @MainActor in AgentHighlight.shared.followTick() }
        }
        // .common:拖窗口/滚动时主 runloop 进 tracking mode,default mode 的 timer 会整个停掉 ——
        // 而"用户拖窗口"恰好是最需要跟随的时刻。
        RunLoop.main.add(timer, forMode: .common)
        followTimer = timer
    }

    private func followTick() {
        let id = currentWindowId
        guard overlay != nil, id != 0 else {
            followTimer?.invalidate()
            followTimer = nil
            return
        }
        guard let cgFrame = observe(id) else {
            hide() // 窗口关了/最小化了,别把光效留在原地
            return
        }
        place(windowId: id, cgFrame: cgFrame)
    }

    var isVisible: Bool { overlay?.isVisible == true }

    private func ensureWindow() -> HighlightOverlayWindow {
        if let overlay { return overlay }
        let window = HighlightOverlayWindow(
            contentRect: .zero,
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )
        window.contentView = NSHostingView(rootView: HighlightView(inset: AgentHighlight.pad, model: model))
        overlay = window
        return window
    }

    /// CG 全局坐标(左上原点)→ AppKit 全局坐标(主屏左下原点)。
    /// 和光标一样，用原点在 (0,0) 的屏幕换算。
    /// 拆出纯函数版是为了可测:算错就是整块光效系统性偏移一个屏高,肉眼在单屏下还未必看得出来。
    nonisolated static func toAppKit(_ rect: CGRect, primaryHeight: CGFloat) -> CGRect {
        CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
    }

    static func toAppKit(_ rect: CGRect) -> CGRect {
        toAppKit(rect, primaryHeight: OverlayGeometry.primaryHeight(of: NSScreen.screens.map(\.frame)))
    }

    nonisolated static func nearlyEqual(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX - b.minX) < 0.5 && abs(a.minY - b.minY) < 0.5
            && abs(a.width - b.width) < 0.5 && abs(a.height - b.height) < 0.5
    }
}

/// 把叠层钉在 windowId 那扇窗口的正上方一层(光效与示意光标共用)。
///
/// 叠层跟目标同一个 window level,再跨进程 order(.above, relativeTo:):用户自己摆在目标上面的窗口照样盖住它,
/// 目标露出来的部分照常看得见(10-17 用户定「特效跟着窗口可见部分」;此前用 .floating / popUpMenu+1
/// 压在所有窗口之上,后台操作时光效和光标盖在用户的前台窗口上)。
/// ⚠️跨进程 order(.above, relativeTo:) **只在同一 level 内**起作用:以前判它「空操作」,是因为叠层当时在 .floating
/// (10-17 macOS 27 实测:同在 0 层时稳定夹在遮挡窗和目标之间)。
/// 目标 App 被激活后会压过叠层,所以光效跟随的每一拍都要重钉一次;没上屏(第一次)才 orderFrontRegardless 兜底。
@MainActor
func pinOverlay(_ window: NSWindow, above windowId: UInt32, layer: Int? = nil) {
    let level = NSWindow.Level(rawValue: layer ?? cgWindowLayer(windowId: windowId) ?? 0)
    if window.level != level { window.level = level }
    window.order(.above, relativeTo: Int(windowId))
    if !window.isVisible {
        window.orderFrontRegardless()
        window.order(.above, relativeTo: Int(windowId))
    }
}

/// 窗口所在的 window level(CGWindowList 的 kCGWindowLayer)。拿不到就 nil。
func cgWindowLayer(windowId: UInt32) -> Int? {
    guard let entries = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]],
        let entry = entries.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowId })
    else { return nil }
    return (entry[kCGWindowLayer as String] as? NSNumber)?.intValue
}

/// 按 CG 窗口号取窗口矩形(CG 全局坐标,左上原点)。
/// 顶层函数而非 Bridge 方法:AgentHighlight 是 @MainActor 单例,不该为了拿个矩形去持有 Bridge。
/// 只用 CGWindowList(同步、便宜),不碰 ScreenCaptureKit —— 8Hz 跟随经不起异步捕获那条路。
func cgWindowBounds(windowId: UInt32) -> CGRect? {
    // ⚠️别换回 CGWindowListCreateDescriptionFromArray:它对**别的进程**的窗口恒返回空数组
    // (实测同一个计算器 windowId,CreateDescriptionFromArray → count=0,
    //  CopyWindowInfo(.optionIncludingWindow) → count=1 且 bounds 正确)。
    // 这条曾让边缘光效整个功能静默失效 —— show() 在这里 return,窗口连建都没建。
    // ⚠️还要看 kCGWindowIsOnscreen:`.optionIncludingWindow` 连**最小化 / 已隐藏**的窗口也照给
    // bounds,拿它去摆光效 = 在目标已经不在屏上时,把光圈留在它原来的位置上闪。
    guard let entries = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]],
        let entry = entries.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowId }),
        (entry[kCGWindowIsOnscreen as String] as? Bool) == true,
        let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
        let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary)
    else { return nil }
    return bounds
}

/// 点击穿透、永不成为 key/main 的覆盖层。
private final class HighlightOverlayWindow: NSWindow {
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
        // level 和前后顺序都由 pinOverlay 按目标窗口现定(跟目标同层、紧贴其上),这里不设。
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
    }
}

/// 边缘光的状态(主线程):配色 + 不透明度过渡。过渡期间才让 TimelineView 跑,放完就停。
@Observable
@MainActor
final class AgentHighlightModel {
    private(set) var scene = HighlightScene()
    var palette = OverlayPalette.standard
    private(set) var isAnimating = false

    @ObservationIgnored private var settleTask: Task<Void, Never>?
    @ObservationIgnored private var settleGeneration: UInt = 0

    func update(now: Double = OverlayClock.now(), _ change: (inout HighlightScene) -> Void) {
        var next = scene
        change(&next)
        scene = next
        let end = scene.level.end
        isAnimating = end > now
        settleGeneration &+= 1
        settleTask?.cancel()
        settleTask = nil
        guard end > now else { return }
        let generation = settleGeneration
        settleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(end - now + 0.02))
            guard !Task.isCancelled, let self, generation == self.settleGeneration else { return }
            self.isAnimating = false
        }
    }

    func reset() {
        settleGeneration &+= 1
        settleTask?.cancel()
        settleTask = nil
        scene = HighlightScene()
        isAnimating = false
    }
}

/// 辉光边框:由外到内几道圆角描边,越外越淡(画法在 OverlayPaint.drawHighlight,和离屏测试同一份)。
/// 颜色跟配色走(缺省柔蓝),和示意光标同源,视觉上是同一个"agent 正在动手"的信号。
private struct HighlightView: View {
    let inset: CGFloat
    let model: AgentHighlightModel

    var body: some View {
        let scene = model.scene
        let palette = model.palette
        // ⚠️Canvas 里必须用到 timeline 的时刻(OverlayFrameBeat.mark),否则 SwiftUI 不逐帧重画,见 OverlayFrameBeat。
        TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: !model.isAnimating)) { timeline in
            Canvas { graphics, size in
                OverlayFrameBeat.highlight.mark(timeline.date)
                let opacity = scene.opacity(at: OverlayClock.now())
                graphics.withCGContext { ctx in
                    OverlayPaint.drawHighlight(ctx, size: size, inset: inset, palette: palette, opacity: opacity)
                }
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)
        }
    }
}
