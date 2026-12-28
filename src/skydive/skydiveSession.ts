// Ported from MiniSkydive (Apache-2.0), src/skydive_agent/api/skydive_session.py@ea82529, changed for Forsion.
import { matchInstantPartialPrep } from './parser.ts';

/** After gapMs without final words, discard the preview. A stop keeps the task paused. */
export const sessionTiming = { stableMs: 300, gapMs: 5_000, idleMs: 600_000, thinkFrameMs: 180, lookAgainMs: 700, busyMs: [3_000, 6_000, 12_000, 20_000, 30_000] };

const voiceFillers = new Set('嗯 啊 呃 哦 唉 喂 うん ん あ あー ああ えー ええ えっと えーと うーん あの はい 음 어 아 응 흠 그 네 예 uh um hm hmm ah oh okay ok yeah yep yes no can too p a i'.split(' '));
const incompletePrefixes = new Set('你好 你好帮 你好帮我 你好帮我把 你好请 你好请帮我 帮我 帮我把 帮我看 帮我看看 请帮我 请帮我把 请问 我说的是 我说 我想 那个 就是'.split(' '));

export const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[。,.!?…~、]+$/u, '').trim();
export const previewWords = (s: string) => s.trim().replace(/[。．，,.!?！？…~、]+$/u, '').trim();
export const stopWords = (text: string) =>
  /^(?:(?:please[, ]+)?(?:stop|cancel|halt)(?: now)?(?:[, ]+please)?|(?:请|麻烦)?(?:先)?(?:停|停下|停止|暂停|停一停|别动|别弄了|别操作了|别做了|取消|住手)(?:一下|下|吧|了)?)$/.test(normalize(text));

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

  submit(text: string, interrupt: () => void, stable: (app?: string) => void) {
    const cleaned = normalize(text);
    if (cleaned === this.last || !/[\p{L}\p{N}]/u.test(cleaned)) return;
    clearTimeout(this.timer);
    this.last = cleaned;
    if (voiceFillers.has(cleaned) && cleaned !== 'no') return;
    interrupt();
    if (stopWords(text)) return;
    const app = matchInstantPartialPrep(text);
    const compact = cleaned.replace(/[\s。,.!?…~、]+/gu, '');
    if (!app && (incompletePrefixes.has(compact) || cleaned.length < (this.attempts ? 3 : 5)
      || this.attempts >= 2 || (this.attempts && cleaned.length - this.lastLength < 4))) return;
    this.timer = setTimeout(() => {
      this.attempts++;
      this.lastLength = cleaned.length;
      stable(app);
    }, sessionTiming.stableMs);
  }
}
