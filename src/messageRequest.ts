import { normalize, stopWords } from './skydive/skydiveSession.ts';

interface Request { recipient: string; follow: boolean; needsText: boolean }
const clean = (text: string) => normalize(text).replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
const nameOf = (text: string) => clean(text).replace(/^["“‘'「『]|["”’'」』]$/gu, '').trim();
const pronoun = /^(him|her|them|他|她|它|ta)$/i;
const cancel = /^(?:no[,. ]*|not\b.*|don['’]t\b.*|do not\b.*|never\b.*|cancel(?: that| it| the message)?|stop(?: sending)?|forget it|never mind|不用了?|算了|取消.*|不是.*|先?[别不]再?发.*|先?不要.*)$/i;
const replace = /^(?:no[, ]+)?(?:to )?([^,;.!?]+?)\s+instead$|^(?:不对[, ]*|不是.+?[, ]+)(?:是|换成|改成)?([^,;。]+)$/u;
const agrees = /^(?:yes|ok|okay|confirm|go ahead|do it|是的?|好[的啊]?|可以|确认|同意|对|嗯|发吧|快点?|继续)$/;
const title = /^(?:名为|叫|好友|联系人|(?:名称|姓名|名字)(?:完全匹配|精确为|准确为|为|是))\s*/u;

const instructionWords = (line: string) => clean(line).replace(/^(?:(?:actually|wait|sorry|oh|哦|等等|等一下)[, ]+)+/, '');
// A continuation preserves the wording and list position. It grants no approval.
export const continuesMessage = (line: string) => agrees.test(instructionWords(line));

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
    const words = instructionWords(line);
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

// An explicit count and unambiguous separators establish the order, never
// permission. An empty list means the count or the boundaries need clarification.
export function orderedMessages(words: string): string[] | undefined {
  // A speech recognizer can insert a pause before the verb or inside the count.
  // Only tolerate it in the instruction. Do not rewrite the items to make them fit.
  const list = /发(?:[，,。；;、\s]*送)?[，,。；;、\s]*([一两二三四五六七八九十\d０-９]+)[，,。；;、\s]*条(?:消息|短信|信息)?\s*(.*)$/u.exec(words);
  if (!list) return;
  const quantity = list[1].normalize('NFKC');
  if (/^(?:一|1)$/.test(quantity)) return;
  // A count inside explicitly dictated text belongs to the body, not the instruction.
  if (/(?:^|[，,。；;]\s*)内容[，,\s]*(?:是|为|改成)/u.test(words.slice(0, list.index))) return;
  const digits = '零一二三四五六七八九十';
  const count = quantity === '两' ? 2 : /^\d+$/.test(quantity) ? Number(quantity)
    : quantity.length === 1 ? digits.indexOf(quantity) : -1;
  if (count < 2 || !/^[，,：:、；;]/u.test(list[2])) return [];
  const items = list[2].slice(1).trim().replace(/[。.]$/u, '').split(/[，,；;、]/u);
  if (items.length !== count || /^(?:消息|短信|信息)$/u.test(items[0].trim())) return [];
  const plain = items.map(item => item.trim().replace(/^(?:"([^"]+)"|“([^“”]+)”|「([^「」]+)」)$/u, '$1$2$3'));
  return plain.some(item => !item.trim() || /["“”「」]/u.test(item)) ? [] : plain;
}

// This can veto a plan, never authorize one. Keep case and internal spaces in dictated text.
export function dictatedMessage(words: string, correction: boolean): string | undefined {
  const replacement = correction && /(?:^|[，,。；;]\s*)改成[，,：:\s]*(.+)$/u.exec(words)?.[1];
  const body = /(?:^|[，,。；;]\s*)(?:内容[，,\s]*(?:是|为|改成)|改成发(?:送)?一条(?:消息)?)[，,：:\s]*(.+)$/u.exec(words)?.[1]
    ?? /(?:发(?:送)?[，,。；;\s]*[一1]\s*条(?:消息|信息|短信)?|说一句)\s*[，,：:]\s*([^，,；;]+)$/u.exec(words)?.[1]
    ?? /\bsend (?:exactly|verbatim) (["“].+?["”])(?:\s+to\b|[.!]|$)/i.exec(words)?.[1]
    ?? (replacement && !messageRequest(replacement) ? replacement : undefined);
  if (!body) return;
  const text = body.trim().replace(/[。.]$/u, '').trim();
  const quoted = /^(?:"(.+)"|“(.+)”)$/u.exec(text);
  return quoted ? quoted[1] ?? quoted[2] : text;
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

// A preview or a future condition does not authorize input now. This session
// cannot schedule a send. Ask for a fresh request when the caller is ready.
function deferredMessage(zh: string, en: string) {
  if (/(?:给我|让我|我先)(?:先)?(?:看|预览|过目|审阅|审核|确认)|先(?:预览|过目|核对|审阅)/u.test(zh)) return true;
  if (/(?:等(?:待|到)?[我他她]|如果|假如|要是|除非|定时|预约)/u.test(zh)) return true;
  if (/(?:到时候|等[^,。;!?]{0,12}再|明[天早晚]|后天|下[周个]|稍后|晚一?点|[点时分秒钟天周]之?后)[^,。;!?]{0,32}发/u.test(zh)) return true;
  if (/(?:再|才(?:能)?)(?:给[^,。;!?]{1,24})?发(?:送|出)?(?:吧|啊)?(?:[,。;!?]|$)|[点时]半?发(?:送|出)?/u.test(zh)) return true;
  if (/\b(?:show me|let me (?:see|read|review|check|approve)|for (?:my )?(?:review|approval)|preview (?:it|the message))\b/i.test(en)) return true;
  if (/\b(?:only (?:after|when)|if|unless|until|once (?:he|she|they)|next (?:week|month)|schedul(?:e|ed))\b/i.test(en)) return true;
  if (/\b(?:(?:after|in) \w+ (?:seconds?|minutes?|hours?|days?)|at \d{1,2}(?::\d\d)?(?: ?[ap]m)?)\b/i.test(en)) return true;
  // In 'send “later” to Bob', the quoted word is the message. Keep any suffix.
  const timing = en.replace(/\bsend (?:"[a-z]+"|“[a-z]+”) to /gi, 'send … to ');
  return /\b(?:later|tomorrow|tonight)\b/i.test(timing);
}

// A pause can be a separate clause with no second send verb. Use only the last
// clause for standalone stop words so “wait, send this instead” stays a correction.
function waitsForCaller(zh: string, en: string) {
  const last = clean(en).split(/[,;。.!?]/u).at(-1)!.trim().replace(/^(?:(?:actually|sorry|please|but) +|但(?:是)?)/, '');
  if (stopWords(last) || /^(?:先?(?:别了?|不要了?|不用了?|不必了?|算了吧?|等会儿?|稍等(?:一下)?)|never mind|forget it|cancel (?:that|it)|not (?:now|yet))$/.test(last)) return true;
  // A pause can divide a condition without ending it. This copy is only a veto.
  const joined = zh.replace(/[,。;:、…]+/gu, '');
  return /等(?:待|到|等|一下|一等|会儿?)?我(?:先|再|要)?(?:说|看|检查|核对|确认|同意|允许|批准|点头|回复)/u.test(joined)
    || /(?:确认|同意|批准|核对|我说(?:可以|好|行))(?:了|完|好)?(?:[以之]?后(?:发|再发|才)|完发|再发|才)/u.test(joined)
    || /先(?:问我|让我|跟我确认|向我确认|征得我)|发(?:送|出)?之?前.{0,8}(?:问|确认|同意|批准)|(?:等|待|稍后|晚点|过会)[^,。;!?]{0,16}再发/u.test(zh)
    || /\b(?:wait (?:for|until|till)|(?:after|once|when|until|if|unless|upon) (?:i|my|we|you)|ask me (?:first|before)|(?:before|prior to) (?:you )?send(?:ing)?)\b/i.test(en);
}

// Refuse an apparent second task instead of sending it or guessing a shorter
// message. Omit quotes for this test alone. All other vetoes see the original.
function trailingCommand(line: string) {
  const outside = line.replace(/"[^"\n]+"|“[^“”\n]+”|「[^「」\n]+」/gu, '…');
  const verb = /发(?!现|生|来|票)|说一句|回复|告诉|通知|改成|\b(?:send|post|reply|publish|text|tell|message)\b/iu.exec(outside);
  if (!verb) return false;
  const rest = outside.slice(verb.index);
  // A comma alone can introduce the dictated text, including an imperative.
  const english = /(?:[.!?;]|\b(?:then|and|also|after sending(?: it)?|once sent)\b)[,\s]*(?:please\s+)?/gi;
  for (const start of rest.matchAll(english)) {
    const task = rest.slice(start.index + start[0].length);
    if (/^(?:take (?:a )?screenshot|screenshot|open|switch to|go back|close|play|skip|click|copy|paste|search|check|tell me|show me|send|forward)\b/i.test(task)) return true;
  }

  const compact = rest.replace(/[\s,、:]+/gu, '');
  const transition = /然后|接着|接下来|随后|顺便|发(?:送)?(?:完(?:[之以]?后)?|[之以]?后)|再|了|[。.!?;]/gu;
  for (const start of compact.matchAll(transition)) {
    if (start[0] === '再' && /[我他她]/u.test(compact[start.index - 1] ?? '')) continue;
    const task = compact.slice(start.index + start[0].length).replace(/^(?:请你?|帮我|给我|再|也|去){1,4}/u, '');
    if (/^(?:截(?:个|张|一张|一下)?[图屏]|录屏|打开|切到|切回|回到|关闭|关掉|播放|切歌|(?:跳到|点|按)下一首)/u.test(task)) return true;
    if (/^(?:点击|点开|复制|粘贴|转发|查找|查看|搜索|刷新|告诉我)/u.test(task)) return true;
    if (/^(?:看|检查|读)[^。.!?;]{0,12}(?:回复|回没回|消息|有没有)/u.test(task)) return true;
    if (/^(?:给|向|跟)[^。.!?;]{1,32}(?:发(?!现|生|票|来)|说一句|回复)|^发(?:送|给|一条)/u.test(task)) return true;
  }
  return false;
}

/** A refusal can follow the send verb. A veto stops a stale plan before the first observation.
 * Only the normal recipient, draft and approval checks can authorize input. */
export function spokenMessagePause(goal: string): 'held' | 'messageBoundary' | undefined {
  const request = messageRequest(goal);
  if (!request && (namedDraft(goal) || readDraft.test(goal))) return;
  const lines = goal.split('\nCorrection: ');
  // A count cannot identify a recipient the address parser did not recognize.
  if (!request && orderedMessages(lines.at(-1)!) !== undefined) return 'held';
  const messaging = !!request || lines.some(line => instruction(clean(line)));
  for (const raw of lines.reverse()) {
    // Only omit a final quoted body with the same markers that dictatedMessage checks.
    // Do this before normalization. A following condition must remain visible.
    const words = request?.needsText && lines.length === 1
      ? raw.trim().replace(/([，,。；;]\s*内容(?:是|为|改成)[，,：:\s]*|\bsend (?:exactly|verbatim) )(?:"[^"“”\n]+"|“[^"“”\n]+”)[.。]?$/iu, '$1…')
      : raw;
    const line = words.normalize('NFKC').toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff]/g, '').trim();
    // A replacement cancels the remaining messages, not the one explicitly dictated instead.
    // Only the opening list instruction can mean “separately”. A later 别 still cancels.
    const zh = line.replace(/\s+/g, '')
      .replace(/^([^,。;!?发]{1,80})分别(?=发(?:送)?[两二三四五六七八九十\d]+条(?:消息|信息|短信)?[,;:、])/u, '$1依次')
      .replace(/(?:不|不要|别)发(?:了|这条|那条|上一条)?(?=[,。;]改成发(?:送)?一条[,。;:]*[^,。;:])/u, '');
    if (/(?:禁止|停止|取消|别|不)(?!(?:要|用|许)?重复发)(?:(?:要|用|许)?给[^,。;!?]{1,24}|[^,。;!?]{0,10})发(?!现|生|来|票)/u.test(zh) ||
        /\b(?:do not|don['’]?t|never|stop|cancel|without|hold off on)\s+(?:\w+\s+){0,4}(?:send(?:ing)?|post(?:ing)?)\b(?!\s+(?:anything else|twice|again)\b)/i.test(line)) return 'held';
    // A restriction on repetition alone does not supply the missing message.
    if (/发(?:送)?[一1]条(?:消息|信息|短信)?[,。;:]不要重复发送?[。.!]*$/u.test(zh)) return 'held';
    // A time or condition can also precede the address, outside instruction()'s grammar.
    const directed = messaging || /(?:给|向)[^,。;!?]{1,32}发|(?:再|才|才能)发/u.test(zh) || /\bsend\b/i.test(line);
    if (directed && (waitsForCaller(zh, line) || deferredMessage(zh, line))) return 'held';
    if (directed && trailingCommand(line)) return 'messageBoundary';
    if (messaging && !request && cancel.test(clean(raw))) return 'held';
    const send = instruction(clean(raw));
    if (send && (/\?$|(?:吗|么|对不对|好不好|行不行)[。.!]*$/u.test(line))) return 'held';
    if (send?.recipient) return;
  }
}
