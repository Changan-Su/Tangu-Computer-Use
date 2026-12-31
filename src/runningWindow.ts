import type { executeFind } from './vendor/bridge.ts';
import type { PlatformApp } from './vendor/platform/types.ts';

type Catalog = Awaited<ReturnType<typeof executeFind>>['details'];

/** Select before rendering. A title, window order or a partial listing cannot establish identity. */
export function runningWindow(owner: PlatformApp, catalog: Catalog) {
  const { windows } = catalog;
  if (catalog.hasMore !== false || catalog.totalMatches !== windows.length || catalog.returned !== windows.length) return;
  const ids = new Set<number>(), roots = new Set<string>();
  for (const window of windows) {
    const { windowId, windowRef } = window;
    if (window.pid !== owner.pid || window.bundleId !== owner.bundleId || window.app !== owner.appName ||
        !windowId || !Number.isSafeInteger(windowId) || windowId < 0 || ids.has(windowId) ||
        !/^@r\d+$/.test(windowRef) || roots.has(windowRef) || window.kind !== 'window' ||
        window.role !== 'AXWindow' || window.isModal !== false || window.isMinimized !== false ||
        window.sheetCount || window.pairing?.confidence === 'low') return;
    ids.add(windowId);
    roots.add(windowRef);
  }
  const visible = windows.filter(window => window.isOnscreen === true);
  if (visible.length !== 1) return;
  const [target] = visible;
  if (target.pairing?.confidence !== 'exact' && target.pairing?.confidence !== 'high') return;
  if (windows.length === 1) return target;
  if (target.isMain !== true) return;
  // ScreenCaptureKit reports unlisted windows on other Spaces with this synthetic reference.
  // A real AX sibling, even hidden, can still be the user's document.
  const auxiliary = windows.every(window => window === target ||
    (window.isOnscreen === false && window.isMain === false && window.isFocused === false &&
     window.windowTitle === '(untitled)' && window.zOrder === 9999 &&
     window.nativeWindowRef === `cgwindow:${owner.pid}:${window.windowId}`));
  return auxiliary ? target : undefined;
}
