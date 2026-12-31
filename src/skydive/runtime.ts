// Ported from MiniSkydive (Apache-2.0), src/skydive_agent/agent/runtime.py@ea82529, changed for Forsion.
import type { ToolContext } from '@forsion/tangu-agent';
import type { ExtensionContext } from '../pi-compat.ts';
import { named, controlLimits, rateLimited, readSignal, runLiveControl, seeWindow, startRoot, traceWindowStop, windowReadFailure, type VoiceTiming, type VoiceTurn } from '../liveControl.ts';
import type { Ensure, SessionSafety, Stream } from '../liveSession.ts';
import { asksToSend, spokenMessagePause } from '../messageRequest.ts';
import { cellsChanged, liveRuntime, seenOf, toFrame, type Frame, type Seen } from '../liveSteps.ts';
import { currentPlatformBackend } from '../vendor/platform/index.ts';
import { sessionText } from '../i18n.ts';
import { recoveryExhausted } from '../backgroundRecovery.ts';
import { SharedKVCacheMemory } from './memory.ts';
import { PostActionReflector } from './reflector.ts';
import { matchInstantPartialPrep } from './parser.ts';
import { normalize, previewWords, PartialSpeech, sessionTiming, stopWords } from './skydiveSession.ts';

type Ask = NonNullable<ToolContext['askModel']>;
const sameWindow = (a: Seen, b: Seen) => a.pid === b.pid && a.windowId === b.windowId;

// A send uses the current recipient and draft. Other follow-ups can ask what changed between pictures.
function firstPlan(request: Parameters<Ask>[0]) {
  return { ...request, images: request.images?.slice(-1) };
}

/** History in the words of the instructions, because the model copies the form it reads there. */
export const asCommand = (sent: string) => sent.replace(/^typeText (?:\d+ \d+ )?/, 'type ')
  .replace(/^keypress (?:\d+ \d+ )?(.*)$/, (_, key: string) => 'key ' + key.toLowerCase().replace(/\s+/g, '+'));

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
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
  frame?: Frame;
  timing?: VoiceTiming['preview'];
  readonly signal: AbortSignal;

  constructor(readonly words: string, readonly app: string | undefined, stop: AbortSignal) {
    this.signal = AbortSignal.any([stop, this.cut.signal]);
  }

  cancel() { this.cut.abort(); }

  async start(picture: Promise<Seen | undefined>, memory: SharedKVCacheMemory, ask: Ask, voice: boolean) {
    const signal = this.signal;
    const timer = setTimeout(() => this.cancel(), controlLimits.replyMs);
    try {
      const seen = await picture;
      if (!seen || signal.aborted) return;
      this.seen = seen;
      this.frame = toFrame(seen.image);
      const prompt = memory.fastAction(seen, this.frame, '', this.words);
      if (process.env.PI_CU_LIVE_TRACE) this.timing = { requestAt: liveRuntime.now() };
      this.response = ask({
        ...(voice ? firstPlan(prompt) : prompt),
        thinking: 'low', maxTokens: 4096, signal,
        onText: delta => {
          if (signal.aborted) return;
          if (delta && this.timing) this.timing.firstTextAt ??= liveRuntime.now();
          if (this.sink) this.sink(delta);
          else this.buffer += delta;
        },
      });
      const reply = await this.response;
      if (reply.text && this.timing) this.timing.firstTextAt ??= liveRuntime.now();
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
function recordFramesDuringThink(target: Seen, previous: Frame, memory: SharedKVCacheMemory, signal: AbortSignal) {
  const cut = new AbortController();
  const active = AbortSignal.any([cut.signal, signal]);
  const frames: Seen['image'][] = [];
  let lastSample = target.image.data;
  let remaining = 5;
  let closing = false, pending: Promise<void> | undefined;
  const start = () => { pending = sample(); };
  const sample = async () => {
    try {
      const { window, image } = await currentPlatformBackend.observe({
        target: { pid: target.pid, windowId: target.windowId },
        sampleOnly: true, readText: 'never', includeImage: true, maxDimension: 640, flushWeb: false,
      }, { signal: active, timeoutMs: 1000 });
      if (closing || active.aborted || window.windowId !== target.windowId || !image?.jpegBase64) return;
      // A small sample can look identical to the full window but have different JPEG bytes.
      if (image.jpegBase64 !== lastSample) {
        const shot = { data: image.jpegBase64, mimeType: image.mimeType ?? 'image/jpeg' };
        const next = toFrame(shot);
        lastSample = shot.data;
        if (cellsChanged(previous, next, 8) >= previous.grid.length * 0.015) {
          frames.push(shot);
          previous = next;
        }
      }
      if (--remaining) timer = setTimeout(start, sessionTiming.thinkFrameMs);
    } catch { /* A failed sample contributes no evidence. */ }
  };
  let timer = setTimeout(start, sessionTiming.thinkFrameMs);
  active.addEventListener('abort', () => clearTimeout(timer), { once: true });
  const settle = () => {
    closing = true;
    clearTimeout(timer);
    // The helper has one capture slot. Cancelling the socket does not release a pending system capture.
    return pending;
  };
  const finish = () => {
    if (!closing) cut.abort();
    if (signal.aborted) return;
    const count = Math.min(3, frames.length);
    for (let i = 0; i < count; i++) {
      const index = Math.round(i * (frames.length - 1) / Math.max(1, count - 1));
      memory.appendFrame({ root: target.root, image: frames[index] });
    }
  };
  return { settle, finish };
}

export class SkyDiveRuntime {
  private readonly lifetime = new AbortController();
  private readonly stop: AbortSignal;
  private readonly memory: SharedKVCacheMemory;
  private readonly speech = new PartialSpeech();
  private readonly pending: string[] = [];
  private active?: AbortController;
  private preview?: Preview;
  private look?: { app?: string; cut: AbortController; picture: Promise<Seen | undefined> };
  private partial?: { text: string; app?: string };
  private speaking = false;
  private partialStop = false;
  private uncertain = false;
  private requests = 0;
  private announcedLimit = false;
  private retryAt = 0;
  private readonly ask: Ask;
  private resume = false;
  /** The task waits for an answer. Noise must not start it again. */
  private asking = false;
  private app?: string;
  private gap?: ReturnType<typeof setTimeout>;
  private target?: Seen;
  private root?: string;
  private goal = '';
  /** The user's words for this goal. Permission to send, delete or pay comes only from here. */
  private asked = '';
  private opening?: string;
  private lastWords = '';
  private finalAt = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private reason = '';
  private wake = () => {};

  constructor(private input: Stream, ask: Ask, private say: (text: string) => void | Promise<void>,
    private ensure: Ensure, private ctx: ExtensionContext, private safety: SessionSafety, private engine?: AbortSignal,
    private readonly live?: { readonly voice?: boolean; readonly said?: readonly string[] }) {
    this.memory = new SharedKVCacheMemory(undefined, ctx.voiceSession);
    this.stop = engine ? AbortSignal.any([this.lifetime.signal, engine]) : this.lifetime.signal;
    // Previews, reviews and action plans share the host's allowance for this tool call.
    this.ask = async request => {
      const exhausted = () => this.stopCurrent(sessionText(this.lastWords).allowance);
      if (this.requests >= 60) exhausted();
      this.stop.throwIfAborted();
      // A preview or concurrent review can get a deadline while the final observation is in flight.
      const remaining = this.retryAt - liveRuntime.now();
      if (remaining > 0) throw Object.assign(new Error('Model rate limited'), { status: 429, retryAfterMs: remaining });
      this.requests++;
      try { return await ask({ ...request, text: this.safety.redact(request.text) }); }
      catch (error) {
        const message = String((error as Error)?.message ?? error);
        const hostLimit = /(?:ask_?model|host_model|per tool call).*(?:limit|60|exhaust)|(?:limit|60 requests).*tool call/i.test(message);
        const limited = rateLimited(error);
        const delay = (error as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
        if (limited && typeof delay === 'number' && Number.isFinite(delay) && delay > 0) {
          this.retryAt = Math.max(this.retryAt, liveRuntime.now() + Math.ceil(delay));
        }
        if (this.requests >= 60 || (hostLimit && !limited)) exhausted();
        throw error;
      }
    };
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
    if (process.env.PI_CU_LIVE_TRACE) this.finalAt = liveRuntime.now();
    this.clearLook();
    clearTimeout(this.gap);
    this.resume = this.partialStop = this.uncertain = false;
    this.speech.reset();
    this.speaking = false;
    this.partial = undefined;
    this.active?.abort();
    if (stopWords(text) || /^(end|end (the )?call|hang up|结束|结束通话|挂断)$/.test(normalize(text))) {
      this.stopCurrent(sessionText(text).ended);
      return;
    }
    if (this.preview && previewWords(this.preview.words) !== previewWords(text)) {
      this.preview.cancel();
      this.preview = undefined;
    }
    this.resetIdle();
    this.pending.push(text);
    this.wake();
  }

  private resumeAfterGap() {
    if (!this.speaking) return;
    this.clearLook();
    this.speech.reset();
    this.speaking = false;
    this.preview?.cancel();
    this.preview = this.partial = undefined;
    this.resume = !!this.goal && !this.asking && !this.partialStop && !this.uncertain;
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
      const seen = seenOf(await liveRuntime.observe(root, { ...this.ctx, livePace: true }, signal));
      if (seen && !signal.aborted && (app || sameWindow(seen, target))) return seen;
    };
    const picture = read().catch(() => undefined);
    this.look = { app, cut, picture };
    return picture;
  }

  private submitPartialSpeech(text: string) {
    clearTimeout(this.gap);
    if (stopWords(text)) this.partialStop = true;
    this.gap = setTimeout(() => this.resumeAfterGap(), sessionTiming.gapMs);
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
    let previous = this.live?.said;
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
          // Each delivered final publishes a fresh snapshot, even when two utterances have the same words.
          const said = this.live?.said;
          if (this.live && (said === previous || said?.at(-1)?.trim() !== text)) {
            this.stopCurrent(sessionText(text).input);
            break;
          }
          previous = said;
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

  /** `said`: the user's own messages. `first` may be the main model's wording, which gives no permission. */
  async run(first: string, app?: string, root?: string, said: readonly string[] = []): Promise<string> {
    this.opening = said.join('\nCorrection: ');
    this.root = root;
    const wake = () => this.wake();
    this.stop.addEventListener('abort', wake, { once: true });
    this.lastWords = first;
    this.submitText(first);
    void this.listen();
    try {
      while (!this.stop.aborted) {
        if (this.partial && this.target && this.retryAt <= liveRuntime.now()) {
          this.preview = new Preview(this.partial.text, this.partial.app, this.stop);
          this.partial = undefined;
          void this.preview.start(this.prepareLook(this.target, this.preview.app), this.memory, this.ask,
            !!this.live?.voice && (!!this.goal || asksToSend(this.preview.words)));
        }
        if (this.speaking || !(this.pending.length || this.resume)) {
          await new Promise<void>(resolve => { this.wake = resolve; });
          continue;
        }
        this.resume = false;
        const words = this.pending.splice(0);
        const continuing = !!this.goal;
        const firstAction = !!this.live?.voice && !!words.length &&
          (!this.target || continuing || (words.length === 1 && asksToSend(words[0])));
        if (words.length) this.asking = false;
        for (const text of words) {
          this.memory.append(this.goal ? 'Correction' : 'User', text);
          this.asked = this.goal ? this.asked + '\nCorrection: ' + text : this.opening ?? text;
          this.opening = undefined;
          this.goal = this.goal ? this.goal + '\nCorrection: ' + text : text;
          this.lastWords = text;
        }
        if (words.length) this.safety.begin(words.length === 1 ? this.lastWords : '', continuing, this.live?.voice);
        const turn = this.active = new AbortController();
        const prepared = this.preview;
        this.preview = undefined;
        try {
          const pauseMessage = this.live?.voice && spokenMessagePause(this.asked);
          if (pauseMessage) {
            prepared?.cancel();
            this.clearLook();
            this.goal = '';
            app = undefined;
            const held = sessionText(this.asked)[pauseMessage];
            await this.speak(held);
            this.memory.append('Said', held);
            continue;
          }
          const result = await this.runGoal(turn.signal, firstAction, app, words.length === 1 ? prepared : undefined);
          if (result !== undefined) return result;
          if (this.requests >= 60) return sessionText(this.lastWords).allowance;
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

  private async speak(text: string) {
    const signal = this.active ? AbortSignal.any([this.stop, this.active.signal]) : this.stop;
    signal.throwIfAborted();
    let cancel!: () => void;
    const interrupted = new Promise<void>(resolve => { cancel = resolve; });
    signal.addEventListener('abort', cancel, { once: true });
    try { await Promise.race([this.say(text), interrupted]); }
    finally { signal.removeEventListener('abort', cancel); }
    signal.throwIfAborted();
  }

  private async askCaller(text: string) {
    await this.speak(text);
    this.memory.append('Said', text);
    this.asking = true;
  }

  private async runGoal(turn: AbortSignal, first: boolean, app?: string, prepared?: Preview): Promise<string | undefined> {
    const signal = AbortSignal.any([this.stop, turn]);
    const t = sessionText(this.lastWords);
    const signatures: string[] = [];
    let timing: VoiceTiming | undefined = process.env.PI_CU_LIVE_TRACE
      ? { finalAt: this.finalAt, findMs: 0, lookMs: 0, attempts: 0 } : undefined;
    const correction: VoiceTurn['correction'] = this.live?.voice && this.asked.includes('\nCorrection: ') ? {} : undefined;
    const announceLimit = async () => {
      if (this.announcedLimit) return;
      this.announcedLimit = true;
      await this.speak(t.busy);
    };
    let trouble = 0, busy = 0, unseen = 0;
    for (let switches = 0; switches < controlLimits.turns; switches++) {
      signal.throwIfAborted();
      // Keep the service deadline across corrections. After waiting, plan from a fresh picture.
      while (this.retryAt > liveRuntime.now()) {
        prepared?.cancel();
        prepared = undefined;
        await announceLimit();
        const remaining = this.retryAt - liveRuntime.now();
        if (remaining > 60_000) {
          this.asking = true;
          return;
        }
        if (remaining > 0) await pause(remaining, signal);
        signal.throwIfAborted();
      }
      const candidate = prepared?.plannedWindow;
      const expected = candidate ?? this.target;
      let seen: Seen | undefined;
      if (timing) timing.attempts++;
      let stage: 'find' | 'look' = app ? 'find' : 'look';
      const stopWindow = (reason: string, message: string) => {
        signal.throwIfAborted();
        traceWindowStop(timing, stage, reason);
        // The host must not follow a failed spoken goal with ordinary clicks.
        if (this.live?.voice) throw recoveryExhausted(message);
        return message;
      };
      try {
        let root: string | undefined = expected?.root ?? this.root ?? '';
        if (app) {
          const requested = named(this.asked, app) || matchInstantPartialPrep(this.asked) === app;
          const start = timing && liveRuntime.now();
          let found: string;
          try { found = await this.ensure(app, signal, !requested); }
          finally { if (timing) timing.findMs += liveRuntime.now() - start!; }
          if (found === 'No unique running window.') return stopWindow('ambiguous_window', t.chooseWindow);
          if (found === 'No unique running app.' || found === 'No unique app.') return stopWindow('ambiguous_app', t.chooseApp);
          root = startRoot(found);
        }
        signal.throwIfAborted();
        if (root !== undefined) {
          stage = 'look';
          const start = timing && liveRuntime.now();
          try { seen = await seeWindow(root, this.ctx, readSignal(signal)); }
          finally { if (timing) timing.lookMs += liveRuntime.now() - start!; }
        }
      } catch (error) {
        signal.throwIfAborted();
        if ((error as { code?: string })?.code === 'computer_use_recovery_exhausted') throw error;
        switch (windowReadFailure(error)) {
          case 'screen_locked': return stopWindow('screen_locked', t.locked);
          case 'permission_denied': return stopWindow('permission_denied', t.permission);
          case 'read_failed': return stopWindow('read_failed', t.picture);
        }
      }
      signal.throwIfAborted();
      // A missing frame can be transient. A different window cannot inherit this task.
      if (seen && !app && expected && !sameWindow(seen, expected)) return stopWindow('window_changed', t.picture);
      if (!seen) {
        if (++unseen > 2) return stopWindow('unavailable', t.picture);
        await pause(sessionTiming.lookAgainMs, signal);
        continue;
      }
      unseen = 0;
      if (app) { this.app = app; app = undefined; this.memory.append('App', this.app); }
      const selected = candidate && prepared?.app;
      if (selected) { this.app = selected; this.memory.append('App', selected); }
      this.target = seen;
      const [header, adopted] = await Promise.all([
        this.safety.knownHeader(seen, this.asked), prepared?.adopt(seen), this.safety.checkApproval(seen),
      ]);
      let reuse = adopted;
      // Adoption requires an exact byte match against the new observation.
      const previewFrame = adopted ? prepared?.frame : undefined;
      if (timing && adopted) timing.preview = prepared?.timing;
      if (!reuse) prepared?.cancel();
      prepared = undefined;
      signal.throwIfAborted();

      let planningFrame: Frame;
      let samples: ReturnType<typeof recordFramesDuringThink> | undefined;
      let reflector: PostActionReflector | undefined;
      let postAction = false;
      const plan: Ask = async request => {
        const model = reuse ?? this.ask;
        reuse = undefined;
        let streamed = false;
        samples = recordFramesDuringThink(this.target!, planningFrame, this.memory, request.signal!);
        const prompt = first ? firstPlan(request) : request;
        first = false;
        const response = model({ ...prompt, onText: delta => { streamed = true; request.onText?.(delta); } });
        // A review costs a second request for the same picture, so it runs only when the loop repeats itself.
        if (postAction && signatures.indexOf(signatures.at(-1)!) < signatures.length - 1) {
          postAction = false;
          reflector = new PostActionReflector();
          void reflector.evaluate(this.ask, this.memory, this.goal, signatures.length, request.signal!);
        }
        const reply = await response;
        if (!request.signal?.aborted) this.announcedLimit = false;
        if (!streamed && reply.text && !request.signal?.aborted) request.onText?.(reply.text);
        return reply;
      };
      const voice: VoiceTurn = {
        header, timing, previewFrame, correction,
        prompt: (frame, size, hint, verifyOnly) => {
          this.target = frame;
          planningFrame = size;
          const next = this.live?.voice && !verifyOnly && !this.uncertain &&
            (this.safety.searchHint(frame, this.asked) || this.safety.messageHint(frame, this.asked));
          return this.memory.fastAction(frame, size, next ? [hint, next].filter(Boolean).join(' ') : hint);
        },
        settleSamples: () => samples?.settle(),
        finishThinking: () => {
          samples?.finish();
          const review = reflector?.finish();
          reflector = undefined;
          if (review?.next_action_plan) this.memory.append('Review', this.safety.redact(review.next_action_plan));
          if (review && !review.should_continue) return review.task_completed ? 'done' : 'stop';
        },
        record: (text, sent) => {
          const safe = sent ? this.safety.sent(this.target!, text, sent) : this.safety.redact(text);
          this.memory.append(sent ? 'Sent' : 'Note', sent ? asCommand(safe) : safe);
          return safe;
        },
        redact: text => this.safety.redact(text),
        uncertain: step => {
          const send = this.safety.missingReceipt(this.target!, step);
          // A final correction can arrive while the helper is still confirming Return.
          this.uncertain = !send || !this.pending.length;
          return send;
        },
        blocked: () => this.uncertain || !this.asked.trim() || (!!this.live?.voice && this.safety.messageInputComplete(this.asked)),
        literal: raw => this.asked.split('\nCorrection: ').at(-1)!.includes(raw),
        titleCheck: (shown, screen) => this.safety.titleCheck(this.target!, shown, this.asked, screen),
        confirmedAction: (frame, last) => this.safety.confirmedAction(frame, this.asked, last),
        retrySearch: (answer, screen) => this.safety.retrySearch(this.target!, answer, this.asked, screen),
        awaitingSearchName: frame => this.safety.awaitingSearchName(frame),
        navigationPoint: (label, screen) => this.safety.navigationPoint(this.target!, label, this.asked, screen),
        confirm: (step, checks, screen) => this.safety.review(this.target!, step, checks, this.asked, this.live?.voice, screen),
        afterAction: (frame, signature, advanced) => {
          this.target = frame;
          this.memory.appendFrame(frame);
          const action = signature.trim().toLowerCase();
          // Retain the last scroll so the very next unchanged picture can still end a loop.
          if (advanced && signatures.at(-1) === action) {
            postAction = false;
            return false;
          }
          postAction = true;
          signatures.push(action);
          if (signatures.length > 8) signatures.shift();
          return detectCycle(signatures) !== 0;
        },
      };
      timing = undefined;
      let run: Awaited<ReturnType<typeof runLiveControl>> | undefined;
      let problem = '';
      try { run = await runLiveControl(seen, this.goal + this.safety.approvedQuestion, this.ctx, plan, this.stop, turn, voice); }
      catch (error) {
        signal.throwIfAborted();
        if ((error as { code?: string })?.code === 'computer_use_recovery_exhausted') throw error;
        problem = (error as Error)?.message ?? String(error);
      }
      signal.throwIfAborted();
      if (run && 'result' in run) problem = run.note;
      else if (run?.action === 'busy' || run?.action === 'rateLimit') {
        const limited = run.action === 'rateLimit';
        // Never repeat a Search click when a limit interrupts entry of the name.
        if (limited && this.live?.voice && !this.uncertain && this.target && this.safety.awaitingSearchName(this.target)) {
          return void await this.askCaller(t.searchLimited);
        }
        if (limited) await announceLimit();
        else if (!busy) {
          this.announcedLimit = false;
          await this.speak(t.busy);
        }
        if (busy >= sessionTiming.busyMs.length) {
          if (!limited) return void await this.askCaller(t.stuck);
          // A gap in speech must not restart retries. Keep the task until the caller finishes speaking.
          this.asking = true;
          return;
        }
        // The next iteration checks the shared deadline before observing. Only use backoff without one.
        const retry = limited ? run.retryAfterMs : undefined;
        if (retry !== undefined && retry > 60_000) {
          this.asking = true;
          return;
        }
        const fallback = sessionTiming.busyMs[busy++];
        if (!retry || retry < 0) await pause(fallback, signal);
        switches--;
        continue;
      }
      if (problem) {
        // A follow-up may omit the app. Recheck the same PID and window before falling back to discovery.
        this.memory.append('Note', 'The last attempt stopped: ' + this.safety.redact(problem).slice(0, 300));
        if (++trouble > 1) return void await this.askCaller(t.stuck);
        if (!this.live?.voice || !this.target) app = this.app;
        continue;
      }
      if (!run || 'result' in run) return t.blocked;
      if (run.action === 'windowChanged') return void await this.askCaller(t.windowChanged);
      if (run.action === 'touched') return void await this.askCaller(t.touched);
      if (run.action === 'timeout') return void await this.askCaller(t.stuck);
      if (run.action === 'uncertain') return void await this.askCaller(t.uncertain);
      if (run.action === 'interrupted' || signal.aborted) return;
      if (run.action === 'bye') return t.ended;
      if (run.action === 'handoff') return t.handoff.replace('{reason}', () => this.safety.redact(run.text));
      if (run.action === 'app') {
        app = run.text;
        continue;
      }
      const spoken = (run.host ? run.text : this.safety.redact(run.text)) || (run.action === 'done' ? t.done : t.unclear);
      await this.speak(spoken);
      this.safety.spoken(spoken, this.target, run.host);
      this.memory.append('Said', spoken);
      // An answer to a question belongs to the same task.
      if (/[?？]$/.test(spoken.trim())) this.asking = true;
      else this.goal = '';
      return;
    }
    return t.blocked;
  }
}
