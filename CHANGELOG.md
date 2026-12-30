# 更新日志

## 0.7.16

- 修复了蓝框和点击位置偏移的问题。截图后，如果目标窗口移动或改变大小，或点击处同一应用的上层弹窗有变化，后台点击就会取消。同层窗口遮住目标时，点击仍可能发往原窗口。「实时操控」是默认关闭的实验功能。开启后，可以在通话里用语音操作应用。遇到短暂限流时，会等到可以重试再查看窗口。发消息前会核对收件人，保护已有草稿。若你中途改口，上一条消息又无法确认是否发出，只有输入不同的内容并重新核对收件人后，才会继续发送。改口后，如果预判的操作会过早按回车或输入的正文不符，就会拦下这次操作。
- Fixed the alignment of the blue window outline and clicks. After a screenshot, Computer Use cancels a background click if the target window moves or resizes, or if a pop-up from the same app appears, disappears, moves or resizes at the click point. If a window on the same level covers the target, the click may still reach the original window. Experimental Live control is off by default. Turn it on to control apps by voice during a call. After a brief rate limit, it waits before checking the window again. It checks the recipient and protects existing drafts. If you change your request and it’s unclear whether a message went out, Computer Use must enter different text and check the recipient again before sending. If you revise a message, it blocks a predicted action that would press Return too early or type the wrong text.

## 0.7.14

- 堵上只看截图的 macOS 窗口里两种会把旧消息再发一次的情况：新的字打进同一个输入框却没显示出来；输入框还空着时先点过一次「发送」，打字后又重复点「发送」。
- Two cases in which a screenshot-only macOS window could send an earlier message again are closed: new text typed into the same field that never appeared, and repeated clicks on Send after Send was first clicked while the field was still empty.
- 在只能看截图的 macOS 窗口里，搜到联系人、从结果列表点开、打字再在这行字上按回车，消息现在能发出去，不再误报上一次发送没有确认。截图要能看出列表随搜索的字变过、搜索框已经清掉、消息显示在原本空白的输入框里；看不出来就照旧停下来请你确认。
- In a screenshot-only macOS window, searching for a contact, opening it from the results, typing a message and pressing Return on its line now sends the message instead of reporting an earlier send as unconfirmed. The screenshots must show that the list changed with the search text, that the search field was cleared, and that the message is in a field that was empty. If they do not, the action still stops and you are asked to check.

## 0.7.13

- 看过一扇窗口之后，如果你在里面滚动、换标签、点击或打过字，下一步操作不会再按旧画面发出去，会先重新看一眼。macOS 和 Windows 都一样，只记窗口和时间，不记按键内容。
- 在只能看截图的 macOS 窗口里，可以用同一个「发送」按钮接连发几条不同的消息。条件是截图上能看出上一条已从输入框清掉、新的一条显示在同一位置；看不出来或内容和上一条相同，就不会再点「发送」，由你确认。
- 锁屏时后台打字会直接说明屏幕锁着，请你解锁，不再反复重试；解锁后同一扇窗口可以接着用。
- If you scroll, switch tabs, click or type in a window after it was looked at, the next action is no longer sent from the old picture; the window is looked at again first. This works on macOS and Windows. Only the window and the time are kept, never what you typed.
- In a screenshot-only macOS window, several different messages can go out through the same Send button. The screenshots must show that the previous message left the text field and the new one appeared in its place. If they do not, or the text is the same as before, Send is not clicked again and you are asked to check.
- Typing in the background while the screen is locked now says so and asks you to unlock, instead of trying again and again. The same window can be used after unlocking.

## 0.7.12

- macOS 上后台点击更快：连续操作时复用窗口清单，不再每次截图前都重新枚举全部窗口。
- 没有人碰键盘鼠标时，前台操作不再因为系统误报按键按着、助手自己发出的事件或残留的 Command 键而被拒绝。
- 点击、移动鼠标或滚动时如果你正在操作，会先等片刻再试。因你正在操作而确定没有发出的输入，不再当成「结果不明」，重新观察后可以继续。
- 只看截图的窗口不可用时，恢复提示按应用的准确标识去找，不再按名字找。
- Background clicks on macOS are faster: the window list is reused between actions instead of being rebuilt before every screenshot.
- Foreground actions are no longer refused while nobody is touching the keyboard or mouse because of a key wrongly reported as held, the helper's own events, or a leftover Command key.
- If you are using the computer when a click, pointer move or scroll is due, it waits briefly and tries again. Input that was definitely not sent because you were active is no longer treated as uncertain, so work can continue after a fresh look.
- When a screenshot-only window becomes unavailable, the recovery hint uses the app's exact identifier instead of its name.

## 0.7.11

- 后台填网页表单后点真正的提交按钮,不再被误拦成「上一次可能的提交还没确认」:整页可按的外层分组、正在编辑的输入框本身(连同紧挨着它画出的标签块)都不再算作提交按钮;真正的发送控件仍防重复,包括整行宽的发送条和压在输入框上的发送键。被拦下时的提示改为请用户自己查看窗口里的结果,不再要求再观察一次。
- 后台网页点了之后截图看着没变、但页面内容其实已经变了(比如表单已经打开),结果里改说「可能已生效」并让模型先用语义模式看一眼,不再说「看起来一样」;画面确实没变时也提醒先看一眼再按。如果那一下是发送或提交,两种情况都叫模型别再按,报告看到的结果和不确定之处。
- 观察结果没附截图时,明说之前截图上量的坐标不适用于这个状态,避免拿另一张尺寸的图的坐标点错位置。
- macOS 上后台往网页输入框填字（setText），如果按键会落到同一应用的另一个窗口（比如应用自己的聊天窗口），现在一个字都不打并直接说明：先用 ensure_app 把这个窗口带到前面，再填一次。填空内容会清空输入框，不再打出一个“a”；原有文字没能全选时不再把新内容接在后面。如果打到一半焦点被别的控件抢走，结果会说明已经打进了一部分，要先检查输入框，不要整段重发。
- After filling a web form in the background, clicking the real submit button is no longer refused as an unconfirmed earlier submission: a page-wide pressable group and the field being edited (including chips drawn right beside it) no longer count as submit controls. A real send control is still guarded against a repeat, including a full-width send bar and a send button drawn over the field. When a repeat is refused, the message now asks the user to check the window instead of asking for another observation.
- When a click into a background web page leaves the screenshot unchanged but the page content did change (for example a form opened), the result now says the input may have taken effect and asks for a semantic look, instead of "the images look similar". When the picture really is unchanged, the model is told to check before pressing the same control again. In both cases, if the input was a send or submit, the model is told not to press it again and to report what it sees and any uncertainty.
- When an observation attaches no screenshot, the result says coordinates measured on an earlier screenshot do not apply to this state, so a click is not aimed using another image size.
- On macOS, background setText into a web field no longer types into another window of the same app (for example the app's own chat window). Nothing is typed, and the result says to bring this window forward with ensure_app and then set the text once more. Setting an empty value clears the field instead of typing "a", and new text is no longer appended when the existing text could not be selected. If keyboard focus leaves the field partway, the result says part of the text was entered: inspect the field and do not resend the whole text.

## 0.7.10 — 2026-12-09

- Windows 截图不再是空白，也不会把挡在前面的别的窗口截进来。窗口自己画不出画面时改用 Windows 图形捕获；还是拿不到就明确报错，不再拿桌面上同一块区域的画面顶替。
- Windows 上从找窗口、截图到输入，始终认准同一个进程和窗口。截图过期或窗口挪了位置，就不再按旧坐标点；一批操作中途有别的窗口抢到前台，后面的输入立即停下，不会打进别的窗口。双击、拖动后松手、先聚焦再打字都已修好。
- Windows 上可以用 ensure_app 按名字找到已经打开的应用，不把它拉到前台；没打开的已安装应用，在允许前台访问时直接启动。其他虚拟桌面上的窗口也能截图和操作，不会切换桌面。
- Windows 上在 Chrome 地址栏打开网址时，先聚焦地址栏、输入完整网址，核对无误后只回车一次。
- Windows 新增本机文字识别（读出窗口画面里的字）、实时画面、目标窗口高亮和指针标记；Jev 实验加速也能在 Windows 上开启。窗口停止响应时截图会限时返回，不再一直卡住。
- Windows 上确认送达的输入和启动会记为这一轮的前台占用，支持它的桌面版本据此在任务结束后交还窗口，并提供 App Dock。
- Windows 上往记事本等标准编辑框打字不再丢字或重复：字符直接投递给当前输入框。其他应用改为逐字输入，空格和标点后稍停一下；中途换了窗口或输入框、或者超出时限，会停下并说明已经输入了几个字。
- Windows screenshots are no longer blank and no longer include another window covering the target. When a window cannot draw its own image, the helper uses Windows Graphics Capture; if that also fails, the call reports an error instead of returning the desktop pixels from the same area.
- On Windows, discovery, screenshots and input stay on the same process and window. Input is refused when the screenshot is stale or the window has moved, and a batch stops as soon as another window takes the foreground, so text never lands in the wrong window. Double-click, releasing a drag and focusing a field before typing are fixed.
- On Windows, ensure_app finds an open app by name without bringing it forward. An installed app that is not running is launched when foreground access is allowed. Windows on other virtual desktops can be captured and operated without switching desktops.
- On Windows, opening a URL from Chrome's address bar focuses the address bar, types the full URL, checks it, and presses Return once.
- Windows gains local text recognition for what is drawn in a window, the live view, a target-window highlight and pointer marker, and Jev experimental acceleration. Capturing a window that stops responding now returns within a time limit instead of hanging.
- On Windows, confirmed input and launches are recorded as foreground use for the current turn. Desktop versions that support this use it to hand the window back when the task ends and to offer App Dock.
- On Windows, typing into Notepad and other standard edit fields no longer drops or repeats characters: the characters go straight to the focused field. Other apps receive text one character at a time, with a short pause after spaces and punctuation. If the window or field changes, or time runs out, typing stops and reports how many characters were sent.

## 0.7.9 — 2026-12-03

- 在 macOS 截图模式下，可以留在原窗口等页面加载。点击链接后画面没有变化时，可放大上一次点击附近的文字，帮助校正落点。
- 发送后缺少回执时，会区分「尝试发送」和「已确认」。同一轮内会阻止对同一草稿重复点击发送或再次按回车。操作结果可由支持回执的宿主记录。

## 0.7.8 — 2026-11-30

- 去掉了「严格后台」开关：以前存过的开启状态不再挡住 Mini 恢复。普通操作照旧先在后台做，确实要切到前台时，走审批和精确的窗口恢复，拿到新截图确认后才发输入，不会一上来就抢走你正在用的窗口。
- macOS 上的键盘输入直接送到截图里的那个窗口，发之前核对它确实是当前的按键窗口；窗口恢复不了时明确报错，切换桌面（Space）途中会在同一个窗口上重新观察一次。
- 原生 Chrome 里「先点输入框、再按坐标输入」的旧写法照常可用。
- macOS 的 helper 协议号从 23 升到 24；同一台电脑上还在用旧版插件的进程（协议 23）在升级后照样能观察和输入。
- The "Strict background" switch is gone: a previously saved "on" no longer blocks Mini recovery. Ordinary actions still try the background first; when the foreground is really needed, the agent goes through approval and exact window recovery and sends input only after a fresh screenshot confirms it, so it never grabs the window you are using up front.
- On macOS, keyboard input goes straight to the window in the screenshot, after checking that it is the current key window. When a window cannot be restored the call says so, and during a Space switch the agent looks at the same window again.
- In native Chrome, the older pattern of clicking a field and then typing at coordinates keeps working.
- The macOS helper protocol goes from 23 to 24. Processes on the same Mac that still run an older plugin (protocol 23) keep observing and typing after the upgrade.

## 0.7.7 — 2026-11-30

- macOS 上没装浏览器扩展时，用 Chrome 地址栏打开网址不再反复打转：先聚焦地址栏，再输入完整网址，核对地址栏里确实是这个网址后只回车一次，每一步都看新截图。macOS 的 helper 协议号从 22 升到 23，插件更新后会换上新 helper。
- 截图模式下一次发了多个动作、或带了不该带的参数时，会明确说明「没有发送任何输入」以及该怎么改，模型不再误以为已经点过。
- On macOS without the browser extension, opening a URL from Chrome's address bar no longer loops: the agent focuses the address bar, types the full URL, checks that the address bar holds exactly that URL, and presses Return once, looking at a fresh screenshot after each step. The macOS helper protocol goes from 22 to 23, and the plugin installs the new helper after it updates.
- In screenshot-only mode, when a call sends several actions or an argument it should not, the result now says that no input was sent and how to fix the call, so the model no longer assumes the click went through.

## 0.7.6 — 2026-11-26

- 网页任务可以在每个对话单独的无界面 Chrome / Helium 里后台进行，不需要浏览器扩展或桌面授权；要用已登录的账号时，连接你自己的浏览器。严格后台模式默认开启，你改过的设置照旧。
- macOS 上能操作在别的桌面（Space）里运行的应用，后台点击直接投给目标窗口；按「审批」档位走：完全访问时允许必要时切到前台。
- 审批绑定发起它的那一轮对话：你发了新消息之后，旧的「允许」不会再让操作发出去（配合桌面 2.14.3-beta.3 起的版本）。
- 插件里的圆角改用宿主的圆角档位，跟随桌面端外观。
- macOS 跨桌面时按目标窗口匹配可后台触发的按钮，自绘区域继续按窗口投递。两次相同位置的后台点击仍未确认时停止重复，允许前台的任务可用 Mini 切到目标窗口，重新看图再操作。
- Web tasks can run in the background in a separate headless Chrome or Helium for each conversation, without the browser extension or desktop permissions; connect your own browser when a task needs an account you are signed in to. Strict background mode is on by default, and settings you changed are kept.
- On macOS, apps running in another Space can be operated, with background clicks sent straight to the target window. Actions follow the approval tier: Full access allows switching to the foreground when needed.
- Approvals are bound to the chat turn that asked for them: after you send a new message, an earlier Allow no longer lets an action through (with desktop 2.14.3-beta.3 or later).
- Corner radii in the plugin use the host's radius tiers and follow the desktop appearance.
- macOS resolves background controls inside the target window across Spaces. Unconfirmed clicks have a bounded retry, with a fresh screenshot when foreground recovery is allowed.

## 0.7.4 — 2026-11-18

- 操控电脑时的显示效果改版。macOS 的 helper 协议号从 19 升到 20，插件更新后会换上新 helper。要配合桌面 2.14.2 起的版本才看得到实时画面卡和对话里的新写法；老桌面上照常能用，只是看不到这几处。
- 屏幕上：Agent 的光标换成尖头朝左上的飞镖形，颜色跟 Forsion 的主题色走（经典、墨色两套用柔蓝）。点击处放一圈环，双击两圈；被操控的窗口四周有一圈同色的边光。一轮开始到结束光标一直在，模型思考时变淡并轻轻摆动，结束后约 1 秒淡出；45 秒没有动作自己收场。光标沿直线飞到目标、箭头不转圈，飞到之后再点。开了系统的「减少动态效果」时不摆、不飞，直接到位。会动真实指针的点击只在落点画一圈环。
- 实时画面卡：画面上叠着 Agent 的光标和点击环；头部一句话说这一步在做什么，旁边是停止按钮；一轮结束后标「已完成 · N 步」。卡上多一个「移到悬浮窗」，可以把画面放进一扇置顶的小窗。
- 对话里的过程行：每次操作写成一句话，比如「正在 Chatter 中点击「发送」」。「已点击」表示已经送达，不代表确认生效；没确认的写「没能…」。
- 再按同一个网页元素时，判断「页面是不是已经变了」改成比网页内容本身，不再按节点编号比。以前页面里有个元素时有时无，编号整体错一位，会把没变的页面当成变了，多走一步。
- On-screen feedback while the agent operates the computer has been redesigned. The macOS helper protocol goes from 19 to 20, and the plugin installs the new helper after it updates. The live view card and the new chat wording need desktop 2.14.2 or later; on older desktops the plugin works as before without them.
- On screen: the agent's cursor is now a dart pointing up-left, colored with your Forsion theme color (soft blue for the Classic and Ink themes). A click shows one ring, a double click two, and the operated window gets a glow around its edge in the same color. The cursor stays for the whole turn, fades and sways gently while the model is thinking, and fades out about 1 s after the turn ends; it clears itself after 45 s without actions. It flies to the target in a straight line without spinning, and the click is sent once it arrives. With Reduce motion turned on in the system, it does not sway or fly and simply appears in place. Clicks that move the real pointer only show a ring where they land.
- Live view card: the agent's cursor and click rings are drawn over the picture, a line at the top says what the current step is doing, with a stop button next to it, and the card reads "Done · N steps" when the turn ends. A new "Move to floating window" button puts the picture in a small window that stays on top.
- Process rows in the chat: each action reads as a sentence, such as "Clicking "Send" in Chatter". "Clicked" means the click was delivered, not confirmed; an action that was not confirmed reads "Could not …".
- When the same web element is pressed again, deciding whether the page has already changed now compares the web content itself instead of node numbers. Before, an element that came and went shifted every number by one, so an unchanged page could be taken as changed and cost the model an extra step.

## 0.7.3 — 2026-11-18

- macOS helper 改用 Developer ID 签名（带加固运行时和安全时间戳），Forsion Desktop 整包才能通过苹果公证。原来那张自签名证书不被公证接受，带着它的 Desktop 公证会被退回。代价：从旧版升上来时，每位 macOS 用户要重新授权一次辅助功能和屏幕录制。安装器发现已装 helper 的签名变了，会清掉它的旧授权记录，系统重新弹框；不清的话，开关看着开着、helper 却读到未授权。以后续期证书不会再掉授权，因为授权认的是团队，不是某一张证书。发版需要新的仓库 secret `DEVELOPER_ID_P12` / `DEVELOPER_ID_P12_PASSWORD`。
- The macOS helper is now signed with a Developer ID (hardened runtime, secure timestamp), so the Forsion Desktop app passes Apple notarization; the old self-signed certificate made Apple reject the whole app. Upgrading costs each macOS user one new Accessibility and Screen Recording grant: when the installed helper's signature changes, the installer clears its stale grant rows so macOS asks again, instead of showing a switch that is on while the helper reads "not granted". Certificate renewals no longer drop grants, since they are tied to the team, not one certificate. Releases need the new repository secrets `DEVELOPER_ID_P12` / `DEVELOPER_ID_P12_PASSWORD`.

## 0.7.2 — 2026-11-17

- 这是 0.7.1 之后的第一个正式版，下面 0.7.2-jev.1 到 jev.6 的内容都随这一版发布。macOS 的 helper 协议号从 16 升到 19，插件更新后会重启还在运行的旧 helper。
- Windows：严格后台模式下不再改变前台窗口；按住拖动时按节奏投递移动事件，松手结果不确定时停止后面的输入。
- First stable release since 0.7.1. It includes everything in the 0.7.2-jev.1 to jev.6 development builds below. The macOS helper protocol goes from 16 to 19, and the plugin restarts a running older helper after it updates.
- Windows: strict background mode no longer changes the foreground window. Held drags send their motion at a steady pace, and input stops if the release is uncertain.
- 网页里的按钮、链接这类语义控件，单次左键先在后台用无障碍按下，不再每次抢前台。真实点击只在模型对同一元素再按一次时才发，不自动重放，免得重复提交。没有无障碍动作的元素、右键、双击、后面跟着打字的点击照旧。
- 网页窗口被完全盖住时，后台按压照样落地，但页面不再报告变化、也不重绘，模型以为没按上，再按一次就成了两次点击。现在每次读网页窗口之前先问页面一次（一次不改动页面的位置查询），页面会先把积压的变化送出来：不用把窗口提上来，按完就读得到新状态。实测 90 轮：不问，30 轮在 3 秒内读到的全是旧状态；问了，60 轮紧接着那一次读到的全是新状态，每次多花约 2 毫秒。
- 问了仍然没有变化时（按了没反应，或者页面只改了画面），才把窗口提上来，等约 2 秒，带回当前截图，并告诉模型：已经送出，界面可能还没刷新，先看，不要再按。之后模型还是再按同一个元素时，程序先比一次窗口：从那次按压到现在页面变了，这一次就不发，告诉它页面变了什么、上一次多半已经生效，让它看了再决定；没变才发真实点击。任何情况下都不自动重发。
- 对同一元素再按一次时直接走真实点击，不再先走后台：后台那下可能落地，再补真实点击就按了两下。
- 第一次读 Electron、Chrome 这类 App 时，等网页内容进无障碍树再返回（约 2.5 秒，每个进程只等一次）。以前读到的是一个空壳。
- Web buttons, links and similar controls now take a plain left click in the background through accessibility instead of taking the foreground every time. A real click goes out only when the model presses the same element again; nothing is replayed automatically, so nothing submits twice. Elements with no accessibility action, right and double clicks, and clicks followed by typing are unchanged.
- When a web window is fully covered, a background press still lands, but the page stops reporting changes and stops repainting, so the model thought it had missed and pressed again, which clicked twice. Every read of a web window now asks the page first (one position query that changes nothing in the page), and the page sends what it was holding back: the new state is there right after the press and the window stays where it is. Measured over 90 rounds: without asking, all 30 rounds read the old state for the whole 3 s; with asking, all 60 read the new state on the very next read, at about 2 ms per read.
- Only when nothing has changed even so (the press did nothing, or the page changed pixels only) does the window come forward; after about 2 s a current screenshot goes back with the result, and the model is told: sent, the interface may not have refreshed, look first, do not press again. If it presses the same element again anyway, the window is compared first: if the page changed since that press, nothing is sent that once and the model is told what changed and that the earlier press most likely took effect, so it can look before deciding; a real click goes out only if nothing changed. Nothing is ever resent automatically.
- A repeat press on the same element now goes straight to a real click instead of trying the background first, where it could land and then be replayed.
- The first read of an Electron or Chrome-family app now waits for web content to reach the accessibility tree (about 2.5 s, once per process). It used to return an empty shell.
- 安装 helper 时核对发布证书（`certificate root = H"dab3a30e…"`），签名不对就拒装、已装的那份原样不动。原来只核对 bundle id：同 id 的 ad-hoc / 开发证书 helper 能盖掉发布版，macOS 里那条授权记录还是旧签名的，开关开着、helper 却读到「未授权」，只能在系统设置里删掉再重新加。开发构建要装就设 `PI_COMPUTER_USE_ALLOW_ADHOC_UPDATE=1`，装完重新授权。只往临时位置解压、不登记 LaunchServices 的那种（`register: false`）不受影响。`check:installer` 加了这一段。
- Installing the helper now checks the release certificate (`certificate root = H"dab3a30e…"`): a helper with the wrong signature is refused and the installed one stays as it is. It used to check only the bundle id, so an ad-hoc or development-signed helper with the same id could replace the release build; macOS kept the permission entry for the old signature, the switch showed as on while the helper read "not authorized", and the only fix was to remove and re-add it in System Settings. To install a development build, set `PI_COMPUTER_USE_ALLOW_ADHOC_UPDATE=1` and grant permission again afterwards. Builds unpacked only to a temporary location without LaunchServices registration (`register: false`) are not affected. `check:installer` covers this.
- 已知问题：一扇还没读过的网页窗口（Electron、Chrome 这类），如果在第一次读完之前就被别的窗口完全盖住，第一次读到的只有窗口外壳，盖着期间都读不到网页内容；盖住它的窗口挪开后约 0.7 秒就能读到。只是失去前台、没有被完全盖住时不受影响。会在后续版本修复。
- Known issue: if a web window (Electron, Chrome and similar) that has not been read yet is fully covered by another window before its first read finishes, that read returns only the window frame, and the web content stays unreadable while the window is covered. It reads normally about 0.7 s after the covering window moves away. A window that only loses the foreground is not affected. A fix is planned for a later release.

## 0.7.2-jev.6 — 2026-10-17（开发实验 / development experiment）

- 后台操作的可见反馈（用户 10-17 在 dev 里试 2d040aa 报的两条）：
  - 边缘光效和示意光标不再压在所有窗口之上，改为跟目标窗口同一层、紧贴在它上面：用户摆在目标前面的窗口照样盖住它们，目标露出来的部分照常看得见。光标贴在这一下真正接住事件的那扇窗口上方（目标本身，或它弹出的下拉 / 菜单）。光效跟随时每 125ms 重钉一次，目标被切到前台后不会一直压在下面。以前判跨进程 `order(.above, relativeTo:)` 无效，是因为叠层当时在 `.floating`（macOS 27 实测：同在 0 层时稳定夹在遮挡窗和目标之间）。`check:overlay` 加了盖窗那一段。
  - 每个 run 第一次 `act_ui` / `jev_ui` 成功后，插件自己把「被操控的窗口」实时画面摆上 Agent Desk（`ctx.presentDesk`，每个 run 一次），不再靠技能让模型调 `desk_present`（模型常常不调）；技能里那段删掉了。观察类工具和失败的动作不摆。视图标题跟界面语言走。
- 补记（PR #13，已在 2d040aa）：坐标左键 / 滚轮先投到后台窗口（pid + 窗口号），屏幕没变才升前台重放；同一次调用里后面跟着打字的那下点击、拖动、右键 / 中键照旧走前台；物理按键前确认目标在前台，到不了前台（或锁屏）就不发（`check:key-guard`）。

## 0.7.2-jev.5 — 2026-10-17（开发实验 / development experiment）

- 反馈 69651ff8 的 helper 那一半（要和插件一起发版才到位，dev 用不了生产那份 helper）：
  - 截图把同一个 App 叠在目标窗口上面、层级更高、和它相交的窗口一起画进来（搜索结果下拉、弹层、浮动面板），照屏幕上的样子：按屏幕截、只留这几扇（按屏幕截时系统缺省会连子窗口一起画，关掉；这个开关 macOS 14.2 起才有，14.0 / 14.1 上关不掉，有叠窗时子窗口里的字可能挂错）、裁成目标窗口那块，图的大小和坐标与原来一样。别的 App 的窗口、同一个 App 同层的窗口（目标被提到最前后会沉下去）不画；窗口横跨两块屏时照旧只截它自己。最多画 8 扇。
  - helper 在图上报 `overlays`（画进了几扇），`[image]` 那句照实说，并提示那块按坐标点、别按被盖住那一行的 ref 点；`find_roots` 的 `no_screenshot` 改成「自己截不到；叠在同一个 App 的另一扇窗口上面时，那扇的截图里有它」。
  - 文字识别读到叠窗那块的字时，挂在大纲根下当图片文字，不挂进下面被盖住的节点、也不和它们去重 —— 否则被盖住的那一行会带上下拉里的名字，按 ref 点就点到了被盖住的那一行。
  - 文字识别加上中文：语言设成简体、繁体中文和英文（原来没设，Vision 只认英文，中文读成「жлa」「฿ёx#t」）。中文模型给英文配全角标点，识别结果里的全角 ASCII 折回半角，英文和原来逐字一样。自动检测没用：中英混排的名字（「Sakura 粉丝群」）照样读烂。
  - 提示词 / 技能：叠窗画进截图时看着下拉里的名字按坐标点对的那一行；截图里也没有结果时才改去看得见的列表里找。
  - 提示词 / 技能（收件人）：用户点名的人 / 聊天在屏幕上没有完全同名的，先在 App 里搜（没有搜索框就滚列表）；屏幕上或搜索结果里正好一个完全同名就是收件人，照常直接发；搜完还是没有、或者不止一个，才问，并照 App 里看到的列出最接近的几个（搜不出东西时列列表里见过的相近名字）。10-17 live 的 cusearch 有一次 Sakura 不在聊天列表里，模型没搜就先问了；用户 10-17 定：搜到唯一同名不算歧义。
- 替身 Chatter 加 `--popup`：搜索结果在一扇单独的浮动窗口里（`.floating` 层、不抢键盘、配不上窗口号，和微信那扇一样），排在前面的是两个群（「Sakura 粉丝群」「Sakura 读书会」），回车开第一个、↓ + 回车开第二个，盲按都落在群上；Sakura 不在聊天列表里，只能搜出来。冒烟加这一页：主窗口截图里要有下拉（`overlays = 1`，第一行的浅绿、第二行的白落在对应位置）；只截主窗口的老 helper 在这里失败。
- 新检查 `check:capture-overlays`（不要授权）：哪些窗口要画进来（拿 10-16 量到的微信窗口表当夹具）、全角折半角、Vision 用 helper 的语言设置读一张自己画的中英文图。
- The helper half of feedback 69651ff8 (ships with the plugin; dev cannot use the production helper for it):
  - A window's screenshot also draws the windows of the same app that sit on a higher layer and overlap it (a search results dropdown, a popup, a floating panel), as on screen: a display capture of just those windows, cropped to the target window, so the image size and coordinates stay the same. Other apps' windows and same-layer windows of the app are never drawn in; a window spanning two displays is captured alone. At most eight.
  - The image reports `overlays`; the `[image]` note says so and to click there by x / y, never by the ref of a row it covers; `no_screenshot` now says such a root shows in the screenshot of the window under it.
  - OCR text inside a drawn-in window hangs at the outline root as picture-only text instead of on the covered nodes.
  - OCR reads Simplified and Traditional Chinese as well as English; full-width ASCII in its output is folded to half-width, so English reads exactly as before.
  - Prompt and skill (recipients): when nothing on screen reads exactly the name the user gave, search the app for it (or scroll the list) before asking; exactly one exact match on screen or in the results is the recipient and is sent to as before; ask, naming the closest entries the app showed (the look-alikes seen in the list when the search found nothing), only when the search still finds none or more than one.
- Chatter stand-in `--popup`: search results in a separate floating window, two groups first (Return opens the first, Down + Return the second); the smoke checks the popup is in the main window's screenshot.
- New offline check `check:capture-overlays`.

## 0.7.2-jev.4 — 2026-10-16（开发实验 / development experiment）

- 反馈 69651ff8：微信里找不到 Sakura。这一版是插件这一侧能修的部分；搜索结果下拉本身截不到，要等 helper 一起改（截图带上叠在上面的窗口）：
  - `type` 可以带 `keys`，打完字在同一次输入里紧接着按（打 Sakura 再回车）；只给搜索框和表单用，发消息仍单独一步、先看截图。
  - 没给目标的 `key` / `type` 照旧只在目标窗口在最前面时发（不然可能打进同一个 App 的别的窗口，比如另一个聊天）；被拒时报告写明「这一步没发出去」，并提示给它一个目标（要输入的那个框）或把按键并进 `type`。之前报的是「已尝试、结果未知」。
  - 滚动每次滚四分之三个列表（原来一半）；Jev 看到目标露出一部分后改小步（列表的 0.3），不会从下边被截一半直接跳到上边被截一半。上限 `maxScrolls` 缺省 12、最多 30（原来固定 8 次），报告里带上这次的上限；时限按滚动次数加（每次约 3 秒）。之前 260 个联系人的列表滚满 8 次、23 秒还没到 S。
  - 滚动区域的框置信度门槛降到 0.3（点击仍是 0.5）：滚动不改数据，框歪了只会滚错地方，由 `until` 兜住。之前联系人列表 0.48 被拒。
  - `act_ui` 的 `expect.text` / `expect.value` 只在无障碍树里找；窗口里除了标题什么文字都没有、也没有能填值的框和网页区域时直接拒绝、什么都不发，免得白等 8 秒再报失败（网易云那次评论区其实打开了）。要找的就是窗口标题、带了 `scopeRef`、或者是 `gone` 时照旧等。
  - `find_roots` 给没有窗口号的根标 `no_screenshot`（只在 macOS）：它自己截不到，下面那个窗口的截图里也没有它。
  - 提示词和技能：只按看得见的东西操作；看不见的搜索结果别用方向键 + 回车盲选（这次打开的是一个群），改去看得见的列表里找，或者先打开、看清窗口标题里的名字再输入。
  - Codex 评审后改的：没给目标的输入原本打算带一个窗口内的点让它跟随焦点，评审指出那样会发到 App 当前的关键窗口（可能是另一个聊天），已撤回；`act_ui` 的拦截收窄到上面那种确定看不见的情况；滚动的小步就是评审指出的「高的行被截在两边」问题。
- Feedback 69651ff8 (Sakura not found in WeChat), the plugin-side part; the search popup itself stays invisible until the helper captures overlapping windows:
  - `type` takes `keys`, pressed right after the text in the same input: for search boxes and forms, never to send a message.
  - A target-less `key` / `type` still follows the focus only while the target window is in front (anything else could type into another window of the app). When refused, the report now says the step was NOT sent and to give it a target, or to put the keys on the `type` step.
  - Scrolling moves three quarters of the list per wheel (was half) and switches to short wheels (0.3 of the list) once part of the item shows, so a row clipped at one edge does not jump to being clipped at the other. At most `maxScrolls` times: 12 by default, up to 30 (was a fixed 8); the report carries the cap; the run limit grows by about 3 s per allowed scroll.
  - Scroll areas take a box confidence of 0.3 (clicks keep 0.5): scrolling changes no data, and `until` catches a wrong pane.
  - `act_ui` refuses `expect.text` / `expect.value` before sending anything when the window has no accessibility text but its title, no field that can take a value and no web area; the title itself, scoped and `gone` conditions still wait.
  - `find_roots` marks a macOS root without a window id `no_screenshot`.
  - Prompt and skill: act only on what you can see; never arrow-key + Return into a results list you cannot see; find the item in a visible list, or open the candidate and read its name in the window header before typing.

## 0.7.2-jev.3 — 2026-10-16（开发实验 / development experiment）

- `jev_ui` 补上滚动、打字、按键（反馈 d995c9a2：Jev 只能定位，滚动和打字还得回到 `act_ui`，传统模式仍占主导）：
  - `scroll`：写明哪个列表和 `until`（要滚到能看见什么）。Jev 每次滚半个列表（至少窗口高度的一成）、最多 8 次，每滚一次自己看一眼，看全了就停；画面不再变（到底了）也停。报告里有 `scrolls` 和 `stopReason`。
  - `type`：先点目标（给了的话）再在光标处输入，自绘 / CEF / 网页输入框也能用；不清空输入框。
  - `key`：发 `["return"]`、`["cmd","a"]` 这类键，给了目标就先点它。
  - 这三种都要截图，只在自动 / 视觉模式下可用；含滚动的调用，时限里滚动那步按两步算。`act_ui` 只剩拖动，或同一个目标换着说法被拒两次之后。
- 单击之后 `expect` 没出现时，报错里提示「只是被选中（高亮）的话，这个 App 要双击」：live 里主模型想播歌常先单击，没有这句时它连单击三次后退回了 `act_ui`。
- 提示词、工具说明和技能：目标按画面上画的写（标签、行标题文字），不写像素坐标；列表里的行瞄标题文字，不瞄整行；`expect` 只写肯定会出现的东西，没看到过的标题别猜；目标被拒或 `expect` 没出现，是换个说法再交给 Jev，不是「Jev 做不了」；消息框里按回车就是发送，照不可撤回的步骤处理。
- `jev_ui` now scrolls, types and presses keys (feedback d995c9a2: Jev could only locate, so scrolling and typing went back to `act_ui`):
  - `scroll` names the list and an `until`; Jev scrolls half the list at a time (at least a tenth of the window), at most 8 times, checking every frame, and stops once `until` is fully in view or the frame stops changing. The report adds `scrolls` and `stopReason`.
  - `type` clicks its target (when given), then types at the caret; it works on canvas, CEF and web fields and never clears the field.
  - `key` sends keys such as `["return"]` or `["cmd","a"]`, after clicking its target when given.
  - All three need screenshots (Auto or Vision mode); a scroll step counts twice in the run limit. `act_ui` is left for dragging, or for a target Jev rejected twice under different descriptions.
- When a click's `expect` never appears, the error now adds that an item which only shows as selected wants `double_click` (live: the model single-clicked a song row three times, then fell back to `act_ui`).
- Prompt, tool description and skill: describe targets by what is drawn (labels, a row's title text), never pixel coordinates; target a list row by its title text, not the whole row; write `expect` only from what will certainly appear and never guess an unseen title; a rejected target or a missing `expect` means re-describe and call Jev again, not "Jev cannot do it"; return in a message field sends.

## 0.7.2-jev.2 — 2026-10-16（开发实验 / development experiment）

- Jev 改成「主模型布置、Jev 点和看」：`jev_ui` 一次收一串步骤（click / double_click / fill），每步写 `expect`；Jev 点完自己看新截图（最多等 4 秒加载），对上了才走下一步，对不上就停、把最新截图交回主模型。原生层确认不了的窗口（画布、CEF、网页）也能连着走完。报告按步给出耗时、可见性、框置信度和确认结果，坐标另给窗口比例 `pointFraction`。
- 阈值按标定拆开：设置里的「Jev 最低置信度」只管可见性，缺省从 0.75 降到 0.55；每步结果确认至少按 0.8；框置信度只设 0.5 挡坏框；无障碍元素选择保持 0.75。之前存过的值照用。
- 提示词和技能：目标被拒时先滚动 / 等加载 / 按画面上的样子重新描述，再考虑自己估坐标；画面上有近似项时 `expect` 写成「标题恰好是 Anna（不是 Anna Lee）」；发送、付款、删除这类不可逆的一步单独一次调用，先自己看截图。
- `TANGU_JEV_EVIDENCE_DIR` 把每次 Jev 请求的图和回答留档（不含密钥；截图和 `expect` 里有屏幕上的内容，只在测试时开）。
- 用户点名的人、会话、文件按名字完全一致来找：比它长、包含它的名字（「Sakura 樱花」之于「Sakura」）是另一个人；没有完全一致的或不止一个就先问，确认时照屏幕原样写出收件人。认定「没有这个人」之前先让 Jev 预览定位一次。这条是通用规则，不开 Jev 也生效。
- 你已经说清发给谁、发什么（原文，或「点赞最多的那条评论」这种在屏幕上只对得上一个的说法）时，不再在发送前问一遍：自己核对截图上的收件人和内容后直接发，发完照实报告发给了谁、发了什么。收件人或内容有歧义时仍然先问，并照屏幕原样列出候选。只管消息和帖子；付款、删除、安装、改设置、敏感个人信息照旧先确认。（10-16 用户定）
- 自绘 / CEF / 网页界面上 `fill` 用不了：点进输入框作为这次调用的最后一步、不配 `expect`（光标太细看不出），再用 `act_ui` 打字。
- 确认请求本身失败（限流、网络、窗口变了）时，报告写明「这一步的输入已经发出、结果没确认」，不再沿用「这一步没执行」的说法，免得主模型重发一次。
- 检查：自绘替身 App Melody（音乐播放器）/ Chatter（聊天，含 Saku、Sakura 樱花 等近似联系人），自己记录布局和状态当真值（`npm run check:vision-fixtures`）；`scripts/jev-calibrate.mjs` 只截图不发输入，对真 API 标定各档阈值的点错 / 白停。3 次、127 个目标、57 对前后截图：找对的目标可见性 0.59–0.97，不存在的 ≤ 0.08（画面别处长得像的约 0.8，阈值分不开）；写得松的 `expect` 会认近似名（0.99），写成「恰好是…不是…」降到 0.01。数字来自替身，不代表所有应用。
- Jev now runs a whole on-screen sequence: the main model plans the steps (click, double_click, fill) with an `expect` each, and Jev clicks, checks the new screenshot itself (waiting up to 4 s for loads) and moves on, stopping with the latest screenshot when a step does not show its result. Windows that never confirm input natively (canvas, CEF, web) can be driven end to end. The report gives per-step timings, visibility, box confidence, the check result and `pointFraction`.
- Thresholds follow calibration: *Jev minimum confidence* now only gates visibility and defaults to 0.55 (was 0.75); the per-step result check never goes below 0.8; box confidence only has a 0.5 floor; accessibility element choice keeps 0.75. Saved values are kept.
- Prompt and skill: a rejected target is re-described (scroll, wait, describe what is drawn) before falling back to a coordinate estimate; with look-alikes on screen `expect` names what must not be there ("the header reads exactly Anna, not Anna Lee"); an irreversible step (send, pay, delete) goes in its own call after the main model checks the screenshot.
- `TANGU_JEV_EVIDENCE_DIR` keeps every Jev request's images and answers (never the key; screenshots and `expect` show what is on screen, so test runs only).
- A person, chat or file the user names means the exact match on screen: a longer name that contains it ("Sakura 樱花" for "Sakura") is someone else; with no exact match, or more than one, ask first and name the recipient exactly as shown. Before saying a name is missing, ask Jev for it with `preview`. This is a general rule, with or without Jev.
- When you already said what to send and to whom (word for word, or a description that fits exactly one thing on screen, such as "the most-liked comment"), the model no longer asks again before sending: it checks the recipient and the text on the screenshot, sends, and reports exactly whom it went to and what was sent. An ambiguous recipient or text is still asked about, with the candidates named as the screen shows them. Messages and posts only: payments, deletions, installs, settings and sensitive personal data are still confirmed first.
- On canvas / CEF / web windows `fill` is refused: make the click into the field the last step of the call, without `expect` (a caret is too small to check), then type with `act_ui`.
- When the result check itself fails (rate limit, network, window change), the report says the step's input was sent and its result is unknown, instead of "no action was taken", so the main model does not send it again.
- Checks: self-drawn Melody / Chatter fixture apps that record their own layout and state as ground truth, and `scripts/jev-calibrate.mjs` (screenshots only, no input) against the real API. Over 3 runs, 127 targets and 57 before/after pairs, right targets scored visibility 0.59–0.97 and absent ones ≤ 0.08, except a look-alike elsewhere on screen (~0.8); a loose `expect` accepted a longer look-alike name (0.99), an "exactly … not …" one scored 0.01. Fixture numbers, not a guarantee for every app.

## 0.7.2-jev.1 — 2026-10-15（开发实验 / development experiment）

- 新增默认关闭的 macOS Jev 定位工具：元素选择、视觉 Box 和自动切换，支持只定位预览及逐步耗时。API 地址和密钥在 Computer Use 设置手动填写，配套宿主改动提供密码框。原生文本填写使用 setText；网页/视觉填写继续走原工具。不确定、取消或窗口变化时停止，已尝试的动作不自动重放。
- Adds an opt-in macOS Jev targeting tool with element choice, visual Box, automatic fallback, preview and per-step timings. Enter the API URL and key in Computer Use settings; the companion host change masks the key. Fill uses native setText; web/visual text fields use ordinary tools. Uncertain input, cancellation and window changes stop the run without replaying attempted steps.
- 验证 / validation: offline fault/geometry checks, real Electron settings persistence, real macOS input with fixture HTTP responses. No live Jev accuracy or speed result yet.

## 0.7.1 — 2026-10-14

- 全局手势多了两种：`shiftPair`（左右两个 Shift 同时按下）和 `altPair`（左右两个 ⌥，Windows 上是左右两个 Alt），规则和 `modPair` 一样：第二个键按下、第一个还按着时触发一次；按着别的修饰键，或中途按过任何别的键，都不算。Forsion 桌面端的「引用刚才在用的窗口」快捷键改成双 ⇧ / 双 ⌥ 时用它们。一条订阅只认一个手势，换手势就断开重订；老 helper 对这两个名字回 `unknown_gesture`。
- 新增命令 `windowImage`（macOS）：按窗口号截一扇窗口此刻的画面，回 JPEG（长边缺省不超过 1600）。只截图，不碰辅助功能树；窗口被挡住也截得到。没有屏幕录制授权时回 `screen_recording_denied`，不去碰 ScreenCaptureKit，所以不会弹系统授权框。Forsion 桌面端用快捷键引用窗口时，用它把截图当附件挂上。
- macOS 的 helper 协议号升到 16（多了一条命令、两个手势），插件更新后会重启还在运行的旧 helper。Windows 的两个协议号不变。
- 检查：`check:hotkey-logic` 加了 ⇧ / ⌥ 两族的读法、作废规则和按手势分发的用例；`check:hotkey` 加了「新手势认得」和 `windowImage` 的参数 / 授权回包；Windows 的 `cargo test --test hotkey_logic_tests` 同样补了两族。

## 0.7.0 — 2026-10-13

- 新增全局手势订阅 `hotkeySubscribe`（macOS 协议 15；Windows 在 `windows-bridge.exe serve --pipe` 进程里，两个协议号都不变）。左右两个 ⌘（Windows 上是左右两个 Ctrl）同时按下时，helper 把那一刻的前台 App 和窗口推给订阅连接，供 Forsion 桌面端做「引用我正在看的窗口」。以前只有 Forsion 自己在前台时才看得到这个手势。
- 订阅方式与电脑历史相同：专用连接发一行 `{"id":"…","cmd":"hotkeySubscribe","gesture":"modPair","excludePids":[…]}`，首行回 `{"id":"…","ok":true,"result":{"subscribed":true}}`，之后一行一条 `{"ev":{"t":<毫秒时间戳>,"kind":"hotkey","gesture":"modPair","front":{…}}}`，关闭连接即退订。`front` 在 macOS 上是 `bundleId` / `app` / `pid` / `windowId` / `title`，在 Windows 上是 `exe`（小写文件名）/ `path` / `app` / `pid` / `windowId`（HWND）/ `title`；拿不到的字段给空串或 0，前台判断不出来时 `front` 是 `null`。前台进程在 `excludePids` 里时不推（桌面端自己在前台时由它自己的窗口处理）。可以有多个订阅者，各用各的 `excludePids`。
- 手势规则：第二个键按下、第一个还按着的那一刻触发一次；两个都松开之后才能再触发，按住不放不会重复。按着 ⇧ ⌥ ⌃（Windows：Shift / Alt / Win），或第一个键按下之后按过任何别的键（例如 ⌘C 之后再按另一个 ⌘），都不算。
- 隐私：键盘监听只取左右两个修饰键各自按没按下，以及「中途有没有按过别的键」这一个是非；按了哪个键不读、不存、不发。没有订阅者时不装任何键盘监听。macOS 上需要辅助功能授权（没有时回 `accessibility_denied`），密码输入框（Secure Input）期间不触发。
- 出错时的回包：不认识的手势回 `unknown_gesture`；老版本的 helper 回 `unknown_command`；Windows 上键盘钩子装不上回 `hook_failed`。macOS 的 helper 协议号升到 15（多了一条命令），插件更新后会重启还在运行的旧 helper。
- Windows 上有手势订阅者时，`serve` 进程不会在 60 秒空闲后自行退出。两个平台的 `diagnostics` 都多报一项 `hotkeySubscribers`。
- 新增检查：`npm run check:hotkey-logic`（状态机与订阅流的单测，已并入 `npm run check`）、`npm run check:hotkey`（起一个临时 helper 查接线，不需要授权）；`node scripts/probe-hotkey.mjs` 连上开发用 helper，打印收到的手势（标题只打长度）。Windows 的状态机单测是 `cargo test --test hotkey_logic_tests`，真机实测 `scripts/probe-hotkey-windows.mjs` 并进了 `windows-recorder-probe` 工作流。

New `hotkeySubscribe` command (macOS protocol 15; on Windows it lives in the `windows-bridge.exe serve --pipe` process and neither protocol number changes). When the left and right ⌘ keys (left and right Ctrl on Windows) are pressed together, the helper sends the frontmost app and window at that moment to its subscribers, so Forsion Desktop can reference the window you're looking at. Until now Desktop could only see this gesture while Forsion itself was frontmost. Subscribing works like Computer History: open a dedicated connection and send `{"id":"…","cmd":"hotkeySubscribe","gesture":"modPair","excludePids":[…]}`. The first reply line is `{"id":"…","ok":true,"result":{"subscribed":true}}`, each gesture then arrives as one line `{"ev":{"t":<epoch ms>,"kind":"hotkey","gesture":"modPair","front":{…}}}`, and closing the connection unsubscribes. On macOS `front` holds `bundleId`, `app`, `pid`, `windowId` and `title`; on Windows it holds `exe` (lower-case file name), `path`, `app`, `pid`, `windowId` (the HWND) and `title`. A field that can't be read is an empty string or 0, and `front` is `null` when the frontmost app can't be determined. Nothing is sent while the frontmost process is in `excludePids`, because Desktop handles the gesture in its own windows. Several subscribers can be connected at once, each with its own `excludePids`.

The gesture fires once, at the moment the second key goes down while the first is still held, and can't fire again until both keys are released. Holding the keys doesn't repeat it. It doesn't count while ⇧, ⌥ or ⌃ (Shift, Alt or Win on Windows) is held, or after any other key was pressed while the first key was down, such as ⌘C followed by the other ⌘. The keyboard monitor reads only whether each of the two modifier keys is down and whether some other key was pressed in between. It never reads, stores or sends which key that was, and no monitor is installed while nobody is subscribed. macOS needs the Accessibility permission (`accessibility_denied` without it) and never fires while Secure Input is on. An unknown gesture name gets `unknown_gesture`, an older helper answers `unknown_command`, and Windows answers `hook_failed` if the keyboard hook can't be installed. The macOS helper protocol is now 15 because the helper gained a command, so a plugin update restarts an older helper that is still running. On Windows the `serve` process no longer exits after 60 idle seconds while a gesture subscriber is connected. `diagnostics` reports `hotkeySubscribers` on both platforms. New checks: `npm run check:hotkey-logic` (state machine and subscription tests, part of `npm run check`), `npm run check:hotkey` (wiring check against a throwaway helper, no grant needed) and `node scripts/probe-hotkey.mjs` (prints gestures received from the dev helper, titles as lengths only). On Windows, `cargo test --test hotkey_logic_tests` covers the state machine and `scripts/probe-hotkey-windows.mjs` runs in the `windows-recorder-probe` workflow.

## 0.6.3 — 2026-10-12

- 修复：操作无障碍树是空的、只能看截图按坐标操作的 App（例如微信）时的四处问题（Forsion 反馈 55b984eb：让 agent 看微信朋友圈，25 轮 9 分钟没做成）。
  - 截图的坐标按什么算以前哪里都没写。现在附了截图的结果末尾多一行 `[image]`，写明这张图多大、`x` / `y` 就是这张图里的像素；参数说明和技能说明同步写清。以前模型会把截图像素换算成屏幕坐标，把本来点对的位置改错。
  - 按坐标滚动的距离以前按屏幕上的点算，而截图是窗口缩放后的图（点名要的大图是 2 倍，大窗口的图不到 1 倍），模型照着截图估的距离对不上：真模型对着 2 倍的图要滚 1800，实际滚了两倍远。现在（macOS）滚动距离和 `x` / `y` 一个单位，都是截图里的像素。
  - `expect` 没满足时结果里以前不说，正文照样是「Executed 1 checked UI action」。现在多一行 `[expect]`：没等到、动作本身已送达。无障碍树里几乎没有文字的窗口上文字条件永远等不到，这时会明说别再用 `expect`、改看截图（以前每次点击白等一个超时）。条件在动作之前就已满足时也会说明这次检查证明不了什么。
  - 按坐标的 `scroll` 和 `drag` 以前投给进程，自绘界面的 App 一个事件都收不到，结果里也不提。现在和坐标点击一样走真实输入（会把目标 App 拿到前台，结果里有 `[foreground]` 一行）。按 `ref` 的 `scroll` 仍走后台；「严格后台」设置下行为不变。
  - 真实的滚轮输入会经过鼠标工具。装着 Mos（平滑滚动）并开着「反向」时，滚动的方向被反转、距离被放大约 3 倍（实测 `scrollY` -300 滚了 867 像素），对一个新窗口的第一个滚轮事件还会被吞掉。这三样现在都处理了：先发一个零位移的滚轮事件垫掉被吞的那一下；Mos 在运行时读它的设置，发出去之前把方向和倍数抵掉。只认 Mos、只读它的全局设置（不看它的分应用例外）；别的改滚轮的工具仍可能让方向或距离不对，所以结果里保留一行 `[scroll]`，写明正值是往下、距离是大概的，提醒模型先看截图再接着滚。
  - 窗口不在当前桌面（在别的桌面，或被收起来不显示）时列不出也点不到，以前只报「窗口不在了」。现在 `act_ui` 的报错和 `find_roots` 的空结果都会说明这种可能，并给出一条 `ensure_app` 调用；`ensure_app` 对已经在跑却没有可见窗口的 App 会改为激活它（屏幕可能切到它所在的桌面），并如实报告它最后在不在前台（以前一律写「没有抢前台」，对微信不成立）。开着「严格后台」时不激活，改为说明原因、请用户自己切过去。
- 修复：插件设置里的「严格后台」「操作可视化」「受管浏览器」「浏览器工具」以前改了不生效。底层每次工具调用都会重新加载配置，把设置页里的值冲回缺省值。现在设置会一直保持。开着「严格后台」的用户从这一版起才真的不会被抢前台：这个模式下按坐标点不是控件的位置、按坐标滚动和拖拽都不会送到自绘界面的 App，`ensure_app` 也不会为了找回窗口去激活 App。
- 新增真机仪器 `npm run check:vision`（已进 `npm run check:live`）：对着一个无障碍树是空的自绘窗口（`scripts/vision-fixture`）走一遍上面四条；会把那个小窗口拿到前台约十秒。`npm run check:actions` 与 `npm run check:no-foreground` 增加对应的纯逻辑判据。

Fixed four problems when operating an app that has no accessibility tree and can only be driven from the screenshot, such as WeChat. Results that attach a screenshot now end with an `[image]` line giving its size and stating that `x` / `y` are pixels in that screenshot; before, nothing said so and models converted them to screen coordinates. On macOS the distance of a coordinate scroll is now in the same screenshot pixels (it was in screen points, so a model reading a 2x capture scrolled twice as far as it meant). An unmet `expect` now adds an `[expect]` line (the action was still delivered), and on a window with almost no accessibility text it advises leaving `expect` out there, since it will rarely match and costs the wait each time. A `scroll` or `drag` given by coordinates is now real pointer input, like a coordinate click: it was posted to the process before, which self-drawn apps ignore. It takes the foreground and the result says so; a `ref` scroll still runs in the background and strict background mode is unchanged. Real wheel input passes through mouse utilities. With Mos (smooth scrolling) running and its reverse option on, the direction came out reversed and the distance about three times larger (a `scrollY` of -300 moved 867 px in our test), and the first wheel event aimed at a new window was swallowed. All three are handled now: a zero-distance wheel event goes out first, and while Mos is running its settings are read and the direction and factor are undone before the event is sent. Only Mos is recognized, and only its global settings; other wheel utilities can still change direction or distance, so the result keeps a `[scroll]` line stating that positive is down and the distance approximate, and telling the model to read the screenshot before scrolling again. A window that is not on the current desktop (on another desktop, or hidden) can't be listed or clicked: the `act_ui` error and an empty `find_roots` now say so and name the `ensure_app` call that brings it back. `ensure_app` activates an app that is already running with no visible window (not under the strict background setting, where it explains instead), and reports whether the app ended up in the foreground instead of always claiming it didn't. Fixed the plugin's settings (strict background, action overlay, managed browser, browser tools) not taking effect: every tool call reloaded the underlying config and reset them to their defaults. They now persist, so strict background really does keep the foreground untouched from this version on. The new `npm run check:vision` drives a self-drawn stand-in app on a real machine and takes the foreground for about ten seconds.

- 修复：操作无障碍树是空的、只能按坐标操作的 App（例如微信）时，`act_ui` 里不带 `ref` / `x` / `y` 的 `keypress` / `typeText` 现在可以沿用焦点 —— 条件是目标窗口此刻就在前台（比如上一次 `act_ui` 刚点过它）。以前只认同一次调用里的点击，上一次点过、这一次只按键必报 `requires either ref or both x and y`。目标窗口不在前台时仍然报错：跟随焦点的按键不会重新激活目标窗口，硬发会打进用户正在用的别的 App；报错里写明两种改法（同一次调用里先点一下，或给出 `x` / `y`）。「严格后台」设置下行为不变。
- 修复：不带 `ref` / `x` / `y` 的 `scroll` 沿用同一次调用里上一个 `click` / `moveMouse` 落下的位置（以前必报错）；`scroll` 的参数表补上了 `x` / `y`。前面没有可沿用的位置时仍报错，报错里写明改法。
- 技能说明和工具描述写清了「省略 `ref`」的限制。
- 新增 `npm run check:actions`（纯逻辑，已进 `npm run check`）和真机仪器 `npm run check:untargeted`（用计算器走一遍；会把它短暂拿到前台）。

Fixed two `act_ui` failures in apps whose accessibility tree is empty and can only be driven by coordinates, such as WeChat. A `keypress` or `typeText` with no `ref`, `x` or `y` now follows the focus when the target window is frontmost at that moment, for example right after an earlier `act_ui` call clicked in it. Before, only a click in the same call counted, so "click in one call, press a key in the next" always failed with `requires either ref or both x and y`. It still fails when the target window isn't frontmost, because focus-following keys don't re-activate the target and would land in whatever app you're using; the error now names both fixes (click first in the same call, or pass `x` and `y`). Nothing changes under the "strict background" setting. A `scroll` with no `ref`, `x` or `y` now scrolls where the previous `click` or `moveMouse` of the same call landed, and `scroll` accepts `x` and `y`; with nothing to reuse it still fails, with an error that says how to fix the call. The skill text and tool descriptions state these limits. New checks: `npm run check:actions` (pure logic, part of `npm run check`) and the real-machine `npm run check:untargeted`.

## 0.6.2 — 2026-10-06

- 新增「侧边拼接」（macOS，协议 14）：在 Forsion 命令面板里运行「把对话贴到应用旁边」，从屏上的窗口里挑一个，对话面板就贴在它旁边。拖动、移动、缩放目标窗口时面板跟着走；拖面板或拉它贴着目标的那条边，目标窗口也跟着动。目标最小化、隐藏、去了别的桌面或全屏时面板藏起，回来再贴上；目标关掉时面板一并收起。
- 面板里是一段新对话，每条消息默认带上这个 App 的引用（可以去掉）。agent 据此把它当作默认的操作对象，用电脑操作的工具直接看、直接操作它。点进面板时，目标 App 里划选的文字（没有文字选区时是列表里选中的项）自动挂成引用；密码框一律不读。
- helper 新增三条只读命令：`dockCandidates`（屏上可贴靠的窗口，前→后）、`dockProbe`（一个窗口此刻的位置与前台 App，只读 CGWindowList、不碰辅助功能，桌面端约 60Hz 轮询）、`selection`（焦点元素的划线文本或选中项）；`setWindowFrame` 的宽高改为可省（只挪不缩放）。
- 已知限制：跨进程的窗口没法真正挂在一起，面板的层级靠「目标 App 到前台时把面板提上来」近似；Windows 暂不支持（那边的 helper 桌面端连不上）。

Docked chat panel (macOS, protocol 14). Run "Dock a chat beside an app" from the Forsion command palette and pick a window on screen. The chat panel docks beside it and follows when you drag, move or resize that window. Dragging the panel, or the panel edge that touches the window, moves or resizes the window too. The panel hides while the window is minimized, hidden, on another desktop or in full screen, and docks again when it comes back. Closing the window closes the panel. The panel holds a new chat whose messages reference that app by default (you can remove the reference), so the agent treats it as the default target and can see and operate it with the Computer Use tools. When you click into the panel, the text you selected in that app, or the items selected in a list when there's no text selection, is attached as a quote. Password fields are never read. The helper adds three read-only commands: `dockCandidates` (windows on screen you can dock beside, front to back), `dockProbe` (one window's position and the frontmost app, read from CGWindowList without Accessibility, polled by Desktop at about 60Hz) and `selection` (selected text or selected items of the focused element). `setWindowFrame` now accepts a missing width and height, which moves the window without resizing it. Known limits: windows of different apps can't truly be attached, so the panel's stacking is approximated by raising it whenever the target app comes to the front. Windows isn't supported yet, because Desktop can't reach the helper there.

- 目标窗口是 Forsion 自己（拉起引擎的那个桌面应用）时，`find_roots` / `observe_ui` / `act_ui` 的结果末尾附一行 `[forsion]` 提示，让模型改用界面命令（`list_ui_commands` → `run_ui_command` / `set_ui_setting`）。只提示不拦截：没有对应界面命令的地方仍可操作。技能说明同步加了这一条。
- `npm run check:no-foreground` 增加这条提示的 9 项判据。

When the target window belongs to Forsion itself (the desktop app that launched the engine), `find_roots`, `observe_ui` and `act_ui` results now end with a `[forsion]` line pointing the model to the UI tools (`list_ui_commands`, then `run_ui_command` / `set_ui_setting`). It is a hint, not a block: controls without a UI command can still be driven. The skill text carries the same rule.

- 「电脑历史」采集支持 Windows（协议仍是 13，与 macOS 同一套 `recordSubscribe` 订阅格式）。新增 `windows-bridge.exe serve --pipe <名字>` 常驻模式：采集器跑在独立进程里，监听只有当前用户和 SYSTEM 能连、拒绝远程客户端的命名管道，最后一个订阅者断开 60 秒后自行退出；`windows-bridge.exe recorder-protocol` 打印协议号。原有的 stdio 助手和它的协议版本不变。
- 记录内容与 macOS 相同：前台 App 切换（exe 名 + 文件说明里的显示名）、窗口标题、浏览器地址栏网址（去掉查询串）、焦点可编辑输入框里新打的字（UI Automation 的 Value / Text 模式）、点击的控件类型和按钮名、Ctrl / Win 组合快捷键。不截图，不录原始按键；键盘钩子只用来判断「有没有在打字」和识别组合键。锁屏、睡眠期间暂停。
- 始终不记录：密码框（UI Automation 的 IsPassword，报出前再复核一次）、密码管理器与 Windows 凭据界面、无痕 / InPrivate 窗口。Edge 与 Firefox 系的无痕窗口按标题标记识别；Chrome 等 Chromium 系浏览器在 Windows 上无痕窗口的标题没有标记，只能看工具栏上的无痕按钮，遍历没走完时这个窗口先按无痕处理（只留一条不带标题的切换），之后自动重走，最多 5 次。
- agent 通过 Computer Use 操作（`act`、`actBatch`、`focusWindow`、`openBrowserLocation`）期间及之后 750 毫秒，stdio 助手持有命名互斥体 `Local\tangu-computer-use-agent-active`，采集器据此把这段时间的事件标成 agent 所为。
- 已知限制：与 macOS 相同，管道只校验同一 Windows 用户，不校验对端身份。第一次读某个 Chromium 窗口时，Chrome 会在那一刻打开自己的无障碍支持，这一次可能要 1 秒左右。
- 新增 `scripts/probe-recorder-windows.mjs` 与 CI 工作流 `windows-recorder-probe`：在 Windows 真桌面上操作记事本、Chrome、Edge，核对事件与隐私边界。

Computer History recording now works on Windows too, with the same `recordSubscribe` format and protocol 13 as macOS. The new `windows-bridge.exe serve --pipe <name>` mode runs the recorder as its own resident process. It listens on a named pipe that only the current user and SYSTEM can open, rejects remote clients, and exits 60 seconds after its last subscriber disconnects. `windows-bridge.exe recorder-protocol` prints the protocol number. The stdio helper and its protocol version are unchanged. The recorder captures the same things as on macOS: app switches (exe name plus the display name from the file description), window titles, browser URLs from the address bar without query strings, newly typed text in the focused editable field (UI Automation Value or Text pattern), the type and label of clicked controls, and Ctrl and Win shortcuts. It takes no screenshots and records no raw keystrokes. The keyboard hook only tells whether someone is typing and recognizes key combinations. Recording pauses while the session is locked or asleep.

Password fields (UI Automation IsPassword, checked again before text is reported), password managers, Windows credential prompts and private or InPrivate windows are never recorded. Private windows in Edge and Firefox-based browsers are recognized by their title. On Windows, private windows in Chrome and other Chromium browsers have no marker in the title, so the recorder looks for the private-mode button in the toolbar. Until that walk finishes, the window is treated as private and leaves only an untitled switch, and the walk is retried automatically up to 5 times. While an agent acts through Computer Use (`act`, `actBatch`, `focusWindow`, `openBrowserLocation`) and for 750 ms afterwards, the stdio helper holds the named mutex `Local\tangu-computer-use-agent-active`, and the recorder marks events from that time as agent actions.

Known limitations: as on macOS, the pipe only checks that the client runs as the same Windows user. It doesn't check who the client is. The first time the recorder reads a Chromium window, Chrome turns on its accessibility support, which can take about a second once. The new `scripts/probe-recorder-windows.mjs` and the `windows-recorder-probe` CI workflow drive Notepad, Chrome and Edge on a real Windows desktop and check the events and privacy limits.

## 0.6.1 — 2026-10-02

- 修复：在 Forsion 里停用再启用 Computer Use 插件（引擎不重启的热插拔）时，每次启用都会多挂一组进程退出监听，开关拨多了会报 `MaxListenersExceededWarning`，退出时收尾也会重复执行。现在停用会摘掉这组监听，再启用也只挂一组。
- `types/tangu-agent.d.ts` 同步到引擎当前的插件 API（`requiresPlugins` 与生命周期）。
- 新增 `npm run check:exit-listeners`（已并入 `npm run check`）。

Turning the Computer Use plugin off and on again in Forsion, without restarting the engine, no longer adds another set of process exit listeners each time. Repeated toggling used to trigger `MaxListenersExceededWarning` and run the cleanup several times on exit. Deactivating the plugin now removes its listeners, and enabling it again adds a single set. `types/tangu-agent.d.ts` now matches the engine's current plugin API (`requiresPlugins` and the lifecycle). New `npm run check:exit-listeners`, included in `npm run check`.

## 0.6.0 — 2026-09-27

- 新增「电脑历史」采集（macOS，协议 13）：Forsion 桌面端开启该功能后，helper 通过新的 `recordSubscribe` 订阅，把前台 App 切换、窗口标题、浏览器网址（去掉查询串）、焦点输入框里新打的字、点击的控件名和 ⌘ / ⌃ 快捷键推给桌面端。只需要「辅助功能」授权，不截图、不录原始按键。helper 自己不落盘，保存、保留期、清除、暂停都由桌面端负责；最后一个订阅者断开后，所有观察者随即拆除。
- 始终不记录：密码管理器与钥匙串、安全输入框和 Secure Input 期间的内容，以及无痕 / 私密窗口（只留一条不带标题的切换）。桌面端下发的排除 App、排除站点和只记标题的 App 在读取辅助功能数据之前就生效。agent 通过 Computer Use 操作期间产生的事件会标成 agent 所为。
- 排除的 App 只留切到它的那一条不带标题的切换，App 里的窗口变化一概不发，连时间点和次数都不外泄。排除站点另留一条不带标题和网址的窗口标记，用来结束同一浏览器里上一个页面的计时。
- 无痕窗口、排除的 App 或站点这类没记录的时段过后，第一条可记录的 App 切换或窗口事件带 `resumed: true`。它不含那段的任何时间或内容；桌面端和引擎折叠时间线时在这里断开，没记录的时间不会算进前后的页面。
- 标题不变的导航也会被识别（同名的登录页换了站点、单页应用换了路由）：记录文字、点击和快捷键之前，以及一段输入停手时，helper 会按记住的网页区域或地址栏重读一次网址（1–2 次辅助功能读取，不重新遍历）。网址变了就当换了情境：还没报出的输入先按原来的页面报出，新页面是排除站点就直接丢掉。
- 查找浏览器网址的有上限遍历先读节点角色，再决定要不要读它的子节点，绝不向网页区域（AXWebArea）要子节点，不会逼浏览器生成整棵网页的无障碍树。
- `diagnostics` 新增无痕扫描计数 `recorderPrivateScans`、`recorderPrivateScanIncomplete`、`recorderPrivateScanStops`（只有计数，不含内容）。遍历找到网页区域后不再展开，碰到深度、节点数或时间上限也会停下，这时工具栏上的无痕标记可能没被看到；这类窗口目前仍按普通窗口记录，等真机数据再决定要不要改。
- Safari 暂时只记不带标题的切换：Safari 私密窗口的标题里没有任何标记，在真机上找到可靠的判定办法之前，整个 Safari 按私密窗口处理（`node scripts/probe-recorder.mjs` 可用来找这个信号）。其他浏览器的无痕窗口按标题和工具栏上的无痕标记识别。
- 设置了排除站点时，浏览器（含 Chrome / Edge 的 Beta、Dev、Canary 渠道，以及 Opera、Arc、Dia、Zen、Orion、DuckDuckGo、Firefox Developer Edition 等）的网址读不到，就按排除站点处理：只记一条不带标题的切换。
- 点击只在那一点最上面的窗口属于前台 App 时才记录。点在 Spotlight、Raycast、通知、Dock、菜单栏图标这类不抢前台的窗口上，不会被记成前台 App 里的点击。
- 已知限制：`recordSubscribe` 只校验连接方和 helper 是同一个 macOS 用户，不校验对端的代码签名，helper 也不知道桌面端是否开着电脑历史。只要 helper 在运行（Computer Use 和电脑历史都会拉起它），同一用户下的任何进程都能自己订阅、带上自己的策略：即使桌面端的电脑历史已关闭或暂停，这条订阅照样收到事件，桌面端设置的排除 App 和排除站点也管不到它。helper 内置的排除（密码管理器、钥匙串、安全输入框、Secure Input、无痕窗口）照常生效。同一用户的进程本来就能在同一个 socket 上调用 `getUserContext`、`axReadText`、`focusedElement`、`look` 等辅助功能命令读取屏幕上的内容，这是同一个暴露面，所以这一版接受这个风险。对端签名校验留作后续工作。
- 新增 `npm run check:recorder-logic`（单测，已并入 `npm run check`）与 `npm run check:recorder`（起一个临时 helper 验证订阅接线，无需授权）。

The macOS helper can now record Computer History for Forsion Desktop (protocol 13). While the feature is on, Desktop opens a `recordSubscribe` stream and the helper pushes app switches, window titles, browser URLs without query strings, newly typed text in the focused field, the names of clicked controls and ⌘/⌃ shortcuts. It needs only the Accessibility permission: no screenshots and no raw keystrokes. The helper stores nothing itself. Desktop owns storage, retention, clearing and pausing, and the helper removes every observer once the last subscriber disconnects. Password managers, Keychain, secure text fields, Secure Input and private browser windows are never recorded (a private window leaves only an untitled switch). Excluded apps, excluded sites and title-only apps from Desktop apply before any Accessibility data is read, and events caused by an agent's Computer Use actions are marked as such. An excluded app leaves only the untitled switch to it. Window changes inside it aren't sent at all, so not even their timing or count leaves the helper. An excluded site also leaves one window marker without a title or URL, which ends the timing of the previous page in the same browser. After a stretch that wasn't recorded (a private window, an excluded app or an excluded site), the first recordable app or window event carries `resumed: true`. It carries nothing about that stretch. Desktop and the engine break the timeline there, so the unrecorded time isn't counted toward the pages around it.

Navigation that keeps the page title is caught too, such as a sign-in page with the same name on another site or a route change in a single-page app. Before it records text, a click or a shortcut, and when a stretch of typing settles, the helper reads the URL again from the web area or address field it remembered for that window. That's one or two Accessibility reads, with no new walk. A changed URL counts as a new context: pending text is reported for the page it was typed on, or dropped if the new page is an excluded site. The capped walk that looks for the browser URL now reads each node's role before deciding whether to read its children, and it never asks a web area (AXWebArea) for its children, so the browser isn't pushed into building the accessibility tree of the whole page. `diagnostics` now reports private-scan counts: `recorderPrivateScans`, `recorderPrivateScanIncomplete` and `recorderPrivateScanStops` (counts only, no content). The walk stops expanding once it finds the web area, and it also stops at its depth, node and time limits, so a private-mode marker in the toolbar can be missed. Such windows are still recorded as normal windows for now, until real-machine data settles whether that should change.

Safari is recorded as untitled app switches only for now. Its private windows carry no marker in the title, so every Safari window is treated as private until a reliable signal is found on a real machine (`node scripts/probe-recorder.mjs` helps look for one). Private windows in other browsers are detected from the title and from private-mode labels in the toolbar. When sites are excluded and a browser's URL can't be read, that moment is treated as an excluded site and leaves only an untitled switch. This covers Chrome and Edge Beta, Dev and Canary as well as Opera, Arc, Dia, Zen, Orion, DuckDuckGo, Firefox Developer Edition and similar browsers. A click is recorded only when the topmost window at that point belongs to the frontmost app. Clicks on Spotlight, Raycast, notifications, the Dock or menu bar icons are not recorded as clicks in the frontmost app.

Known limitation: `recordSubscribe` only checks that the client runs as the same macOS user as the helper. It doesn't check the client's code signature, and the helper doesn't know whether Computer History is on in Forsion Desktop. While the helper is running (Computer Use and Computer History both start it), any process of that user can open its own subscription with its own policy. That subscription gets events even when Computer History is off or paused in Desktop, and Desktop's excluded apps and sites don't apply to it. The helper's built-in exclusions (password managers, Keychain, secure text fields, Secure Input and private windows) still apply. Any process of that user can already call the helper's Accessibility commands on the same socket, such as `getUserContext`, `axReadText`, `focusedElement` and `look`, to read what's on screen. That's the same exposure, so this release accepts the risk. A peer signature check is future work.

## 0.5.8 — 2026-09-26

- 修复 Windows 助手在没装过 VC++ 运行库的干净 Windows 上起不来：助手改为静态链接 MSVC 运行库，不再依赖 `VCRUNTIME140.dll`。发布前的包内容检查会拦下仍依赖 VC++ 运行库的 Windows 助手。

The Windows helper now links the MSVC runtime statically, so it starts on clean Windows machines without the Visual C++ Redistributable (it no longer needs `VCRUNTIME140.dll`). The release check rejects a Windows helper that still depends on the Visual C++ runtime.

## 0.5.7 — 2026-09-25

- 修复 Windows / Linux 上 `tangu computer-use setup` 与 `doctor` 打印结果后进程不退出：这两个一次性命令结束前会关掉助手进程。macOS 不受影响。

On Windows and Linux, `tangu computer-use setup` and `doctor` now exit after printing their result. Both one-off commands close the helper process before they return. macOS was not affected.

## 0.5.6 — 2026-09-25

- macOS 助手改用固定证书签名。从这一版起，助手更新会保留「辅助功能」与「屏幕录制」授权，不用再重新授予。从旧版升级上来时需要最后授权一次。安装过程仍然不访问钥匙串，也不会要你输入密码。
- 第一个发布到 npm 的版本，随包带齐 macOS（arm64 / x64）、Windows 与 Linux 助手。已安装 Forsion 的机器会在后台下载新版，下次启动时换上。

The macOS helper is now signed with a fixed certificate, so later helper updates keep the Accessibility and Screen Recording grants. Upgrading from an earlier version asks for them one last time. Installation still never touches the keychain or asks for a password. This is also the first version published to npm, and it ships the macOS (arm64 and x64), Windows and Linux helpers. Installed copies of Forsion download new versions in the background and switch to them on the next launch.

## 0.5.5 — 2026-09-21

- 首次引导改由 Forsion 桌面端实测「辅助功能」与「屏幕录制」两项授权：都已授权就不再弹引导卡，缺哪项就在卡里直接安装 helper 并请求授权；引导说明补齐英文。

The setup card is now driven by the Accessibility and Screen Recording grants that Forsion Desktop checks itself. It only appears while a grant is missing, and it can install the helper and request access in place. The setup guide now has English text.

## 0.5.4 — 2026-09-10

- 修正 Windows / Linux 桌面操作指引：从窗口发现开始，不再要求调用仅 macOS 支持的应用启动工具。
- 明确已可用的工具可以直接调用，避免误把重复加载提示当成整个电脑控制功能故障。
- 新增三平台离线契约检查；这是工具与指引校验，不代替 Windows 真机操作验收。

Windows and Linux guidance now starts with window discovery instead of the macOS-only app launcher. Available tools can be called directly without loading them again. Offline checks cover tool visibility and instructions on all three platforms; native Windows GUI acceptance testing remains separate.

## 0.5.3 — 2026-09-09

- 修复首次安装 Computer Use 时弹出 `codesign` 钥匙串密钥访问框：macOS 助手在构建阶段组装、签名，以完整 App ZIP 随包交付；安装时只校验和复制，不再查找用户 Developer ID、导入本地证书或访问私钥。
- 修复拒绝旧签名弹窗后留下的半安装 App；校验完整签名与随包内容，采用临时目录验证、互斥安装和失败回滚，并识别同协议号的旧助手。
- 新增 `check:installer` 与 `scripts/verify-macos-bundles.mjs`，验证首次安装、升级、半安装修复、损坏包、并发和回滚；桌面打包之后再次校验 ZIP，防止递归签名改写内置助手。
- 当前构建使用 ad-hoc 签名，不等于 Developer ID 或 Apple 公证。从旧本地证书迁移及助手升级后，macOS 可能要求重新授予辅助功能与屏幕录制；安装无需钥匙串密码，已有钥匙串条目不会自动删除。

macOS helpers now ship as complete, sealed app archives. Installation never discovers signing identities, imports certificates or accesses private keys. Interrupted older installations are repaired, concurrent installs are serialized, and failed replacements restore the previous app. The current ad-hoc build is not Developer ID-signed or notarized; macOS may request Accessibility and Screen Recording access again after migration or updates.

## 0.5.2 — 2026-09-08

- 修复旧 0.5.1 插件与新版前台信号 helper 同版本导致桌面播种跳过更新：发布独立版本，随包携带已构建的 macOS arm64 / x64 helper。
- 自动升级 helper 后显式重启常驻进程，即使协议号和安装路径相同，也不会继续运行旧二进制；安装或重启失败均交给现有引导反馈。
- 新增真实二进制启动信号检查 `check:helper-signal` 与安装/重启顺序回归 `check:helper-refresh`。

Computer Use now ships as a distinct version so Desktop replaces older 0.5.1 bundles. Successful helper upgrades restart the daemon even when its protocol and path are unchanged. Tests cover actual packaged signal output and installer/restart failures.

## 0.5.1 — 2026-09-08

- 为 Genesis Mini Panel 提供 macOS 前台输入活动信号：实际 HID 输入/前台激活开始发布短期租约，递归输入作用域结束后停止；AX 和 PID 后台路径不触发。
- 信号在 helper socket 同目录的 `foreground.json`，带 PID 与过期时间；进行中每秒续期，避免每帧写盘。构建/安装脚本已纳入 reporter，新行为需要重新构建 helper。
- 新增隔离 Swift 回归仪器 `npm run check:mini-foreground`，覆盖后台静默、嵌套输入、结束及短点击宽限。

为 Forsion Desktop 权限引导提供独立的原生接口：

- `permissionStatus` 只读取辅助功能信任状态、屏幕录制预检和授权主体，不抓图、不请求权限、不缓存。
  同时返回 `settingsFrontmost` 和可选 `settingsWindow: {x,y,width,height}`，坐标为 CG 全局坐标
  （左上原点、y 向下）；窗口按系统设置的 PID、layer 0、可见有效矩形筛选，取最大窗口，不依赖 AX 或窗口标题。
  调用端必须只连接已有 socket：`macosHelper.command()` 会自动启动 helper，不适合页面首屏状态读取。
- `registerPermissions` 可选 `kind: 'accessibility' | 'screenRecording'`，只请求该项；单项屏幕录制
  返回系统 request 的 `screenRecording` 结果，不做 capturable probe。省略 `kind` 保持原先的双项请求行为。
- `checkPermissions` 可选 `fresh: true`，绕过并重新建立成功缓存，验证失败会清除旧成功；只用于用户主动
  授权后的验证。此参数不清除 macOS 自身的 TCC 缓存，预检通过仍不等于实际可采集。

原生 arm64 / x64 产物随包更新；兼容原有命令，协议号保持 12。新增隔离系统 API 的权限检查，
验证状态读取无授权副作用、单项请求隔离、撤权后 fresh 不残留成功缓存及未授权时的窗口矩形筛选。

## 0.5.0 — 2026-09-07

**随 Forsion Desktop 内置。** 不再需要从市场安装或跑 `install.sh`:桌面启动时把随包的捆绑包播种进
`<home>/plugins/tangu-computer-use/`(只在随包版本比已装的新时替换;不降级、不碰更新的手装副本),
设置里显示「内置」且不提供卸载 —— 不想用就关掉开关。native helper 仍在第一次用到工具时自动装。
开发者装法 `sh install.sh dev` 保留,用于只迭代本包。

**同步上游 v0.5.1**(自 v0.5.0,`4b8dbd7e`,2026-08-31)。工具契约零变化;拿到三处 macOS 修复:
`find_roots` 的性能与 ScreenCaptureKit 探测死锁(窗口封顶 128、广度发现时 AX 超时 1.0s→0.25s、
探测改回调)、**小窗口截图不再落进 1920×1080 的默认画布**(此前坐标映射错乱的根因)、同进程的
AXDialog 不再抢走显式选中的目标窗口(新文件 `root-selection.ts`);`setup-helper` 下载加 120s 超时;
Windows helper 路径可用 `PI_COMPUTER_USE_WINDOWS_HELPER_PATH` 覆盖。
⚠️ 上游 git 里跟踪的 prebuilt 二进制在两版之间字节相同而 `bridge.swift` 改了 —— 同步只拷源码、
native 一律本地重编;本包随附 arm64 + x64 两份新编 helper(`build-native.mjs --arch all`)。

**协议号 11 → 12**:上游改了 helper 的原生行为(截图画布尺寸、根列表时序),按纪律 bump。
已在跑的老 daemon 会被识别出来重启,并按 0.4.0 的引导自愈就地重装。

顺手修掉文档漂移:包里一直是 12 个工具(上游 11 + 自研 `ensure_app`),六处写着 11。

## 0.4.0 — 2026-07-29

**示意光标和边缘光效终于真的画在屏幕上了。** 0.3.0 那轮修的是几何(算得对不对),这轮才发现算得再对
也没用 —— 两个覆盖层压根没被用户看见,而且是两个互不相干的原因:

- **边缘光效从未出现过一次**。定位窗口矩形用的 `CGWindowListCreateDescriptionFromArray` 对**别的进程**
  的窗口恒返回空数组(同一个 windowId:它 count=0,`CGWindowListCopyWindowInfo(.optionIncludingWindow)`
  count=1 且 bounds 正确)。拿不到矩形就 `return`,窗口连建都没建过。这个功能自加进来就一直是死的。
- **示意光标随时会被压在下面**。两个覆盖层都没设 `window.level`,待在普通层(0);而宿主是 `.accessory`
  永不激活,所以只要被操控的 App 被激活一次,覆盖层就沉到它下面。上游想用
  `window.order(.above, relativeTo: 目标窗口号)` 解决,但那个 API 只在**本进程自己的窗口之间**有意义,
  传别的进程的窗口号是**空操作**(实测:既不上移也不消失)。现在光效 `.floating`、光标 `.screenSaver`。

留了仪器:`npm run check:overlay` 按 100ms 采样 `CGWindowListCopyWindowInfo` 的窗口栈,断言两个覆盖层
**都上了屏、且 z 序在被操控窗口之上**。"窗口存在"和"用户看得见"是两件事,只有前者的测试骗了我们两轮。

**首次安装和更新不再需要开终端。** 也是两半:

- vendor 的 `ensureInstalled()` 本来就会自动跑 `scripts/setup-helper.mjs`(还正确处理了
  `ELECTRON_RUN_AS_NODE`)—— 是我们自己在 tools.ts 里加的「没装就返回指导文本」抢在它前面 return,
  把上游的自动安装堵死了。
- 而 `ensureInstalled()` 只判断可执行文件**存不存在**,不判断新旧;插件升级后老二进制留在原地 →
  协议不匹配 → 报错让用户去终端。现在比对 bundle 随包二进制与已装二进制的哈希,过期就地重装。

权限仍然只能用户自己拨(系统安全设置),但现在会自动把 App 预登记进隐私面板并**打开对应面板**,
用户只需拨一下开关;每个面板每进程只开一次,免得 agent 重试时刷屏。

四处用户可见文案同步改掉了「去终端敲 `tangu computer-use setup`」:`manifest.json` 的引导卡
(用户真正看到的那张)、`skills/computer-use/SKILL.md`(不然 agent 还会照旧念给用户听)、
`main.js` 的旧 helper 提示、`install.sh` 结尾。CLI 本身保留,当修复入口用。

**Codex 评审后修掉的(16 条,全收)**,其中三条足以让上面两件事白做:

- **协议号还停在 10** —— 装新二进制不等于换掉正在跑的 daemon。协议号不变的话,0.3 的 daemon 能通过
  `ensureProtocol()` 继续服务,你重启 Forsion 也还是看不见叠层。现为 **11**。
  这轮只改了窗口层级和一个 CGWindowList 调用、没加新命令,正是最容易忘 bump 的形状。
- **「过期」判定恒为真** —— `installHelperApp()` 是复制后**在原地重签**,Mach-O 字节必然变,
  拿随包源二进制去比已装的可执行文件永远不等 → 每个新进程都跑一遍完整安装,还可能每次弹钥匙串。
  改比 `Contents/Resources/source.sha256`(签名前的源哈希,`installHelperApp` 专门写它就是为这个)。
- **发布只编了一个架构** —— CI 跑在 arm64 runner 上,`npm run build:native` 不带参数只编 `process.arch`,
  发出去的包里没有 x64 那份。Intel Mac 的「随包自动安装」会退化成本地 Swift 编译,没装 Xcode 命令行
  工具就直接失败。改 `--arch all` 并加发版前的硬门槛。

其余:权限真值改问 `checkPermissions`(`diagnostics` 那项只是 `CGPreflight` 缓存值,bridge.swift 自己的
注释就写着这点);一次只开一个隐私面板(系统设置是单窗口,连开两个后一个会顶掉前一个,而两个都被记成
"开过了");安装的共享 Promise 只跟子进程生死绑定,超时/取消只中断**等待**;`cgWindowBounds` 增加
`kCGWindowIsOnscreen` 检查(最小化的窗口也会返回 bounds,光效会留在它原来的位置);光标层级从
`.screenSaver`(1000)降到 `.popUpMenu + 1`(102)—— 够盖住 agent 会碰到的一切,但不再盖住屏保和系统警告;
就绪失败时只有「自动安装真的失败了」才提终端命令(否则 Linux 缺 AT-SPI 这类错误会被这句话盖住)。

仪器也修了三条,其中两条是**假绿灯通道**:`check:overlay` 现在要求先有干净起跑线(光标空闲 8 秒才隐藏,
上一个仪器留下的窗口足以让断言通过)、断言只看动作**之后**的帧;不再写死 `/Applications`
(标准用户装在 `~/Applications`);`killCalculator` 超时改抛错而不是静默放行。
并在脚本头写清它**不证明**什么:只看窗口的创建/层级/z 序,画布画了个空照样能过。

## 0.3.0 — 2026-07-27

**后台点击不再抢前台**。之前 agent 看着截图"盲点"(只给坐标、没有元素引用)一定会把目标 App 拉到前台、
顺手把你的鼠标拽走 —— 这是上游的设计:物理事件走后台通道会被非活动窗口直接丢掉,所以坐标点击一律直连前台。
现在坐标点击**先在目标 App 自己的层级里做一次 AX 命中测试**,命中可按压控件就直接按下去:不抢焦点、不动
真鼠标、照常画示意光标和边缘光效。命不中(网页内容、文本框、画布)才退回原来的前台路径,行为与上游一致。
右键/中键/双击语义 AX 表达不了,仍走前台。

**实时画面真的是实时的了**。helper 改为给被操控的窗口开一条**常驻 ScreenCaptureKit 取景流**,取一帧只是
从缓存拿最新那张(实测中位 12ms,之前每帧都要重新协商一次采集会话),视图轮询从 1 秒提到 120ms ≈ 8fps。
没人看了自动停流。分辨率相应调低(默认最长边 800),放大取景时才要高清原图。

**画面不再有留白**。两处各占一半:

- helper 那头:上游截窗口时不设输出尺寸,ScreenCaptureKit 会**按整块屏幕出图**、把窗口摆在左上角、
  其余全是白的 —— 230×408 的计算器出来是一张 1920×1080 的大白图。留白是烤进 JPEG 的,前端救不回来。
  现在取景流和单帧兜底都按窗口尺寸出图。
- 视图那头:画布(取景框)会**按窗口的宽高比变形**,画面严丝合缝铺满它;卡片里剩下的空间是卡片底色,
  不再是画中的黑边。宽窗口 → 矮画布,竖窗口 → 窄画布。

**Codex 评审后的第二轮**(11 条,9 条修掉):

- 示意光标的覆盖层原来只开**主屏**那么大 —— 副屏上的点击把光标画到了窗口之外,看不见。现在横跨所有
  显示器,单屏行为完全不变(几何有单测钉住)。**这多半才是"辅助鼠标没有出现"剩下的那一半。**
- 后台 AX 点击原来会被**反着报**成「抢了前台」:坐标点击在 TS 层永远被判 needsForeground,
  于是 policy 恒为 foreground,而 helper 已经在后台完成了它。
- 用户放大取景时我们会换更高清的原图,像素翻倍而倍率不动 → 画面凭空放大一倍。现在按像素比补偿,
  保住看到的大小。
- 拖动窗口边缘时尺寸每帧都在变,一变就重开流 = 整个拖动过程都在重开(而重开期间只能回落单帧截图)。
  加了 0.6 秒的稳定去抖。
- 静止的窗口原来每秒被重编 8 次 JPEG。现在带帧号来,没变就只回一句 `unchanged`。
- 三个竞态:停流前会复核是不是真的还闲着;启动后、采纳前就失败的流不再被当活流装进来(否则永远
  不吐帧且再也不会重开,加了看门狗兜底);共享单飞落地时只清自己那一份槽。

**协议号 7 → 10**。helper 必须重装(`tangu computer-use setup`;本地 ad-hoc 签名的机器加
`PI_COMPUTER_USE_ALLOW_ADHOC_UPDATE=1`),否则新功能一件都不会出现。

**留下的仪器**(下次从跑脚本开始,不从重新推演开始):`npm run check:live` 真机验后台点击与实时画面
(会开一下计算器);`harness/harness.html` 的「量一量」逐一走过每种窗口形状验布局。

## 0.2.0 — 2026-07-26

**改成 Forsion 捆绑包**。一个目录同时带上引擎侧的 11 个工具、配套技能和桌面视图,装一次就位,不用再单独
`tangu install`。装法改为 `sh install.sh dev|prod`。旧的独立引擎插件(0.1.x,装在 `<home>/tangu/plugins/`)
与新捆绑包是同一个插件 id,两份同时在会重复装载 —— `install.sh` 会检测并提示你自行删掉旧的。

**看得见 agent 在动哪个窗口**:

- 被操控的窗口会亮起一圈**边缘光效**(原生绘制,点击穿透、不抢焦点、跟着窗口移动;窗口关掉就熄灭)。
  开关沿用「操作可视化」那一项,和示意光标同一个 —— 它俩本来就是同一件事。
- 新增视图**「被操控的窗口」**:实时显示那个窗口的画面。配套技能会让 agent 在开始操作前把它摆到
  Agent Desk 上,于是你能直接看着它做事。看不见的时候(面板收起/切走标签页)自动停止取画面,不白烧。
  目前仅 macOS —— Windows 的 helper 是个 stdio 子进程,桌面端够不着它。
- 拿不到画面时如实说明原因(最常见是没给「屏幕录制」权限),不会留着上一帧假装实时。
- 实时画面的取景请求做了收敛:「最近被操控的窗口还算数多久」封了 2 分钟硬上界 —— 没有这道闸,一个插件
  就能把早已结束的一次操作变成对那个窗口的长期取景权。多个视图同时在场只发一次请求(每帧都是真实截屏)。

**同步上游 pi-computer-use v0.5.0**(自 v0.4.3,50 个提交):

- **工具输出封顶**:超长结果会被截断并给一个 `@o` 续读句柄(`read_text`),不再有一次 observe 或
  evaluate_browser 就把上下文撑爆的可能。
- **helper 不再需要管理员**:已有的可写 `/Applications` 安装留在原地,其余一律装进 `~/Applications`。
  ⚠️ 如果你的 `/Applications` 不可写,helper 会搬家,macOS 会要求重新授权一次。
- **启动 helper 改用直接路径**而不是 bundle id —— 系统里若残留同 id 的旧副本,不会再被它抢走。
  运行中的 daemon 也会校验是不是当前这份二进制,不匹配就重启。
- 工具契约收紧(**破坏性**):删掉 `doubleClick`(用 `clickCount`)与 `wait` 动作(用 `wait_for` /
  `expect`);`click` 拆成「按 ref」与「按坐标」两个互斥形态;`observe_ui` 只认 `@r` root,不再猜
  app/窗口标题;`search_ui` 的 `action` 改名 `capability` 且不再分页;`wait_for` 与 `act_ui.expect`
  改用同一套条件字段;`act_ui.headless` 参数取消 —— 严格后台改由插件设置控制。
- `launch_browser` 不再收 `browser`/`port` 参数,改由新设置项**受管浏览器**(Chrome / Helium)决定。
- 新增 **Linux 支持**(AT-SPI2 + X11);macOS 的窗口发现范围收窄、幽灵光标生命周期修复、浏览器条件与
  鼠标键校验、wait 结果 JSON 安全等一批上游修复。

## 0.1.0 — 2026-07-16

- 首发。fork `injaneity/pi-computer-use`(MIT)成 Tangu 引擎插件,macOS + Windows。
