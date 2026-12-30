# Tangu Computer Use

Let a Forsion agent **observe and control desktop apps** on macOS, Windows and Linux — see the screen,
click, type, scroll, and wait for UI changes — through the accessibility tree + OCR + screenshots.
A **Forsion 捆绑包**: one directory that carries the engine plugin (12 tools), a companion skill, and a
desktop view that shows the window being controlled. [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) is the primary
Computer Use upstream. On macOS, this branch uses it to read and capture windows,
click and drag in the background, scroll, type text and press keys. See
[UPSTREAM.md](UPSTREAM.md) for the pinned version, local safeguards and update commands.

这个分支在 macOS 上用 DeepSeek Harness 读取窗口、截图、后台点击、拖动、滚动、打字和按键。
打字和回车分开处理。目标窗口、输入框或选区变化时，先重新观察。前台接管、语音喊停和发送确认仍由 Tangu 管理。

> macOS 14+ (Swift helper), Windows (Rust UIA helper), Linux (Rust AT-SPI2/X11 helper).
> On macOS the helper needs Accessibility + Screen Recording; the other platforms need no system grant.

## Install

**It ships inside Forsion Desktop (0.5.0+).** Nothing to install: the desktop seeds this bundle into
`<home>/plugins/tangu-computer-use/` on startup (replacing it only when the shipped version is newer, never
downgrading a copy you installed yourself), and it appears under **设置 → 插件** as 「内置」 with no uninstall
button — turn the **电脑操作** switch off if you do not want it. The native helper still installs itself the
first time a tool runs, and reinstalls itself when an update ships a newer helper (the binary rides along in
the bundle, so this works offline). No terminal required.

macOS will ask you to grant **Accessibility** and **Screen Recording** to *Tangu Computer Use*
in System Settings → Privacy & Security — the agent opens the right pane for you, but only you can
flip the switch. The agent cannot see or touch anything until you do.
Since v0.5.0 the helper installs to `~/Applications` unless a writable `/Applications` copy already
exists — **no administrator password needed**.

The CLI is still there for repairs and for scripting:

```bash
tangu computer-use doctor     # check helper / Accessibility / Screen Recording / macOS version
tangu computer-use setup      # force a reinstall of the helper
tangu computer-use stop       # stop the helper
```

### Developer loop (iterating on this bundle alone)

```bash
npm install && npm run build     # 引擎入口必须先构建出来
sh install.sh dev                # → ~/.forsion-dev/plugins/tangu-computer-use   (prod = ~/.forsion)
```

> 0.2.0 起不再走 `tangu install`:仓根已没有 `tangu-plugin.json`,引擎侧内容在 `tangu-plugins/computer-use/`。
> 若你装过 0.1.x,`<home>/tangu/plugins/` 或 `~/.tangu/plugins/` 里那份要删掉——同一个插件 id 会重复装载,
> `install.sh` 会把它们列出来。

### Release / 发布

Bump `version` in both `package.json` and `manifest.json`, add a CHANGELOG entry, then push a `v<version>` tag.
`.github/workflows/release.yml` builds every native helper, runs the checks, verifies the package contents
(`node scripts/verify-package.mjs`), attaches the helpers and the `.tgz` to the GitHub Release, and publishes the
`.tgz` to npm through trusted publishing (no npm token is stored anywhere). Running the workflow by hand is a dry
run: it builds and verifies, but creates no release and publishes nothing. The macOS helper is signed with the
release certificate from the secrets `CU_SIGNING_P12` (base64 of the `.p12`) and `CU_SIGNING_P12_PASSWORD`; the
workflow fails without them rather than shipping an ad-hoc helper.

Forsion Desktop picks a new version up in two ways. Running desktops check npm in the background, download the
new version, and switch to it on the next launch. New desktop builds bundle it: Dependabot opens a PR that bumps
the pinned version in `Forsion-Genesis/desktop`. A copy is only replaced when the version number is higher, so
forgetting the bump means the update silently never lands. Declare `minAppVersion` in `manifest.json` whenever a
version needs a newer desktop; older desktops then skip it instead of loading something they cannot run.

**First publish (once).** npm only lets you register a trusted publisher for a package that already exists. Run these commands from the repository root at the matching tag, replacing `<version>` with the release version.

```bash
gh release download v<version> -R Changan-Su/Tangu-Computer-Use -p 'forsion-tangu-computer-use-*.tgz'
npm publish forsion-tangu-computer-use-<version>.tgz --access public && node .release/sync-mirror.mjs <version> forsion-tangu-computer-use-<version>.tgz
```

The mirror can lag by several minutes. If verification fails after publication, run only
`node .release/sync-mirror.mjs <version> forsion-tangu-computer-use-<version>.tgz` from that checkout.
For automated releases retry the failed `verify-mirror` job alone.

Then on npmjs.com open the package → Settings → Trusted publishing → GitHub Actions, with owner `Changan-Su`,
repository `Tangu-Computer-Use`, workflow `release.yml` (or `npm trust github @forsion/tangu-computer-use
--repo Changan-Su/Tangu-Computer-Use --file release.yml --allow-publish` with a current npm 11). Every later tag publishes by itself.

发版 = 两处 version 一起升 + CHANGELOG + 推 `v<version>` tag,CI 构建全部 helper、校验包内容、挂 Release、经 trusted
publishing 发 npm(仓库里没有 npm 令牌)。桌面端两路拿到新版:在跑的桌面后台从 npm 下载、下次启动换上;新桌面版由
Dependabot 提 PR 升级内置版本。首个版本需在对应标签的仓库根目录按上面两条命令人工发一次,再到 npm 包设置里登记 trusted publisher。

## What's in the bundle

| path | what the host does with it |
|---|---|
| `manifest.json` + `main.js` | 桌面插件:注册视图 `plugin:tangu-computer-use:live`(被操控窗口的实时画面) |
| `skills/computer-use/SKILL.md` | 配套技能:工具循环、后台优先、上 Agent Desk、不可逆动作的确认规则 |
| `tangu-plugins/computer-use/` | 引擎插件:12 个工具 + `tangu computer-use` 子命令 |
| `native/`, `scripts/`, `prebuilt/` | 三平台原生 helper 与它的构建/安装脚本 |

## Tools

### Jev experimental acceleration / Jev 实验加速（macOS 和 Windows）

**Where:** Settings → **Computer Use** (AI group, right after Browser control). Searching settings for
"Jev" lands there too. Enable **Jev experimental acceleration** and enter the
**Jev API URL** and **Jev API key**. The default URL is `https://api.typesafe.ai/v1/systemone`; a service
origin or `/v1` base is also accepted. Use a TypeSafe-compatible endpoint, not an OpenAI chat endpoint.
The key is stored in the local plugin configuration; hosts supporting `secret:true` mask the input.
Never paste it into chat. Target-window element labels are sent to the configured service; Auto and
Visual Box modes also send screenshots (fill text is not part of a targeting request, but can appear in
a later screenshot).

**位置：**设置 → **电脑操作**（AI 分组，紧挨「浏览器控制」）；在设置里搜「Jev」也能直达。
开启「Jev 实验加速」，填写「Jev API 地址」和「Jev API 密钥」。默认地址 `https://api.typesafe.ai/v1/systemone`，
也接受服务根地址或 `/v1` 基址；需兼容 TypeSafe 协议，不是 OpenAI 聊天接口。密钥随本机插件配置保存，
支持 `secret:true` 的宿主以密码框显示，不要把密钥填进聊天。开启后元素标签会发送到配置的服务；
自动和视觉模式还会发送截图（待填文字不进定位请求，但可能出现在之后的截图里）。

**Division of labour.** The main model plans; Jev executes and judges. The model passes up to eight
steps (`click`, `double_click`, `fill`, `type`, `key`, `scroll`), each with the `target` and an `expect`
— what the window shows once that step worked. `type` clicks its target (when given) and types at the
caret, so it works on canvas, CEF and web fields where `fill` is refused, and may press keys such as
`["return"]` right after the text; `key` sends keys such as `["return"]` (after clicking its target when given); `scroll` names the list and an `until`, and Jev scrolls it (three quarters of the
list per wheel, short wheels once part of the item shows, at most `maxScrolls` times: 12 by default,
up to 30) until `until` is fully in view,
checking every frame itself. For every step Jev locates the target on a fresh observation (accessibility
candidates first in Auto, a visual Box otherwise), the shared `act_ui` executor sends the input, and Jev
compares before/after screenshots against `expect`. A canvas click the native layer cannot confirm is
therefore still confirmed when the screen shows the expected result, and the run moves on.

**分工：**主模型布置任务，Jev 负责点和看。一次最多八步（单击、双击、填写、打字、按键、滚动），每步写清目标和
`expect`（这一步成功后窗口应当是什么样）。打字先点目标（给了的话）再在光标处输入，自绘 / CEF / 网页输入框也能用；
打完字可以紧接着按键（比如 `["return"]`）；按键发 `["return"]` 这类键，给了目标就先点它；
滚动写明是哪个列表和 `until`（要滚到能看见什么），Jev 每次滚四分之三个列表、露出一部分后改小步，最多 `maxScrolls` 次（缺省 12，最多 30），
每滚一次自己看一眼，看全了就停。每一步 Jev 在新截图上定位（自动模式先试无障碍元素，否则视觉 Box），
由与 `act_ui` 同一个执行器发出输入，再拿前后两张截图对照 `expect` 判断成没成。自绘界面的点击原生层确认不了，
只要画面出现了预期结果就算确认，接着做下一步。

`jev_ui({root:"@r1", mode:"auto", steps:[{action:"click", target:"「每日推荐」 card", expect:"The daily songs list is open"}, {action:"double_click", target:"Song row 03", expect:"Row 03 shows the playing icon"}]})`

`jev_ui({root:"@r1", steps:[{action:"scroll", target:"the liked songs list", until:"the row numbered 18"}, {action:"double_click", target:"the title text of row 18", expect:"Row 18 shows the playing icon"}]})`

- **Thresholds:** *Jev minimum confidence* in settings (default 0.55) is how sure Jev must be that the
  target is on screen (its visibility answer). The `expect` check never goes below 0.8, because a false
  confirmation carries on on the wrong screen. Box confidence measures how tightly the box fits, not
  whether it is the right element, so it only has a 0.5 floor against broken boxes; accessibility element
  choice keeps 0.75. Calibration on the self-drawn apps (real API, 3 runs, 127 targets, 57 before/after
  pairs; `scripts/jev-calibrate.mjs`): right targets scored visibility 0.59–0.97 (lowest: an icon-only back
  arrow) and every accepted box landed on the right element; absent targets ≤ 0.08 — except a look-alike
  elsewhere on the screen (the list header's cover when asked for the home page card), which scored ~0.8
  and no threshold separates. Right results 0.94–0.99. A loose `expect` ("the header is Sakura") passed on
  the chat with *Sakura 樱花* (0.99); worded "the header reads exactly Sakura (not Saku, not Sakura 樱花)"
  it scored 0.01 while the right chat stayed at 0.97–0.98, so the skill tells the main model to word
  `expect` that way. Fixture numbers, not a guarantee for every app.
- **Step status:** `confirmed` (`confirmedBy: native | visual`), `uncertain` (no `expect` and the native
  outcome is unknown), `unverified` (`expect` not seen within 4 s, or a scroll that never brought `until`
  into view: `stopReason` `max_scrolls` / `no_change`), `failed`. The run stops at the first
  step that is not confirmed; later steps are reported as not attempted. Inputs are never retried.
- **Coordinates:** `point` is in Jev's own capture (`capture` gives its size); `pointFraction` and `box`
  are fractions of the window, comparable with any other screenshot of it.
- **Limits:** 20 s plus 20 s per step, a scroll step counting twice (at most 170 s); stale observations
  (>5 s), window changes, ambiguity and cancellation stop the run. `double_click`, `type`, `key` and
  `scroll` need Auto or Vision mode. `fill` stays an atomic setText on native editable elements; `type`
  never clears a field, it only types at the caret. Drag and cross-window transitions use the existing
  tools. Normal host tool permissions apply.
- `preview:true` locates one step without input. Jev and `act_ui` share the executor and the foreground
  policy; `foregroundTaken:false` is not a Jev-only limitation.

- **阈值：**设置里的「Jev 最低置信度」（默认 0.55）管 Jev 有多确定目标就在画面上。`expect` 的判断至少按 0.8 判，
  因为确认错了会在错的画面上接着做。Box 置信度说的是框贴得紧不紧、不是找没找对，只设 0.5 的下限挡坏框；
  无障碍元素选择保持 0.75。替身 App 上的标定（真 API，3 次、127 个目标、57 对前后截图，`scripts/jev-calibrate.mjs`）：
  找对的目标可见性 0.59–0.97（最低的是纯图标的返回箭头），接受的框全部落在对的元素上；不存在的目标 ≤ 0.08 ——
  只有画面别处的「长得像的」例外（在列表页要首页卡片，列表头的封面拿到 ~0.8），这种阈值分不开。结果对的 0.94–0.99。
  写得松的 `expect`（「顶部标题是 Sakura」）在 *Sakura 樱花* 的聊天上也过了（0.99）；写成「标题恰好是 Sakura
  （不是 Saku，也不是 Sakura 樱花）」就降到 0.01，对的那个仍是 0.97–0.98，所以技能里让主模型这样写。
  这是替身上的数，不是对所有应用的保证。
- **每步状态：**`confirmed`（`confirmedBy` 为 `native` 原生确认 / `visual` 画面确认）、`uncertain`（没写 `expect`
  且原生层不确定）、`unverified`（4 秒内没看到 `expect`，或滚动没把 `until` 滚出来：`stopReason` 为
  `max_scrolls` / `no_change`）、`failed`。遇到第一个没确认的步骤就停，
  后面的步骤记为「未尝试」；输入从不自动重试。
- **坐标：**`point` 是 Jev 那张截图里的像素（尺寸见 `capture`）；`pointFraction` 与 `box` 是占窗口的比例，
  可以和这扇窗口的任何截图对照。
- **限制：**20 秒加每步 20 秒，滚动那步算两步（最多 170 秒）；画面超过 5 秒、窗口变化、有歧义、被取消都会停。
  双击、打字、按键、滚动需要自动或视觉模式。填写仍只对原生可编辑控件整段写入；打字只在光标处输入、不会清空输入框。
  拖动、跨窗口走原工具。
  输入沿用宿主审批，优先在后台完成。`preview:true` 只定位一步、不发输入。

Ask: **“Use Jev: open the daily recommendations and play the third song. Report each step.”**
可以对 Agent 说：**「用 Jev 打开每日推荐，播放第三首，逐步告诉我结果。」**说「用 Jev 预览定位，不要点击」只测一个目标。

**Checks / 台架**
- `npm run check:jev` — API, geometry, verification, cancellation and progress against fixture responses.
- `node scripts/windows-jev.check.mjs` — after building the plugin, exercise the registered Windows tool with a synthetic window and a loopback endpoint.
- `PI_COMPUTER_USE_HELPER_APP_PATH=<authorized.app> PI_CU_SOCKET_PATH=<isolated.sock> node scripts/jev-native.check.mjs`
  — real macOS capture/input against a local HTTP oracle, without replacing the installed helper.
  `JEV_SETTINGS_FILE=<Forsion config.json>` opts into the configured real API (only synthetic fixture
  screenshots/labels are sent).
- `JEV_SETTINGS_FILE=<Forsion config.json> node scripts/jev-calibrate.mjs <out-dir>` — screenshots only,
  **no input**: asks the real API to locate present, near-duplicate and absent targets in the self-drawn
  Melody / Chatter apps and to judge before/after pairs, then tabulates wrong clicks and needless stops
  for each threshold from 0.50 to 0.95. Ground truth is the layout the apps record for themselves.
  `--repeat 2` asks everything twice; `--from <run>/calibration.json` (repeatable) re-tabulates saved runs
  under the current rules without calling the API.
- Genesis live harness `--only cumusic,cusend --cu-plugin <bundle>` — the real engine, this plugin and Jev
  play the third daily song in Melody and send its hottest comment to *Sakura* in Chatter (look-alike
  contacts included), judged from the apps' own state files; each run keeps `recording.mp4` and a
  `过程.md` timeline with every Jev request.
- `PI_COMPUTER_USE_HELPER_APP_PATH=<helper .app> npm run check:repeat-send` — real macOS helper, no model: three
  different messages through the same Send button in Chatter all go out. Clicking Send again is refused without new
  text, when the new text never appeared, when it is the same text, and when the reply to the first click was lost.
  It also covers text typed at the field's own coordinates, Send clicked once while the field was still empty,
  and a message typed after opening a search result: Return sends it once, and is refused when the text never appeared.
- `TANGU_JEV_EVIDENCE_DIR=<dir>` keeps every Jev request's images and answers (never the key; the screenshots and
  `expect` show whatever is on screen, typed text included, so use it for test runs only).
- `TANGU_ENGINE_ROOT=<built tangu-agent> npm run check:jev-feedback-live -- <output-dir>` checks GPT-6 Luna's
  reading of Jev reports in an isolated engine; archive it with `harness-runs/archive.mjs add`.
- `npm run check:platform` — default-off and platform gates.

标定脚本只截图、不发输入；真值来自替身 App 自己记录的布局，不靠人判。`TANGU_JEV_EVIDENCE_DIR` 会把每次请求 Jev 的图和回答留档（不含密钥；截图和 `expect` 里有屏幕上的一切、包括打进去的字，只在测试时开）。

References: [Images](https://docs.typesafe.ai/images), [Box](https://docs.typesafe.ai/primitives/box),
[Choice](https://docs.typesafe.ai/primitives/choice), [Noul](https://docs.typesafe.ai/primitives/noul).

`find_roots` · `observe_ui` · `search_ui` · `expand_ui` · `inspect_ui` · `act_ui` · `ensure_app` ·
`jev_ui` (optional) · `read_text` · `wait_for` · `launch_browser` · `navigate_browser` · `evaluate_browser`

All are host-only (require `hostExec`) and gated on the plugin being enabled + a supported platform.
Action tools (`act_ui`, `launch/navigate/evaluate_browser`) require approval (same tier as `run_bash`);
observation tools do not. `observe_ui` screenshots are fed back to the model as images. Oversized tool
output is truncated with an `@o` continuation ref you read back through `read_text`.

### Screenshots and text recognition / 截图与文字识别（macOS）

A window's screenshot also draws the windows of the same app that sit on a higher layer and overlap it
(a search results dropdown, a popup, a floating panel) the way they look on screen, and the `[image]`
note says how many. A click on those pixels lands on them, so click them by x / y; their recognised text
is listed as picture-only text at the root of the outline, not on the rows they cover. Other apps'
windows and same-layer windows of the app are never drawn in, and a window spanning two displays is
captured alone. Text recognition reads Simplified and Traditional Chinese as well as English; full-width
ASCII punctuation in its output is folded to half-width so it matches accessibility text and search terms.

窗口截图会把同一个 App 叠在它上面、层级更高的窗口（搜索结果下拉、弹层、浮动面板）照屏幕上的样子一起画进来，
`[image]` 那句会说画进了几扇。点在这些像素上落到的是上面那扇窗口，所以按坐标点；它们的字作为图片文字挂在大纲根下，
不挂在被盖住的那几行上。别的 App 的窗口、同一个 App 同层的窗口都不画进来；窗口横跨两块屏时只截它自己。
文字识别认简体、繁体中文和英文；识别结果里的全角 ASCII 标点折回半角，好和无障碍文字、搜索词对上。

## Seeing what the agent is doing

- **Edge glow on macOS** — the window currently being acted on gets a glowing border drawn by the native helper
  (click-through, never takes focus, follows the window as it moves). The glow and the agent cursor sit
  on the target's window level, ordered just above the window the input lands on, so a window in front of
  the target covers them as well: background work never draws over the user's foreground app. Off switch: the *操作可视化*
  setting, same one that controls the agent cursor.
- **Live view** — `plugin:tangu-computer-use:live` shows that window's picture, polled ~8fps from the
  helper's background capture. The plugin puts it on the **Agent Desk** itself after the first successful
  `act_ui` / `jev_ui` of a run (`ctx.presentDesk`, once per run). On Windows the view reads the
  observed window through the local engine and its running helper. It stops when the run ends.

## When to use it vs. browser tools

Use `launch_browser({url})` for an interactive web page. The plugin starts Chrome or Helium in
headless mode, with a fresh profile for this conversation. It needs the browser executable and can
run without a Chrome extension or native desktop helper. Use the returned control refs with
`act_ui` and keep the session with `navigate_browser`. Use `browser_tabs` for personal tabs
and their existing logins. For a canvas or a screenshot-only task, launch with `mode: "pixels"`. The agent receives a screenshot on launch and after each action. It can click, drag, scroll at an image point, or send keys to the focused control. This mode stays active for the life of the managed browser and keeps page text and element references out of the agent’s context. For a native window use `observe_ui({root, mode: "pixels"})`. To check a color or a small icon, pass `samplePixels: [{x,y}]` or `magnify: {x,y,width,height}` to a screenshot-only observation of an exact root. The sampler reads the delivered image. Browser PNG colors are lossless and native JPEG colors are approximate. The 2× magnify crop leaves the original action coordinates in effect. When **Compact screenshot clicks (experimental)** is enabled, the model gets a short handle. For small browser controls at normal page zoom, use `observe_ui({view,focus:{x,y}})` with the handle from the full screenshot. Chromium renders a fresh, higher-resolution region of the visible page. Call `act_ui({view,click:[x,y]})` with the new handle and a point in that detail. The same click accepts the full stateId. The default interface uses stateId and actions. Check for visual changes when using an older screenshot. The next action returns to the full viewport. The agent sees the window image and action status. The native backend can still use accessibility to route input at the chosen coordinates. Requesting `visible: true` opens a visible managed window with the host’s command permission.

## Settings

- **browser_use** (default on) — allow the CDP browser tools.
- **compact_browser_controls** (default off) — offer short screenshot handles for single browser clicks with point focus.
- **browser_panel_zoom** (default off) — include compact clicks and an optional wider view. To inspect a toolbar or panel, choose a viewport region with `observe_ui({view,region:"top-left"})`. The named regions overlap and are capped at 1600 px per side. A panel handle can zoom further with `focus:{x,y}` or open another region of the same viewport. On a live page, use `act_ui({view,hover:[x,y]})` to move the browser pointer and read a delayed tooltip or status label in the returned full screenshot. A subsequent click uses the new view. At maximum zoom, focusing again refreshes the same area and gives the coordinates for an explicit click after visual confirmation. At non-default page zoom use the full screenshot or `magnify`. Click using coordinates in the delivered image.
- **live_steps** (default off, macOS, experimental) — in a screenshot-only window, one `act_ui` call may carry up to 10 actions planned on the same screenshot. Before each one the plugin compares a fresh screenshot with the one the model saw, and stops if the target changed. Every Return needs a `check` of the recipient shown on screen. If you use that window, stop the run or send a message, the actions not sent yet are dropped. A screenshot is used by one call only, so a repeated call sends nothing. Not offered in native Chrome windows.
- **live_control** (default off, macOS, experimental) also enables **live_steps**. In typed chat, pass a goal to `act_ui` with a window root or `ensure_app` with an app name. The approval card shows the goal. The conversation’s model receives the latest picture and proposes steps as it writes. Each loop allows up to 24 rounds or 95 seconds. Using the window, sending a new message or an uncertain dispatch stops the typed loop. A recipient mismatch gets one correction round before handoff.
  - In a voice call, `live_session` and voice goals keep listening for follow-ups across tasks until you stop, the call ends, ten minutes pass without speech or the session reaches a limit. Using the window pauses the task until you speak again. Each tool call allows up to 60 model requests, including previews and reviews. The main model can start another session for the next request.
  - Live control requires a host that shares the conversation’s model. Voice also requires a transcript stream and speech output. Extra model requests use conversation quota.
- **managed_browser** (default Chrome) — which browser `launch_browser` starts.
- **cursor_overlay / 操作可视化** (default on) — the agent cursor *and* the controlled-window edge glow.

Desktop input starts in the background. If the verified target does not change, follow its recovery hint once to use foreground Mini under the normal host tool permission. If recovery fails, report the blocked step.

桌面操作优先在后台执行。核对目标窗口后仍无变化时，按动作回执进入一次前台 Mini 恢复；恢复失败会报告卡住的步骤。

## Development

```bash
npm install
npm run build          # esbuild → tangu-plugins/computer-use/dist/index.js  +  tsc --noEmit
npm run check          # foreground note · helper path · highlight geometry · desktop plugin
npm run check:mac-app -- 网易云音乐 com.netease.163music  # sample focus while observing a running app
npm run check:live     # real machine, needs an authorized helper:
                       #   check:blindclick  background click lands without taking the foreground
                       #   check:liveview    the live view really streams, at the window's aspect
                       #   check:overlay     both overlays are ON SCREEN and ABOVE the target window
                       #   check:untargeted  keys / scroll that name no target follow the focus
                       #   check:vision      an app with no accessibility tree: coordinates read off the
                       #                     screenshot, real scroll / drag, unmet expect, window off-desktop
                       # (briefly opens Calculator and a small self-drawn window; not runnable in CI,
                       #  so not part of `check`)
python3 scripts/run-timeline.py <session-id>   # rebuild a run step by step (model reasoning, tool calls,
                       # timings) from the engine's local state.db; a feedback export has none of that
npm run build:native   # build the macOS Swift helper (arm64 + x86_64)
npm run build:windows  # Windows Rust helper (must run on Windows)
npm run build:linux    # Linux Rust helper (must run on Linux)
sh install.sh dev      # deploy the bundle to ~/.forsion-dev
```

See `UPSTREAM.md` for the vendor strategy and how to re-sync upstream.

## License

MIT (see `LICENSE`). Includes code from DeepSeek Harness and Cua Driver
([`LICENSE`](native/macos/dsh/LICENSE), [`LICENSE.cua-driver`](native/macos/dsh/LICENSE.cua-driver))
and pi-computer-use ([`LICENSE.upstream`](LICENSE.upstream)).

### Mini Panel foreground signal

The macOS helper publishes a short-lived `foreground.json` beside its socket for Genesis Mini Panel. It becomes active only when real HID input is posted or the input path activates the target app; successful AX and PID background operations do not activate it. Bringing a covered web page's app forward so the page reports again (`restoreUserFocus`, no HID input) publishes a one-second lease first. Nested physical-input scopes keep the signal active until the outer action finishes. A 1-second heartbeat renews a lease of at most 2500ms; short completed clicks remain observable for 350ms. Desktop checks expiry and helper liveness, never starts the helper or requests screenshots for this feature.

Build the helper with `npm run build:native` and pair it with Genesis's Mini Panel adapter update. Builds produce a sealed App ZIP alongside each binary; installation never compiles or signs on the user's machine. `npm run check:mini-foreground` tests signal lifetime without controlling any application.

macOS helper 会向 socket 同目录发布短时前台输入信号，供 Genesis Mini Panel 跟随光标。后台 AX/PID 调用不触发；必须配套更新 Genesis 并按现有签名流程重建 helper。验证命令为 `npm run check:mini-foreground`，不会操控用户应用。

### Computer History recorder / 电脑历史采集（`recordSubscribe`, protocol 13, macOS）

Forsion Desktop opens a **dedicated** connection to the helper socket and sends one line: `{"id":"…","cmd":"recordSubscribe","policy":{"excludeBundleIds":[],"titleOnlyBundleIds":[],"excludeDomains":[],"text":true,"clicks":true,"keys":true}}` (every policy field is optional; a trailing `.*` in a bundle id is a prefix match). The first reply line is `{"id":"…","ok":true,"result":{"subscribed":true,"protocolVersion":13,"axTrusted":true}}`, or `ok:false` with `accessibility_denied` (that connection then stays an ordinary request connection). After an ok reply the connection only carries events, one `{"ev":{…}}` per line (`kind` = `app` / `window` / `text` / `click` / `key` / `system`; the shape lives in Genesis `desktop/shared/computerHistory.ts`). After a stretch that was not recorded (a private window, an excluded app or site), the first recordable `app` or `window` event carries `resumed: true`. It says nothing about that stretch, and consumers must not merge spans across it. The subscription ends when the client closes the socket; to change the policy, close and subscribe again. Several subscribers may be open at once, and each is filtered by its own policy. A slow reader never blocks the recorder: its backlog is capped and overflow is reported later as `{"kind":"system","state":"dropped","count":N}`. When the last subscriber leaves, the helper removes every observer and global monitor.

The recorder (`native/macos/activity_recorder.swift`) watches only the frontmost app through one AXObserver on its own thread, never enables AXEnhancedUserInterface / AXManualAccessibility, and never walks whole trees; the browser URL comes from a capped walk that never enters web content. Password managers, Keychain, the helper itself, secure text fields, Secure Input and private windows are never recorded, whatever the policy says. Safari is recorded as untitled switches only, because its private windows carry no title marker and no other signal has been verified yet (`node scripts/probe-recorder.mjs` dumps candidate signals). When a subscriber excludes sites and a browser's URL can't be read, that moment counts as an excluded site. An excluded app leaves only the untitled switch to it (no window events inside it); an excluded site also leaves one window marker without a title or URL. Before text, clicks and shortcuts are recorded, the helper re-reads the browser URL through the web area or address field it remembered for that window, so a navigation that keeps the title is still treated as a new context. The URL walk reads a node's role before its children and never asks a web area for its children. `diagnostics` reports private-scan counts (`recorderPrivateScans`, `recorderPrivateScanIncomplete`, `recorderPrivateScanStops`). A click is recorded only when the topmost window at that point belongs to the frontmost app. The helper writes nothing to disk. Only the peer's user is checked, not its code signature: while the helper runs, any process of the same user can subscribe with its own policy, even when Computer History is off or paused in Desktop and regardless of Desktop's exclusions (the built-in exclusions still apply). That is the same exposure as the helper's existing Accessibility commands such as `getUserContext` and `axReadText`. `npm run check:recorder-logic` runs the pure-logic tests; `npm run check:recorder` starts a throwaway helper from `prebuilt/` on a temporary socket and checks the subscription wiring without any grant.

Forsion 桌面端开启「电脑历史」后，用一条**专用**连接发 `recordSubscribe`：首行是回包，之后这条连接只推事件（一行一条 `{"ev":{…}}`），客户端关闭即退订；改策略就断开重订。无痕窗口、排除的 App 或站点这类没记录的时段之后，第一条可记录的 `app` / `window` 事件带 `resumed: true`：它不含那段的任何时间或内容，消费方折叠时不能跨过它合并。多个订阅者可并存、各按自己的策略过滤；读得慢的订阅者只会丢事件并在之后收到 `dropped` 计数，不会拖住采集。最后一个订阅者断开后，所有观察者随即拆除。helper 不落盘；密码管理器、钥匙串、安全输入框、Secure Input 与无痕窗口在任何策略下都不记录。Safari 私密窗口的标题没有标记、别的信号也还没验证过，所以 Safari 暂时只记不带标题的切换（`node scripts/probe-recorder.mjs` 可导出候选信号）。设了排除站点而浏览器网址读不到时，按排除站点处理；排除的 App 只留切到它的那一条不带标题的切换（App 里的窗口变化不发），排除站点另留一条不带标题和网址的窗口标记。记录文字、点击和快捷键之前，helper 会按记住的网页区域或地址栏重读一次网址，所以标题不变的导航也算换了情境。查网址的遍历先读角色再读子节点，绝不向网页区域要子节点；`diagnostics` 报无痕扫描计数（`recorderPrivateScans`、`recorderPrivateScanIncomplete`、`recorderPrivateScanStops`）。点击只在那一点最上面的窗口属于前台 App 时记录。只校验对端是同一用户、不校验代码签名：helper 在运行时，同一用户的任何进程都能带自己的策略订阅，桌面端关闭或暂停电脑历史、设置排除都管不到它（helper 内置的排除照常生效）。这和 `getUserContext`、`axReadText` 等现有辅助功能命令是同一个暴露面。验证：`npm run check:recorder-logic`（纯逻辑）与 `npm run check:recorder`（临时 helper 接线，无需授权）。

### Global gesture subscription / 全局手势订阅（`hotkeySubscribe`, protocol 15; `shiftPair` / `altPair` and `windowImage` protocol 16）

Forsion Desktop opens a **dedicated** connection (the macOS helper socket, or the Windows `serve --pipe` pipe) and sends one line: `{"id":"…","cmd":"hotkeySubscribe","gesture":"modPair","excludePids":[1234]}`. Every gesture is a pair of the same modifier pressed together: `modPair` is both ⌘ keys on macOS and both Ctrl keys on Windows, `shiftPair` is both Shift keys, and `altPair` is both ⌥ keys (both Alt keys on Windows). `shiftPair` and `altPair` need protocol 16 on macOS; a helper that predates them answers `unknown_gesture`. One connection subscribes to one gesture; to change it, close the connection and subscribe again. On Windows keyboard layouts with AltGr (German, French, Polish…), Right Alt arrives as Left Ctrl + Right Alt, so `altPair` can't fire there. `excludePids` is optional and lists the subscriber's own processes. The first reply line is `{"id":"…","ok":true,"result":{"subscribed":true}}`. After it the connection only carries events, one line per gesture:

- macOS: `{"ev":{"t":1760000000000,"kind":"hotkey","gesture":"modPair","front":{"bundleId":"com.apple.Safari","app":"Safari","pid":501,"windowId":4211,"title":"…"}}}`
- Windows: `{"ev":{"t":1760000000000,"kind":"hotkey","gesture":"modPair","front":{"exe":"chrome.exe","path":"C:\\…\\chrome.exe","app":"Google Chrome","pid":4242,"windowId":68140,"title":"…"}}}`

`t` is the time of the gesture in epoch milliseconds. `front` is the frontmost app and its focused window, captured by the helper at that moment. `windowId` is the CGWindowID that `dockCandidates` reports (the HWND on Windows). On Windows `exe` is the lower-case file name, the same app id Computer History uses. A field that can't be read is `""` or `0`, and `front` is `null` when the frontmost app can't be determined. No event is sent while the frontmost process is one of `excludePids`, or the helper itself. Closing the connection unsubscribes. Several subscribers may be connected, each with its own `excludePids`, and the keyboard monitor exists only while there is at least one. Events use the same `{"ev":{…}}` envelope and write queue as Computer History, so a reader that stops reading can later receive `{"ev":{"kind":"system","state":"dropped","count":N}}`; skip any line whose `ev.kind` isn't `hotkey`.

Errors use the normal envelope `{"id":"…","ok":false,"error":{"code":"…","message":"…"}}`: `unknown_gesture` (checked first), `forbidden` (the peer is another user, macOS), `accessibility_denied` (macOS helper not trusted), `hook_failed` (Windows could not install the keyboard hook), `unsupported` (sent on stdin instead of the serve socket, macOS) and `unknown_command` from a helper that predates this command. On macOS a rejected connection stays an ordinary request connection; the Windows pipe serves one command per connection and closes.

The gesture fires once, when the second key goes down while the first is still held, and not again until both are released. It doesn't count while any other modifier of ⌘ ⇧ ⌥ ⌃ (Ctrl, Shift, Alt or Win on Windows) is held, or after any non-modifier key was pressed while the first key was down. The state machine is fed the modifier state after each change rather than counting presses, so a missed key-up corrects itself on the next change: macOS reads the left and right device bits of that modifier from the event's flags, and Windows asks the system for the other keys in the hook callback. The monitors read only that state and the fact that some other key was pressed; no key code or character is read, stored or sent. On macOS nothing fires while Secure Input is on. macOS uses `NSEvent` global monitors on the main thread and reads the window title through Accessibility on a separate queue with a 0.3 s timeout, without enabling AXEnhancedUserInterface. Windows uses its own `WH_KEYBOARD_LL` hook thread that only updates the state machine, never swallows a key, and hands the foreground HWND to a second thread to resolve. While a gesture subscriber is connected, the Windows `serve` process doesn't exit on its 60-second idle timer. As with `recordSubscribe`, only the peer's user is checked. `diagnostics` reports `hotkeySubscribers`.

Verify with `npm run check:hotkey-logic` (state machine and subscription tests, part of `npm run check`), `npm run check:hotkey` (a throwaway helper on a temporary socket, no grant needed) and `node scripts/probe-hotkey.mjs` (subscribes to the dev helper started by `scripts/dev-recorder.mjs` and prints what arrives while you press the keys). On Windows: `cargo test --test hotkey_logic_tests` and `scripts/probe-hotkey-windows.mjs`, which the `windows-recorder-probe` workflow runs on a real desktop.

左右两个同名修饰键同时按下时，helper 把那一刻的前台 App 和窗口推给订阅连接：`modPair` 是左右两个 ⌘（Windows 上是左右两个 Ctrl），`shiftPair` 是左右两个 Shift，`altPair` 是左右两个 ⌥（Windows 上是 Alt）；后两个 macOS 协议 16 起，老 helper 回 `unknown_gesture`。一条连接只订一个手势，换手势就断开重订。Windows 上带 AltGr 的键盘布局（德语、法语、波兰语等）里右 Alt 会报成左 Ctrl + 右 Alt，`altPair` 在那里触发不了。用一条**专用**连接发 `hotkeySubscribe`：首行是回包，之后这条连接只推事件（一行一条 `{"ev":{"t":…,"kind":"hotkey","gesture":"modPair","front":{…}}}`），关闭即退订。`front` 在 macOS 上是 `bundleId` / `app` / `pid` / `windowId` / `title`，在 Windows 上是 `exe` / `path` / `app` / `pid` / `windowId` / `title`；拿不到的字段给空串或 0，前台判断不出来时是 `null`。前台进程在 `excludePids` 里（或是 helper 自己）时不推。多个订阅者可以并存，最后一个断开后键盘监听随即拆掉。出错的回包：`unknown_gesture`、`accessibility_denied`（macOS 没有辅助功能授权）、`hook_failed`（Windows 钩子装不上）、`unsupported`（macOS 的 stdin 模式）、老 helper 的 `unknown_command`。手势在第二个键按下、第一个还按着时触发一次，两个都松开后才能再触发；按着别的修饰键，或中途按过任何别的键，都不算。监听只取左右两个修饰键的按下状态和「按没按过别的键」这一个是非，不读键码和字符；macOS 上 Secure Input 期间不触发。验证：`npm run check:hotkey-logic`、`npm run check:hotkey`、`node scripts/probe-hotkey.mjs`；Windows 是 `cargo test --test hotkey_logic_tests` 与 `windows-recorder-probe` 工作流里的 `scripts/probe-hotkey-windows.mjs`。

### Window image / 窗口截图（`windowImage`, protocol 16, macOS）

`{"id":"…","cmd":"windowImage","windowId":4211,"maxDimension":1600}` returns `{"jpegBase64":"…","width":…,"height":…}`: the window's current content as a JPEG, longest side at most `maxDimension` (default 1600). Forsion Desktop attaches it when the user references a window with the global shortcut. It only captures: no Accessibility tree, no AXEnhancedUserInterface, and a covered window is still captured because ScreenCaptureKit captures by window. Windows of the same app on a higher layer that overlap it (a popup, a dropdown) are drawn in as on screen; other apps' windows never are. Without the Screen Recording permission it answers `screen_recording_denied` and never touches ScreenCaptureKit, so the call can't raise the system permission prompt. Other errors: `invalid_args`, `window_not_found`, `capture_timeout`, `capture_failed`, `encoding_failed`. Windows doesn't need this command: Desktop captures the HWND itself.

`windowImage` 返回一扇窗口此刻的画面（JPEG，长边不超过 `maxDimension`，缺省 1600），Forsion 桌面端用全局快捷键引用窗口时当图片附件挂上。只截图：不碰辅助功能树、不开 AXEnhancedUserInterface；窗口被挡住也截得到。同一个 App 叠在上面、层级更高的窗口（弹层、下拉）照屏幕上的样子画进来，别的 App 的窗口不会。没有屏幕录制授权时回 `screen_recording_denied`，不去碰 ScreenCaptureKit，所以不会弹系统授权框。Windows 上桌面端自己按窗口句柄截，不需要这条命令。

### macOS installation and signing / 安装与签名

Run `node scripts/build-native.mjs --arch all` before packaging, then `node scripts/verify-macos-bundles.mjs` and `npm run check:installer`. Both architectures must include `tangu-computer-use.app.zip` and its JSON checksum manifest. ZIP transport preserves the helper signature through Electron's recursive signing. Runtime setup only verifies and copies these archives; missing or damaged artifacts fail without trying a user's signing identity or creating keys. `setup-helper.mjs --check` is read-only (exit 0: current, 10: installation/repair needed, 1: package error).

Release builds are signed with the project's Developer ID Application certificate (Apple team `releaseTeamId` in `scripts/macos-bundle.mjs`), with the hardened runtime and a secure timestamp, so the helper passes Apple notarization inside the Forsion Desktop app. macOS files the Accessibility and Screen Recording grants under the bundle id plus the team, so helper updates and certificate renewals keep the grants. Never change the bundle id or the team. Up to 0.7.x releases used a self-signed certificate; the first Developer ID helper costs each macOS user one new grant, and the installer clears the stale grant rows (`tccutil reset All <bundle id>`) whenever the installed helper's signature changes, so macOS asks again instead of showing a switch that is on but does nothing. `scripts/verify-package.mjs` refuses to release a helper signed by anything else or without the hardened runtime or timestamp. Local builds without `--sign-identity` stay ad-hoc and are for development only.

打包前构建完整双架构 App，运行上述两项校验。首次安装、升级及旧签名被拒绝后的修复都不再访问用户钥匙串；缺失或损坏的随包件会明确失败。发布版用项目的 Developer ID Application 证书签名（团队见 `scripts/macos-bundle.mjs` 的 `releaseTeamId`），带加固运行时和安全时间戳，随 Forsion Desktop 一起公证时才过得去。macOS 按「bundle id + 团队」记授权，helper 更新、证书续期都不用重新授权；**bundle id 和团队永远不能换**。0.7.x 及以前用的是自签名证书，换到 Developer ID 那一次每位 macOS 用户要重新授权一次：已装 helper 的签名一变，安装器就清掉它的旧授权记录（`tccutil reset All <bundle id>`），系统会重新问，不会出现开关开着、helper 却读到未授权的情况。本地不带 `--sign-identity` 的构建仍是 ad-hoc，只供开发。

### Mini Panel helper delivery / 辅助程序交付

工具与平台指引离线回归：`npm run build && npm run check:platform`。在隔离进程中验证 macOS / Windows / Linux 工具可见性、macOS 专用启动工具的边界，以及常驻工具直接调用的说明，不启动 helper 或操作用户界面。Windows 真机仍需另验原生助手启动、发现窗口、观察和动作；不能把该检查等同于整机验收。

Offline platform regression: `npm run build && npm run check:platform` checks tool visibility and guidance in isolated processes without starting a helper or controlling a UI. Native Windows acceptance still requires verifying helper startup, window discovery, observation and actions on Windows hardware.

`npm run check:vision:windows` 在独占的 GitHub Actions Windows 桌面启动原生 WinForms 夹具，直接调用真实 bridge / helper 验证坐标滚动、拖拽、截图尺寸、expect、禁止前台的单次调用、ref 输入与设置。脚本拒绝在正在使用的开发者桌面运行；`windows-checks` 自动执行，日志 / 原生控件状态 / 截图作为 artifact 保存，不发布软件。

`npm run check:vision:windows` runs a native WinForms fixture through the real bridge/helper on a dedicated GitHub Actions Windows desktop. It checks coordinate scroll/drag, decoded screenshot dimensions, expect, foreground-restricted calls, reference input and settings. It refuses to run on an occupied developer desktop. The `windows-checks` workflow retains logs, native control state and screenshots without publishing a package.

`npm run check:vision:windows` also verifies that a covered window screenshot retains its opaque white canvas and blue ink while a desktop control screenshot shows the magenta cover.

When a caller forbids foreground input, Windows refuses known activating WinForms Invoke and Framework WPF press providers before input, including mixed hosts. Supported WinForms EDIT writes and report-list scrolling use verified native control handles without global input. Read-only or effectively disabled controls remain protected; timed-out or normalized writes report uncertain delivery and do not trigger a foreground retry. These are provider-specific capabilities, not a promise that arbitrary accessibility actions cannot activate an app. See [Windows acceptance evidence](docs/windows-vision-2026-10-21.md).

调用方禁止前台输入时，Windows 会在输入前拒绝已知会激活窗口的 WinForms Invoke / Framework WPF press 提供方，包含混合宿主。受支持的 WinForms EDIT 写入与报表列表滚动使用验证后的原生控件句柄，不发送全局输入；只读和祖先禁用保护保留。超时或被应用归一化的写入标记为不确定，不自动转前台重写。能力取决于控件提供方，不能把任意无障碍动作视为天然不抢焦点；详见上面的验收记录。

macOS 上构建原生 helper 和插件后可运行 `npm run check:chrome-address`。脚本用独立 Chrome 配置、helper 和本机 HTTP 服务核对地址栏导航，慢响应与 HTTP 204 是否只提交一次，以及切换标签后的输入保护。

在 macOS 上可用 `npm run check:background-text` 验证后台输入。测试使用已获授权且协议匹配的 helper，在原生输入框和自绘模拟聊天窗口检查中文、emoji、选区和实际按键数。独立前台窗口保留一段正在组字的拼音和模拟候选菜单，测试结束时检查候选能否继续提交、输入源是否一致，以及系统剪贴板的更改计数。

已有两个桌面时可运行 `npm run check:mac-spaces`。Melody 把自己的测试窗口放到另一个桌面，脚本通过正式插件截图和双击，比对播放状态、桌面变化与目标进程激活通知。

Genesis 的自动 Mini 依赖 helper socket 同目录的 `foreground.json`。升级 helper 行为时必须提升捆绑包版本并重建所有随包 native 产物；桌面按 manifest 版本播种，不覆盖同版本副本。0.5.2 起自动更新成功后重启常驻 helper，避免协议号与路径相同但内存中仍为旧版本。

运行 `npm run check:helper-refresh` 检查升级顺序，`npm run check:helper-signal` 启动随包真实二进制并检查初始闲置信号；后者可追加已安装的可执行文件路径。完整前台触发与 Mini 过渡在 Genesis desktop 的 `npm run check:mininative` 中验证，需要已安装并授权的 macOS helper。该测试只操作隔离测试窗口。

Automatic Mini requires the helper’s foreground signal. Bump the bundle version whenever shipping changed helper bits, rebuild all native artifacts, and restart the daemon after replacement. `check:helper-refresh` covers upgrade ordering; `check:helper-signal` probes real packaged bits. Genesis `check:mininative` covers actual physical input, external focus, current-session Mini and cursor motion against an isolated window.
