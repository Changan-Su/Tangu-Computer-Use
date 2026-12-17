# Freefall · 语音操控 / Voice Control

电脑操作的可选拓展，要求 **Tangu Computer Use ≥ 0.8.0** 和已开启「插件拓展」的 Forsion 桌面本机引擎。先在设置的高级实验选项中开启插件拓展，按提示重启。没有该开关的旧宿主不能加载此包。

1. 退出 Forsion，先确认已有兼容版本的父插件。不要同时安装两份同 ID 的电脑操作。正式环境插件目录是 `~/.forsion/plugins/`，开发版是 `~/.forsion-dev/plugins/`。
2. 将 Freefall ZIP 内容解压至插件目录下独立的 `computer-use-freefall/`，确保该目录直接含 `manifest.json`、`main.js`。不要放进父插件。启动 Forsion，在设置 → 插件 → 电脑操作 → 拓展中启用 Freefall，关闭「只跑原版」。
3. 在命令面板搜索 Freefall，或打开「被操控的窗口」。按住按钮或聚焦按钮后按住空格，最长 45 秒，松开后检查和修改指令。可直接打字。语音使用当前桌面语音识别服务，可能上传给所选云端服务。允许麦克风后首次按键若已松开，请重新按住。
4. 预演 `click 640 360`、`double X Y`、`move X Y`、`point X Y "说明"` 只在本地解析截图像素，有实时画面时短暂标记。其他预演和指导仅把文字发给内联模型，不看屏幕、不操作。执行会再次确认模型和原文，创建常规本机 Tangu 任务，可用桌面及其他工具，沿用任务权限和审批。打开任务处理审批。停止仅针对这次任务，不会撤销已完成的操作。
5. macOS 14+ 可单独启用 ⌃⌥空格。保持视图打开，按住快捷键时读取前台应用名并录音，名称显示在可编辑草稿里。若快捷键被占用或不可用，使用面板按钮。视图关闭、停用、切换「只跑原版」或卸载会丢弃草稿、释放录音和快捷键并请求停止本次任务。强退、引擎断连或同时停用父插件时，请在 Tangu 确认任务状态。卸载不会删除任务记录，也不会卸载父插件。

## English

Requires local Forsion Desktop with experimental Plugin add-ons enabled (restart if prompted) and one copy of Computer Use 0.8.0 or newer. Quit the app. Extract the ZIP directly into `~/.forsion/plugins/computer-use-freefall/` (`~/.forsion-dev/plugins/` for dev), next to the parent. Enable it under Settings → Plugins → Computer Use → Add-ons and turn off Original only. Search the command palette for Freefall or open Controlled window.

Hold the button or focus it and hold Space for up to 45 seconds. Release to edit. Speech uses the desktop ASR slot, which may be cloud-based. On macOS 14+, optionally enable ⌃⌥Space while this view stays open. It includes the foreground app name in the draft. Typing and the local button work without the shortcut.

Preview parses the coordinate examples above locally, in frame pixels. Other previews and guides send text only to the inline model. Run confirms the exact text and model before starting a normal local Tangu task with regular permissions, desktop and other tools. Open task for approvals. Stop targets this task only and cannot undo previous actions. Closing the view or disabling/removing Freefall drops the draft, releases recording and the shortcut and requests cancellation. Check Tangu after a forced quit, disconnect or parent shutdown. Task history and the parent persist.

## 来源 / Provenance

基于 [Freefall](https://github.com/walidboulanouar/freefall/tree/278430a88c15b3fb8279f67ef3a7539a5ffc8fe2) 的交互与指令格式移植。独立打包，不启动原版 Python 服务。
Adapted the push-to-talk flow, dry-run and guide modes and a subset of the frame-coordinate grammar from Freefall v1 (`src/freefall/commands.py`, `src/freefall/audio/voice.py` and the protocol schema). Uses Forsion ASR and Tangu tasks. No upstream Python brain, full wire compatibility or always-on voice session. See [MIT attribution](LICENSE.freefall).
