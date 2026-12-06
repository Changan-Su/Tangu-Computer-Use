import { createHash } from 'node:crypto';
import { windowsHelper } from './vendor/platform/windows/helper.ts';

// The viewer has no window selector. Only a recent observation made by a
// running CU tool can supply a target, and only that helper owns its look ID.
let active: { runId: string; lookId: string; pid: number; windowId: number; observedAt: number } | undefined;
const MAX_AGE_MS = 60_000;
let pending: { runId: string } | undefined;
export function beginWindowsView(runId: string | undefined) {
  if (!runId) return;
  const ticket = pending = { runId };
  active = undefined;
  return (lookId: string | undefined, pid: number | undefined, windowId: number) => {
    if (pending !== ticket) return;
    pending = undefined;
    active = lookId && pid && windowId ? { runId, lookId, pid, windowId, observedAt: Date.now() } : undefined;
  };
}
export function endWindowsView(runId?: string) {
  if (!runId || pending?.runId === runId) pending = undefined;
  if (!runId || active?.runId === runId) active = undefined;
}
export async function windowsLiveFrame(options: { image?: boolean; maxDimension?: number; sinceFrame?: string } = {}) {
  const view = active;
  if (!view || Date.now() - view.observedAt > MAX_AGE_MS) return { active: false };
  const width = Number.isFinite(options.maxDimension) ? Math.round(options.maxDimension!) : 800;
  const command = { lookId: view.lookId, pid: view.pid, windowId: view.windowId, image: options.image !== false,
    maxDimension: Math.max(64, Math.min(2560, width)) };
  type Frame = { app: string; title: string; pngBase64?: string; width?: number; height?: number };
  try {
    const frame = await windowsHelper.commandIfRunning<Frame>('liveWindowFrame', command);
    if (!frame || active !== view || Date.now() - view.observedAt > MAX_AGE_MS) return { active: false };
    const info = { active: true, runId: view.runId, turnActive: true, windowId: view.windowId, pid: view.pid,
      app: frame.app, title: frame.title, width: frame.width, height: frame.height, ageMs: 0 };
    if (!frame.pngBase64) return info;
    const seq = createHash('sha256').update(frame.pngBase64).digest('hex');
    return seq === options.sinceFrame ? { ...info, frameSeq: seq, unchanged: true }
      : { ...info, frameSeq: seq, pngBase64: frame.pngBase64 };
  } catch {
    return { active: false, error: 'capture_failed' };
  }
}
