# Windows 后台桌面探针 A0

[Windows 研究清单 #1166](https://github.com/Changan-Su/Forsion/issues/1166) 的 A0 项对比 `PrintWindow(hwnd, dc, 0)` 和 `PrintWindow(hwnd, dc, 2)`。本探针直接调用 Win32，测到的时间只包含 `PrintWindow` 调用。

当前产品已使用 `PW_RENDERFULLCONTENT`（2），并在需要时回退到 Windows Graphics Capture。[当前截图实现](https://github.com/Changan-Su/Tangu-Computer-Use/blob/7925354/native/windows/bridge-rs/src/capture.rs#L277)

## 怎么量

- Chrome、Electron、WinForms WebView2 各开一个独立测试窗口和临时资料目录，加载同一个本地页面。页面每 100 毫秒尝试把系统时间编码成像素，并显示计数和 `visibilityState`。
- 每个应用跑两轮，分别先采 0 和先采 2。每轮的每种模式都重启独立进程和资料目录。先在无遮挡屏幕截图上确认三个新鲜计数，再用待测标志采 12 张无遮挡对照。用实色置顶窗口盖住目标后等 1.5 秒，再采 12 张。每次遮挡组的首尾都核对遮挡矩形、屏幕哨点像素和哨点命中的窗口。
- 截图必须能解码同一页的起止标记和 16 位计数器。报告保存每张的年龄和耗时。通过条件是首尾帧年龄均在 1 秒内，且该轮至少读到三个不同的新鲜计数。最终表另列新鲜帧总数。
- 保存首尾 PNG 和完整 `results.json`。夹具只在专用 GitHub 托管 Windows 运行器执行，测完关闭自建窗口和应用。

## 先导运行

同一应用进程轮换两种标志时，Chrome 和 Electron 的标志 0 第一次遮挡各取得 12/12 张新鲜帧，第二次均为 0/12；标志 2 两次均呈现旧帧。WebView2 的标志 2 两次遮挡均得 12/12 张新鲜帧，标志 0 连无遮挡的页面计数也未读出。作业退出码 1 来自 WebView2 首次无遮挡标志 2 的前两张图还没显示计数。后续使用独立进程和屏幕对照处理这两个变量。[先导运行和原始截图](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48796914624)

## 复跑

```powershell
gh workflow run cu-parity-windows.yml --repo Changan-Su/Tangu-Computer-Use --ref codex/windows-printwindow-live
```

打开对应运行的 `windows-printwindow-observations` artifact。代码在 `scripts/windows-printwindow-probe/`。
