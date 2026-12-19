/** Freefall "act after speaking": which single Computer Use step must still be
 * confirmed by the user on the native overlay, even inside a pre-authorized run.
 *
 * Pure and conservative. The caller resolves the target control (role, name,
 * window, app) from the latest observation before asking. A target it cannot
 * resolve is passed as null: that always asks. A coordinate with no control
 * under it, or keys into a focus the observation did not show, come with their
 * window and app (`unresolved`) and ask only for the four kinds. Matching covers
 * English and Chinese control names. */

export type RiskReason = 'send' | 'delete' | 'pay' | 'secret' | 'unknown';

export interface RiskTarget {
  role?: string;
  subrole?: string;
  name?: string;
  /** Title of the window that contains the control. */
  window?: string;
  app?: string;
  bundleId?: string;
  /** True for secure text fields (AXSecureTextField), whatever their name. */
  secure?: boolean;
  /** No control could be told, only its window and app: 'point' = a coordinate with no control under it (name =
   * text read off the screen at that point, if any); 'focus' = keys into a focus the observation did not show. */
  unresolved?: 'point' | 'focus';
  /** With unresolved 'focus': the system's secure keyboard input (a password field has the focus) when judged;
   * undefined = not known. */
  secureInput?: boolean;
}

export interface RiskStep {
  /** The act_ui action or jev_ui step: press, click, double_click, drag, setText, typeText, fill,
   * type, keypress, key, scroll, moveMouse, hover. Anything else asks. */
  kind: string;
  /** Text that would be typed or filled. */
  text?: string;
  /** Key presses, e.g. ['return'], ['cmd+return'], ['command', 'delete']. */
  keys?: string[];
  /** null / undefined = the step's target could not be resolved. */
  target?: RiskTarget | null;
  /** Clicks of one pointer step (2 = a double click written as `click` with a count). */
  count?: number;
}

export interface RiskVerdict { ask: boolean; reason?: RiskReason }

const READ_ONLY = new Set(['find_roots', 'observe_ui', 'search_ui', 'expand_ui', 'inspect_ui', 'read_text', 'wait_for']);
// Real act_ui actions (src/tools.ts uiAction) and jev_ui step actions, lower-cased.
const SAFE_KINDS = new Set(['scroll', 'movemouse', 'hover']);
const INPUT_KINDS = new Set(['settext', 'typetext', 'fill', 'type']);
const KEY_KINDS = new Set(['keypress', 'key']);
const POINTER_KINDS = new Set(['press', 'click', 'double_click', 'drag']);

// Latin-script words (English, French, German, Spanish) are matched as whole words;
// Chinese and Japanese phrases as substrings. Other languages are not recognised.
const WORDS: Record<'send' | 'delete' | 'pay', { en: string[]; zh: string[] }> = {
  send: {
    en: ['send', 'send now', 'send message', 'send email', 'send mail', 'post', 'publish', 'tweet', 'share now', 'reply all and send',
      'envoyer', 'publier', 'senden', 'absenden', 'versenden', 'enviar', 'publicar'],
    zh: ['发送', '发出', '发布', '发表', '寄出', '群发', '转发给', '送信', '送る', '投稿'],
  },
  delete: {
    en: ['delete', 'remove', 'trash', 'move to trash', 'move to bin', 'erase', 'discard', 'clear all', 'empty trash', 'permanently delete', 'unsend', 'wipe',
      'supprimer', 'effacer', 'löschen', 'entfernen', 'eliminar', 'borrar', 'suprimir'],
    zh: ['删除', '移除', '废纸篓', '回收站', '清空', '抹掉', '永久删除', '撤回', '丢弃', '删掉', '削除', '消去', 'ゴミ箱'],
  },
  pay: {
    en: ['pay', 'pay now', 'buy', 'buy now', 'purchase', 'checkout', 'check out', 'place order', 'order now', 'submit order', 'confirm order', 'confirm payment', 'subscribe', 'top up', 'apple pay', 'add funds', 'transfer',
      'payer', 'acheter', 'commander', 'bezahlen', 'kaufen', 'jetzt kaufen', 'zahlungspflichtig bestellen', 'bestellen', 'pagar', 'comprar', 'realizar pedido'],
    zh: ['支付', '付款', '购买', '下单', '结算', '提交订单', '确认订单', '立即购买', '确认支付', '去结算', '订阅', '充值', '转账', '买单',
      '支払', '購入', '注文', '決済'],
  },
};
// In a window about an order or a payment, these submit it.
const PAY_WINDOW = { en: ['order', 'orders', 'payment', 'payments', 'checkout', 'check out', 'billing', 'cart', 'commande', 'paiement', 'bestellung', 'zahlung', 'kasse', 'pedido', 'pago'],
  zh: ['订单', '支付', '付款', '结算', '收银台', '注文', '支払', '決済'] };
const PAY_ACTIONS = { en: ['submit', 'place order', 'order', 'checkout', 'check out', 'buy', 'pay', 'confirm', 'continue', 'valider', 'bestätigen', 'confirmar'],
  zh: ['提交', '确认', '下单', '购买', '支付', '付款', '確定', '確認'] };
const SECRET = { en: ['password', 'passcode', 'passphrase', 'pin', 'pin code', 'security code', 'cvv', 'cvc', 'one-time code', 'verification code', 'api key', 'secret',
  'mot de passe', 'passwort', 'kennwort', 'contraseña'], zh: ['密码', '口令', '验证码', '安全码', '支付密码', '密钥', '动态码', 'パスワード', '暗証番号'] };
// Only a search box may take Return unasked; a form "address" field may submit an order.
const SEARCH = { en: ['search'], zh: ['搜索'] };
// Apps and windows where Return in a text area sends.
const MESSAGING_APPS = ['com.apple.mobilesms', 'com.apple.mail', 'com.tencent.xinwechat', 'com.tencent.qq', 'com.tinyspeck.slackmacgap', 'com.hnc.discord',
  'ru.keepcoder.telegram', 'org.telegram.desktop', 'net.whatsapp.whatsapp', 'desktop.whatsapp', 'com.alibaba.dingtalkmac', 'com.bytedance.lark', 'com.electron.lark',
  'com.microsoft.teams', 'com.microsoft.teams2', 'com.microsoft.outlook', 'com.readdle.smartemail-mac', 'com.facebook.archon', 'com.skype.skype', 'us.zoom.xos'];
const MESSAGING_NAMES = { en: ['messages', 'mail', 'wechat', 'slack', 'discord', 'telegram', 'whatsapp', 'teams', 'outlook', 'spark', 'messenger', 'skype', 'zoom', 'lark', 'dingtalk', 'qq', 'compose', 'new message', 'reply', 'chat'], zh: ['信息', '邮件', '微信', '钉钉', '飞书', '企业微信', '聊天', '新邮件', '回复', '写邮件'] };

function lower(value: unknown): string {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase().trim() : '';
}
function hit(text: string, list: { en: string[]; zh: string[] }): boolean {
  if (!text) return false;
  if (list.zh.some(word => text.includes(word))) return true;
  return list.en.some(word => new RegExp(`(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(text));
}
function known(target: RiskTarget | null | undefined): target is RiskTarget {
  return !!target && (!!lower(target.role) || !!lower(target.name) || target.secure === true);
}
function isSecure(target: RiskTarget): boolean {
  const role = lower(target.role), subrole = lower(target.subrole);
  return target.secure === true || role === 'axsecuretextfield' || subrole === 'axsecuretextfield' || hit(lower(target.name), SECRET);
}
/** A browser text field whose input type could not be read (its document was not readable, e.g. a cross-origin
 * frame): it may be a password field. Fields of a readable page carry their real type instead. */
export const UNREADABLE_INPUT = 'AXUnreadableInput';
function isUnreadable(target: RiskTarget): boolean {
  return lower(target.subrole) === UNREADABLE_INPUT.toLowerCase();
}
/** The key types a character (or pastes) into whatever has the focus. */
function makesText(mods: Set<string>, key: string): boolean {
  if (mods.has('cmd') || mods.has('ctrl')) return key === 'v';
  return [...key].length === 1;
}
function isSearch(target: RiskTarget): boolean {
  const role = lower(target.role), subrole = lower(target.subrole);
  return role === 'axsearchfield' || subrole === 'axsearchfield' || hit(lower(target.name), SEARCH);
}
function isTextEntry(target: RiskTarget): boolean {
  return ['axtextfield', 'axtextarea', 'axcombobox', 'axsearchfield', 'axsecuretextfield', 'textbox', 'searchbox', 'combobox', 'edit', 'document']
    .includes(lower(target.role));
}
/** Keys into a focus the observation did not show (its window and app are known). */
function focusOnly(target: RiskTarget | null | undefined): boolean {
  return !!target && target.unresolved === 'focus';
}
function isMessaging(target: RiskTarget): boolean {
  const bundle = lower(target.bundleId);
  if (bundle && MESSAGING_APPS.includes(bundle)) return true;
  return hit(lower(target.app), MESSAGING_NAMES) || hit(lower(target.window), MESSAGING_NAMES);
}
// "OK" in a "Delete 3 items?" dialog deletes: read the window title then.
const GENERIC = { en: ['ok', 'okay', 'yes', 'confirm', 'continue', 'proceed', 'allow', 'apply', 'submit', 'done'], zh: ['确定', '好', '是', '确认', '继续', '允许', '提交', '完成'] };
function named(target: RiskTarget): 'send' | 'delete' | 'pay' | undefined {
  const name = lower(target.name);
  for (const kind of ['pay', 'delete', 'send'] as const) if (hit(name, WORDS[kind])) return kind;
  if (hit(name, PAY_ACTIONS) && hit(lower(target.window), PAY_WINDOW)) return 'pay';
  if (!name || hit(name, GENERIC)) {
    const context = lower(target.window);
    for (const kind of ['pay', 'delete', 'send'] as const) if (hit(context, WORDS[kind])) return kind;
  }
  return undefined;
}
const PRESSABLE = ['axbutton', 'axmenuitem', 'axcheckbox', 'axradiobutton', 'axpopupbutton', 'axlink', 'axcell', 'axrow', 'button', 'link', 'menuitem'];
/** A control a click presses (a button, link, menu item, row). */
export function isPressable(role: string | undefined): boolean { return PRESSABLE.includes(lower(role)); }
/** A control whose whole face is one press (text or a picture on it is part of it); rows and cells are not. */
const BUTTON_LIKE = ['axbutton', 'axlink', 'axmenuitem', 'axpopupbutton', 'axmenubutton', 'button', 'link', 'menuitem'];
export function isButtonLike(role: string | undefined): boolean { return BUTTON_LIKE.includes(lower(role)); }

/** Normalize one key chord: 'cmd+Return' → { mods: ['cmd'], key: 'return' }. */
function chord(spec: string): { mods: Set<string>; key: string } {
  const parts = lower(spec).split(/\s*[+\-]\s*|\s+/).filter(Boolean)
    .map(part => ({ command: 'cmd', '⌘': 'cmd', meta: 'cmd', super: 'cmd', ctrl: 'ctrl', control: 'ctrl', '⌃': 'ctrl', option: 'alt', opt: 'alt', '⌥': 'alt',
      shift: 'shift', '⇧': 'shift', enter: 'return', '↩': 'return', '⏎': 'return', kp_enter: 'return', backspace: 'delete', '⌫': 'delete',
      forwarddelete: 'delete', forward_delete: 'delete', del: 'delete', '⌦': 'delete' } as Record<string, string>)[part] ?? part);
  const mods = new Set(parts.filter(part => ['cmd', 'ctrl', 'alt', 'shift'].includes(part)));
  return { mods, key: parts.filter(part => !mods.has(part)).at(-1) ?? '' };
}

function keyRisk(keys: string[], target: RiskTarget | null | undefined): RiskVerdict {
  // ['command', 'delete'] is one chord; ['return'] or ['cmd+return'] as well.
  const joined = keys.every(key => !/[+]/.test(key)) && keys.length > 1 && keys.slice(0, -1).every(key => chord(key).key === '')
    ? [keys.join('+')] : keys;
  // Any key into a password field asks.
  if (known(target) && isSecure(target) && joined.length) return { ask: true, reason: 'secret' };
  // After Tab, or a Return / Space that pressed or submitted something, the focus may be anywhere:
  // every later key of the same press list (other than more Tabs) cannot be judged.
  let moved = false;
  for (const spec of joined) {
    const { mods, key } = chord(spec);
    if (moved && key !== 'tab') return { ask: true, reason: 'unknown' };
    // A character or a paste goes to the focused control: unknown focus (or a field of unknown type) asks;
    // a focus the observation did not show asks only under secure input (unknown state asks).
    if (makesText(mods, key) && !moved && focusOnly(target)) {
      if (target!.secureInput !== false) return { ask: true, reason: target!.secureInput ? 'secret' : 'unknown' };
      continue;
    }
    if (makesText(mods, key) && (!known(target) || isUnreadable(target))) return { ask: true, reason: 'unknown' };
    if (key === 'tab') { moved = true; continue; }
    if (key === 'space' || key === ' ' || key === 'spacebar') {
      // Space presses the focused control: unknown focus asks, a control is judged as a press.
      if (!known(target)) return { ask: true, reason: 'unknown' };
      if (isTextEntry(target)) {
        if (isUnreadable(target)) return { ask: true, reason: 'unknown' };
        continue;
      }
      const press = assessStep({ kind: 'press', target });
      if (press.ask) return press;
      moved = true;
      continue;
    }
    if (key === 'return') {
      if (mods.has('cmd') || mods.has('ctrl')) return { ask: true, reason: 'send' };
      // A focus the observation did not show: a messaging app sends, a password field submits; else it is not asked.
      if (focusOnly(target)) {
        if (isMessaging(target!)) return { ask: true, reason: 'send' };
        if (target!.secureInput === true) return { ask: true, reason: 'secret' };
        // Secure input not known now: a password field may have the keyboard and Return would submit it.
        if (target!.secureInput === undefined) return { ask: true, reason: 'unknown' };
        moved = true;
        continue;
      }
      if (!known(target)) return { ask: true, reason: 'unknown' };
      if (isSecure(target)) return { ask: true, reason: 'secret' };
      if (isSearch(target)) { moved = true; continue; }
      const kind = named(target);
      if (kind) return { ask: true, reason: kind };
      if (isMessaging(target)) return { ask: true, reason: 'send' };
      // A new line in a document, or a named harmless control. Return in any
      // other field submits a form whose effect is unknown.
      if (['axtextarea', 'document'].includes(lower(target.role))) continue;
      if (PRESSABLE.includes(lower(target.role)) && lower(target.name)) { moved = true; continue; }
      return { ask: true, reason: 'unknown' };
    }
    if (key === 'delete') {
      if (mods.has('cmd')) return { ask: true, reason: 'delete' };
      if (!known(target)) return { ask: true, reason: 'unknown' };
      if (isTextEntry(target)) continue;
      return { ask: true, reason: 'delete' };
    }
    // Apple Mail sends with ⇧⌘D.
    if (key === 'd' && mods.has('cmd') && mods.has('shift') && (!known(target) || isMessaging(target))) return { ask: true, reason: 'send' };
  }
  return { ask: false };
}

/** One step of act_ui / jev_ui, already resolved to its target. */
export function assessStep(step: RiskStep): RiskVerdict {
  const kind = lower(step.kind);
  const target = step.target;
  if (SAFE_KINDS.has(kind)) return { ask: false };
  if (KEY_KINDS.has(kind)) return keyRisk(step.keys ?? [], target);
  if (INPUT_KINDS.has(kind)) {
    if (focusOnly(target)) {
      // Where the focus is cannot be told: only the system's secure input says a password field has it.
      if (target!.secureInput !== false) return { ask: true, reason: target!.secureInput ? 'secret' : 'unknown' };
      if ((kind === 'typetext' || kind === 'type') && /\t[\s\S]/.test(step.text ?? '')) return { ask: true, reason: 'unknown' };
      if (/[\r\n]/.test(step.text ?? '') && isMessaging(target!)) return { ask: true, reason: 'send' };
      return step.keys?.length ? keyRisk(step.keys, target) : { ask: false };
    }
    if (!known(target)) return { ask: true, reason: 'unknown' };
    if (isSecure(target)) return { ask: true, reason: 'secret' };
    // A browser field whose type could not be read may be a password field.
    if (isUnreadable(target)) return { ask: true, reason: 'unknown' };
    // Typed text with a Tab followed by more text: the rest goes to another control.
    if ((kind === 'typetext' || kind === 'type') && /\t[\s\S]/.test(step.text ?? '')) return { ask: true, reason: 'unknown' };
    // Typing a space or a new line into a focused button presses it.
    if (!isTextEntry(target) && /[\s]/.test(step.text ?? '')) {
      const press = assessStep({ kind: 'press', target });
      if (press.ask) return press;
    }
    // Text that ends a line in a chat composer sends it.
    if (/[\r\n]/.test(step.text ?? '') && isMessaging(target) && !isSearch(target)) return { ask: true, reason: 'send' };
    return step.keys?.length ? keyRisk(step.keys, target) : { ask: false };
  }
  if (!POINTER_KINDS.has(kind)) return { ask: true, reason: 'unknown' };
  if (target?.unresolved === 'point') {
    // No control under the point: the text read there (else the window title) is judged; nothing to judge, no card.
    const said = named(target);
    if (said) return { ask: true, reason: said };
  } else {
    if (!known(target)) return { ask: true, reason: 'unknown' };
    const name = named(target);
    if (name) return { ask: true, reason: name };
    // An unnamed control (its window title was judged above): in a messaging or mail app a pressable one may be
    // the paper-plane send button. Elsewhere it is not asked.
    if (!lower(target.name) && !isTextEntry(target) && PRESSABLE.includes(lower(target.role)) && isMessaging(target)) return { ask: true, reason: 'send' };
  }
  if (kind === 'drag' && hit(lower(target!.window) + ' ' + lower(target!.name), WORDS.delete)) return { ask: true, reason: 'delete' };
  return step.keys?.length ? keyRisk(step.keys, target) : { ask: false };
}

/** A whole tool call. Read-only tools never ask; one risky step asks for the call. */
export function assessCall(tool: string, steps: RiskStep[]): RiskVerdict {
  if (READ_ONLY.has(tool)) return { ask: false };
  if (tool === 'ensure_app' || tool === 'launch_browser' || tool === 'navigate_browser') return { ask: false };
  // Arbitrary page script: never pre-authorized.
  if (tool === 'evaluate_browser') return { ask: true, reason: 'unknown' };
  if (!steps.length) return { ask: true, reason: 'unknown' };
  for (const step of steps) {
    const verdict = assessStep(step);
    if (verdict.ask) return verdict;
  }
  return { ask: false };
}

/** The "every step" level: does this call change anything? Reading, scrolling and moving the pointer do not;
 * launching or raising an app, opening the browser, page loads, page scripts and any other step do. */
export function changesSomething(tool: string, steps: RiskStep[]): boolean {
  if (READ_ONLY.has(tool)) return false;
  if (!steps.length) return true;
  return steps.some(step => stepChanges(step));
}
export function stepChanges(step: RiskStep): boolean { return !SAFE_KINDS.has(lower(step.kind)); }

/** The "every step" card: what this step does (where it clicks, what it types), never the raw arguments. */
export function stepSummary(step: RiskStep | undefined, zh: boolean, page?: { url?: string; script?: boolean; app?: string; browser?: boolean }): string {
  const t = (cn: string, en: string) => zh ? cn : en;
  const q = (s: string) => zh ? `「${s}」` : `“${s}”`;
  const cut = (s: string, n: number) => s.length > n ? s.slice(0, n) + '…' : s;
  const kind = lower(step?.kind);
  const target = step?.target;
  // The window itself under the point is "a spot in the window", not a control named after it.
  const name = /window/.test(lower(target?.role)) ? '' : cut((target?.name ?? '').replace(/\s+/g, ' ').trim(), 40);
  let head: string;
  let host = '';
  try { host = page?.url ? new URL(page.url).host : ''; } catch { host = ''; }
  if (page?.script) head = t('在网页里运行一段脚本', 'Run a script in the web page');
  else if (page?.app !== undefined) head = t('打开应用', 'Open the app') + (page.app.trim() ? ' ' + q(cut(page.app.trim(), 40)) : '');
  else if (page?.browser) head = t('打开浏览器', 'Open the browser') + (host ? t(' ', ' at ') + host : '');
  else if (page) head = t('打开网页', 'Open the web page') + (host ? ' ' + host : '');
  else if (!step) head = t('做下一步操作', 'Take the next step');
  else if (INPUT_KINDS.has(kind)) {
    // A field that may be a password one never shows what is typed.
    const text = target && isSecure(target) ? '' : cut((step.text ?? '').replace(/\s+/g, ' ').trim(), 40);
    head = t('输入', 'Type') + (text ? ' ' + q(text) : '') + (name ? t(` 到${q(name)}`, ` into ${q(name)}`) : '');
  } else if (KEY_KINDS.has(kind)) head = t('按', 'Press') + ' ' + cut((step.keys ?? []).join(' '), 30);
  else if (kind === 'drag') head = t('拖动', 'Drag') + (name ? ' ' + q(name) : '');
  else {
    const verb = kind === 'double_click' || (step.count ?? 1) >= 2 ? t('双击', 'Double-click') : t('点击', 'Click');
    head = verb + ' ' + (name ? q(name) : t('窗口里的一处', 'a spot in the window'));
  }
  const where = (target?.window ?? '').trim().slice(0, 60);
  const app = (target?.app ?? '').trim().slice(0, 40);
  const tail = [where && where !== name && `· ${where}`, app && `(${app})`].filter(Boolean).join(' ');
  return head + (tail ? ' ' + tail : '');
}

/** Short human summary for the native confirmation bar (Chinese / English). */
export function riskSummary(reason: RiskReason, zh: boolean, target?: RiskTarget | null): string {
  const what = (target?.name ?? '').trim().slice(0, 60);
  const app = (target?.app ?? '').trim().slice(0, 40);
  const texts: Record<RiskReason, [string, string]> = {
    send: ['发送', 'Send'], delete: ['删除', 'Delete'], pay: ['付款或下单', 'Pay or place an order'],
    secret: ['往密码框输入', 'Type into a password field'], unknown: ['做一步它判断不了后果的操作', 'Take a step whose effect it cannot tell'],
  };
  const [cn, en] = texts[reason];
  // The object when the screen names it: the window (recipient, subject, file, order) and any amount on the control.
  const where = (target?.window ?? '').trim().slice(0, 60);
  const tail = [what && (zh ? `「${what}」` : `“${what}”`), where && where !== what && (zh ? `· ${where}` : `· ${where}`),
    app && (zh ? `(${app})` : `(${app})`)].filter(Boolean).join(' ');
  return (zh ? cn : en) + (tail ? ' ' + tail : '');
}
