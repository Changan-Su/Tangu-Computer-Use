// Ported from MiniSkydive (Apache-2.0), src/skydive_agent/agent/runtime.py@ea82529, changed for Forsion.
import type { ToolContext } from '@forsion/tangu-agent';
import type { ExtensionContext } from '../pi-compat.ts';
import { controlLimits, runLiveControl, seeWindow, startRoot, type VoiceTurn } from '../liveControl.ts';
import type { Ensure, SessionSafety, Stream } from '../liveSession.ts';
import { cellsChanged, liveRuntime, seenOf, toFrame, type LiveStep, type Seen } from '../liveSteps.ts';
import { currentPlatformBackend } from '../vendor/platform/index.ts';
import { sessionText } from '../i18n.ts';
import { SharedKVCacheMemory } from './memory.ts';
import { PostActionReflector } from './reflector.ts';
import { normalize, PartialSpeech, sameRequest, sessionTiming, stopWords } from './skydiveSession.ts';

type Ask = NonNullable<ToolContext['askModel']>;
const sameWindow = (a: Seen, b: Seen) => a.pid === b.pid && a.windowId === b.windowId;

/** History in the words of the instructions, because the model copies the form it reads there. */
export const asCommand = (sent: string) => sent.replace(/^typeText (?:\d+ \d+ )?/, 'type ')
  .replace(/^keypress (?:\d+ \d+ )?(.*)$/, (_, key: string) => 'key ' + key.toLowerCase().replace(/\s+/g, '+'));

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

export function detectCycle(signatures: string[]) {
  for (const k of [1, 2, 3]) {
    if (signatures.length >= 2 * k && signatures.slice(-k).every((s, i) => s === signatures[signatures.length - 2 * k + i])) return k;
  }
  return 0;
}

// The stream has no executor until a final utterance adopts it.
class Preview {
  private readonly cut = new AbortController();
  private sink?: (delta: string) => void;
  private buffer = '';
  private response?: ReturnType<Ask>;
  private seen?: Seen;
  readonly signal: AbortSignal;

  constructor(readonly words: string, readonly app: string | undefined, stop: AbortSignal) {
    this.signal = AbortSignal.any([stop, this.cut.signal]);
  }

  cancel() { this.cut.abort(); }

  async start(picture: Promise<Seen | undefined>, memory: SharedKVCacheMemory, ask: Ask) {
    const signal = this.signal;
    const timer = setTimeout(() => this.cancel(), controlLimits.replyMs);
    try {
      const seen = await picture;
      if (!seen || signal.aborted) return;
      this.seen = seen;
      this.response = ask({
        ...memory.fastAction(seen, toFrame(seen.image), '', this.words),
        thinking: 'low', maxTokens: 4096, signal,
        onText: delta => {
          if (signal.aborted) return;
          if (this.sink) this.sink(delta);
          else this.buffer += delta;
        },
      });
      await this.response;
    } catch { this.cancel(); }
    finally { clearTimeout(timer); }
  }

  get plannedWindow() { return this.response && !this.signal.aborted ? this.seen : undefined; }

  async adopt(current: Seen): Promise<Ask | undefined> {
    const seen = this.plannedWindow, response = this.response;
    if (!seen || !response || !sameWindow(seen, current) || seen.image.data !== current.image.data ||
        seen.image.mimeType !== current.image.mimeType) return;
    const use = await liveRuntime.userOnWindow({ pid: seen.pid, windowId: seen.windowId }, seen.lookId).catch(() => undefined);
    if (use?.active !== false || use.used !== false || this.signal.aborted) return;
    return async q => {
      q.signal?.throwIfAborted();
      q.signal?.addEventListener('abort', () => this.cancel(), { once: true });
      this.sink = q.onText;
      if (this.buffer) this.sink?.(this.buffer);
      return response;
    };
  }
}

/** Samples are context only. Only the executor's observations can authorize input. */
function recordFramesDuringThink(target: Seen, memory: SharedKVCacheMemory, signal: AbortSignal) {
  const cut = new AbortController();
  const active = AbortSignal.any([cut.signal, signal]);
  const frames: Seen['image'][] = [];
  let previous = target.image;
  let remaining = 5;
  const sample = async () => {
    try {
      const { window, image } = await currentPlatformBackend.observe({
        target: { pid: target.pid, windowId: target.windowId },
        sampleOnly: true, readText: 'never', includeImage: true, maxDimension: 640, flushWeb: false,
      }, { signal: active, timeoutMs: 1000 });
      if (active.aborted || window.windowId !== target.windowId || !image?.jpegBase64) return;
      if (image.jpegBase64 !== previous.data) {
        const shot = { data: image.jpegBase64, mimeType: image.mimeType ?? 'image/jpeg' };
        const a = toFrame(previous), b = toFrame(shot);
        if (cellsChanged(a, b, 8) >= a.grid.length * 0.015) {
          frames.push(shot);
          previous = shot;
        }
      }
      if (--remaining) timer = setTimeout(sample, sessionTiming.thinkFrameMs);
    } catch { /* A failed sample contributes no evidence. */ }
  };
  let timer = setTimeout(sample, sessionTiming.thinkFrameMs);
  active.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return () => {
    cut.abort();
    if (signal.aborted) return;
    const count = Math.min(3, frames.length);
    for (let i = 0; i < count; i++) {
      const index = Math.round(i * (frames.length - 1) / Math.max(1, count - 1));
      memory.appendFrame({ root: target.root, image: frames[index] });
    }
  };
}

export class SkyDiveRuntime {
  private readonly lifetime = new AbortController();
  private readonly stop: AbortSignal;
  private readonly memory = new SharedKVCacheMemory();
  private readonly speech = new PartialSpeech();
  private readonly pending: string[] = [];
  private readonly uncertain = new Map<string, LiveStep[]>();
  private active?: AbortController;
  private preview?: Preview;
  private look?: { app?: string; cut: AbortController; picture: Promise<Seen | undefined> };
  private partial?: { text: string; app?: string };
  private speaking = false;
  private resume = false;
  /** The task waits for an answer. Noise must not start it again. */
  private asking = false;
  private app?: string;
  private gap?: ReturnType<typeof setTimeout>;
  private target?: Seen;
  private root?: string;
  private goal = '';
  private lastWords = '';
  private idle?: ReturnType<typeof setTimeout>;
  private reason = '';
  private wake = () => {};

  constructor(private input: Stream, private ask: Ask, private say: (text: string) => void | Promise<void>,
    private ensure: Ensure, private ctx: ExtensionContext, private safety: SessionSafety, private engine?: AbortSignal) {
    this.stop = engine ? AbortSignal.any([this.lifetime.signal, engine]) : this.lifetime.signal;
  }

  private stopCurrent(reason: string) {
    this.reason = reason;
    this.lifetime.abort();
  }

  private resetIdle() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stopCurrent(sessionText(this.lastWords).idle), sessionTiming.idleMs);
  }

  private submitText(text: string) {
    this.clearLook();
    clearTimeout(this.gap);
    this.resume = false;
    this.speech.reset();
    this.speaking = false;
    this.partial = undefined;
    this.active?.abort();
    if (stopWords(text) || /^(end|end (the )?call|hang up|结束|结束通话|挂断)$/.test(normalize(text))) {
      this.stopCurrent(sessionText(text).ended);
      return;
    }
    if (this.preview && !sameRequest(this.preview.words, text)) {
      this.preview.cancel();
      this.preview = undefined;
    }
    this.resetIdle();
    this.pending.push(text);
    this.wake();
  }

  /** Speech that never became words does not end the task it paused. */
  private resumeAfterNoise() {
    if (!this.speaking) return;
    this.clearLook();
    this.speech.reset();
    this.speaking = false;
    this.preview?.cancel();
    this.preview = this.partial = undefined;
    this.resume = !!this.goal && !this.asking;
    this.wake();
  }

  private clearLook() {
    this.look?.cut.abort();
    this.look = undefined;
  }

  // Look once while words settle. Only the fresh observation after the final can authorize a step.
  private prepareLook(target: Seen, app?: string) {
    if (this.look && this.look.app === app) return this.look.picture;
    this.clearLook();
    const cut = new AbortController();
    const signal = AbortSignal.any([cut.signal, this.stop]);
    const read = async () => {
      const root = app ? startRoot(await this.ensure(app, signal, true)) : target.root;
      if (!root || signal.aborted) return;
      const seen = seenOf(await liveRuntime.observe(root, this.ctx, signal));
      if (seen && !signal.aborted && (app || sameWindow(seen, target))) return seen;
    };
    const picture = read().catch(() => undefined);
    this.look = { app, cut, picture };
    return picture;
  }

  private submitPartialSpeech(text: string) {
    clearTimeout(this.gap);
    this.gap = setTimeout(() => this.resumeAfterNoise(), sessionTiming.gapMs);
    this.speech.submit(text, () => {
      this.speaking = true;
      this.resetIdle();
      this.active?.abort();
      this.preview?.cancel();
      this.preview = this.partial = undefined;
    }, app => {
      if (this.stop.aborted) return;
      this.partial = { text, app };
      this.wake();
    }, app => {
      if (!this.active && this.target && !this.stop.aborted) this.prepareLook(this.target, app);
    });
  }

  private async listen() {
    let lastSeq = -1;
    try {
      while (!this.stop.aborted) {
        const words = await this.input.next(this.stop);
        if (this.stop.aborted) break;
        if (typeof words.final !== 'boolean' || typeof words.text !== 'string' || !Number.isSafeInteger(words.seq)) {
          this.stopCurrent(sessionText(this.lastWords).input);
          break;
        }
        const text = words.text.trim();
        if (!text) continue;
        if (words.final) {
          this.submitText(text);
        } else if (words.seq > lastSeq) {
          lastSeq = words.seq;
          this.submitPartialSpeech(text);
        }
      }
    } catch {
      if (!this.stop.aborted) this.stopCurrent(sessionText(this.lastWords).input);
    }
  }

  async run(first: string, app?: string, root?: string): Promise<string> {
    this.root = root;
    const wake = () => this.wake();
    this.stop.addEventListener('abort', wake, { once: true });
    this.lastWords = first;
    this.submitText(first);
    void this.listen();
    try {
      while (!this.stop.aborted) {
        if (this.partial && this.target) {
          this.preview = new Preview(this.partial.text, this.partial.app, this.stop);
          this.partial = undefined;
          void this.preview.start(this.prepareLook(this.target, this.preview.app), this.memory, this.ask);
        }
        if (this.speaking || !(this.pending.length || this.resume)) {
          await new Promise<void>(resolve => { this.wake = resolve; });
          continue;
        }
        this.resume = false;
        const words = this.pending.splice(0);
        if (words.length) this.asking = false;
        for (const text of words) {
          this.memory.append(this.goal ? 'Correction' : 'User', text);
          this.goal = this.goal ? this.goal + '\nCorrection: ' + text : text;
          this.lastWords = text;
        }
        if (words.length) this.safety.begin(words.length === 1 ? this.lastWords : '');
        const turn = this.active = new AbortController();
        const prepared = this.preview;
        this.preview = undefined;
        try {
          const result = await this.runGoal(turn.signal, app, words.length === 1 ? prepared : undefined);
          if (result !== undefined) return result;
        } catch (error) {
          if (this.stop.aborted) break;
          if (!turn.signal.aborted || (error !== turn.signal.reason && (error as Error)?.name !== 'AbortError')) throw error;
        } finally {
          prepared?.cancel();
          this.active = undefined;
          if (this.target) app = undefined;
        }
      }
      this.engine?.throwIfAborted();
      return this.reason;
    } finally {
      this.stop.removeEventListener('abort', wake);
      this.lifetime.abort();
      clearTimeout(this.idle);
      clearTimeout(this.gap);
      this.speech.reset();
      this.clearLook();
      this.preview?.cancel();
    }
  }

  private async askCaller(text: string) {
    await this.say(text);
    this.memory.append('Said', text);
    this.asking = true;
  }

  private async runGoal(turn: AbortSignal, app?: string, prepared?: Preview): Promise<string | undefined> {
    const signal = AbortSignal.any([this.stop, turn]);
    const t = sessionText(this.lastWords);
    const signatures: string[] = [];
    let trouble = 0, busy = 0, unseen = 0;
    for (let switches = 0; switches < controlLimits.turns; switches++) {
      signal.throwIfAborted();
      const candidate = prepared?.plannedWindow;
      const expected = candidate ?? this.target;
      let seen: Seen | undefined;
      try {
        const root = app ? startRoot(await this.ensure(app, signal)) : expected?.root ?? this.root ?? '';
        signal.throwIfAborted();
        if (root !== undefined) seen = await seeWindow(root, this.ctx, signal);
      } catch { /* Looked at again below. */ }
      signal.throwIfAborted();
      if (!seen || (!app && expected && !sameWindow(seen, expected))) {
        // A window that is still opening or was replaced gives no picture for a moment. No input depends on this look.
        if (++unseen > 2) return t.picture;
        app ??= this.app;
        await pause(sessionTiming.lookAgainMs, signal);
        continue;
      }
      if (app) { this.app = app; app = undefined; this.memory.append('App', this.app); }
      const selected = candidate && prepared?.app;
      if (selected) this.memory.append('App', selected);
      this.target = seen;
      const [header, adopted] = await Promise.all([
        this.safety.knownHeader(seen, this.goal), prepared?.adopt(seen), this.safety.checkApproval(seen),
      ]);
      let reuse = adopted;
      if (!reuse) prepared?.cancel();
      prepared = undefined;
      signal.throwIfAborted();

      let finishFrames: (() => void) | undefined;
      let reflector: PostActionReflector | undefined;
      let postAction = false;
      const plan: Ask = async request => {
        const model = reuse ?? this.ask;
        reuse = undefined;
        let streamed = false;
        finishFrames = recordFramesDuringThink(this.target!, this.memory, request.signal!);
        const response = model({ ...request, onText: delta => { streamed = true; request.onText?.(delta); } });
        // A review costs a second request for the same picture, so it runs only when the loop repeats itself.
        if (postAction && signatures.indexOf(signatures.at(-1)!) < signatures.length - 1) {
          postAction = false;
          reflector = new PostActionReflector();
          void reflector.evaluate(this.ask, this.memory, this.goal, signatures.length, request.signal!);
        }
        const reply = await response;
        if (!streamed && reply.text && !request.signal?.aborted) request.onText?.(reply.text);
        return reply;
      };
      const key = seen.pid + ':' + seen.windowId;
      const uncertain = this.uncertain.get(key) ?? [];
      this.uncertain.set(key, uncertain);
      const voice: VoiceTurn = {
        header, uncertain,
        missingReceipt: () => this.safety.missingReceipt(this.target!),
        prompt: (frame, size, hint) => {
          this.target = frame;
          return this.memory.fastAction(frame, size, hint);
        },
        finishThinking: () => {
          finishFrames?.();
          const review = reflector?.finish();
          reflector = undefined;
          if (review?.next_action_plan) this.memory.append('Review', review.next_action_plan);
          if (review && !review.should_continue) return review.task_completed ? 'done' : 'stop';
        },
        record: (kind, text) => this.memory.append(kind, kind === 'Sent' ? asCommand(this.safety.sent(this.target!, text)) : text),
        confirm: (step, checks) => this.safety.review(this.target!, step, checks, this.goal),
        afterAction: (frame, signature) => {
          this.target = frame;
          this.memory.appendFrame(frame);
          postAction = true;
          signatures.push(signature.trim().toLowerCase());
          if (signatures.length > 8) signatures.shift();
          return detectCycle(signatures) !== 0;
        },
      };
      let run: Awaited<ReturnType<typeof runLiveControl>> | undefined;
      let problem = '';
      try { run = await runLiveControl(seen, this.goal + this.safety.approvedQuestion, this.ctx, plan, this.stop, turn, voice); }
      catch (error) {
        signal.throwIfAborted();
        problem = (error as Error)?.message ?? String(error);
      }
      if (run && 'result' in run) problem = run.note;
      else if (run?.action === 'busy') {
        if (busy >= sessionTiming.busyMs.length) return void await this.askCaller(t.stuck);
        if (!busy) await this.say(t.busy);
        await pause(sessionTiming.busyMs[busy++], signal);
        switches--;
        continue;
      }
      if (problem) {
        // One more look, also at a window that was replaced. Then the caller decides.
        this.memory.append('Note', 'The last attempt stopped: ' + problem.slice(0, 300));
        if (++trouble > 1) return void await this.askCaller(t.stuck);
        app = this.app;
        continue;
      }
      if (!run || 'result' in run) return t.blocked;
      if (run.action === 'uncertain') return void await this.askCaller(t.uncertain);
      if (run.action === 'interrupted' || signal.aborted) return;
      if (run.action === 'bye') return t.ended;
      if (run.action === 'handoff') return t.handoff.replace('{reason}', () => run.text);
      if (run.action === 'app') {
        app = run.text;
        continue;
      }
      const spoken = run.text || (run.action === 'done' ? t.done : t.unclear);
      await this.say(spoken);
      this.safety.spoken(spoken, this.target);
      this.memory.append('Said', spoken);
      // An answer to a question belongs to the same task.
      if (/[?？]$/.test(spoken.trim())) this.asking = true;
      else this.goal = '';
      return;
    }
    return t.blocked;
  }
}
