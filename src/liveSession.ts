import type { ToolContext } from '@forsion/tangu-agent';
import type { ExtensionContext } from './pi-compat.ts';
import { isCheck, liveRuntime, type LiveStep, type Seen } from './liveSteps.ts';
import { sessionText } from './i18n.ts';
import { SkyDiveRuntime } from './skydive/runtime.ts';
import { normalize } from './skydive/skydiveSession.ts';

export { sessionTiming } from './skydive/skydiveSession.ts';

export interface Words { text: string; final: boolean; seq: number }
export interface Stream { next(signal: AbortSignal): Promise<Words>; close(): void }
interface SessionContext extends ToolContext {
  liveInput?: { voice?: boolean; open(): Stream };
  say?: (text: string) => void | Promise<void>;
}
export type Ensure = (app: string, signal: AbortSignal, runningOnly?: boolean) => Promise<string>;
type Args = { first: string; app?: string; root?: string };

/** In a call every multi-step task keeps listening, whichever tool the model picked for it. */
export const spokenTask = (ctx: SessionContext): boolean => ctx.liveInput?.voice === true && !sessionProblem({ first: '-' }, ctx);

export const SESSION_CAPABILITIES = { hostModel: true, liveInput: true } as const;
export const SESSION_PROMPT = 'For a spoken conversation with a voice hint and work in an app, start live_session with the first request in the caller’s own words and the app name if known. It listens for follow-ups and speaks its answers. Do not repeat them. In typed chat use ensure_app with goal.';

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
  secret: /\b(password|passcode|pin|secret|verification code|api key|otp)\b|密码|密钥|验证码|口令/i,
  send: /\b(send|post|submit|reply|publish)\b|发送|发给|回复|提交|发布/i,
};
type Risk = keyof typeof risks;
const riskOf = (text: string) => (Object.keys(risks) as Risk[]).find(key => risks[key].test(text));
const negative = /\b(don['’]?t|not|never|without|no|avoid|instead)\b|不要|别|禁止|不许|先不/i;
const requestStart = /^(?:(?:can|could|would) you |please |go ahead and |now |请|帮我|请帮我|现在)*/i;
const yes = /^(yes|ok|okay|confirm|go ahead|do it|是的?|好[的啊]?|可以|确认|同意|发吧)$/i;
const windowKey = (seen: Seen) => seen.pid + ':' + seen.windowId;

function requestsAction(goal: string, risk: Risk) {
  const request = normalize(goal).replace(requestStart, '');
  if (negative.test(request)) return false;
  if (risk === 'secret') return /^(?:enter|type|fill|paste|输入|填入|粘贴)/i.test(request) && risks.secret.test(request);
  const index = request.search(risks[risk]);
  return index === 0 || (index > 0 && /^把/.test(request));
}

function namesTarget(words: string, target: string) {
  const escaped = normalize(target).replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  return !!escaped && new RegExp('(?<![a-z0-9_])' + escaped + '(?![a-z0-9_])', 'u').test(normalize(words));
}

interface Permission { signature?: string; seen: Seen; question: string }

/** A spoken approval covers one matching action, target and window on the same picture. */
export class SessionSafety {
  private drafts = new Set<string>();
  private offered?: Permission;
  private approved?: Permission;
  private pending?: Permission;
  private protectedField?: string;

  get approvedQuestion() { return this.approved ? '\n' + this.approved.question : ''; }

  begin(words: string) {
    this.approved = yes.test(normalize(words)) ? this.pending : undefined;
    this.pending = this.offered = undefined;
  }

  spoken(text: string, seen: Seen) {
    if (this.offered?.question === text) this.pending = { ...this.offered, seen };
    else if (/^(should I|may I|do you want me to|要我|要把|可以帮你|确认)/i.test(text) && /[?？]$/.test(text) && !negative.test(text)) {
      this.pending = { seen, question: text };
    }
    this.approved = this.offered = undefined;
  }

  async checkApproval(current: Seen) {
    if (!this.approved) return;
    const { seen } = this.approved;
    const use = await liveRuntime.userOnWindow({ pid: seen.pid, windowId: seen.windowId }, seen.lookId).catch(() => undefined);
    if (use?.active !== false || use.used !== false || windowKey(seen) !== windowKey(current) ||
      seen.image.data !== current.image.data) this.approved = undefined;
  }

  sent(seen: Seen, command: string) {
    const key = windowKey(seen);
    if (command.startsWith('typeText ') || /^keypress .*\+v$/i.test(command)) this.drafts.add(key);
    if (/^keypress .*RETURN$/.test(command)) this.drafts.delete(key);
    if (this.protectedField === key && command.startsWith('typeText ')) return 'typeText [private]';
    return command;
  }

  question(seen: Seen, step: LiveStep, checked: string, goal: string) {
    if (isCheck(step)) return;
    const key = step.keys?.[0] ?? '';
    const submit = /RETURN$/.test(key) || (step.action === 'click' && this.drafts.has(windowKey(seen)));
    const field = riskOf(checked);
    if (step.action === 'click') this.protectedField = field === 'secret' ? windowKey(seen) : undefined;
    const typing = step.action === 'typeText' || /\+v$/i.test(key);
    const risk = /BACKSPACE$/.test(key) ? 'remove'
      : typing && (field === 'secret' || this.protectedField === windowKey(seen)) ? 'secret'
      : (step.action === 'click' || submit) && field !== 'secret' && field || (submit && checked ? 'send' : undefined);
    if (!risk) return;
    if (risk === 'secret') this.protectedField = windowKey(seen);
    const signature = JSON.stringify([windowKey(seen), risk, normalize(checked), step]);
    const match = this.approved?.signature ? this.approved.signature === signature
      : this.approved && riskOf(this.approved.question) === risk && namesTarget(this.approved.question, checked);
    if (match && this.approved?.seen.image.data === seen.image.data) {
      this.approved = undefined;
      return;
    }
    const latest = goal.split('\nCorrection: ').at(-1)!;
    if (requestsAction(latest, risk) && (risk === 'send' ? namesTarget(latest, checked) && !risks.send.test(checked)
      : !checked || namesTarget(latest, checked))) return;
    const question = sessionText(goal)[risk].replace('{target}', () => checked);
    this.offered = { signature, seen, question };
    return question;
  }
}

export async function runLiveSession(args: Args, ctx: SessionContext, pctx: ExtensionContext, ensure: Ensure): Promise<string> {
  const problem = sessionProblem(args, ctx);
  if (problem) return problem;
  ctx.signal?.throwIfAborted();
  let input: Stream;
  try { input = ctx.liveInput!.open(); }
  catch { return sessionText(args.first).input; }
  const runtime = new SkyDiveRuntime(input, ctx.askModel!, text => ctx.say!(text), ensure,
    { ...pctx, foregroundAllowed: false }, new SessionSafety(), ctx.signal);
  try { return await runtime.run(args.first.trim(), args.app?.trim(), args.root); }
  finally { input.close(); }
}
