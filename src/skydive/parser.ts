// Ported from MiniSkydive (Apache-2.0), src/skydive_agent/actions/parser.py@ea82529, changed for Forsion.
import type { Command } from '../liveControl.ts';

const destructivePartial = /删|清空|卸载|发送|发出|提交|付款|支付|关闭|退出|重启|关机|\b(delete|remove|rm|send|submit|pay|purchase|close|quit|exit|kill|shutdown)\b/i;
const openVerb = /^(?:(?:请)?(?:帮我)?(?:打开|启动|切到|切换到|进入|回到|进一下|开一下)\s*|(?:please\s+)?(?:open|launch|start|go to|switch to)\s+)(.+?)\s*[。.!！]*$/i;
const instantApps: [RegExp, string][] = [
  [/^(?:vs\s*code|visual\s*studio\s*code)$/i, 'Visual Studio Code'],
  [/^safari$/i, 'Safari'], [/^(终端|terminal)$/i, 'Terminal'],
  [/^(备忘录|notes)$/i, 'Notes'], [/^(计算器|calculator)$/i, 'Calculator'],
  [/^(微信|wechat)$/i, 'WeChat'], [/^(飞书|lark|feishu)$/i, 'Lark'],
  [/^(无边记|freeform)$/i, 'Freeform'], [/^(访达|finder)$/i, 'Finder'],
  [/^(系统设置|system settings)$/i, 'System Settings'], [/^(邮件|mail)$/i, 'Mail'],
  [/^(日历|calendar)$/i, 'Calendar'],
];

export function matchInstantPartialPrep(text: string): string | undefined {
  const name = openVerb.exec(text.trim())?.[1];
  if (!name || destructivePartial.test(text)) return;
  return instantApps.find(([pattern]) => pattern.test(name))?.[1];
}

function unquote(text: string): string {
  return text.replace(/^(?:"(.*)"|'(.*)'|“(.*)”)$/u, '$1$2$3').trim();
}

function parseActionLine(line: string, parse: (line: string) => Command | undefined): Command | undefined {
  const clean = line.trim();
  if (/^bye$/i.test(clean)) return { action: 'bye', text: '' };
  const match = /^(say|app|handoff)\s+(.+)$/i.exec(clean);
  if (match) {
    const text = unquote(match[2]);
    if (!text || /[\r\n]/.test(text)) return;
    return { action: match[1].toLowerCase() as 'say' | 'app' | 'handoff', text };
  }
  if (/^type\s/i.test(clean) && /\S(?:say\s|app\s|handoff\s|bye$)|\r/i.test(clean)) return;
  return parse(line);
}

/** A bad line invalidates every command that depends on it. */
export class LineActionParser {
  private buf = '';
  private length = 0;
  broken = false;

  constructor(private parse: (line: string) => Command | undefined, private voice: boolean,
    private cutoff: number, private unread: (line: string) => void, private namedClicks = false) {}

  private consumeLine(line: string): Command[] {
    if (this.broken || !line.trim()) return [];
    // Keep the compact click syntax local to spoken input. A check is never an input.
    const named = this.namedClicks && /^\s*(click|double)\s+(\d+)[\s,]+(\d+)\s+(.+?)\s*$/i.exec(line);
    if (named) {
      const [, action, x, y, text] = named;
      const check = this.parse(`check ${x} ${y} ${text}`);
      const click = this.parse(`${action} ${x} ${y}`);
      if (check?.action === 'check' && click?.action === 'click') return [check, click];
      this.broken = true;
      this.unread(line);
      return [];
    }
    const action = this.voice ? parseActionLine(line, this.parse) : this.parse(line);
    if (action) return [action];
    this.broken = true;
    this.unread(line);
    return [];
  }

  feed(chunk: string): Command[] {
    this.length += chunk.length;
    const lines = (this.buf + chunk).split('\n');
    this.buf = lines.pop()!;
    return lines.flatMap(line => this.consumeLine(line));
  }

  flush(): Command[] {
    const tail = this.buf;
    this.buf = '';
    return this.length > this.cutoff ? [] : this.consumeLine(tail);
  }

  get rest() { return this.buf; }
}
