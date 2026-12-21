/** Only an image actually attached in this user turn can authorize the short form.
 * The normal act_ui path still checks the saved window, approval, epoch and input policy. */
export function createNativePoints() {
  const frames = new Map<string, { owner: string; width: number; height: number }>();
  return {
    remember(stateId: string, owner: string, width: number, height: number) {
      if (!owner || !stateId || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return;
      frames.set(stateId, { owner, width, height });
      if (frames.size > 64) frames.delete(frames.keys().next().value!);
    },
    take(args: Record<string, unknown>, owner: string) {
      const id = typeof args.stateId === 'string' ? args.stateId : '';
      const frame = frames.get(id);
      if (!frame || frame.owner !== owner) throw Error('Observe the native window in pixels mode in this turn before using click.');
      const xy = args.click;
      if (Object.keys(args).some(k => k !== 'stateId' && k !== 'click') || !Array.isArray(xy) || xy.length !== 2 ||
          !xy.every(n => Number.isSafeInteger(n) && n >= 0) || xy[0] >= frame.width || xy[1] >= frame.height) {
        throw Error('Use only stateId and one click:[x,y] inside the native screenshot.');
      }
      frames.delete(id);
      return { stateId: id, actions: [{ action: 'click', x: xy[0], y: xy[1] }] };
    },
  };
}
