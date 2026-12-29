import { normalize, stopWords } from './skydive/skydiveSession.ts';

interface Request { recipient: string; follow: boolean; needsText: boolean }
const clean = (text: string) => normalize(text).replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
const nameOf = (text: string) => clean(text).replace(/^["“‘'「『]|["”’'」』]$/gu, '').trim();
const pronoun = /^(him|her|them|他|她|它|ta)$/i;
const cancel = /^(?:no[,. ]*|not\b.*|don['’]t\b.*|do not\b.*|never\b.*|cancel(?: that| it| the message)?|stop(?: sending)?|forget it|never mind|不用了?|算了|取消.*|不是.*|先?[别不]再?发.*|先?不要.*)$/i;
const replace = /^(?:no[, ]+)?(?:to )?([^,;.!?]+?)\s+instead$|^(?:不对[, ]*|不是.+?[, ]+)(?:是|换成|改成)?([^,;。]+)$/u;
const agrees = /^(?:yes|ok|okay|confirm|go ahead|do it|是的?|好[的啊]?|可以|确认|同意|对|嗯|发吧|快点?|继续)$/;
const title = /^(?:名为|叫|好友|联系人|(?:名称|姓名|名字)(?:完全匹配|精确为|准确为|为|是))\s*/u;

function request(to: string, body: string, previous?: Request): Request {
  const name = nameOf(to);
  const follow = pronoun.test(name);
  const message = body.trim().replace(/^[,:\s]+/, '');
  return {
    recipient: follow ? '' : name,
    follow,
    needsText: !message || /^(?:it|this|that|the draft|this draft|the message|这条|草稿)$/.test(message)
      ? previous?.needsText ?? false : true,
  };
}

/** Only the address in a send instruction supplies a name. The message itself may mention other people. */
function instruction(text: string, previous?: Request): Request | undefined {
  const words = text.replace(/^(?:(?:can|could|would) you |please |go ahead and |now |请|帮我|现在|再|继续|接着)*/i, '')
    .replace(/^(?:in [^,]+,\s*|在[^,。]{1,35}?(?:中|里)\s*)/u, '');
  if (/^(?:read|show|check|查看|看看|读|查阅|message\s+\S+\s+(?:sent|wrote|received)\b)/i.test(words)) return;
  const chat = /^(?:open|find)\s+(.+?)\s+and\s+(?:send|post|reply)\b(.*)/i.exec(words);
  if (chat) {
    const explicit = instruction('send' + chat[2], previous);
    return /\bto\s+[^,]+$/.test(chat[2]) && explicit ? explicit : request(chat[1], chat[2], previous);
  }
  const verb = /^(send|post|reply|publish|tell|text|message)\s+(.+)$/i.exec(words);
  if (verb) {
    const rest = verb[2].replace(/\s+instead$/, '').replace(/,\s*not\b.*$/, '');
    const direct = /^([^\s,:]+)(?:[:,]|\s+(?:(?:the |a )?(?:text|message|words?|note)\b|(?:please|say|tell|i|we|you|he|she|they)\s|["“‘'「『]))/u.exec(rest);
    if (direct && !/^(?:a|the|this|that|it|me)$/.test(direct[1])) return request(direct[1], rest.slice(direct[1].length), previous);
    // Quoted text can itself contain "to <name>".
    const address = rest.replace(/"[^"]*"|“[^”]*”|‘[^’]*’|'[^']*'/gu, '…');
    const to = /^(?:(.*?)\s+)?to\s+([^,:;.!?]+?)(?:(?:[,:]\s*|\s+(?:saying|that|with the text)\s+)(.*))?$/.exec(address);
    // “Send Bob hello to Alice” names two people. Several words of text before the name are too unclear to permit a send.
    if (to?.[1] && /\s/.test(to[1]) && !/^(?:a|an|the|this|that|my|our|…)(?:\s|$)/.test(to[1])) return;
    if (to && !/^(?:tell|message|text)$/.test(verb[1])) return request(to[2], to[3] || to[1] || '', previous);
    const first = /^("[^"]+"|“[^”]+”|[^\s,:]+)(?:[\s,:]+(.*))?$/u.exec(rest);
    // “Message Alice left me” is about a message and asks for nothing.
    if (first?.[2] && !/^(?:send|tell)$/i.test(verb[1])) return;
    if (first && !/^(?:me|the|a|this|that|it|from|to)$/.test(first[1])) return request(first[1], first[2] || '', previous);
    return;
  }
  if (/^(?:打开|找到).+?(?:发送的|发来的|说的)/.test(words)) return;
  const directed = /^(?:给|向|跟|和|对|找到|打开)\s*([^,:。;]+?)\s*(?:的(?:联系人或聊天|联系人|好友|聊天|对话))?\s*(?:依次|分别)?[, ]*(?:发送|发(?!现|生|来|过|票)|说|回复|通知)(.*)$/u.exec(words);
  if (directed) return request(directed[1].replace(title, ''), directed[2], previous);
  const reference = /^(?:告诉|回复|通知|发给)([他她它])(.*)$/.exec(words);
  if (reference) return request(reference[1], reference[2], previous);
  const target = /^(?:发给|发送给|告诉|回复|通知|发一条给)\s*(他|她|它|[^\s,:。;]+?)(?=[\s,:。;]|$)(.*)$/u.exec(words);
  if (target) return request(target[1], target[2], previous);
  if (/^(?:再|继续|接着)发(?!现|生|来|给)/.test(text) && !words.includes('给')) return request('她', words, previous);
}

/**
 * Who the user's own words allow a message to. Words that are not clearly understood allow nobody, and the user is asked:
 * a missed permission costs one question, a wrong one sends to the wrong person. A replacement of just the message keeps
 * the addressee. Any other later line that this does not understand clears it.
 */
export function messageRequest(goal: string): Request | undefined {
  let current: Request | undefined;
  for (const line of goal.split('\nCorrection: ')) {
    const words = clean(line).replace(/^(?:(?:actually|wait|sorry|oh|哦|等等|等一下)[, ]+)+/, '');
    const changed = /(?:^|[,。]\s*)(内容)?改成(.+)$/.exec(words);
    if (changed && current) {
      current = (!changed[1] && instruction(changed[2], current)) || { ...current, needsText: true };
      continue;
    }
    const replacement = replace.exec(words);
    if (replacement && current) {
      const name = replacement[1] ?? replacement[2];
      current = instruction(name, current) ?? request(name, '', current);
      continue;
    }
    const corrected = words.replace(/^(?:不对|no)[, ]+/, '');
    const next = instruction(corrected, current);
    if (next) current = next;
    else if (cancel.test(words) || cancel.test(corrected) || /^(?:read\b|show\b|查看|看看|读|查阅)/.test(words) || /(?:不要|别|不许|不用).*发/.test(words) || !agrees.test(words)) current = undefined;
    if (/(?:[,.;。]\s*(?:but )?(?:do not|don't|never) send(?!.*\b(?:else|again|twice|extra)\b)|[,;。]\s*(?:先不|不要|别)发)/i.test(words)) current = undefined;
  }
  return current;
}

export function asksToSend(goal: string, recipient?: string): boolean {
  const req = messageRequest(goal);
  return !!req && (recipient === undefined || (!!req.recipient && req.recipient === clean(recipient)));
}

export function sameRecipient(goal: string): boolean {
  return !!messageRequest(goal)?.follow;
}

/** A request to type into a named conversation only restricts input. It grants no send permission. */
export function namedDraft(goal: string) {
  const line = goal.split('\nCorrection: ').at(-1)!.trim();
  const zh = /^(?:请(?:帮我)?|帮我)?(?:在\s*[a-z][\w-]{1,47}\s*(?:里|中)\s*)?(?:只|仅|先)?(?:在|给|往|向|打开)?\s*(.{1,80}?)\s*的(?:对话|聊天)(?:框|窗口|界面)?(?:里|中|内)?[，, ]*(?:只|仅|先)?(?:输入(?!框)|键入|打字|写下)\s*(.+)$/iu.exec(line);
  const en = /^(?:please )?(?:only )?(?:type|write|enter) (.+?) (?:in|into) (?:the )?(?:chat|conversation) with (.{1,80}?)(?=[,.;!?](?:\s|$)|$)/i.exec(line);
  const name = (zh?.[1] ?? en?.[2])?.trim();
  if (!name) return;
  const body = zh?.[2] ?? en?.[1] ?? '';
  const literal = /^["“「]([^"”」]+)["”」]/u.exec(body)?.[1];
  return { name, literal };
}

export const readDraft = /\b(?:read|show|check)\b.*\bdrafts?\b|(?:读|念|查看|看看).*草稿|草稿.*(?:读|念|看)/i;

// A pause can be a separate clause with no second send verb. Use only the last
// clause for standalone stop words so “wait, send this instead” stays a correction.
function waitsForCaller(zh: string, en: string) {
  const last = clean(en).split(/[,;。.!?]/u).at(-1)!.trim().replace(/^(?:(?:actually|sorry|please|but) +|但(?:是)?)/, '');
  if (stopWords(last) || /^(?:先?(?:别了?|不要了?|不用了?|不必了?|算了吧?|等会儿?|稍等(?:一下)?)|never mind|forget it|cancel (?:that|it)|not (?:now|yet))$/.test(last)) return true;
  return /等(?:待|到)?我(?:再)?(?:说|看|检查|核对|确认|同意|允许|批准|点头|回复)|(?:确认|同意|批准)(?:了|完|好)?(?:之?后)?(?:再发|才)/u.test(zh)
    || /先(?:问我|让我|跟我确认|向我确认|征得我)|发(?:送|出)?之?前.{0,8}(?:问|确认|同意|批准)|(?:等|待|稍后|晚点|过会)[^,。;!?]{0,16}再发/u.test(zh)
    || /\b(?:wait (?:for|until|till)|(?:after|once|when|until|if|unless|upon) (?:i|my|we|you)|ask me (?:first|before)|(?:before|prior to) (?:you )?send(?:ing)?)\b/i.test(en);
}

/** A refusal can follow the send verb. A veto stops a stale plan before the first observation.
 * Only the normal recipient, draft and approval checks can authorize input. */
export function holdSpokenMessage(goal: string): boolean {
  const request = messageRequest(goal);
  if (!request && (namedDraft(goal) || readDraft.test(goal))) return false;
  const lines = goal.split('\nCorrection: ');
  const messaging = !!request || lines.some(line => instruction(clean(line)));
  for (const raw of lines.reverse()) {
    // Only omit a final quoted body with the same markers that dictatedMessage checks.
    // Do this before normalization. A following condition must remain visible.
    const words = request?.needsText && lines.length === 1
      ? raw.trim().replace(/([，,。；;]\s*内容(?:是|为|改成)[，,：:\s]*|\bsend (?:exactly|verbatim) )(?:"[^"“”\n]+"|“[^"“”\n]+”)[.。]?$/iu, '$1…')
      : raw;
    const line = words.normalize('NFKC').toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff]/g, '').trim();
    // A replacement cancels the remaining messages, not the one explicitly dictated instead.
    const zh = line.replace(/\s+/g, '').replace(/(?:不|不要|别)发(?:了|这条|那条|上一条)?(?=[,。;]改成发(?:送)?一条[,。;:]*[^,。;:])/u, '');
    if (/(?:禁止|停止|取消|别|不)(?!(?:要|用|许)?重复发)(?:(?:要|用|许)?给[^,。;!?]{1,24}|[^,。;!?]{0,10})发(?!现|生|来|票)/u.test(zh) ||
        /\b(?:do not|don['’]?t|never|stop|cancel|without|hold off on)\s+(?:\w+\s+){0,4}(?:send(?:ing)?|post(?:ing)?)\b(?!\s+(?:anything else|twice|again)\b)/i.test(line)) return true;
    if ((messaging || /(?:再|才|才能)发/u.test(zh)) && waitsForCaller(zh, line)) return true;
    if (messaging && !request && cancel.test(clean(raw))) return true;
    const send = instruction(clean(raw));
    if (send && (/\?$|(?:吗|么|对不对|好不好|行不行)[。.!]*$/u.test(line))) return true;
    if (send?.recipient) return false;
  }
  return false;
}
