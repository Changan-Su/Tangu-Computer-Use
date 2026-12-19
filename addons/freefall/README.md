# Freefall · 语音操控 / Voice Control

## 试用

需要本机桌面版、已开启「插件拓展」和电脑操作 0.10.0 或以上版本。退出应用，把拓展 ZIP 解压到 `~/.forsion/plugins/computer-use-freefall/`（开发版用 `~/.forsion-dev/plugins/`），与父插件同级。在设置 → 插件 → 电脑操作 → 拓展启用 Freefall，关闭「只跑原版」。

1. macOS 14+：左栏点「Freefall」空间（或在命令面板搜「Freefall」，选「打开 Freefall 语音操控」），打开「桌面助手」开关，确认框里点「启用」。之后切到别的空间也一直开着，关掉开关或退出 Forsion 才停；下次启动要再打开一次。语音任务用的模型、语音识别模型和审批档位也在这一页改。第一次使用要允许麦克风、辅助功能和屏幕录制。Forsion 版本较旧、没有这个空间时，照旧在「被操控的窗口」顶部点「启用桌面助手」，并保留那个标签页。「最近任务」只记这次启动以来的语音任务，存在内存里；停用再启用这个拓展后列表会清空。空间只在主窗口里能用，在新窗口里打开会提示回主窗口。
2. **说完就做**（缺省）：按住 ⌃⌥空格说一句，松开就开始；或轻按 ⌃⌥空格，在屏幕顶部的输入条里打字，回车开始。Forsion 从你按下时（打字时是回车那一刻）最前面的那个应用开始，需要时也会在屏幕上别的应用里点击和输入，进度显示在顶部的小条上。
3. 第一次会在 Forsion 里请你同意一次。之后，发送、删除、付款、输入密码、看不清目标的那一步，都先在浮层上问你：只认你自己点的「允许」，出现后 0.6 秒内的点击不算；Forsion 里的卡片只能拒绝。设置里关掉「Freefall 说完就做：允许直接操作」即撤销同意，之后每一步按你的审批设置在 Forsion 里问。
4. 再说一句就改口，旧任务先停下。说「向下滚动」「向上滚动」直接滚动当前窗口。你自己动鼠标或键盘时任务会停在这一步，浮层上点「继续」或再说一句接着做。说「停止」、连按两下 Esc 或点停止键结束；每个任务最长 10 分钟。
5. **只指导**：输入条右侧的小开关切换。只在当前窗口标出该点哪里；「点这里」要你自己点，且只发这一次点击。
6. **语音通话里的实时操控**（需要新版 Forsion）：在会话里打语音通话，通话小窗里打开「实时操控」（桌面助手要先开着，否则开关是灰的）。之后在通话里说要在电脑上做的事，小窗收起，进度显示在顶部的小条上，用这段对话的模型（不是 Freefall 的语音任务模型）和 Freefall 空间里选的审批档位；同意卡和审批卡出在这次通话的会话里。说「不对，换成…」改口，说「停」停下；挂断通话也会停下。开关每通电话都要重新打开。

语音经 Forsion 听写服务转写，用 Freefall 空间里选的「语音识别模型」（留空跟随桌面的语音识别设置；选的模型用不了时直接报错，不换别的模型）。说完就做的任务用设置里的「Freefall 语音任务模型」（留空用目录里的 DS 4.1 Flash 1214，没有就用 Forsion 缺省模型）；只指导时，当前窗口的截图交给 Forsion 的图像识别模型。面板里的「执行…」是一个普通的 Tangu 任务，按常规工具权限问你。关闭父插件前请先停止任务。

## Try it

Requires local Forsion Desktop with Plugin add-ons enabled and Computer Use 0.10.0 or newer. Quit and extract the separate ZIP to `~/.forsion/plugins/computer-use-freefall/` (dev uses `~/.forsion-dev/plugins/`). Enable under Settings → Plugins → Computer Use → Add-ons, with Original only off.

On macOS 14+, open the Freefall Space in the sidebar (or search “Freefall” in the command palette and choose Open Freefall Voice Control), turn on Desktop companion, then choose Enable. It stays on when you switch Spaces and stops when you turn it off or quit Forsion; turn it on again after the next launch. The model for voice tasks, the speech recognition model and the approval level are set on the same page. The first time, allow microphone, Accessibility and Screen Recording. On older Forsion versions without this Space, choose Enable companion at the top of the Controlled window and leave that tab open. Recent tasks lists only this launch's voice tasks, kept in memory; it is cleared when you turn this add-on off and on again. The Space works only in the main window; opened in a new window, it points you back there.

**Act** (default): hold ⌃⌥Space, say what to do and release. Or tap ⌃⌥Space, type in the bar at the top of the screen and press Return. Forsion starts in the app that was in front when you pressed the key (for typing, when you pressed Return) and, when needed, clicks and types in other apps on the screen too. Progress shows in the small bar at the top.

Forsion asks for your consent once. After that, the bar asks you first before sending, deleting, paying, entering a password, or acting on a target it cannot identify. Only your own click on Allow counts, and not within 0.6 s of the question appearing. The card in Forsion can only decline. Turn off “Freefall act: allow acting directly” in settings to withdraw consent; each step then asks in Forsion under your approval setting.

Say it again to change course: the old task stops first. “Scroll down” and “scroll up” scroll the current window directly. If you use the mouse or keyboard yourself, the task waits at that step; click Continue on the bar or say something new. Say “stop”, press Esc twice or use the stop key to end. A task runs for up to 10 minutes.

**Guide only** (the small switch in the bar) marks where to click in the current window. Click here sends that one click only after your own click.

**Live control in voice calls** (newer Forsion): start a voice call in a chat and turn on Live control in the call window (the companion must be on, otherwise the switch is greyed out). Then ask for things to do on the computer in the call: the call window tucks away and progress shows on the bar at the top, using that chat's model (not the Freefall voice task model) and the approval level chosen in the Freefall Space; consent and approval cards show in the call's chat. Say "no, make it …" to change course, "stop" to stop; hanging up stops it too. The switch is off again in every new call.

Speech is transcribed by Forsion dictation with the speech recognition model chosen in the Freefall Space (empty = the desktop speech recognition setting; a chosen model that does not work fails instead of falling back to another). Act tasks use the “Freefall voice task model” setting (empty = DS 4.1 Flash 1214 when the catalog has it, otherwise the Forsion default model). Guide only sends a picture of the current window to Forsion's vision model. Run… in the panel starts a regular Tangu task with its usual permissions. Stop it before disabling the parent.

## Source / 来源

Adapted from [Freefall Live](https://github.com/walidboulanouar/freefall/tree/278430a88c15b3fb8279f67ef3a7539a5ffc8fe2/src/freefall/live) (interactions.py and agent.py), its macOS client (UI/Overlay.swift, Capture.swift, InputTap.swift and ClientSession.swift) and v1 coordinate grammar. [MIT license](LICENSE.freefall).
