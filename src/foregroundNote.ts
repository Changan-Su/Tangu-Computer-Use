/**
 * 前台透明化:从 act 结果的 details.execution 里判断「这次动作是否夺取了前台焦点」,给模型一句明示。
 *
 * 背景:vendor 把 escalation/delivery 只写进结构化 details.execution(bridge.ts buildToolResult),
 * **不进模型读到的 text**。于是文本框点击悄悄升级到前台 HID、抢焦点,模型/用户都看不见。这里在适配层
 * 从 execution 里还原该事实,附一行提示——不动 vendor。best-effort:execution 形状变了就静默返回空串
 * (提示消失,不报错),故留了 no-foreground.check.mjs 单测钉住这套判据。
 *
 * 判据(满足其一即「用了前台」):
 *   - escalatedToForeground===true(后台先试、被 foreground_required 顶到前台)
 *   - delivery==='hid'(真实物理输入)
 *   - deliveryPolicy==='foreground'(直奔前台,如 needsForeground 路径不置 escalated 标记)
 *
 * ⚠️但 delivery==='ax' 一票否决 policy:按坐标的右键 / 拖拽,以及后台画面没变、升到前台的点击,policy 是
 * foreground;而 helper 会先做 AX 命中测试、命中就在后台按下去,压根没动焦点。
 * 不否决的话,每一次成功的后台盲点都会倒过来跟用户说"我抢了你的前台"。但 rootDelta 里实际聚焦的证据优先于送达方式。
 */

interface ExecStep {
  frameChange?: "changed" | "similar";
  pageChanged?: boolean;
  recoveryHint?: string;
  outcome?: string;
  error?: { code?: string; message?: string };
  evidence?: { addressCheck?: string; confirmedWaypoints?: number; requestedWaypoints?: number };
  performed?: { delivery?: string; grounding?: string; verification?: string; semanticAction?: string; inputDispatch?: string };
  accessibilityPress?: boolean;
  pressUnconfirmed?: string;
  pressConfirmed?: boolean;
  earlierPressTookEffect?: string;
  escalatedToForeground?: boolean;
  escalationReason?: string;
  delivery?: string;
  deliveryPolicy?: string;
  steps?: ExecStep[];
  rootDelta?: Array<{ change?: string; kind?: string; pid?: number }>;
}

/** Surface native facts without copying field contents or the whole internal trace. */
export function executionSummary(details: unknown) {
  const d = details as { config?: { headless?: boolean }; execution?: ExecStep } | undefined;
  const exec = d?.execution;
  if (!exec || (!exec.outcome && !exec.error)) return undefined;
  // 「没有再按」的那次结果没有送出任何动作,不列步骤。
  const steps = (exec.earlierPressTookEffect ? [] : exec.steps?.length ? exec.steps : [exec]).map(s => ({
    recoveryHint: s.recoveryHint,
    outcome: s.outcome ?? 'unknown',
    delivery: s.delivery ?? s.performed?.delivery ?? 'unknown',
    policy: s.deliveryPolicy ?? 'unknown',
    accessibilityPress: s.accessibilityPress || undefined,
    pressUnconfirmed: s.pressUnconfirmed || undefined,
    pressConfirmed: s.pressConfirmed || undefined,
    grounding: s.performed?.grounding,
    verification: s.performed?.verification,
    semanticAction: s.performed?.semanticAction,
    confirmedWaypoints: s.evidence?.confirmedWaypoints,
    requestedWaypoints: s.evidence?.requestedWaypoints,
    addressCheck: typeof s.evidence?.addressCheck === 'string' ? s.evidence.addressCheck : undefined,
    error: s.error ? { code: s.error.code, message: s.error.message?.slice(0, 384) } : undefined,
  }));
  return { outcome: exec.outcome ?? 'unknown', frameChange: exec.frameChange, pageChanged: exec.pageChanged || undefined, strictBackground: d?.config?.headless ?? null, steps,
    earlierPressTookEffect: exec.earlierPressTookEffect || undefined,
    error: exec.error ? { code: exec.error.code, message: exec.error.message?.slice(0, 384) } : undefined };
}

function accessibilityPressNote(steps: Array<{ accessibilityPress?: boolean; pressUnconfirmed?: string; pressConfirmed?: boolean }>): string {
  const unconfirmed = steps.find((s) => s.pressUnconfirmed)?.pressUnconfirmed;
  // 页面上看得到这一下起了作用(不只是焦点移过去):bridge 已经不把「再按同一个」当重试,下一下还是后台按下。
  // 这时不能再说「再按一次就是真实点击」——那句只在没看到效果时成立。
  if (!unconfirmed && steps.some((s) => s.pressConfirmed)) return 'This press went through accessibility, in the background, and the page changed after it. Pressing the same element again is a new press: it also goes through accessibility and stays in the background.\n';
  // 没看到效果(只有焦点移过去):再按同一个就是真实点击——前提是到那时页面还是没变;变了说明上一下已经生效(只是慢),再按算新的一下。
  if (!unconfirmed) return steps.some((s) => s.accessibilityPress) ? 'This press went through accessibility, in the background. Check its effect in place. For a send or submit, observe once and report any remaining uncertainty. For reversible navigation only, when switching windows is acceptable and the effect is visibly absent, a repeat can send a real click and take the foreground.\n' : '';
  // 页面读之前已经问过(helper 的 webFlush),窗口也提上来过:到这里还没变化,是没生效还是界面没刷新分不出来。
  // 只叫模型看,不叫它再按;它真要再按同一个元素,bridge 会先比窗口变没变(earlierPressTookEffect)。
  const sent = 'This press was sent through accessibility and nothing in the page has changed yet. That does NOT mean it failed: the interface may not have refreshed. Do not press again now.';
  return unconfirmed === 'current_screenshot'
    ? `${sent} The window was brought forward and the attached screenshot is current. Next, only look: read the screenshot, or call observe_ui again (wait first if the page may still be loading). After a submission, report any remaining uncertainty. Only reversible navigation can be retried when switching windows is acceptable.\n`
    : `${sent} The window could not be brought forward, so nothing here shows whether it landed. Next, only look: call observe_ui again. If it still shows no change, ask the user to check the window.\n`;
}

const navigationNotes: Record<string, string> = {
  address_focus: 'The address bar of this exact Chrome window has focus. Type the complete URL in one action using the new stateId.',
  address_focus_unconfirmed: 'Chrome did not confirm address-bar focus. Inspect the screenshot before typing.',
  address_value: 'The complete URL is in the address bar. Send Return once on this state and inspect the destination.',
  address_mismatch: 'The address bar does not contain the expected URL. Do not submit. Select it again with Mod+L, then check the new screenshot.',
  address_waiting_for_match: 'No input sent. The exact URL suggestion is not ready. Inspect the next screenshot. If it shows the matching URL, request Return once more.',
  address_pending: 'Chrome received the URL submission. Inspect the returned screenshot. If navigation is still pending, request Return once for a read-only status check. The helper will not submit the URL again.',
  address_dispatch_unknown: 'The helper could not confirm delivery of Return. Check the destination in the returned screenshot. Further Return requests only read status.',
  document_already_open: 'The requested URL was already open in the verified tab. Check the page contents.',
  document_changed: 'The browser document changed. Check the displayed destination or redirect before continuing.',
  document_url: 'The exact window committed the requested document URL. Inspect the page for the task result.',
};

export function executionNote(details: unknown): string {
  const summary = executionSummary(details);
  if (!summary) return '';
  const strict = summary.strictBackground ? '[policy] Foreground input is unavailable for this operation. Report the blocked step if it needs focus.\n' : '';
  if (summary.earlierPressTookEffect) {
    // 页面变了是证据,不是定论(页面上的时钟也会动):说清楚变了什么,让模型看了再定;它再按一次就发出去。
    const moved = summary.earlierPressTookEffect === 'picture' ? 'the picture around the element has changed (a current screenshot is attached)' : 'the page has changed (see the changes in this result)';
    return `[execution] ${JSON.stringify(summary)}\nNothing was sent this time. The earlier press of this element showed no change in its result; since then ${moved}, so that press most likely took effect late. Check the returned state before anything else: if it shows the result you wanted, continue. After a send or submit, observe once and report any remaining uncertainty. Repeat only a reversible action whose missing effect you can verify.\n` + strict;
  }
  const navigation = navigationNotes[summary.steps.at(-1)?.verification ?? ''];
  if (navigation) return `[execution] ${JSON.stringify(summary)}\n${navigation}\n` + strict;
  if ((details as { pixelsOnly?: boolean })?.pixelsOnly && summary.outcome === 'unknown' && !summary.error) {
    const hint = summary.steps.at(-1)?.recoveryHint;
    // 12-13 反馈:不是 key window 的网页点了之后画面没变、无障碍树却已经变了(表单其实开了),模型以为没反应连点六七次。
    if (summary.pageChanged) {
      return `[execution] ${JSON.stringify(summary)}\nThe page content changed after this input (its accessibility tree changed), but the picture did not; the input may have taken effect. Check this root with observe_ui in semantic mode. If this was a send or submit, do not press it again: report what you see and any uncertainty.\n` + (hint ? hint + '\n' : '') + strict;
    }
    const frame = summary.frameChange === 'changed' ? 'The window image changed. '
      : summary.frameChange === 'similar' ? 'The window images look similar. A similar picture does not prove the input had no effect; before pressing the same control again, check this root with observe_ui in semantic mode. If this was a send or submit, do not press it again: report what you see and any uncertainty. ' : '';
    return `[execution] ${JSON.stringify(summary)}\n${frame}Check the attached screenshot for the intended result. Continue from what is visible. After an uncertain submission, check once for confirmation. If it remains unclear, stop and report that.\n` + (hint ? hint + '\n' : '') + strict;
  }
  const meaning = summary.error || summary.outcome === 'didnt'
    ? 'The executor reported a failure. Inspect the current screenshot and any new window before another action. After a submission, verify once in place and report any remaining uncertainty.'
    : summary.outcome === 'unknown'
      ? 'The input was attempted; its effect is UNVERIFIED. Inspect the returned state. After a send or submit, check once in place using observe_ui and report any remaining uncertainty. Keep background-only tasks in the background.'
      : 'The native executor confirmed this action; still verify the requested task result.';
  return `[execution] ${JSON.stringify(summary)}\n${meaning} Jev and act_ui use the SAME executor and foreground policy. A missing foreground transition does not mean Jev is background-only.\n`
    + webFieldFocusHint(summary, details)
    + (summary.steps.at(-1)?.recoveryHint ? summary.steps.at(-1)!.recoveryHint + '\n' : accessibilityPressNote(summary.steps))
    + (summary.strictBackground === false ? 'When the requested result is visible, finish the turn. Desktop automatically returns to the originating conversation.\n' : '')
    + strict;
}

/** The helper's web-field setText refusal (sent before any key event): keys would reach another window of the app. */
export const WEB_FIELD_NOT_TYPED = 'Nothing was typed. Keyboard input for this web field';
function webFieldFocusHint(summary: NonNullable<ReturnType<typeof executionSummary>>, details: unknown): string {
  const refused = [summary.error, ...summary.steps.map(s => s.error)].some(e => e?.code === 'foreground_required' && e.message?.startsWith(WEB_FIELD_NOT_TYPED));
  if (!refused) return '';
  if (summary.strictBackground) return 'Nothing was typed. This field only takes keyboard input in a focused window, and foreground input is unavailable. Report the blocked step.\n';
  const target = (details as { target?: { app?: string; bundleId?: string; windowRef?: string } } | undefined)?.target;
  const call = target?.windowRef ? `ensure_app(${JSON.stringify({ ...(target.bundleId ? { bundleId: target.bundleId } : { app: target.app }), foregroundRoot: target.windowRef })})` : 'ensure_app with foregroundRoot set to this root';
  return `Nothing was typed into the field. Call ${call} now, observe the root it returns, then repeat this setText once. If it is refused again, report the blocked step.\n`;
}

function tookForeground(step: ExecStep | undefined): boolean {
  if (!step) return false;
  if (step.performed?.inputDispatch === 'none') return false;
  if (step.escalatedToForeground === true) return true;
  // AX 没有全局输入;窗口仍可能被它自己的无障碍提供方激活,由 rootDelta 单独报告。
  if (step.delivery === 'ax') return false;
  return step.delivery === 'hid' || step.deliveryPolicy === 'foreground';
}

/** 传入 AgentToolResult.details.execution(或 undefined),返回一行提示或空串。 */
export function foregroundNote(execution: unknown, targetPid?: number): string {
  const exec = execution as ExecStep | undefined;
  if (!exec || typeof exec !== 'object') return '';
  const steps: ExecStep[] = Array.isArray(exec.steps) && exec.steps.length ? exec.steps : [exec];
  const focused = [exec, ...steps].flatMap(s => Array.isArray(s?.rootDelta) ? s.rootDelta.filter(d => d?.change === 'focused') : []);
  // macOS distinguishes AX focus inside an app from a workspace transition to another frontmost process.
  const macTarget = process.platform === 'darwin' && targetPid !== undefined;
  if (focused.some(d => !macTarget || (d.kind === 'app' && d.pid === targetPid))) {
    return '\n[foreground] The native helper reported that the target received foreground focus.';
  }
  if (!steps.some(tookForeground)) return '';
  const why = steps.map((s) => s?.escalationReason).find(Boolean);
  return why ? `\n[foreground] The helper switched to foreground input (${why}).`
    : '\n[foreground] This action used foreground input.';
}

/**
 * 自家窗口提示:目标窗口属于拉起本引擎的那个桌面应用(= Forsion 自己;托管引擎是它的直接子进程)时,
 * 明说一句「改用界面命令」。Forsion 反馈 6a239e58:agent 用 Computer Use 去点 Forsion 自己的设置窗口,
 * 界面一重渲染元素引用就失效(一轮里 3 次 stale ref + 1 次 stale state),而同一件事 run_ui_command 一次就办完。
 * 只提示不拦:没有对应界面命令的地方(插件自绘页)仍只能这样操作。
 * TUI / 独立运行时父进程是 shell(没有窗口)、父进程已死时 ppid=1,都不会命中。
 * 读的是 details.target.pid(observe / act / wait)与 details.windows[].pid(find_roots);形状变了就静默返回空串。
 */
export function selfWindowNote(details: unknown, hostPid: number = process.ppid): string {
  const d = details as { target?: { pid?: unknown }; windows?: Array<{ pid?: unknown }> } | null | undefined;
  if (!d || typeof d !== 'object' || !(hostPid > 1)) return '';
  const own = d.target?.pid === hostPid || (Array.isArray(d.windows) && d.windows.some((w) => w?.pid === hostPid));
  if (!own) return '';
  return `\n[forsion] pid ${hostPid} is Forsion itself, the app you are running in. Operate Forsion through its own UI tools (list_ui_commands, then run_ui_command / set_ui_setting): they act directly and report the outcome. Computer Use on Forsion's own windows is unreliable because the UI re-renders under you and element refs go stale; keep it for controls that have no UI command.`;
}

/**
 * 截图的坐标空间:这张图多大、act_ui 的 x / y 按什么算。只在这次结果真的附了截图时说(模型手里有图才量得出坐标)。
 * Forsion 反馈 55b984eb(微信,无障碍树是空的):截图最长边缩到 900,坐标按这张图的像素算,但结果正文、工具描述、
 * 参数说明里都没写 —— 模型先后猜了 2438 / 1000 / 2000 / 1050 / 1800 宽,把第一次点对的坐标换算成了错的。
 * 读的是 details.capture.width / height(= look 图的像素尺寸,越界校验用的就是它);形状变了就静默返回空串。
 */
export function imageNote(details: unknown, attached: boolean, platform: string = process.platform): string {
  const capture = (details as { capture?: { width?: unknown; height?: unknown; overlays?: unknown } } | null | undefined)?.capture;
  const w = Number(capture?.width), h = Number(capture?.height);
  if (!attached || !(w > 0) || !(h > 0)) return '';
  // 反馈 69651ff8:同一个 App 叠在上面的窗口(搜索结果下拉)会一起画进来;那块的字挂在根下的图片文字里,不在它盖住的行上
  const n = Math.trunc(Number(capture?.overlays));
  const shows = n > 0
    ? `shows the target window with ${n === 1 ? 'a window' : `${n} windows`} of the same app drawn over it (a popup, a dropdown, a results list): click what that window shows by x / y, never by the ref of a row it covers`
    : 'shows only the target window';
  // 滚动距离只在 macOS 上折算成截图像素(别的平台的滚轮单位不是像素,vendor 原样传),所以那半句只在 macOS 说。
  const distance = platform === 'darwin' ? '; the scrollX / scrollY distance of a coordinate scroll is in the same pixels' : '';
  return `\n[image] The attached screenshot is ${w}x${h} px and ${shows}. x / y for act_ui (click, moveMouse, scroll, drag) are pixels in this screenshot, origin top-left: x 0-${w - 1}, y 0-${h - 1}${distance}. Read positions straight off it; do not convert to screen points or to the window frame size.`;
}

/**
 * 12-13 反馈:fused 观察存了一张 900x623 的图却没附给模型,模型拿更早那张 1600x1107 的坐标去点 —— 越界才被拒,界内会静默点错。
 * 这次结果没附图、但这个状态的坐标空间换了:明说手里那张旧图的 x / y 不适用。imageNote 本身不动(没附图时返回空串有检查钉着)。
 */
export function staleCoordinatesNote(details: unknown, attached: boolean): string {
  const d = details as { capture?: { width?: unknown; height?: unknown }; pixelsOnly?: unknown } | null | undefined;
  const w = Number(d?.capture?.width), h = Number(d?.capture?.height);
  if (attached || d?.pixelsOnly || !(w > 0) || !(h > 0)) return '';
  return '\n[image] No screenshot is attached to this result, and this state has its own coordinate space: x / y read from any earlier screenshot do not apply to it. Act with @e refs, or observe this root with mode pixels or visual before clicking by coordinates.';
}

interface Verification { status?: string; text?: string; role?: string; value?: string; gone?: boolean; timeoutMs?: number }

/**
 * expect 的结果进正文。vendor 把没满足的后置条件只记进 details.execution(verification.status / error),
 * 正文照样是「Executed N checked UI action」—— 模型分不清「等到了」和「等满超时」。
 * 无障碍树几乎没有文字的窗口(微信)上文字条件基本满足不了:多说一句,别让每次点击都白等一个超时。
 * 「几乎没有文字」取自 vendor 决定要不要附截图的那个启发式,不是证明,所以措辞是「很少能 / 建议」而不是「不可能」。
 */
export function expectNote(details: unknown): string {
  const d = details as { execution?: { verification?: Verification }; imageReason?: string } | null | undefined;
  const v = d?.execution?.verification;
  if (!v || typeof v !== 'object') return '';
  const what = [v.text ? `text ${JSON.stringify(v.text)}` : '', v.role ? `role ${v.role}` : '', v.value ? `value ${JSON.stringify(v.value)}` : ''].filter(Boolean).join(', ') || 'the condition';
  if (v.status === 'preexisting') {
    return `\n[expect] ${what} was already ${v.gone ? 'absent' : 'present'} before the action, so this check says nothing about whether the action worked. Judge from the new state.`;
  }
  if (v.status !== 'failed') return '';
  const blind = d?.imageReason === 'unlabeled_ax_targets' || d?.imageReason === 'sparse_ax_targets';
  const tail = blind
    ? ' This window exposes little or no accessibility text, so expect will rarely match here and costs the wait each time: prefer leaving expect out for this window and judging from the attached screenshot.'
    : ' Look at the new state before retrying.';
  return `\n[expect] NOT satisfied: ${what} did not ${v.gone ? 'disappear from' : 'appear in'} the accessibility tree within ${v.timeoutMs ?? '?'}ms. The action itself was delivered. expect reads accessibility text only, never the pixels.${tail}`;
}

/**
 * 走真实输入的滚动(按坐标的,或 ref 落成坐标的)会过鼠标工具:量不保证,个别工具还会把方向翻过来。
 * 装着 Mos 的机器上方向和倍数由 src/wheel.ts 抵掉了(不抵的话 scrollY -300 滚 +867 像素),所以这里只陈述约定、
 * 提醒看图,不再劝模型「不对就换符号」—— 方向本来是对的时候,那句话反而让模型自己把符号翻了(真模型实测一次)。
 * 按「这一步实际怎么送达」判:execution.steps 与 actions 逐项对应(失败后面的没执行、没有对应项)。
 * 走无障碍动作的 scroll 不说;按 ref 给、但 ref 是只有坐标的节点(pictureOnly)而走了真实输入的照样说。
 */
export function scrollNote(actions: unknown, execution: unknown, platform: string = process.platform): string {
  if (platform !== 'darwin') return ''; // 说的是 macOS 上真实滚轮输入的事
  const list = Array.isArray(actions) ? actions as Array<{ action?: string }> : [];
  const exec = execution as ExecStep | undefined;
  const steps = exec && Array.isArray(exec.steps) && exec.steps.length ? exec.steps : undefined;
  // 投给后台窗口的滚轮(pid,helper 协议 17 起带窗口号、真能落下)和前台的一样过鼠标工具,距离、方向一样不保证
  const wheel = (step: ExecStep | undefined) => tookForeground(step) || step?.delivery === 'pid';
  if (!list.some((a, i) => a?.action === 'scroll' && wheel(steps ? steps[i] : exec))) return '';
  return '\n[scroll] This scroll went out as real wheel input: positive scrollY scrolls down. The distance is approximate, and a mouse utility on this Mac may change the distance or the direction, so read where the view ended up off the screenshot before scrolling again.';
}

const TARGET_GONE = 'The current controlled window is no longer available';

/**
 * 「窗口不在了」的报错补一句原因和出路。helper 列不出不在当前桌面的窗口(在别的桌面,或被收起来不显示;
 * 最小化的窗口列得出来、带 minimized 标记,不属于这一类),
 * vendor 一律报成窗口没了。反馈 55b984eb:用户切回 Forsion 所在的桌面,微信的窗口就「消失」了,
 * 模型连试两次 find_roots 才想到 ensure_app。不是这条报错就原样返回。
 */
export function goneHint(message: string, target?: { app?: string; bundleId?: string }): string {
  if (!message.includes(TARGET_GONE)) return message;
  const call = target?.bundleId ? `ensure_app({ bundleId: ${JSON.stringify(target.bundleId)} })` : target?.app ? `ensure_app({ app: ${JSON.stringify(target.app)} })` : 'ensure_app';
  return `${message} The window may be hidden, closed or on another desktop (Space). ${call} returns observable windows without activating a running app. Observe a fresh root before acting.`;
}

/** find_roots 按 App 找却一个 root 都没有:同一个原因,同一条出路(只在 macOS 说,ensure_app 只有那边有)。 */
export function noRootsHint(details: unknown, platform: string = process.platform): string {
  const d = details as { tool?: string; windows?: unknown[]; query?: { app?: string; bundleId?: string; pid?: number } } | null | undefined;
  if (platform !== 'darwin' || d?.tool !== 'find_roots' || !Array.isArray(d.windows) || d.windows.length > 0) return '';
  if (!d.query?.app && !d.query?.bundleId && !d.query?.pid) return '';
  return '\n[hint] The target may be hidden, closed or on another desktop (Space). Use ensure_app with the app identity to discover any observable windows in place.';
}
