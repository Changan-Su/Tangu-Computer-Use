/** Computer Use fields rendered by the desktop settings page. */
import type { PluginSettingsSchema } from '@forsion/tangu-agent';
import { JEV_API_URL, DEFAULT_THRESHOLD } from './jev.ts';

export const SETTINGS: PluginSettingsSchema = {
  fields: [
    { key: 'cursor_overlay', type: 'toggle', label: '操作可视化', labelEn: 'Show what the agent is doing', default: true, help: '在 Windows 和 macOS 上高亮正在操作的窗口，并标出指针动作的位置。你可以直接点击高亮覆盖的区域。', helpEn: 'On Windows and macOS, highlight the controlled window and mark pointer actions. You can click through the indicator.' },
    { key: 'browser_use', type: 'toggle', label: '浏览器工具', labelEn: 'Browser tools', default: true, help: '允许 launch / navigate / evaluate_browser（操作 CDP 浏览器页）。', helpEn: 'Allow launch/navigate/evaluate_browser (CDP browser pages).' },
    { key: 'managed_browser', type: 'select', label: '受管浏览器', labelEn: 'Managed browser', default: 'chrome', options: [{ value: 'chrome', label: 'Chrome' }, { value: 'helium', label: 'Helium' }], help: 'launch_browser 启动哪个浏览器建立 CDP 上下文。', helpEn: 'Which browser launch_browser starts for its CDP context.' },
    { key: 'compact_browser_controls', type: 'toggle', label: '简短截图点击（实验）', labelEn: 'Compact screenshot clicks (experimental)', default: false, help: '浏览器截图提供短句柄，模型可直接点击全图或局部图中的坐标。', helpEn: 'Give the model a short handle to click a point in a full browser screenshot or detail.' },
    { key: 'browser_panel_zoom', type: 'toggle', label: '浏览器面板放大（实验）', labelEn: 'Browser panel zoom (experimental)', default: false, help: '启用简短截图点击，并让模型先查看工具栏或面板，再放大其中的小控件。', helpEn: 'Enable compact screenshot clicks and let the model inspect a panel before focusing on a smaller control.' },
    { key: 'freefall_model', type: 'text', label: 'Freefall 语音任务模型', labelEn: 'Freefall voice task model', default: '', placeholder: 'deepseek-v4-flash-vision', help: '只在装了 Freefall 拓展时使用。留空 = 目录里有 DS 4.1 Flash 1214 就用它，否则用 Forsion 缺省模型。', helpEn: 'Used only with the Freefall add-on. Empty = DS 4.1 Flash 1214 when the catalog has it, otherwise the Forsion default model.' },
    { key: 'freefall_asr_model', type: 'text', label: 'Freefall 语音识别模型', labelEn: 'Freefall speech recognition model', default: '', help: '只在装了 Freefall 拓展时使用，在 Freefall 空间里选。留空 = 跟随桌面的语音识别设置。', helpEn: 'Used only with the Freefall add-on and chosen in the Freefall Space. Empty = follow the desktop speech recognition setting.' },
    { key: 'freefall_preauth', type: 'toggle', label: 'Freefall 说完就做：允许直接操作', labelEn: 'Freefall act: allow acting directly', default: true, help: '只在装了 Freefall 拓展时使用。第一次会在 Forsion 里请你同意；开着时，Forsion 会在你的电脑上自己点击和输入，按下面「哪些步骤先问你」在浮层上先问你。关掉即撤销同意，之后每一步改按你在 Forsion 的审批设置来问，审批设置是全部放行时就不会问；Forsion 版本太旧、没有这项能力时也是这样。', helpEn: 'Used only with the Freefall add-on. Forsion asks for your consent once. While on, Forsion clicks and types by itself on your computer, and the bar asks you first as set in "which steps ask you first" below. Turning it off withdraws consent; each step then follows your approval setting in Forsion instead, which asks nothing if that setting allows everything. The same applies when your Forsion version is too old to support this.' },
    { key: 'freefall_approval', type: 'select', label: 'Freefall 说完就做：哪些步骤先问你', labelEn: 'Freefall act: which steps ask you first', default: 'risky', options: [{ value: 'every', label: '每一步会改东西的都问', labelEn: 'Every step that changes something' }, { value: 'risky', label: '只问发送、删除、付款、输密码', labelEn: 'Only sending, deleting, paying and passwords' }, { value: 'none', label: '全不问', labelEn: 'Never ask' }], help: '只在装了 Freefall 拓展时使用。选「全不问」后，它会不经询问就发送消息、删除、付款、往密码框输入；第一次要在 Forsion 里另外同意一次，从「全不问」切走后再切回来要重新同意。按两下 Esc 或动鼠标键盘照样能让它停。只管电脑操作，shell、写文件和别的插件照旧按你的审批设置。', helpEn: 'Only used with the Freefall add-on. With "Never ask" it sends messages, deletes, pays and types into password fields without asking you. It needs a separate OK in Forsion the first time, and again after you switch away from it and back. Pressing Esc twice or using the mouse or keyboard still stops it. Covers computer actions only: shell commands, file writes and other plugins keep your approval setting.' },
    { key: 'jev_enabled', type: 'toggle', label: 'Jev 实验加速（macOS 和 Windows）', labelEn: 'Jev experimental acceleration (macOS and Windows)', default: false, help: '开启后可用 jev_ui 连续定位并操作。目标窗口的元素信息会发送到下方配置的服务；自动或视觉模式还会发送截图。使用 Jev 1.14，低置信度时停止。请在下方填写 API 地址和密钥。', helpEn: 'Enables jev_ui for short sequences. Target-window element information is sent to the configured service; auto and vision modes can also send screenshots. Uses Jev 1.14 and stops on low confidence. Enter the API URL and key below.' },
    { key: 'jev_api_url', type: 'text', label: 'Jev API 地址', labelEn: 'Jev API URL', default: JEV_API_URL, placeholder: JEV_API_URL },
    { key: 'jev_api_key', type: 'text', secret: true, label: 'Jev API 密钥', labelEn: 'Jev API key', default: '', placeholder: 'TypeSafe API key' },
    { key: 'jev_mode', type: 'select', label: 'Jev 定位方式', labelEn: 'Jev targeting mode', default: 'auto', options: [{ value: 'auto', label: '自动：元素优先，视觉补充', labelEn: 'Auto: elements, then vision' }, { value: 'elements', label: '仅元素选择（不发截图）', labelEn: 'Elements only (no screenshots)' }, { value: 'vision', label: '仅视觉 Box', labelEn: 'Visual Box only' }] },
    { key: 'jev_threshold', type: 'number', label: `Jev 最低置信度（0.5–0.99，默认 ${DEFAULT_THRESHOLD}）`, labelEn: `Jev minimum confidence (0.5–0.99, default ${DEFAULT_THRESHOLD})`, default: DEFAULT_THRESHOLD, min: 0.5, max: 0.99, help: 'Jev 有多确定目标就在画面上，才去点。调低会更少中途停下来；点错了由每步结果确认兜住（那一步至少按 0.8 判，确认错了会在错的画面上接着做）。框贴不贴合只挡明显的坏框。', helpEn: 'How sure Jev must be that the target is on screen before clicking. Lower values stop less often; a wrong click is caught by the per-step result check, which never goes below 0.8 (a false confirmation would carry on on the wrong screen). Box fit only filters obviously broken boxes.' },
  ],
};

const FREEFALL_KEYS = new Set(['freefall_model', 'freefall_asr_model', 'freefall_preauth', 'freefall_approval']);
/** Chosen only on Freefall's own page: only that page can pass it to speech recognition, so no host lists it. */
const SPACE_ONLY_KEYS = new Set(['freefall_asr_model']);
/** Changed on Freefall's own page when the host has it: one place to change them, the values stay in these keys. */
export const SPACE_MANAGED_KEYS = new Set(['freefall_model', 'freefall_approval']);
const MANAGED_NOTE = ' 语音任务用的模型、语音识别模型和审批档位在左栏的 Freefall 空间里管理。';
const MANAGED_NOTE_EN = ' The model for voice tasks, the speech recognition model and the approval level are managed in the Freefall Space in the sidebar.';
/** The schema the host lists: the Freefall rows only while the add-on is installed (the same check as
 * /assist open). Read on every listing, so installing or removing the add-on shows or hides them without a restart.
 * Once Freefall's own page has been seen in this launch (inSpace), its two settings leave this list and the
 * remaining Freefall row says where they are. Stored values are untouched either way. */
export function settingsSchema(addonInstalled: () => boolean, inSpace: () => boolean = () => false): PluginSettingsSchema {
  return {
    get fields() {
      let installed = false;
      try { installed = addonInstalled(); } catch { /* unreadable = not installed */ }
      if (!installed) return SETTINGS.fields.filter(field => !FREEFALL_KEYS.has(field.key));
      let managed = false;
      try { managed = inSpace(); } catch { /* unknown = old place */ }
      if (!managed) return SETTINGS.fields.filter(field => !SPACE_ONLY_KEYS.has(field.key));
      return SETTINGS.fields.filter(field => !SPACE_MANAGED_KEYS.has(field.key) && !SPACE_ONLY_KEYS.has(field.key)).map(field => field.key !== 'freefall_preauth' ? field
        : { ...field,
          help: String((field as { help?: string }).help).replace('按下面「哪些步骤先问你」', '按 Freefall 空间里的审批档位') + MANAGED_NOTE,
          helpEn: String((field as { helpEn?: string }).helpEn).replace('as set in "which steps ask you first" below', 'as set by the approval level in the Freefall Space') + MANAGED_NOTE_EN });
    },
  };
}
