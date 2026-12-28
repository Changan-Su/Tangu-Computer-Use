// Ported from MiniSkydive (Apache-2.0), src/skydive_agent/api/skydive_session.py@ea82529, changed for Forsion.
import { matchInstantPartialPrep } from './parser.ts';

/** After gapMs without final words, discard the preview. A stop keeps the task paused. */
export const sessionTiming = { stableMs: 250, gapMs: 5_000, idleMs: 600_000, thinkFrameMs: 180, lookAgainMs: 700, busyMs: [3_000, 6_000, 12_000, 20_000, 30_000] };

const voiceFillers = new Set('嗯 啊 呃 哦 唉 喂 うん ん あ あー ああ えー ええ えっと えーと うーん あの はい 음 어 아 응 흠 그 네 예 uh um hm hmm ah oh okay ok yeah yep yes no can too p a i'.split(' '));
const incompletePrefixes = new Set('你好 你好帮 你好帮我 你好帮我把 你好请 你好请帮我 帮我 帮我把 帮我看 帮我看看 请帮我 请帮我把 请问 我说的是 我说 我想 那个 就是'.split(' '));

export const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[。,.!?…~、]+$/u, '').trim();
export const previewWords = (s: string) => s.trim().replace(/[。．，,.!?！？…~、]+$/u, '').trim();
export const stopWords = (text: string) =>
/^(?:(?:(?:please|no|ok|okay|hey)[, ]+)*(?:stop|cancel|halt|wait|pause|hold (?:on|it))(?:[, ]+(?:that|it|this|now|right now|right there|there|everything|doing (?:that|this|it)|what you['’]re doing|please|stop))*|(?:不对|不|哎|喂|快|你|请|麻烦|先|赶紧)*[, ]*(?:停|停下来?|停止|暂停|停一停|等等|等一等|等|别动|别弄了|别操作了|别做了|别搞了|不要动|取消|住手)(?:[, ]*(?:停下?|一下|下|吧|了|啊|手|操作))*)$/.test(normalize(text));

export class PartialSpeech {
  private timer?: ReturnType<typeof setTimeout>;
  private last = '';
  private attempts = 0;
  private lastLength = 0;

  reset() {
    clearTimeout(this.timer);
    this.last = '';
    this.attempts = this.lastLength = 0;
  }

  submit(text: string, interrupt: () => void, stable: (app?: string) => void, prepare?: (app?: string) => void) {
    const cleaned = normalize(text);
    // A comma arrives as its own speech update. Keep the preview budget for the words after it.
    if (/[,，、:：;；]\s*$/u.test(text) && cleaned === this.last) {
      clearTimeout(this.timer);
      return;
    }
    if (cleaned === this.last || !/[\p{L}\p{N}]/u.test(cleaned)) return;
    clearTimeout(this.timer);
    this.last = cleaned;
    if (voiceFillers.has(cleaned) && cleaned !== 'no') return;
    interrupt();
    if (stopWords(text) || this.attempts >= 2 || /[,，、:：;；]\s*$/u.test(text)) return;
    const app = matchInstantPartialPrep(text);
    const compact = cleaned.replace(/[\s。,.!?…~、]+/gu, '');
    if (!app && (incompletePrefixes.has(compact) || cleaned.length < (this.attempts ? 3 : 5)
      || (this.attempts && cleaned.length - this.lastLength < 4))) return;
    prepare?.(app);
    this.timer = setTimeout(() => {
      this.attempts++;
      this.lastLength = cleaned.length;
      stable(app);
    }, sessionTiming.stableMs);
  }
}
