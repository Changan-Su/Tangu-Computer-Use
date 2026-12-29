import type { ToolContext } from '@forsion/tangu-agent';
import type { ExtensionContext } from './pi-compat.ts';
import { isCheck, liveRuntime, nameChanged, secretLabel, toFrame, type CheckStep, type LiveStep, type Seen } from './liveSteps.ts';
import type { UiAction } from './vendor/bridge.ts';
import { sessionText } from './i18n.ts';
import { asksToSend, messageRequest, sameRecipient } from './messageRequest.ts';
export { asksToSend, sameRecipient } from './messageRequest.ts';
import { SkyDiveRuntime } from './skydive/runtime.ts';
import { normalize } from './skydive/skydiveSession.ts';

export { sessionTiming } from './skydive/skydiveSession.ts';

export interface Words { text: string; final: boolean; seq: number }
export interface Stream { next(signal: AbortSignal): Promise<Words>; close(): void }
interface SessionContext extends ToolContext {
  liveInput?: { voice?: boolean; said?: readonly string[]; open(): Stream };
  say?: (text: string) => void | Promise<void>;
}
export type Ensure = (app: string, signal: AbortSignal, runningOnly?: boolean) => Promise<string>;
type Args = { first: string; app?: string; root?: string };

/** In a call every multi-step task keeps listening, whichever tool the model picked for it. */
export const spokenTask = (ctx: SessionContext): boolean => ctx.liveInput?.voice === true && !sessionProblem({ first: '-' }, ctx);

export const SESSION_CAPABILITIES = { hostModel: true, liveInput: true, directVoice: true } as const;
export const SESSION_PROMPT = 'With a voice hint, call live_session immediately for app work. Set app if known. Copy the caller’s words into first. It listens and speaks. Do not repeat its answers. In typed chat use ensure_app with goal.';

export function sessionProblem(args: Record<string, unknown>, ctx: SessionContext): string | undefined {
  const t = sessionText(typeof args.first === 'string' ? args.first : '');
  const missing = [typeof ctx.askModel !== 'function' && 'askModel', typeof ctx.liveInput?.open !== 'function' && 'liveInput', typeof ctx.say !== 'function' && 'say'].filter(Boolean);
  if (missing.length) return t.missing.replace('{missing}', missing.join(', '));
  if (typeof args.first !== 'string' || !args.first.trim() || args.first.length > 4000 ||
    (args.app !== undefined && (typeof args.app !== 'string' || !args.app.trim()))) return t.invalid;
}

const risks = {
  remove: /\b(delete|remove|trash|erase|discard)\b|删除|删掉|移到废纸篓|清空/i,
  pay: /\b(pay|purchase|buy|transfer|checkout)\b|支付|付款|转账|购买|结账/i,
  secret: secretLabel,
  send: /\b(send|post|submit|reply|publish)\b|发送|发给|回复|提交|发布/i,
};
type Risk = keyof typeof risks;
const riskOf = (text: string) => (Object.keys(risks) as Risk[]).find(key => risks[key].test(text));
const negative = /\b(don['’]?t|not|never|without|no|avoid|instead)\b|不要|别|禁止|不许|先不/i;
const yes = /^(yes|ok|okay|confirm|go ahead|do it|是的?|好[的啊]?|可以|确认|同意)$/i;
const windowKey = (seen: Seen) => seen.pid + ':' + seen.windowId;

/** Does the request use this name for a person or chat, and not only as the words to send? A search types the name too. */
export function asRecipient(goal: string, name: string) {
  if (asksToSend(goal)) return asksToSend(goal, name);
  const at = normalize(name).replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!at) return false;
  const text = goal.normalize('NFKC').toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
  const q = '[\\s"“”‘’\'「」『』*]*', end = '(?![a-z0-9_])';
  return new RegExp(`(?:给|与|跟|和|发给|告诉|通知|回复|联系人|好友|名称|名字|姓名|名为|叫)(?:[^，,。；;：:“"「]{0,10}(?:匹配|精确为|准确为|为|是))?${q}${at}${end}`
    + `|(?<![a-z0-9_])${at}${q}(?:的|这个)?(?:联系人|好友|聊天|对话)|\\b(?:to|tell|contact|named|called|with|find|open)${q}${at}${end}`, 'u').test(text);
}

interface Permission { signature?: string; risk: Risk; seen: Seen; question: string; recipient?: string }

function messageQuestion(text: string) {
  if (!/[?？]$/.test(text) || negative.test(text)) return;
  const action = text.replace(/^(?:should I|may I|do you want me to) /i, '').replace(/[?？]$/, '');
  if (action !== text.slice(0, -1) && /^send\b/i.test(action)) return messageRequest(action)?.recipient;
  const zh = /^(?:要我|要|可以帮你|确认)(?:把这条消息)?(?:发送给|发给)(.+?)吗[?？]$/.exec(text);
  return zh && normalize(zh[1]);
}

// Dictation can add punctuation to a message between attempts.
const draftKey = (text: string) => normalize(text.replace(/[\u200b-\u200f\u2060\ufeff]/g, ''));

function repeats(step: UiAction, prior: UiAction) {
  if (step.action !== prior.action) return false;
  if (step.action === 'click') return Math.hypot(step.x! - prior.x!, step.y! - prior.y!) < 16;
  if (step.action === 'scroll') return step.x === prior.x && step.y === prior.y && step.scrollY === prior.scrollY;
  return step.action === 'typeText' ? draftKey(step.text ?? '') === draftKey(prior.text ?? '') : step.keys?.[0] === prior.keys?.[0];
}

/** A spoken approval covers one matching action, target and window on the same picture. */
export class SessionSafety {
  private drafts = new Set<string>();
  private lastClick?: { window: string; step: UiAction };
  private offered?: Permission;
  private approved?: Permission;
  private pending?: Permission;
  private protectedField?: { window: string; label: string };
  private recipient = '';
  private sending?: { recipient: string; check?: CheckStep };
  private header?: { seen: Seen; check: CheckStep };
  // A fresh picture can lead the model to type a message it already sent in this task.
  private readonly submitted = new Map<string, Set<string>>();
  private readonly unconfirmed = new Map<string, { drafts: Set<string | undefined>; inputs: UiAction[] }>();
  private readonly privateText = new Set<string>();

  redact(text: string) {
    for (const value of this.privateText) text = text.replaceAll(value, '[private]');
    return text;
  }
  /** What was typed since the last click or Return, by window. */
  private typed = new Map<string, string>();
  // After an edit, text fragments no longer describe the field. A full replacement restores a known draft.
  private edits = new Map<string, 'selected' | 'unknown'>();
  private noted = new Map<string, number>();

  get approvedQuestion() { return this.approved ? '\n' + this.approved.question : ''; }

  begin(words: string, continuing = false) {
    if (!continuing) this.submitted.clear();
    this.lastClick = undefined;
    this.sending = undefined;
    // Only typing acknowledged after these words can distinguish a replacement from a retry.
    for (const [key, lost] of this.unconfirmed) if (lost.drafts.size) this.typed.delete(key);
    const reply = normalize(words);
    this.approved = yes.test(reply) || (reply === '发吧' && this.pending?.risk === 'send') ? this.pending : undefined;
    this.pending = this.offered = undefined;
    this.noted.clear();
  }

  spoken(text: string, seen: Seen, host = false) {
    const recipient = messageQuestion(text);
    this.pending = host && this.offered?.question === text ? { ...this.offered, seen }
      : recipient ? { seen, question: text, risk: 'send', recipient } : undefined;
    this.approved = this.offered = undefined;
  }

  async checkApproval(current: Seen) {
    if (!this.approved) return;
    const { seen } = this.approved;
    const use = await liveRuntime.userOnWindow({ pid: seen.pid, windowId: seen.windowId }, seen.lookId).catch(() => undefined);
    if (use?.active !== false || use.used !== false || windowKey(seen) !== windowKey(current) ||
      seen.image.data !== current.image.data) this.approved = undefined;
  }

  /** A prior send can supply a missing point only while the same name is still at that point. */
  async knownHeader(current: Seen, goal: string): Promise<CheckStep | undefined> {
    if (!this.header) return;
    const { seen, check } = this.header;
    const [first, ...changes] = goal.split('\nCorrection: ');
    const continues = changes.length > 0 && asksToSend(first, check.shown) && asksToSend(goal, check.shown);
    if (windowKey(seen) !== windowKey(current) || normalize(check.shown) !== this.recipient ||
      !(continues || sameRecipient(goal))) return;
    const use = await liveRuntime.userOnWindow({ pid: seen.pid, windowId: seen.windowId }, seen.lookId).catch(() => undefined);
    if (use?.active !== false || use.used !== false) return;
    if (seen.image.data !== current.image.data && nameChanged(toFrame(seen.image), toFrame(current.image), check)) return;
    return check;
  }

  /** Returns true for a send. A different button or key could send the same draft again. */
  missingReceipt(seen: Seen, step: UiAction): boolean {
    const key = windowKey(seen);
    const lost = this.unconfirmed.get(key) ?? { drafts: new Set<string | undefined>(), inputs: [] };
    this.unconfirmed.set(key, lost);
    this.header = undefined;
    if (!this.sending) {
      lost.inputs.push(step);
      return false;
    }
    const draft = this.typed.get(key);
    lost.drafts.add(draft === undefined ? undefined : draftKey(draft));
    this.typed.delete(key);
    this.recipient = '';
    this.sending = undefined;
    return true;
  }

  sent(seen: Seen, command: string, step: UiAction) {
    const key = windowKey(seen);
    this.lastClick = step.action === 'click' ? { window: key, step } : undefined;
    const typing = step.action === 'typeText';
    const submit = /RETURN$/.test(step.keys?.[0] ?? '');
    if (this.sending && (step.action === 'click' || submit)) {
      const draft = this.typed.get(key);
      if (draft) {
        const sent = this.submitted.get(key) ?? new Set<string>();
        sent.add(draftKey(draft));
        this.submitted.set(key, sent);
      }
      this.recipient = this.sending.recipient;
      this.header = this.sending.check && { seen, check: this.sending.check };
      this.sending = undefined;
      this.drafts.delete(key);
    } else if (!typing) this.header = undefined;
    if (typing && this.protectedField?.window === key) return 'typeText [private]';
    if (typing && step.text) {
      if (this.edits.get(key) === 'selected') this.edits.delete(key);
      this.typed.set(key, (this.typed.get(key) ?? '') + step.text);
    } else if (step.action === 'click' || submit) {
      this.typed.delete(key);
      this.edits.delete(key);
    } else if (step.action === 'keypress' && (this.drafts.has(key) || /\+v$/i.test(step.keys?.[0] ?? ''))) {
      this.typed.delete(key);
      this.edits.set(key, step.keys?.[0] === 'cmd+a' ? 'selected' : 'unknown');
    }
    if (typing || /\+v$/i.test(step.keys?.[0] ?? '')) this.drafts.add(key);
    if (submit) this.drafts.delete(key);
    return this.redact(command);
  }

  searchHint(seen: Seen, goal: string) {
    const text = this.typed.get(windowKey(seen));
    if (!text || !asksToSend(goal, text)) return '';
    return 'To open a search result, verify its exact visible name. Write check <x> <y> <name> then click <x> <y> on separate lines. Click once. Wait for the chat header before typing the message.';
  }

  /** `note` sends the model back to correct its own step. `ask` is a question for the user. */
  review(seen: Seen, step: LiveStep, checks: CheckStep[], goal: string, spoken = false): { note?: string; ask?: string; uncertain?: boolean } | undefined {
    this.sending = undefined;
    if (isCheck(step)) return;
    // A repaint or a wait cannot authorize a second press. A new final can.
    if (spoken && step.action === 'click' && this.lastClick?.window === windowKey(seen) &&
        (step.clickCount ?? 1) === (this.lastClick.step.clickCount ?? 1) && repeats(step, this.lastClick.step)) {
      return { ask: sessionText(goal).stuck };
    }
    const key = step.keys?.[0] ?? '', label = checks.at(-1);
    let checked = label?.shown ?? '';
    const submit = /RETURN$/.test(key) || (step.action === 'click' && this.drafts.has(windowKey(seen)));
    // A separate check can supply the item or payee beside a sensitive button.
    const sensitive = checks.findLast(c => risks.pay.test(c.shown) || risks.remove.test(c.shown) || risks.secret.test(c.shown));
    const field = riskOf(sensitive?.shown ?? checked);
    if (field === 'secret') checked = sensitive!.shown;
    else if (field === 'pay' || field === 'remove') checked = checks.map(c => c.shown).join(' · ');
    if (step.action === 'click') this.protectedField = field === 'secret' ? { window: windowKey(seen), label: checked } : undefined;
    const typing = step.action === 'typeText' || /\+v$/i.test(key);
    const typed = this.typed.get(windowKey(seen));
    if (submit && this.edits.has(windowKey(seen))) return { uncertain: true };
    const sent = this.submitted.get(windowKey(seen));
    if (sent) {
      if (step.action === 'typeText' && step.text &&
          (sent.has(draftKey(step.text)) || sent.has(draftKey((typed ?? '') + step.text)))) return { uncertain: true };
      if (submit && (!typed || sent.has(draftKey(typed)))) return { uncertain: true };
    }
    const lost = this.unconfirmed.get(windowKey(seen));
    if (lost?.inputs.some(prior => repeats(step, prior))) return { uncertain: true };
    if (/BACKSPACE$/.test(key) && typed !== undefined) return;
    const risk = /BACKSPACE$/.test(key) ? 'remove'
      : typing && (field === 'secret' || this.protectedField?.window === windowKey(seen)) ? 'secret'
      : (step.action === 'click' || submit) && field !== 'secret' && field || (submit && checked ? 'send' : undefined);
    if (lost?.drafts.size) {
      if (step.action === 'typeText' && step.text && lost.drafts.has(draftKey(step.text))) return { uncertain: true };
      if ((submit || risk === 'send') && (!typed || lost.drafts.has(undefined) || lost.drafts.has(draftKey(typed)))) {
        return { uncertain: true };
      }
    }
    // The step itself gives no sign of what a click presses. In a task about deleting or paying, its label must be read first.
    const about = riskOf(goal);
    if (!risk && step.action === 'click' && !label && (about === 'pay' || about === 'remove')) {
      return { note: 'Nothing was clicked. This task deletes or pays, so write a check with the text on the control before every click.' };
    }
    if (!risk) return;
    if (risk === 'secret') {
      if (field === 'secret') this.protectedField = { window: windowKey(seen), label: checked };
      else checked = this.protectedField?.label ?? '';
      if (step.text) this.privateText.add(step.text);
    }
    const isDraft = (name: string) => !!typed && normalize(name) === normalize(typed) && !asRecipient(goal, name);
    // The recipient may have been checked before the text or the button was.
    if (risk === 'send') checked = checks.findLast(c => !risks.send.test(c.shown) && !isDraft(c.shown))?.shown ?? checked;
    const signature = JSON.stringify([windowKey(seen), risk, checked, checks, step]);
    const match = this.approved?.signature ? this.approved.signature === signature
      : risk === 'send' && this.approved?.recipient === normalize(checked);
    const request = messageRequest(goal);
    const allowed = risk === 'send' && (asksToSend(goal, checked) ||
      (!!this.recipient && normalize(checked) === this.recipient && request?.follow));
    const once = (key: string, note: string, times = 1) => {
      const seenBefore = this.noted.get(key) ?? 0;
      if (seenBefore >= times) return;
      this.noted.set(key, seenBefore + 1);
      return { note };
    };
    const button = risk === 'send' && risks.send.test(checked);
    const draft = risk === 'send' && isDraft(checked);
    // Clicking the search term in the results opens a row. It cannot establish a last recipient.
    if (risk === 'send' && step.action === 'click' && label && typed && normalize(label.shown) === normalize(typed) &&
      Math.hypot(label.x - step.x!, label.y - step.y!) < 60 && (!request || allowed)) {
      this.drafts.delete(windowKey(seen));
      return;
    }
    if (risk === 'send' && (allowed || match) && request?.needsText && !typed && /RETURN$/.test(key)) {
      return { note: 'Return was not pressed. The existing draft may be unrelated. Check the field and enter the requested message before sending.' };
    }
    const target = { recipient: normalize(checked), check: label?.shown === checked ? label : undefined };
    if (match && this.approved?.seen.image.data === seen.image.data) {
      this.approved = undefined;
      if (risk === 'send') this.sending = target;
      return;
    }
    if (button || draft) {
      const back = once('recipient', `Nothing was sent: the check read "${checked}", which is ${draft ? 'the text just typed' : 'a button'}. Write \`check <x> <y> <name>\` with the name of the person or chat at the top of the conversation, then the step that sends. In a search field click the result instead.`, 2);
      if (back) return back;
    } else if (allowed) {
      this.sending = target;
      return;
    }
    if (risk === 'send' && !allowed && request) {
      const who = this.recipient && sameRecipient(goal) ? ` The last message went to "${this.recipient}".` : '';
      const back = once('recipient', `Nothing was sent: the request does not name "${checked}".${who} Open the exact person or chat it names first. If that name is not in the window, ask with say.`);
      if (back) return back;
    }
    if (/BACKSPACE$/.test(key) && this.drafts.has(windowKey(seen))) {
      const back = once('delete', 'Delete was not pressed. To replace a draft, click its field, press cmd+a and type the new text.');
      if (back) return back;
    }
    const words = sessionText(goal);
    if (risk !== 'send' && !checked) return { note: 'Check the visible item or field first. Include the amount and payee for a payment.' };
    const question = button || draft ? words.blind : words[risk].replace('{target}', () => this.redact(checked));
    if (!button && !draft) this.offered = { risk, signature, seen, question };
    return { ask: question };
  }
}

export async function runLiveSession(args: Args, ctx: SessionContext, pctx: ExtensionContext, ensure: Ensure): Promise<string> {
  const problem = sessionProblem(args, ctx);
  if (problem) return problem;
  // A steer during helper setup arrives before the live reader can receive it.
  const signal = ctx.userTurnSignal && ctx.signal ? AbortSignal.any([ctx.userTurnSignal, ctx.signal]) : ctx.userTurnSignal ?? ctx.signal;
  signal?.throwIfAborted();
  let input: Stream;
  const said = ctx.liveInput!.said ?? [];
  try { input = ctx.liveInput!.open(); }
  catch { return sessionText(args.first).input; }
  const runtime = new SkyDiveRuntime(input, ctx.askModel!, text => ctx.say!(text), ensure,
    { ...pctx, foregroundAllowed: false }, new SessionSafety(), signal, ctx.liveInput);
  try { return await runtime.run(args.first.trim(), args.app?.trim(), args.root, said); }
  finally { input.close(); }
}
