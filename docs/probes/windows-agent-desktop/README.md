# Windows 后台桌面探针 A0

[Windows 研究清单 #1166](https://github.com/Changan-Su/Forsion/issues/1166) 的 A0 项对比 `PrintWindow(hwnd, dc, 0)` 和 `PrintWindow(hwnd, dc, 2)`。本探针直接调用 Win32，测到的时间只包含 `PrintWindow` 调用。

当前产品已使用 `PW_RENDERFULLCONTENT`（2），并在需要时回退到 Windows Graphics Capture。[当前截图实现](https://github.com/Changan-Su/Tangu-Computer-Use/blob/7925354/native/windows/bridge-rs/src/capture.rs#L277)

## 独立进程对照

环境为独享 GitHub 托管 Windows Server 2022 Datacenter x64（20348.5870，镜像 `20261207.389.1`，1024 × 768）。Chrome 为 `158.0.8127.108`，Electron 为 `40.10.2`，WebView2 Runtime 为 `131.0.2903.86`。每格统计完全遮挡条件，耗时为单次 Win32 调用的中位数和最大值。[独立进程运行和原始截图](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48797820051)

| 夹具 | 标志 0 新鲜帧／实采帧 | 标志 0 耗时中位／最大 | 标志 2 新鲜帧／实采帧 | 标志 2 耗时中位／最大 |
| --- | ---: | ---: | ---: | ---: |
| Chrome | 12/24 | 2.01／3.52 ms | 12/24 | 17.65／19.84 ms |
| Electron | 0/24 | 1.78／1.84 ms | 0/24 | 14.48／17.98 ms |
| WebView2 | 0/12 | 2.38／2.46 ms | 24/24 | 18.30／20.35 ms |

Chrome 两种标志都各过一轮，失败轮返回同一张旧帧，计数始终不变。Electron 两种标志的每轮也都返回静止的旧帧。两种应用这些旧帧均可读出计数，API 仍报告成功。WebView2 的标志 2 两轮持续更新，最老的帧为 170 毫秒。标志 0 的有效轮，API 报告成功但没读出页面计数。另一次 WebView2 标志 0 在遮挡前未取得三个新鲜屏幕计数，当轮没有进入采样，作业因此退出 1。

### WebView2 补测

宿主等导航成功再公开窗口标题，然后通过无遮挡的屏幕像素验证页面确实在更新。同一环境中，新开进程重跑两轮，两种模式都完成了屏幕对照和遮挡采样。[补测运行和原始截图](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48798950861)

| 模式 | 完全遮挡的新鲜帧／实采帧 | 遮挡耗时中位／最大 |
| --- | ---: | ---: |
| 标志 0 | 0/24 | 2.37／6.87 ms |
| 标志 2 | 24/24 | 18.01／21.37 ms |

标志 0 两轮都只截到浅灰窗口内部，没有网页计数，24 次调用仍全部报告成功。标志 2 的遮挡帧最老为 190 毫秒。第一轮无遮挡的首张标志 2 截图是一次 2320.65 毫秒的同步调用，返回时的画面年龄为 142 毫秒。其余无遮挡标志 2 的 23 次调用都在 100 毫秒以内。

## 怎么量

- Chrome、Electron、WinForms WebView2 各开一个独立测试窗口和临时资料目录，加载同一个本地页面。页面每 100 毫秒尝试把系统时间编码成像素，并显示计数和 `visibilityState`。
- 每个应用跑两轮，分别先采 0 和先采 2。每轮的每种模式都重启独立进程和资料目录。先在无遮挡屏幕截图上确认三个新鲜计数，再用待测标志采 12 张无遮挡对照。用实色置顶窗口盖住目标后等 1.5 秒，再采 12 张。每次遮挡组的首尾都核对遮挡矩形、屏幕哨点像素和哨点命中的窗口。
- 截图必须能解码同一页的起止标记和 16 位计数器。报告保存每张的年龄和耗时。通过条件是首尾帧年龄均在 1 秒内，且该轮至少读到三个不同的新鲜计数。最终表另列新鲜帧总数。
- 保存首尾 PNG 和完整 `results.json`。夹具只在专用 GitHub 托管 Windows 运行器执行，测完关闭自建窗口和应用。

## 先导运行

同一应用进程轮换两种标志时，Chrome 和 Electron 的标志 0 第一次遮挡各取得 12/12 张新鲜帧，第二次均为 0/12；标志 2 两次均呈现旧帧。WebView2 的标志 2 两次遮挡均得 12/12 张新鲜帧，标志 0 连无遮挡的页面计数也未读出。作业退出码 1 来自 WebView2 首次无遮挡标志 2 的前两张图还没显示计数。后续使用独立进程和屏幕对照处理这两个变量。[先导运行和原始截图](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48796914624)

## 复跑

```powershell
gh workflow run cu-parity-windows.yml --repo Changan-Su/Tangu-Computer-Use --ref codex/windows-printwindow-live -f fixture=all
```

打开对应运行的 `windows-printwindow-observations` artifact。代码在 `scripts/windows-printwindow-probe/`。

这组测试覆盖普通、完全遮挡的同桌面窗口。Windows 11 客户端、隐藏桌面、最小化、WGC 和浏览器 GPU 开关仍待单独测量。
