/** Local desktop assistance. A short lease belongs to the Computer Use view,
 * never to an add-on, and can stop only the single run it created. */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { TanguPluginContext, ToolProvider } from '@forsion/tangu-agent';

type KeyEvent = {
  type: 'ready' | 'up' | 'lost' | 'down' | 'cancel' | 'live' | 'scene';
  turn?: number; frame?: number; app?: string; text?: string; prior?: string; image?: string; step?: number;
};
type KeyHandle = (() => void) & { send?: (data: Record<string, unknown>) => void };
type StartKey = (send: (event: KeyEvent) => void, zh: boolean) => KeyHandle;

function macKey(dir: string): StartKey {
  return (send, zh) => {
    if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) throw Error('unsupported');
    const exe = path.resolve(dir, '../../prebuilt/macos', process.arch, 'talk-key');
    const child = spawn(exe, zh ? ['--zh'] : [], { stdio: ['pipe', 'pipe', 'ignore'], env: {
      PATH: '/usr/bin:/bin', TANGU_HARNESS_QUIET: process.env.TANGU_HARNESS_QUIET === '1' ? '1' : '0',
    } });
    const lines = createInterface({ input: child.stdout });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      lines.close();
      child.stdin.destroy();
      child.kill();
    };
    const lost = () => { if (!closed) { close(); send({ type: 'lost' }); } };
    child.once('error', lost);
    child.once('exit', lost);
    child.stdin.on('error', lost);
    lines.on('line', line => {
      if (closed) return;
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'ready') return send({ type: 'ready' });
        if (!Number.isSafeInteger(ev.turn)) return lost();
        const turn = ev.turn as number;
        if (['cancel', 'live', 'up'].includes(ev.type)) send({ type: ev.type, turn });
        else if (ev.type === 'down') send({ type: 'down', turn, app: String(ev.app || '').slice(0, 100) });
        else if (ev.type === 'scene' && Number.isSafeInteger(ev.frame) && typeof ev.image === 'string' && ev.image.length <= 2_000_000) {
          send({ type: 'scene', turn, frame: ev.frame, text: String(ev.text).slice(0, 800), step: Number(ev.step),
            prior: String(ev.prior || '').slice(0, 600), image: ev.image });
        } else lost();
      } catch { lost(); }
    });
    return Object.assign(close, {
      send(data: Record<string, unknown>) {
        if (closed || child.stdin.writableLength > 32768) throw Error('disconnected');
        child.stdin.write(JSON.stringify(data) + '\n');
      },
    });
  };
}

interface Lease {
  id: string;
  user: string;
  kind: 'talk' | 'task';
  expires: number;
  queued: Array<KeyEvent & { at: number }>;
  release?: KeyHandle;
  turn?: number;
  frame?: number;
  starting?: Promise<{ runId: string; sessionId: string }>;
  closing?: Promise<void>;
}

const terminal = new Set(['done', 'failed', 'interrupted', 'aborted', 'cancelled']);
const leaseMs = 12_000;

// The engine revokes its run API before deactivation, but a task may still
// hold tool definitions from this activation. Revoke our own calls synchronously
// and keep failed stop requests for the next activation of this module.
type OwnedRun = { user: string; abort: AbortController };
const owned = new Map<string, OwnedRun>();
export function guardAssistTools(provider: ToolProvider): ToolProvider {
  return { ...provider, tools: () => provider.tools().map(tool => ({
    ...tool,
    execute(args, context) {
      const scope = context.runId && owned.get(context.runId);
      if (!scope) return tool.execute(args, context);
      const signal = scope.abort.signal;
      signal.throwIfAborted();
      return tool.execute(args, { ...context, signal: context.signal ? AbortSignal.any([signal, context.signal]) : signal });
    },
  })) };
}

export function installAssist(ctx: TanguPluginContext, startKey?: StartKey, now = Date.now) {
  const runs = ctx.sdk?.runs;
  if (!ctx.registerScopedRoutes || !runs?.start || !runs.status || !runs.stop || !ctx.paths) return () => {};
  async function stopOwned(id: string, scope: OwnedRun) {
    await runs.stop(id, scope.user);
    if (owned.get(id) === scope) owned.delete(id);
  }
  const warn = () => ctx.log('Desktop assistance: task stop unconfirmed. Check the task in Tangu.');
  for (const [id, scope] of owned) {
    if (scope.abort.signal.aborted) void stopOwned(id, scope).catch(warn);
  }
  const keys = startKey ?? macKey(ctx.paths.pluginDir);
  const cwd = path.join(ctx.paths.dataDir, 'desktop-tasks');
  const active = new Map<string, Lease>();
  let disposed = false;
  let watchdog: NodeJS.Timeout | undefined;
  function watch() {
    if (watchdog) return;
    watchdog = setInterval(() => {
      for (const lease of active.values()) if (now() >= lease.expires && !lease.closing) expire(lease);
    }, 1000);
    watchdog.unref();
  }
  function release(item: Lease, completed = false) {
    if (item.closing) return item.closing;
    item.release?.();
    const scope = owned.get(item.id);
    scope?.abort.abort();
    item.closing = Promise.resolve().then(async () => {
      if (!scope) return;
      const run = await item.starting?.catch(() => null);
      if (completed || !run) owned.delete(item.id);
      else await stopOwned(run.runId, scope);
    }).finally(() => {
      active.delete(item.id);
      if (!active.size) { clearInterval(watchdog); watchdog = undefined; }
    });
    return item.closing;
  }
  const expire = (item: Lease) => {
    void release(item).catch(warn);
  };

  ctx.registerScopedRoutes(router => {
    router.post('/assist', async (req, res) => {
      const user = req.user?.userId;
      const { op, kind, id, text, model } = req.body ?? {};
      const fail = (code: string) => res.json({ error: code });
      if (!user || disposed) return fail('unavailable');
      try {
        if (op === 'open') {
          if (kind !== 'talk' && kind !== 'task') return fail('invalid');
          if ([...active.values()].some(s => s.kind === kind)) return fail('busy');
          const item: Lease = { id: randomUUID(), user, kind, expires: now() + leaseMs, queued: [] };
          if (kind === 'talk') {
            item.release = keys(event => {
              if (item.closing) return;
              if (event.type === 'cancel') item.queued = item.queued.filter(e => e.type === 'ready');
              if (event.type === 'cancel' || event.type === 'scene') item.frame = event.frame;
              if (event.turn != null) item.turn = event.turn;
              if (item.queued.length >= 8) { expire(item); return; }
              item.queued.push({ ...event, at: now() });
            }, req.body.locale === 'zh');
          }
          active.set(item.id, item);
          watch();
          return res.json({ id: item.id });
        }
        const item = active.get(id);
        if (!item || item.user !== user) return fail('expired');
        if (op === 'close') { await release(item); return res.json({ closed: true }); }
        if (item.closing || item.expires <= now()) { expire(item); return fail('expired'); }
        if (op === 'start' && item.kind === 'task') {
          if (typeof text !== 'string' || !text.trim() || text.length > 4000 ||
              typeof model !== 'string' || !model.trim() || model.length > 256) return fail('invalid');
          // Never retry an uncertain submission with a new run ID.
          item.starting ??= (async () => {
            await mkdir(cwd, { recursive: true, mode: 0o700 });
            if (disposed || item.closing || now() >= item.expires) throw Error('expired');
            // For native plugin runs the host uses requestId as runId.
            owned.set(item.id, { user, abort: new AbortController() });
            return runs.start({ userId: user, cwd, modelId: model, requestId: item.id,
              prompt: text.trim(), title: 'Computer Use' });
          })();
          const run = await item.starting;
          return res.json({ session: run.sessionId });
        }
        // Only a native event can start capture or approve an action.
        // Renderer messages can update a current suggestion, never post input.
        if (op === 'companion' && item.kind === 'talk') {
          const { type, turn, frame, x, y, action } = req.body;
          if (!item.release?.send || turn !== item.turn || !Number.isSafeInteger(turn)) return fail('expired');
          if (!['speech', 'partial', 'transcript', 'proposal', 'failure'].includes(type)
              || typeof text !== 'string' || text.length > 1000) return fail('invalid');
          if ((type === 'proposal' || frame != null) && (!Number.isSafeInteger(frame) || frame !== item.frame)) return fail('expired');
          if (type === 'speech') item.frame = undefined;
          const point = Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x < 1000 && y >= 0 && y < 1000;
          item.release.send({ type, text, turn, frame, ...(type === 'proposal' && point &&
            ['point', 'click', 'up', 'down'].includes(action) ? { action, x, y } : {}) });
          return res.json({ sent: true });
        }
        if (op !== 'poll') return fail('invalid');
        item.expires = now() + leaseMs;
        if (item.kind === 'talk') {
          const events = item.queued.splice(0);
          // Never open the mic retroactively after sleep or throttling.
          if (events.some(ev => ev.at < now() - 1500 || ev.type === 'lost')) {
            expire(item);
            return fail('shortcut');
          }
          return res.json({ events });
        }
        if (!item.starting) return fail('invalid');
        const run = await item.starting;
        const info = await runs.status(run.runId, user);
        const finished = terminal.has(info.status);
        if (finished) await release(item, true);
        return res.json({ finished, state: info.status, waiting: !!info.waiting?.length,
          summary: finished ? info.summary?.slice(0, 4000) : undefined });
      } catch {
        const item = active.get(id);
        if (item && item.user === user && !item.closing) expire(item);
        return fail(kind === 'talk' ? 'shortcut' : 'unavailable');
      }
    });
  });
  return async () => {
    disposed = true;
    clearInterval(watchdog);
    await Promise.all([...active.values()].map(item => release(item).catch(warn)));
  };
}
