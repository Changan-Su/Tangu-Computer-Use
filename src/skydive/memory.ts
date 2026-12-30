// Ported from MiniSkydive (Apache-2.0), src/skydive_agent/context/memory.py@ea82529, changed for Forsion.
import type { ToolModelRequest } from '@forsion/tangu-agent';
import type { Seen } from '../liveSteps.ts';
import { REVIEW_PROMPT, SPOKEN_PROMPT, SYSTEM_PROMPT } from './prompts.ts';

export type Prompt = Pick<ToolModelRequest, 'instructions' | 'text' | 'images'>;
type MemoryTurn = { lines: string[]; tokens: number; hasScreen: boolean };
type Picture = Pick<Seen, 'image' | 'root'>;
const picture = (s: Picture) => `data:${s.image.mimeType ?? 'image/jpeg'};base64,${s.image.data}`;

function estimateTextTokens(text: string) {
  const cjk = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  return Math.ceil(cjk * 1.2 + (text.length - cjk) / 4) + 4;
}

const line = (kind: string, text: string) => kind + ': ' + JSON.stringify(text);

export class SharedKVCacheMemory {
  private turns: MemoryTurn[] = [];
  private images: string[] = [];
  private frame = 0;
  private lastState?: string;
  private archived: string[] = [];
  private latestRequest?: MemoryTurn;

  // Reserve room for the prompt, four pictures and the reply.
  constructor(private inputBudget = 20_000, private spoken = false) {}

  append(kind: string, text: string) {
    const request = kind === 'User' || kind === 'Correction';
    if (!this.turns.length || request || (kind === 'Screen' && this.turns.at(-1)?.hasScreen)) {
      this.turns.push({ lines: [], tokens: 0, hasScreen: false });
    }
    const turn = this.turns.at(-1)!;
    if (request) this.latestRequest = turn;
    if (kind === 'Screen') turn.hasScreen = true;
    const entry = line(kind, text);
    turn.lines.push(entry);
    turn.tokens += estimateTextTokens(entry);
    this.maybeBlockEvict();
  }

  private maybeBlockEvict() {
    let total = this.turns.reduce((n, t) => n + t.tokens, 0);
    if (total <= this.inputBudget * 0.9) return;
    // Pin the opening request and evict complete middle turns in blocks.
    while (total > this.inputBudget * 0.65 && this.turns.length > 2) {
      const index = this.turns[1] === this.latestRequest ? 2 : 1;
      if (index === this.turns.length - 1) break;
      const [turn] = this.turns.splice(index, 1);
      total -= turn.tokens;
      for (const entry of turn.lines) {
        if (/^(User|Correction|Sent|Note):/.test(entry)) this.archived.push(entry.slice(0, 120));
      }
    }
    this.archived = this.archived.slice(-8);
  }

  appendFrame(seen: Picture & { stateId?: string }) {
    if (seen.stateId && this.lastState === seen.stateId) return;
    if (seen.stateId) this.lastState = seen.stateId;
    this.append(seen.stateId ? 'Screen' : 'Motion', `${++this.frame} (${seen.root})`);
    this.images = [...this.images.slice(-3), picture(seen)];
  }

  messagesWithEphemeralUser(mode: string, tail: string, preview?: Seen): Prompt {
    const lines = this.turns.flatMap(t => t.lines);
    if (this.archived.length) lines.splice(this.turns[0].lines.length, 0, line('Earlier events', this.archived.join('\n')));
    const images = preview ? [...this.images.slice(-3), picture(preview)] : this.images.slice();
    return { instructions: mode === 'LOW_THINK_REFLECT' ? REVIEW_PROMPT : this.spoken ? SPOKEN_PROMPT : SYSTEM_PROMPT, text: [...lines, `[MODE: ${mode}]`, tail].join('\n'), images };
  }

  fastAction(seen: Seen, size: { width: number; height: number }, hint: string, partial?: string) {
    if (!partial) this.appendFrame(seen);
    const tail = [partial && line('Partial speech', partial), hint && line('Hint', hint),
      `Latest screen (${seen.root}): ${size.width}x${size.height} pixels.`].filter(Boolean).join('\n');
    const prompt = this.messagesWithEphemeralUser('FAST_ACTION', tail, partial ? seen : undefined);
    // Keep a change visible, but avoid uploading a stack of old or identical screenshots on each action.
    const images = prompt.images!;
    prompt.images = images.at(-2) === images.at(-1) ? images.slice(-1) : images.slice(-2);
    return prompt;
  }
}
