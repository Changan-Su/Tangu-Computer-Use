import { createHash } from 'node:crypto';
import { windowsHelper } from './vendor/platform/windows/helper.ts';
import type { HelperActResult, PlatformActRequest } from './vendor/platform/types.ts';

// The viewer has no window selector. Only a recent observation made by a
// running CU tool can supply a target, and only that helper owns its look ID.
type Point = { x: number; y: number };
interface View {
  runId: string; lookId: string; pid: number; windowId: number; observedAt: number;
  width: number; height: number; count: number;
  action?: { kind: string; seq: number; at: number; point?: Point };
}
let active: View | undefined;
let sequence = 0;
const MAX_AGE_MS = 60_000;
let pending: { runId: string } | undefined;
export function beginWindowsView(runId: string | undefined) {
  if (!runId) return;
  const previous = active;
  const ticket = pending = { runId };
  active = undefined;
  return (lookId: string, pid: number | undefined, windowId: number, image?: { width: number; height: number }) => {
    if (pending !== ticket) return;
    pending = undefined;
    if (image && pid && windowId) {
      const sameRun = previous?.runId === runId;
      active = { runId, lookId, pid, windowId, observedAt: Date.now(), width: image.width, height: image.height,
        count: sameRun ? previous.count : 0,
        action: sameRun && previous.windowId === windowId && previous.pid === pid ? previous.action : undefined };
    }
  };
}
export function recordWindowsAction(runId: string | undefined, request: PlatformActRequest, result: HelperActResult) {
  const view = active;
  if (!view || runId !== view.runId || request.lookId !== view.lookId || request.pid !== view.pid ||
      result.error || result.outcome === 'didnt' || !['hid', 'pid', 'ax'].includes(result.performed?.delivery ?? '')
      || result.performed?.inputDispatch === 'none') return;
  let point: Point | undefined;
  let kind: string = request.action;
  if (request.action === 'click' || request.action === 'press') {
    if (request.params.button === 'right') kind = 'rightClick';
    else if ((request.params.clickCount ?? 1) > 1) kind = 'doubleClick';
  }
  if (request.action === 'typeText') kind = 'type';
  if (request.action === 'keypress') kind = 'key';
  if (request.action === 'moveMouse') kind = 'move';
  if (['click', 'press', 'scroll', 'moveMouse', 'drag'].includes(request.action)) {
    const position = request.action === 'drag' ? request.params.path.at(-1) : request.target;
    if (position && 'x' in position && view.width > 0 && view.height > 0) {
      point = { x: position.x / view.width, y: position.y / view.height };
    }
  }
  view.action = { kind, seq: ++sequence, at: Date.now(), point };
  view.count++;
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
    const a = view.action;
    const info = { active: true, runId: view.runId, turnActive: true, windowId: view.windowId, pid: view.pid,
      actionCount: view.count,
      ...(a ? { lastAction: { seq: a.seq, kind: a.kind, ageMs: Date.now() - a.at, ...a.point }, cursor: a.point } : {}),
      app: frame.app, title: frame.title, width: frame.width, height: frame.height, ageMs: 0 };
    if (!frame.pngBase64) return info;
    const seq = createHash('sha256').update(frame.pngBase64).digest('hex');
    return seq === options.sinceFrame ? { ...info, frameSeq: seq, unchanged: true }
      : { ...info, frameSeq: seq, pngBase64: frame.pngBase64 };
  } catch {
    return { active: false, error: 'capture_failed' };
  }
}
