/** Local desktop assistance. A short lease belongs to the Computer Use view,
 * never to an add-on, and can stop only the single run it created. */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { TanguPluginContext, ToolProvider } from '@forsion/tangu-agent';

type KeyEvent = { type: 'ready' | 'up' | 'lost' } | { type: 'down'; app: string };
type StartKey = (send: (event: KeyEvent) => void) => () => void;

function macKey(dir: string): StartKey {
  return send => {
    if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) throw Error('unsupported');
    const exe = path.resolve(dir, '../../prebuilt/macos', process.arch, 'talk-key');
    const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' } });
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
        if (ev.type === 'ready' || ev.type === 'up') send({ type: ev.type });
        else if (ev.type === 'down') send({ type: 'down', app: String(ev.app || '').slice(0, 100) });
      } catch { lost(); }
    });
    return close;
  };
}

interface Lease {
  id: string;
  user: string;
  kind: 'talk' | 'task';
  expires: number;
  queued: Array<KeyEvent & { at: number }>;
  release?: () => void;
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
              if (item.queued.length >= 8) { expire(item); return; }
              item.queued.push({ ...event, at: now() });
            });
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
