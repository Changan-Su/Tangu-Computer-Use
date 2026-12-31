import type { ToolContext } from '@forsion/tangu-agent';
import type { ExtensionContext } from './pi-compat.ts';
import { isCheck, liveRuntime, nameChanged, pointChanged, secretLabel, toFrame, type CheckStep, type LiveStep, type Seen } from './liveSteps.ts';
import type { VoiceDecision } from './liveControl.ts';
import type { SearchField, VoiceScreen } from './voiceScreen.ts';
import type { UiAction } from './vendor/bridge.ts';
import { sessionText } from './i18n.ts';
import {
  asksToSend, continuesMessage, dictatedMessage, messageRequest, namedDraft, orderedMessages, readDraft, sameRecipient,
} from './messageRequest.ts';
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
export const SESSION_PROMPT = 'With a voice hint, call live_session immediately for app work. Set app if known. Copy the caller’s words into first. It listens and speaks. Do not repeat its answers. If it cannot verify the window, stop and ask for clarification. Never retry through ordinary clicks, foreground recovery or a shell. In typed chat use ensure_app with goal.';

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
// A double click can mean a different action. Only two separate, acknowledged presses are allowed.
const nextTrack = /^(?:下一首(?:歌)?|下一曲|next (?:track|song))$/i;
const twice = /^(?:(?:请)?(?:帮我)?(?:在\s*[a-z][\w-]{1,47}\s*(?:里|中)\s*)?连按(?:两|2)次(?:底栏的)?下一首(?:歌)?|(?:please )?(?:in [a-z][\w-]{1,47},\s*)?(?:press|click) (?:the )?next (?:track|song)(?: button)? twice)[。.!！]*$/i;
const searchLabel = /^(?:search(?: box| field)?|搜索(?:框|栏)?|查找)$/i;
const fieldLabel = /^(?:input(?: field)?|message(?: field| box)?|compose|(?:消息|聊天|文本)?输入(?:框|栏)?|编辑框)$/i;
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

// A list can constrain typing even when a follow-up task still needs a model reply.
function hasFollowUp(goal: string) {
  return /[\r\n。.!?！？]/u.test(goal.trim().replace(/[。.]$/u, '')) ||
    /然后|接着|接下来|再|并|顺便|另外|之后|发(?:送)?(?:完|后)|还要|还有|核实|核对|确认|检查|截.*图|告诉我/.test(goal) ||
    /\b(?:then|also|afterwards?|when done|and (?:check|show|tell|open|read))\b/i.test(goal);
}

// A quoted body can contain commands. A task after the closing quote still needs a turn.
function finalMessage(goal: string, correction = false) {
  if (/[\r\n]/.test(goal)) return;
  const body = dictatedMessage(goal, correction);
  if (!body) return;
  const line = goal.trim().replace(/[。.]$/u, '').trimEnd();
  const quoted = line.endsWith(`“${body}”`) || line.endsWith(`"${body}"`);
  if (!quoted && !line.endsWith(body)) return;
  const outside = quoted ? line.slice(0, -body.length - 2) : line;
  const standalone = !/["“”「」]/u.test(body) && (quoted || !/[,，;；]/u.test(body)) && !hasFollowUp(outside.replace(/^再/, ''));
  return { body, standalone };
}

function repeats(step: UiAction, prior: UiAction) {
  if (step.action !== prior.action) return false;
  if (step.action === 'click') return Math.hypot(step.x! - prior.x!, step.y! - prior.y!) < 16;
  if (step.action === 'scroll') return step.x === prior.x && step.y === prior.y && step.scrollY === prior.scrollY;
  return step.action === 'typeText' ? draftKey(step.text ?? '') === draftKey(prior.text ?? '') : step.keys?.[0] === prior.keys?.[0];
}

/** A spoken approval covers one matching action, target and window on the same picture. */
export class SessionSafety {
  private drafts = new Set<string>();
  private priorDraft = new Set<string>();
  private lastClick?: { window: string; step: UiAction; search?: SearchField };
  private focusingSearch?: SearchField;
  // A correction can change the request without moving focus away from Search.
  private readonly searches = new Map<string, { name?: string; field: SearchField }>();
  private nextPress?: { window: string; step: UiAction; seen: Seen; count: number };
  private pressingNext = false;
  private offered?: Permission;
  private approved?: Permission;
  private pending?: Permission;
  private protectedField?: { window: string; label: string };
  private recipient = '';
  private acknowledgedMessages = 0;
  private confirmedListItems = 0;
  private sending?: { recipient: string; check?: CheckStep; replacement?: boolean };
  private header?: { seen: Seen; check: CheckStep; step: UiAction; replacement?: boolean };
  // A fresh picture can lead the model to type a message it already sent in this task.
  private readonly submitted = new Map<string, Set<string>>();
  private readonly unconfirmed = new Map<string, { drafts: Set<string | undefined>; inputs: UiAction[] }>();
  // Unlike the receipt guard, this evidence belongs only to the immediately following correction.
  private interruptedSend?: { window: string; recipient: string; index: number; change?: string };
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

  begin(words: string, continuing = false, spoken = false) {
    if (this.interruptedSend && !this.interruptedSend.change && continuing && spoken && words) {
      this.interruptedSend.change = words;
    } else this.interruptedSend = undefined;
    this.confirmedListItems = 0;
    if (!continuing) this.submitted.clear();
    this.lastClick = undefined;
    this.focusingSearch = undefined;
    this.nextPress = undefined;
    this.pressingNext = false;
    this.sending = undefined;
    // Only typing acknowledged after these words can distinguish a replacement from a retry.
    for (const [key, lost] of this.unconfirmed) if (lost.drafts.size) this.typed.delete(key);
    const reply = normalize(words);
    if (!continuing || !continuesMessage(words)) this.acknowledgedMessages = 0;
    this.approved = yes.test(reply) || (reply === '发吧' && this.pending?.risk === 'send') ? this.pending : undefined;
    // A new spoken request does not adopt a previous unsent draft. Keep the field protected.
    if (spoken && !this.approved && !(continuing && (yes.test(reply) || reply === '发吧'))) {
      for (const key of this.typed.keys()) this.priorDraft.add(key);
      this.typed.clear();
    }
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
    this.interruptedSend = undefined;
    const lost = this.unconfirmed.get(key) ?? { drafts: new Set<string | undefined>(), inputs: [] };
    this.unconfirmed.set(key, lost);
    this.header = undefined;
    if (!this.sending) {
      // A lost click might have moved the caret even though it did not establish focus.
      if (step.action === 'click' && this.focusingSearch) this.searches.set(key, { field: this.focusingSearch });
      lost.inputs.push(step);
      return false;
    }
    const draft = this.typed.get(key);
    if (draft && this.sending.check && !lost.drafts.size && !lost.inputs.length) {
      this.interruptedSend = { window: key, recipient: this.sending.recipient, index: this.acknowledgedMessages };
    }
    lost.drafts.add(draft === undefined ? undefined : draftKey(draft));
    this.typed.delete(key);
    this.recipient = '';
    this.sending = undefined;
    return true;
  }

  sent(seen: Seen, command: string, step: UiAction) {
    this.interruptedSend = undefined;
    const key = windowKey(seen);
    if (this.pressingNext && step.action === 'click') {
      this.nextPress = { window: key, step, seen, count: (this.nextPress?.count ?? 0) + 1 };
    }
    this.pressingNext = false;
    const search = this.lastClick?.window === key ? this.lastClick.search : undefined;
    this.lastClick = step.action === 'click' ? { window: key, step, search: this.focusingSearch } : undefined;
    if (this.focusingSearch && step.action === 'click') this.searches.set(key, { field: this.focusingSearch });
    else if (step.action === 'click') this.searches.delete(key);
    this.focusingSearch = undefined;
    const typing = step.action === 'typeText';
    const submit = /RETURN$/.test(step.keys?.[0] ?? '');
    if (this.sending && (step.action === 'click' || submit)) {
      const draft = this.typed.get(key);
      if (draft) {
        const sent = this.submitted.get(key) ?? new Set<string>();
        sent.add(draftKey(draft));
        this.submitted.set(key, sent);
      }
      this.acknowledgedMessages++;
      this.recipient = this.sending.recipient;
      this.header = this.sending.check && {
        seen, check: this.sending.check, step, replacement: this.sending.replacement,
      };
      this.sending = undefined;
      this.drafts.delete(key);
      this.priorDraft.delete(key);
    } else if (!typing) this.header = undefined;
    if (typing && this.protectedField?.window === key) return 'typeText [private]';
    if (typing && step.text && search) {
      this.searches.set(key, { name: normalize(step.text), field: search });
      return this.redact(command);
    }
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

  /** Only a new draft and a name read independently on this picture can supply a title check. */
  titleCheck(seen: Seen, shown: string, goal: string, screen: VoiceScreen) {
    const request = messageRequest(goal);
    const recipient = request?.recipient || (request?.follow ? this.recipient : '');
    const text = this.typed.get(windowKey(seen));
    if (!request?.needsText || !recipient || !text || normalize(text) === recipient) return;
    return screen.titleCheck(shown, recipient);
  }

  // A receipt consumes the requested input even if the picture cannot prove the outcome.
  messageInputComplete(goal: string) {
    if (!this.acknowledgedMessages) return false;
    const current = goal.split('\nCorrection: ').findLast(line => !continuesMessage(line));
    if (!current) return false;
    const list = orderedMessages(current);
    return list ? this.acknowledgedMessages >= list.length : !!finalMessage(current, goal.includes('\nCorrection: '));
  }

  confirmedAction(seen: Seen, goal: string, last?: LiveStep) {
    const key = windowKey(seen);
    if (this.nextPress?.count === 2 && this.nextPress.window === key) return sessionText(goal).pressedTwice;
    // A new, acknowledged Send says nothing about a previous one interrupted by the caller.
    if (last && this.header?.step === last && windowKey(this.header.seen) === key) {
      const list = orderedMessages(goal);
      const size = !hasFollowUp(goal) && list?.length;
      const message = !list && this.acknowledgedMessages === 1 ? finalMessage(goal) : undefined;
      const single = message?.standalone && this.submitted.get(key)?.has(draftKey(message.body)) &&
        (asksToSend(goal, this.header.check.shown) || sameRecipient(goal));
      if (!size && !single && !this.header.replacement) return;
      const text = sessionText(goal);
      const changed = nameChanged(toFrame(this.header.seen.image), toFrame(seen.image), this.header.check);
      if (single) return changed || this.unconfirmed.has(key) ? text.windowChanged : text.sentMessage;
      if (changed) return;
      if (this.header.replacement) return this.unconfirmed.get(key)?.drafts.size ? text.replacedAfterGap : text.replaced;
      // Count only repainted sends in the same window. A later receipt cannot fill an earlier gap.
      if (size && !this.unconfirmed.has(key) && asksToSend(goal, this.header.check.shown) &&
          this.submitted.get(key)?.size === this.acknowledgedMessages && this.confirmedListItems + 1 === this.acknowledgedMessages) {
        this.confirmedListItems++;
        if (this.confirmedListItems === size) return text.sentList.replace('{count}', String(size));
      }
    }
    if (last?.action !== 'typeText' || !last.text || last.text !== this.typed.get(key) || messageRequest(goal)) return;
    if (namedDraft(goal)?.literal === last.text) return sessionText(goal).drafted;
  }

  retrySearch(seen: Seen, answer: string, goal: string, screen: VoiceScreen) {
    const request = messageRequest(goal), name = request?.recipient;
    if (!name || !request.needsText || this.noted.has('search') || this.drafts.has(windowKey(seen)) || this.searches.has(windowKey(seen)) ||
        !/[?？]/.test(answer) || !normalize(answer).includes(name) || !screen.unsearched(name)) return false;
    this.noted.set('search', 1);
    return true;
  }

  awaitingSearchName(seen: Seen): boolean {
    const key = windowKey(seen), query = this.searches.get(key);
    return !!query && !query.name && this.lastClick?.window === key && !!this.lastClick.search &&
      !this.drafts.has(key) && !this.unconfirmed.has(key);
  }

  searchHint(seen: Seen, goal: string) {
    const query = this.searches.get(windowKey(seen));
    if (!query) return '';
    if (this.awaitingSearchName(seen) && messageRequest(goal)?.recipient) {
      if (this.noted.has('focus')) return '';
      return 'Already clicked Search. A field can gain focus without changing pages. If Search visibly has focus, type only the requested full name. Otherwise ask. Do not click again or press Return.';
    }
    if (!query.name) return 'Search may still have focus. Do not type or press keys until you have verified and clicked the intended field.';
    const request = messageRequest(goal);
    if ((request?.recipient || (request?.follow && this.recipient)) !== query.name) {
      return 'Search still has a previous query. Do not click, type or submit. Ask the caller.';
    }
    return 'To open a search result, verify its exact visible name. Write check <x> <y> <name> then click <x> <y> on separate lines. Click once. Wait for the chat header before typing the message.';
  }

  /** Only the current plan sees the item. A typing receipt does not advance the list. */
  messageHint(seen: Seen, goal: string) {
    const key = windowKey(seen);
    if (this.unconfirmed.has(key) || this.priorDraft.has(key) || this.edits.has(key) ||
        this.protectedField?.window === key || risks.secret.test(goal) || this.redact(goal) !== goal) return '';
    const request = messageRequest(goal);
    if (!request?.needsText || !request.recipient) return '';
    const lines = goal.split('\nCorrection: ');
    const current = lines.findLast(line => !continuesMessage(line));
    if (!current) return '';
    const list = orderedMessages(current);
    const replacement = !list && lines.length > 1 && current.includes('改成') && orderedMessages(lines[0])?.length
      ? dictatedMessage(current, true) : undefined;
    if (!list?.length && !replacement) return '';
    const index = this.acknowledgedMessages;
    const item = list ? list[index] : index === 0 ? replacement : undefined;
    if (!item) return 'All requested Send actions were recorded. Do not send again. Report only what the screen verifies.';
    if (this.submitted.get(key)?.has(draftKey(item))) return '';
    const typed = this.typed.get(key);
    if (typed === item) return 'Already typed. Do not type again. Verify the exact chat title and draft before submitting once.';
    if (typed || this.drafts.has(key)) return '';
    const position = list ? `Message ${index + 1} of ${list.length}.` : 'This correction replaces all remaining messages. Never repeat earlier ones.';
    return `${position} Recipient (normalized) ${JSON.stringify(request.recipient)}. Exact text ${JSON.stringify(item)}. `
      + 'Verify the active chat title and empty field. Type only this item without adding punctuation. Submit once, then wait for the next picture.';
  }

  // This only constrains a new plan. No part of the refused proposal supplies text or permission.
  private replacementAfterGap(seen: Seen, goal: string, checks: CheckStep[], screen?: VoiceScreen) {
    const interrupted = this.interruptedSend, key = windowKey(seen);
    if (!interrupted?.change || interrupted.window !== key || !screen || this.approved ||
        this.protectedField?.window === key || this.priorDraft.has(key) || this.edits.has(key) || this.searches.has(key) ||
        this.redact(goal) !== goal || risks.secret.test(goal) || risks.remove.test(goal) || risks.pay.test(goal)) return;
    const [first, change, extra] = goal.split('\nCorrection: ');
    if (extra !== undefined || change !== interrupted.change || !/(?:^|[，,。；;]\s*)改成/u.test(change) ||
        continuesMessage(change) || orderedMessages(change)) return;
    const { recipient, index } = interrupted;
    const before = messageRequest(first), after = messageRequest(goal);
    if (!recipient || !before?.needsText || !after?.needsText || before.recipient !== recipient || after.recipient !== recipient) return;
    const list = orderedMessages(first), replacement = finalMessage(change, true);
    const lost = this.unconfirmed.get(key);
    if (!list?.[index] || !list[index + 1] || !replacement?.standalone || !lost || lost.inputs.length || lost.drafts.size !== 1 ||
        !lost.drafts.has(draftKey(list[index]))) return;
    const text = draftKey(replacement.body);
    if (!text || lost.drafts.has(text) || this.submitted.get(key)?.has(text) || !screen.hasRecipient(recipient) ||
        screen.hasDraft(recipient) || checks.some(check => !screen.matches(check, true, recipient))) return;
    return replacement.body;
  }

  /** `note` sends the model back to correct its own step. `ask` is a question for the user. */
  review(seen: Seen, step: LiveStep, checks: CheckStep[], goal: string, spoken = false, screen?: VoiceScreen): VoiceDecision | undefined {
    this.sending = undefined;
    if (isCheck(step)) return;
    this.pressingNext = false;
    this.focusingSearch = undefined;
    const key = step.keys?.[0] ?? '', label = checks.at(-1);
    const request = messageRequest(goal);
    const typed = this.typed.get(windowKey(seen));
    const recipient = request?.recipient || (request?.follow ? this.recipient : '');
    const existing = () => this.acknowledgedMessages ? sessionText(goal).afterSend : sessionText(goal).existing;
    const about = riskOf(goal);
    const adverb = /^(?:exactly|verbatim)$/i.test(recipient) && /\bsend (?:exactly|verbatim)\b/i.test(goal);
    if (spoken && (adverb || (request?.follow && !recipient))) {
      return { withheld: 'address', ask: sessionText(goal).blind };
    }
    // A name alone is not proof that the caret is in Search, especially in another conversation.
    const searching = this.lastClick?.search && this.lastClick.window === windowKey(seen);
    const searchName = searching && !typed && step.action === 'typeText' && step.text && normalize(step.text) === recipient;
    const search = spoken ? this.searches.get(windowKey(seen)) : undefined;
    // The click survives as a reason to block input, never as permission to type after a correction.
    if (search && (this.unconfirmed.has(windowKey(seen)) || (!search.name && !searchName &&
        (step.action !== 'click' || !recipient || checks.some(c => riskOf(c.shown)))))) {
      return { withheld: 'address', ask: sessionText(goal).blind };
    }
    const query = search?.name ? search : undefined;
    // A labeled click already carries a check. An explicit check must identify the very same result.
    if (query && (recipient !== query.name || step.action !== 'click' || (step.clickCount ?? 1) !== 1 ||
        checks.length > 2 || checks.some(c => riskOf(c.shown) || fieldLabel.test(c.shown) || searchLabel.test(c.shown)) ||
        (checks.length === 2 && !checks.every(c => screen?.matches(c, false, recipient, query.field))))) {
      return { withheld: 'address', ask: sessionText(goal).blind };
    }
    const draftOnly = spoken && !request && namedDraft(goal);
    if (draftOnly) {
      const { name, literal } = draftOnly;
      const words = sessionText(goal);
      const click = step.action === 'click';
      const point = click ? { x: step.x!, y: step.y! } : undefined;
      if (key || typed || (click && (step.clickCount ?? 1) !== 1)) {
        return { withheld: 'draft', note: 'Only a new draft was requested. Never press keys, retype or send it.' };
      }
      if (click || step.action === 'typeText') {
        if (!screen?.hasRecipient(name)) {
          if (!point || !label || !screen?.matches({ ...label, ...point }, false, name)) {
            return { withheld: 'address', ask: words.blind };
          }
        } else if (this.priorDraft.has(windowKey(seen)) || screen.hasDraft(name, point) ||
            (point && (!screen.fieldAt(point.x, point.y) || screen.searchAt(point.x, point.y)))) {
          return { withheld: 'draft', ask: words.existing };
        }
        if (step.action === 'typeText' && literal && step.text !== literal) {
          return { withheld: 'draft', ask: words.wording };
        }
      }
    }
    const last = goal.split('\nCorrection: ').at(-1)!.trim();
    if (spoken && twice.test(last) && step.action !== 'click') {
      return { note: 'Only single clicks on Next Track were requested. Do not type, press keys or scroll.' };
    }
    const reading = spoken && !request && readDraft.test(goal);
    if (reading && (step.action === 'typeText' || key)) {
      return { withheld: 'draft', note: 'Read the draft without typing or pressing keys. If it is not visible, ask.' };
    }
    if (spoken && key && !/^(?:RETURN|TAB|ESCAPE|UP|DOWN|LEFT|RIGHT|SPACE|BACKSPACE|cmd\+(?:a|BACKSPACE|RETURN))$/.test(key)) {
      return { note: 'Nothing was pressed. Use literal text or a supported navigation key. Do not paste unknown clipboard contents.' };
    }
    let contact: VoiceDecision | undefined;
    if (spoken && step.action === 'click') {
      const near = label && Math.hypot(label.x - step.x!, label.y - step.y!) < 48;
      if (!near || !screen) return { note: 'Nothing was clicked. Each click needs a check of the exact control at its point: click <x> <y> <label>. For an icon, name its function.' };
      if ((reading || (!request && /(?:\b(?:read|show|check|open|find)\b.*\b(?:draft|messages?|chat|conversation)\b|(?:读|查看|看看|打开|进入|找到).*(?:草稿|对话|聊天|消息))/i.test(goal))) &&
          !screen.matches({ ...label, x: step.x!, y: step.y! })) {
        return { note: 'Read the conversation without clicking an icon. Only navigate using verified visible text.' };
      }
      const printed = screen.at(step.x!, step.y!);
      const field = riskOf(label.shown);
      if (printed.some(text => riskOf(text) && riskOf(text) !== field) ||
          (field !== 'send' && screen.nearSubmit(step.x!, step.y!) && !screen.matches({ ...label, x: step.x!, y: step.y! }))) {
        return { note: 'Nothing was clicked. A sensitive control is here. Read the exact button text first.' };
      }
      if ((about === 'pay' || about === 'remove' || about === 'secret' || field === 'pay' || field === 'remove') &&
          (!screen.matches({ ...label, x: step.x!, y: step.y! }) ||
           (!field && /^(?:ok|yes|confirm|continue|done|确定|确认|继续|完成|是)$/i.test(label.shown)))) {
        return { note: 'Nothing was clicked. Verify the exact visible control and the action it confirms. If unclear, ask the caller.' };
      }
      const next = nextTrack.test(label.shown);
      if (next && ((step.clickCount ?? 1) !== 1 || negative.test(last) || /[?？]$/.test(last))) {
        return { note: 'Use one single click per requested Next Track press. Ask if the request is unclear.' };
      }
      if (twice.test(last)) {
        const prior = this.nextPress;
        if (!next || field || this.drafts.has(windowKey(seen))) return { note: 'Only the Next Track button is requested. Name that icon and click once at a time.' };
        if (prior && prior.count >= 2) return { withheld: 'repeat', ask: sessionText(goal).repeated };
        if (prior && (prior.window !== windowKey(seen) || !repeats(step, prior.step) ||
          (prior.seen.image.data !== seen.image.data && pointChanged(toFrame(prior.seen.image), toFrame(seen.image), step.x!, step.y!)))) {
          return { ask: sessionText(goal).windowChanged };
        }
        this.pressingNext = true;
      } else if (this.lastClick?.window === windowKey(seen) &&
          (step.clickCount ?? 1) === (this.lastClick.step.clickCount ?? 1) && repeats(step, this.lastClick.step)) {
        if (recipient && !typed && !this.noted.has('focus') && searchLabel.test(label.shown) &&
            screen.searchAt(step.x!, step.y!)) {
          this.noted.set('focus', 1);
          return { note: 'Already clicked Search. Do not click it again. Check the focus, then type the full name only if Search has focus.' };
        }
        const prior = this.lastClick.step;
        if (request?.needsText && recipient && !typed && !this.noted.has('composer') && !this.lastClick.search &&
            (prior.clickCount ?? 1) === 1 && fieldLabel.test(label.shown) && !this.priorDraft.has(windowKey(seen)) &&
            screen.hasRecipient(recipient) && screen.fieldAt(prior.x!, prior.y!) && !screen.searchAt(prior.x!, prior.y!) &&
            !screen.hasDraft(recipient, { x: prior.x!, y: prior.y! })) {
          this.noted.set('composer', 1);
          return { withheld: 'repeat', note: 'Already clicked the message field. Do not click again. Recheck the title and the empty field before typing.' };
        }
        return { withheld: 'repeat', ask: sessionText(goal).repeated };
      }
      // A blank patch beside a draft might be an icon, even if the model calls it an input.
      const isSearch = searchLabel.test(label.shown);
      const isField = isSearch || fieldLabel.test(label.shown);
      this.focusingSearch = recipient && isSearch && (step.clickCount ?? 1) === 1
        ? screen.searchFieldAt?.(step.x!, step.y!, recipient) : undefined;
      if (isField && request && !request.needsText && !this.focusingSearch) {
        return { withheld: 'draft', note: 'Leave the existing draft unchanged. Verify the chat header before sending.' };
      }
      if (isField && request?.needsText && recipient) {
        // The right title does not turn a blank spot in the sidebar into a text field.
        const point = this.focusingSearch ? undefined : { x: step.x!, y: step.y! };
        const blocked = screen.hasDraft(recipient, point);
        if ((!typed && this.priorDraft.has(windowKey(seen))) || (blocked && (!point || screen.hasDraft(recipient)))) {
          return { withheld: 'draft', ask: existing() };
        }
        if (point && screen.hasRecipient(recipient) && (blocked || isSearch || (step.clickCount ?? 1) !== 1)) {
          if (this.noted.has('field')) return { withheld: 'address', ask: sessionText(goal).noField };
          this.noted.set('field', 1);
          return { withheld: 'address', note: 'Nothing was clicked. Check the chat title. Click once inside the empty message field, or ask if unsure.' };
        }
      }
      if (recipient && !field && (isField
        ? !screen.fieldAt(step.x!, step.y!) || (!this.focusingSearch && !screen.hasRecipient(recipient))
        : !screen.matches({ ...label, x: step.x!, y: step.y! }, false, recipient, query ? query.field : undefined))) {
        const misses = this.noted.get('address') ?? 0;
        if (misses >= 2) return { ask: sessionText(goal).blind };
        this.noted.set('address', misses + 1);
        return { withheld: 'address', note: 'Nothing was clicked. Search for the exact full name. Click the matching text only. If no exact result, ask.' };
      }
      if (recipient && !field && !isField) contact = { endReply: true };
    }
    let checked = label?.shown ?? '';
    const submit = /RETURN$/.test(key) || (step.action === 'click' && (this.drafts.has(windowKey(seen)) || (spoken && risks.send.test(checked))));
    // A separate check can supply the item or payee beside a sensitive button.
    const sensitive = checks.findLast(c => risks.pay.test(c.shown) || risks.remove.test(c.shown) || risks.secret.test(c.shown));
    const field = riskOf(sensitive?.shown ?? checked);
    if (field === 'secret') checked = sensitive!.shown;
    else if (field === 'pay' || field === 'remove') checked = checks.map(c => c.shown).join(' · ');
    if (step.action === 'click') this.protectedField = field === 'secret' ? { window: windowKey(seen), label: checked } : undefined;
    const typing = step.action === 'typeText' || /\+v$/i.test(key);
    if (spoken && typing && about === 'secret' && field !== 'secret' && this.protectedField?.window !== windowKey(seen)) {
      if (step.text) this.privateText.add(step.text);
      return { note: 'Nothing was typed. Check the exact protected field first. Never repeat private text in a reply.' };
    }
    if (spoken && request && !request.needsText && !searchName &&
        (typing || key === 'cmd+a' || key === 'SPACE' || /BACKSPACE$/.test(key))) {
      return { withheld: 'draft', note: 'No edits were requested. Check the chat header and leave the existing draft unchanged.' };
    }
    if (spoken && request?.needsText && recipient && typing && !searchName &&
        (searching || !screen?.hasRecipient(recipient))) {
      return { withheld: 'title', note: 'Nothing was typed. Click the visible Search field before entering the name. Verify the exact chat title before typing the message.' };
    }
    if (spoken && typed && request?.needsText && step.action === 'typeText' && step.text && draftKey(typed) === draftKey(step.text)) {
      return { withheld: 'draft', note: 'Already typed. Do not type it again. Verify the exact chat header before sending.' };
    }
    if (spoken && !typed && request?.needsText && recipient && (typing || key === 'cmd+a' || key === 'SPACE') &&
        (this.priorDraft.has(windowKey(seen)) || screen?.hasDraft(recipient))) {
      return { withheld: 'draft', ask: existing() };
    }
    if (submit && this.edits.has(windowKey(seen))) return { uncertain: true, withheld: 'editedDraft' };
    const sent = this.submitted.get(windowKey(seen));
    if (sent) {
      if (step.action === 'typeText' && step.text &&
          (sent.has(draftKey(step.text)) || sent.has(draftKey((typed ?? '') + step.text)))) return { uncertain: true, withheld: 'submitted' };
      if (submit && (!typed || sent.has(draftKey(typed)))) return { uncertain: true, withheld: 'submitted' };
    }
    const lost = this.unconfirmed.get(windowKey(seen));
    if (lost?.inputs.some(prior => repeats(step, prior))) return { uncertain: true, withheld: 'repeatedInput' };
    const dictation = spoken && request?.needsText && recipient
      ? goal.split('\nCorrection: ').findLast(line => !continuesMessage(line)) : undefined;
    const list = dictation ? orderedMessages(dictation) : undefined;
    const expected = list?.[this.acknowledgedMessages];
    const dictated = dictation && !list ? dictatedMessage(dictation, goal.includes('\nCorrection: ')) : undefined;
    const refused = (withheld: 'replacementMismatch' | 'unconfirmedSend'): VoiceDecision => {
      const premature = withheld === 'replacementMismatch'
        ? step.action === 'typeText' && !!step.text
        : step.action === 'keypress' && step.keys?.length === 1 && key === 'RETURN';
      const replacement = spoken && !typed && premature ? this.replacementAfterGap(seen, goal, checks, screen) : undefined;
      return { uncertain: true, withheld, replacement };
    };
    const mismatch = (): VoiceDecision => lost?.drafts.size
      ? refused('replacementMismatch')
      : { withheld: 'draft', ask: sessionText(goal).wording };
    // Require one complete item. A receipt for an earlier message cannot authorize
    // an extra item, a merged pair, or a suffix outside the caller's list.
    if (list && typing && !searchName && (typed || !expected || step.text !== expected)) return mismatch();
    if (dictated && step.action === 'typeText' && step.text && !searchName) {
      const proposed = (typed ?? '') + step.text;
      if (!dictated.startsWith(proposed) && proposed.replace(/[。.]$/u, '') !== dictated) return mismatch();
    }
    if (/BACKSPACE$/.test(key) && typed !== undefined) return;
    const risk = /BACKSPACE$/.test(key) ? 'remove'
      : typing && (field === 'secret' || this.protectedField?.window === windowKey(seen)) ? 'secret'
      : (step.action === 'click' || submit) && field !== 'secret' && field || (submit && checked ? 'send' : undefined);
    if (lost?.drafts.size) {
      if (step.action === 'typeText' && step.text && lost.drafts.has(draftKey(step.text))) return { uncertain: true, withheld: 'unconfirmedSend' };
      if ((submit || risk === 'send') && (!typed || lost.drafts.has(undefined) || lost.drafts.has(draftKey(typed)))) {
        return refused('unconfirmedSend');
      }
    }
    // The step itself gives no sign of what a click presses. In a task about deleting or paying, its label must be read first.
    if (!risk && step.action === 'click' && !label && (about === 'pay' || about === 'remove')) {
      return { note: 'Nothing was clicked. This task deletes or pays, so write a check with the text on the control before every click.' };
    }
    if (!risk && this.pressingNext) return { requestedTrackPress: true };
    if (!risk) return spoken && searchName ? { endReply: true } : contact;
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
      return contact;
    }
    if (risk === 'send' && (allowed || match) && request?.needsText && !typed && (spoken || /RETURN$/.test(key))) {
      const halted = spoken ? 'Nothing was sent.' : 'Return was not pressed.';
      return { withheld: 'draft', note: halted + ' The existing draft may be unrelated. Check the field and enter the requested message before sending.' };
    }
    if (risk === 'send' && list && (!expected || typed !== expected)) return mismatch();
    if (risk === 'send' && dictated && typed && typed !== dictated && typed.replace(/[。.]$/u, '') !== dictated) return mismatch();
    const header = spoken ? checks.findLast(c => c.shown === checked) : label?.shown === checked ? label : undefined;
    if (spoken && risk === 'send' && !button && !draft && (!header || !screen?.matches(header, true, recipient || this.approved?.recipient))) {
      const point = recipient && screen?.titlePoint(recipient);
      return { withheld: 'title', note: point
        ? `Nothing was sent. Do not type again. Read the chat title at ${point}. Use check ${point} <full name> before sending only if it matches.`
        : 'Nothing was sent. Check the full name at the top of the active conversation, not the sidebar. If it is unclear, ask.' };
    }
    // Only finish a list when the last words explicitly replace it with one complete, matching message.
    const replacement = !!dictated && typed === dictated && !!dictation?.includes('改成') &&
      goal.endsWith('\nCorrection: ' + dictation) && !!orderedMessages(goal.split('\nCorrection: ')[0])?.length;
    const target = { recipient: normalize(checked), check: header, replacement };
    if (match && !(spoken && (button || draft)) && this.approved?.seen.image.data === seen.image.data) {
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

  /** Align only explicitly named navigation. The resulting point still goes through every check in review. */
  navigationPoint(seen: Seen, label: CheckStep, goal: string, screen: VoiceScreen) {
    const key = windowKey(seen);
    if (this.drafts.has(key) || this.priorDraft.has(key) || this.typed.has(key) || this.searches.has(key) ||
        this.unconfirmed.has(key) || this.approved || riskOf(goal) || riskOf(label.shown) || negative.test(goal) ||
        messageRequest(goal) || namedDraft(goal) || fieldLabel.test(label.shown) || searchLabel.test(label.shown) ||
        nextTrack.test(label.shown) || screen.nearSubmit(label.x, label.y)) return;
    const task = goal.split('\nCorrection: ').at(-1)!;
    const destination = /(?:打开|进入|查看|切换到|\b(?:open|view|go to|switch to)\b)\s*["'“「《]?([^"'”」》,，。.!！?？;；\n]+)/i.exec(task)?.[1];
    const shown = label.shown.trim().toLowerCase();
    if (!destination || !shown || !task.toLowerCase().includes(shown)) return;
    const point = screen.navigationPoint?.(label);
    if (point === undefined) return;
    const object = destination.trim().toLowerCase();
    return object === shown || object.endsWith('的' + shown) ? point : false;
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
    { ...pctx, foregroundAllowed: false, voiceSession: ctx.liveInput!.voice === true }, new SessionSafety(), signal, ctx.liveInput);
  try { return await runtime.run(args.first.trim(), args.app?.trim(), args.root, said); }
  finally { input.close(); }
}
