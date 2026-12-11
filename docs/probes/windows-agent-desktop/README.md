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

## P3 同会话隐藏桌面的单实例

Windows Server 2022 x64 独享桌面。测试程序创建了一个临时 Windows 桌面对象，通过 `STARTUPINFO.lpDesktop` 把第二进程明确启动到该对象上。两份进程的 WTS 会话编号均为 2，线程桌面名分别为 `Default` 和新建名称。过程未切换系统输入桌面，结束时关闭所有夹具和临时桌面句柄。[完整原生回执](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48847335651) · [Win32 API](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-createdesktopw)

| 资源 | 同一桌面上的第二进程 | 同会话隐藏桌面上的第二进程 | 隐藏桌面的独立资源对照 |
| --- | --- | --- | --- |
| 会话本地 `Local\\` 互斥体 | 发现已有实例，找到原 HWND，原进程收到测试通知 | 发现已有实例，找不到原 HWND，退出 | 正常打开新窗口 |
| `Global\\` 互斥体 | 发现已有实例，找到原 HWND，原进程收到测试通知 | 发现已有实例，找不到原 HWND，退出 | 正常打开新窗口 |
| 独占文件句柄 | Win32 共享冲突 32 | 同样的共享冲突 32 | 正常打开新窗口 |
| Edge 158.0.4370.61，同一临时资料目录 | 启动进程退出 0，原桌面实际出现第二个本地文档 | 启动进程退出 21，观察 5.009 秒，两桌面均未出现该文档 | 新临时资料目录正常在隐藏桌面打开文档 |

Edge 两轮只使用独享运行器里的临时资料目录与自建 HTML。互斥体名称、文件和窗口标记每轮唯一。测试通知只能投递给 PID 与完整窗口题名均匹配的原测试进程。首轮也测到相同的隐藏桌面结果，后一轮补了 Edge 同桌面转交对照并确认全部清理。独立交互子会话的单实例行为仍待验。[首轮回执](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48846673673)

```powershell
gh workflow run cu-parity-windows.yml --repo Changan-Su/Tangu-Computer-Use --ref codex/qa-windows-agent-desktop-p3
```

运行产物 `windows-single-instance-receipts` 包含进程分别报告的桌面、会话、锁/消息响应和 Edge 两个桌面上的窗口标题；不会上传浏览器资料目录。

## P2 同会话隐藏桌面的输入

Windows Server 2022 Datacenter x64 build 20348 和 Server 2025 Datacenter x64 build 26100 各完成 22 项。两份自建 WinForms 进程分别运行在输入桌面与新建桌面。控制进程用同一个启动器选择其线程桌面，记录操作前后的两个夹具及系统输入桌面。[最终运行及两版 JSON 回执](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48850866163)

| 操作 | 控制端在目标所在的隐藏桌面 | 控制端在输入桌面 |
| --- | --- | --- |
| Post 按下和抬起 | 两版按钮各收到一次 Click | 指向隐藏目标时，Win32 无法从发送端核验 HWND 所有者，跳过。活动按钮的同桌面正对照在最终运行仅入队，先导 Server 2025 收到 Click |
| Post WM_CHAR | 两版文本均为「abc中文」 | 活动编辑框同样收到完整文本。向隐藏目标投递前未能核验 HWND |
| Post Ctrl+A | 四条消息均入队，实际插入普通 a，Ctrl 标志和选区均为零 | 活动编辑框结果相同 |
| Post Enter | 两版均触发默认按钮，编辑框没有 Enter 回执或换行 | 活动编辑框在最终运行收到 Enter 并插入 CRLF |
| UIA Invoke 与 SetValue | 两版均执行按钮回调和编辑框赋值 | 同活动桌面成功。两个跨桌面方向的 UIA 调用均抛出 ElementNotAvailableException (0x80040201)，两个夹具均无变化 |
| SendInput Unicode 标记 | 两版隐藏控制端均读到前台 HWND 为 0，活动夹具的 HWND 与 PID 无法从该桌面核验，因此跳过 | 两版均先确认自有活动窗口和编辑框焦点，2/2 事件入队，Q 进入活动夹具文本，隐藏夹具无变化 |

隐藏桌面 SendInput 本轮没有调用，因而没有对应 API 返回码。输入桌面在全部操作期间保持 Default。两轮结束均终止自建子进程并关闭临时桌面句柄。旧运行的 Windows Server 2022 在读取实时 JSON 快照时遇到共享冲突，修正探针读取后重跑成功。本轮只覆盖 WinForms，自建的其他框架和独立子会话仍待验。[先导回执](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48850348303)

```powershell
gh workflow run cu-parity-windows.yml --repo Changan-Su/Tangu-Computer-Use --ref codex/qa-windows-agent-desktop-p2
```

两份 `windows-hidden-input-*` artifact 包含每个操作的原生结果、两个夹具状态及桌面不变的回执。


## P6 MXC 官方 IsolationSession

一次性 Windows 11 Enterprise 25H2 ARM64，build 26200.9974。Runner 位于 Session 2 和 Default 输入桌面，同会话有 Explorer。微软 MXC v1.2.0 发布 ZIP 的 SHA-256 对应官方资产，ARM64 执行器的微软 Authenticode 验签有效。执行器运行 `--probe` 退出 0，报告 `probes.isolationSessionAvailable=true`。[发现回执](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48852653898) · [微软发布](https://github.com/microsoft/mxc/releases/tag/v1.2.0)

用微软文档的标准 one-shot `isolation_session` 配置。第一份合成程序进入 Session 1，第二份窗体夹具进入 Session 3。两份账户 SID 的哈希均不同于 runner。退出后分别核对夹具 PID 及对应 WTS 会话均已消失。同一轮 WTS 枚举新增了两个 `WTSListen` 记录，保留在回执中。[One-shot 实现](https://github.com/microsoft/mxc/blob/v1.2.0/docs/development/architecture/backends/isolation-session/oneshot.md) · [WTS 状态定义](https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/ne-wtsapi32-wts_connectstate_class)

| Session 3 内操作 | 夹具回执 |
| --- | --- |
| ARM64 Windows bridge | 源代码与主分支一致。`listRoots` 按自有 PID 找到 HWND，`look` 返回 320×185 图像，352 个采样像素匹配标记色 |
| PrintWindow(2) | API 成功，352 个采样像素匹配合成标记色 |
| UIA Invoke | 调用成功，实际按钮 Click 回调执行一次 |
| SendInput | 先确认隔离会话有 Default 输入桌面，再确认自有窗在前台且自有编辑框有焦点。2/2 事件成功，编辑框收到 Q |

最后一次复跑也确认了同样的 PrintWindow、UIA 和 SendInput 结果，两个实际工作负载会话和 PID 均已消失。[完整生产 helper 复跑](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48854759785)

第一份 GUI 回执、前台 HWND 和清理结果在原始数据中。只在独享 runner 使用自建夹具和标准配置，无应用数据和真实账号。未操作主机策略或开启功能开关。[原生 GUI 及生命周期回执](https://github.com/Changan-Su/Tangu-Computer-Use/actions/runs/48854356574)

```powershell
gh workflow run cu-parity-windows.yml --repo Changan-Su/Tangu-Computer-Use --ref codex/qa-windows-agent-desktop-p6
```

运行产物 `mxc-win11-arm-discovery` 包含签名与摘要、系统和会话信息，以及两个 one-shot 的标准输出、错误输出和清理回执。
