# Freefall · 语音操控 / Voice Control

## 试用

需要本机桌面版、已开启「插件拓展」和电脑操作 0.10.0 或以上版本。退出应用，把拓展 ZIP 解压到 `~/.forsion/plugins/computer-use-freefall/`（开发版用 `~/.forsion-dev/plugins/`），与父插件同级。在设置 → 插件 → 电脑操作 → 拓展启用 Freefall，关闭「只跑原版」。

1. macOS 14+ 在「被操控的窗口」点「启用桌面助手」，保留标签页，切到目标应用。轻按 ⌃⌥空格，点 **Live**。第一次使用要允许麦克风和屏幕录制，授权后重新打开浮层。
2. 在原生浮层中输入自己的 Gemini API 密钥，点「开始 Live」。需要有 Gemini Live Duplex 1 使用权限。密钥只用于本次连接。语音和当前窗口 JPEG 会持续发给 Google，可产生费用，请避开私密窗口。此连接独立于 Forsion 模型设置和额度。
3. 直接说话。模型可以边听边回应。试试「帮我指出保存按钮」，再插话纠正目标。蓝圈显示建议位置，点击与滚动需点浮层按钮逐次确认。画面变化会使确认失效。插话清除待播音频和待确认建议。自己在共享窗口打字或滚动时，旧建议会撤销，对话继续。已发出的操作无法撤回。
4. 点「停止」、按 Esc 或切窗结束。连接中断、麦克风或取景失败时停止共享。每次连接最多十分钟。关闭标签页、停用或卸载拓展会释放助手。模型主要针对英语优化，中文识别和对话表现可能不同。

「分句」沿用 Forsion 听写服务和图像识别模型，停顿后逐句处理。按住快捷键可以单次提问。输入「指出保存」「点击取消」「向下滚动」走 Mac 本地文字定位和滚动预演。没有唯一匹配不会点击。面板中的「执行」仍是独立 Tangu 任务，使用常规工具权限。关闭父插件前请先停止该任务。

## Try it

Requires local Forsion Desktop with Plugin add-ons enabled and Computer Use 0.10.0 or newer. Quit and extract the separate ZIP to `~/.forsion/plugins/computer-use-freefall/` (dev uses `~/.forsion-dev/plugins/`). Enable under Settings → Plugins → Computer Use → Add-ons, with Original only off.

On macOS 14+, enable the companion in Controlled window. Leave the tab open, switch apps, tap ⌃⌥Space and select **Live**. Grant microphone and Screen Recording access and reopen if prompted. Enter your own Gemini API key in the native overlay and choose Start Live. The key is used for this connection only. Requires Gemini Live Duplex 1 access, independent of your Forsion subscription. Microphone audio and images of this window stream continuously to Google. Charges may apply. Avoid sensitive windows.

Talk and interrupt while the model speaks. Ask it to point out a control. Clicks and scrolls require Accessibility and individual confirmation. Interrupting clears queued audio and pending suggestions. Typing or scrolling in the shared window dismisses pending suggestions while keeping the conversation open. Completed input cannot be undone. Esc, Stop, switching windows, connection or media failure, closing the view and disabling or removing the add-on end sharing. Each session lasts up to ten minutes. The model is optimized for English.

Phrases uses Forsion dictation and vision after pauses. Hold ⌃⌥Space for a single request. Typed “point to Save”, “click Cancel” and “scroll down” work locally. Run in the panel starts a regular Tangu task with its usual permissions. Stop that task before disabling the parent.

## Source / 来源

Adapted from [Freefall Live](https://github.com/walidboulanouar/freefall/tree/278430a88c15b3fb8279f67ef3a7539a5ffc8fe2/src/freefall/live) (interactions.py and agent.py), its macOS client (UI/Overlay.swift, Capture.swift, InputTap.swift and ClientSession.swift) and v1 coordinate grammar. [MIT license](LICENSE.freefall). The native helper uses [Gemini Live Interactions](https://aistudio.google.com/docs/live-api/live-interactions) directly with 16 kHz PCM input, 24 kHz playback and up to one numbered JPEG per second. The Python service is unnecessary.
