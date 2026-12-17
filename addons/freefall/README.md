# Freefall · 语音操控 / Voice Control

## 安装

需要本机桌面版、已开启「插件拓展」和一份电脑操作 0.9.0 或以上版本。打开拓展开关后如有提示请重启。退出应用，解压拓展 ZIP 到 `~/.forsion/plugins/computer-use-freefall/`（开发版用 `~/.forsion-dev/plugins/`），和父插件同级。确认根目录有 manifest.json。在设置 → 插件 → 电脑操作 → 拓展启用 Freefall，关闭「只跑原版」。

## 桌面助手（macOS 14+）

在「被操控的窗口」点「启用桌面助手」，确认后保留此标签页。切到其他应用，轻按 ⌃⌥空格打开浮层输入问题，按住说话，松开后提问。点「连续对话」后每次停顿约 0.8 秒提交一句，转写完成再听下一句。按快捷键重新说、按 Esc 或点「停止」能打断。朗读按钮结束连续对话并播放回答。等待建议时移动鼠标、点击、滚动、输入或切走窗口会暂停或取消。已完成的操作不会撤销。

- 试试「指出保存」「点击取消」「向下滚动」。完整按钮文字匹配和滚动在 Mac 上处理。没有唯一匹配不会点击。蓝圈标记建议位置。点击和滚动都要在浮层确认，25 秒过期，执行前再次检查焦点和画面。画面有变化时请重新提问。
- 第一次看屏需要屏幕录制权限，执行操作还需要辅助功能权限。缺少权限时可以在系统设置里授权，然后关掉并重新启用桌面助手。按住说话和连续对话需要麦克风与可用的语音识别服务。转写、模型请求可能使用云端。请避开含隐私的窗口。
- 开放式问题会把当时的前台窗口截图、问题与上一轮简短上下文交给本机引擎的「辅助模型 → 图像识别」。确认操作后可更新画面再建议下一步，最多五步。返回纯文字时只显示回答。每次提问取景，未开启持续视频流。静默约 45 秒停止收音。
- 面板内手动录音仍会生成草稿。预演 `point 640 360` 等仅在面板内按画面像素标记。其他预演和指导使用文字模型。「执行」另行确认后启动普通 Tangu 任务，沿用本机权限，可使用其他工具。请先停止任务再停用父插件。关标签页、禁用或卸载拓展会结束桌面助手，并尝试停止本次面板任务。任务记录保留。

## English

Requires local Forsion Desktop with Plugin add-ons enabled and Computer Use 0.9.0 or newer. Quit and extract the independent ZIP to `~/.forsion/plugins/computer-use-freefall/` (dev uses `~/.forsion-dev/plugins/`). Enable it under Settings → Plugins → Computer Use → Add-ons with Original only off.

On macOS 14+, enable the companion in Controlled window and keep the tab open. Switch apps. Tap ⌃⌥Space to type or hold to speak. Live submits phrases after a pause and listens again after transcription. Silence ends capture after about 45 seconds. Interrupt with another hold, Esc or Stop. Read aloud ends Live. User input during planning or switching apps can cancel the suggestion.

Try “point to Save”, “click Cancel” or “scroll down”. These commands use local recognition. Check the blue marker and confirm each click or scroll within 25 seconds. A changed frame or focus invalidates the action. Screen Recording is required to see the window, Accessibility to act. Restart the companion after granting access. Voice requires microphone access and a working speech service. Speech may go to the cloud. Open questions share a snapshot of the foreground window, text and short prior context with the configured image recognition model. Avoid sensitive windows. Confirmed actions can refresh the snapshot for the next suggestion, up to five steps. Text responses are displayed without actions. This is turn-based, without a continuous video stream.

Manual panel dictation creates an editable draft. Panel preview uses frame pixels for coordinates and a text model for other questions. Run starts a separate ordinary Tangu task after confirmation. Stop it before disabling the parent. Closing the tab or disabling or removing the add-on releases the companion and requests cancellation of its panel task. Task history remains.

## Source / 来源

Adapted the companion, window capture, input takeover and push-to-talk patterns from [Freefall](https://github.com/walidboulanouar/freefall/tree/278430a88c15b3fb8279f67ef3a7539a5ffc8fe2/app/Sources/FreefallClient) (UI/Overlay.swift, Capture.swift, InputTap.swift, ClientSession.swift) and the v1 coordinate grammar. Uses the Forsion local engine. The upstream Python service is not required. [MIT license](LICENSE.freefall).
