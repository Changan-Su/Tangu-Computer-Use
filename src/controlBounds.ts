// A possible painted control may have no AX node. Read the actual fill and closed edges
// only when guarding an already written draft. The rectangle alone establishes no semantics.
import { decodeScreenshot } from './pixelInspection.ts';
import type { LookImage, OutlineRect } from './vendor/outline.ts';

type PixelPoint = { x: number; y: number };

export function paintedControlBounds(image: LookImage, click: PixelPoint): OutlineRect | undefined {
  let shot;
  try { shot = decodeScreenshot({ data: image.jpegBase64, mimeType: image.mimeType ?? 'image/jpeg' }); }
  catch { return; } // Unavailable or unsupported artwork cannot ground a rectangle.
  const { width, height, data } = shot;
  if (image.width !== width || image.height !== height) return;
  const x = Math.floor(click.x), y = Math.floor(click.y);
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const offset = (u: number, v: number) => (v * width + u) * 4;
  const distance = (a: number, b: number) => Math.max(Math.abs(data[a] - data[b]), Math.abs(data[a + 1] - data[b + 1]), Math.abs(data[a + 2] - data[b + 2]));

  // The click can hit a glyph. Pick the most frequent nearby color, keeping the actual pixel as witness.
  const votes = new Map<number, { pixel: number; count: number }>();
  for (let v = Math.max(0, y - 6); v <= Math.min(height - 1, y + 6); v += 2) {
    for (let u = Math.max(0, x - 6); u <= Math.min(width - 1, x + 6); u += 2) {
      const pixel = offset(u, v);
      const key = (data[pixel] >> 4) * 256 + (data[pixel + 1] >> 4) * 16 + (data[pixel + 2] >> 4);
      const vote = votes.get(key);
      if (vote) vote.count++; else votes.set(key, { pixel, count: 1 });
    }
  }
  const seed = [...votes.values()].sort((a, b) => b.count - a.count)[0].pixel;
  // Bound work and reject a fill attached to a large panel, canvas or window background.
  const startX = Math.max(0, x - 256), startY = Math.max(0, y - 128);
  const w = Math.min(width - startX, x + 257 - startX), h = Math.min(height - startY, y + 129 - startY);
  const seen = new Uint8Array(w * h), queue = new Int32Array(w * h);
  const seedPixel = seed / 4;
  const first = (Math.floor(seedPixel / width) - startY) * w + (seedPixel % width - startX);
  queue[0] = first; seen[first] = 1;
  let tail = 1, left = seedPixel % width, right = left, top = Math.floor(seedPixel / width), bottom = top;
  for (let head = 0; head < tail; head++) {
    const local = queue[head], u = startX + local % w, v = startY + Math.floor(local / w);
    if (u === startX || v === startY || u === startX + w - 1 || v === startY + h - 1) return;
    left = Math.min(left, u); right = Math.max(right, u); top = Math.min(top, v); bottom = Math.max(bottom, v);
    for (const next of [local - 1, local + 1, local - w, local + w]) {
      if (seen[next]) continue;
      seen[next] = 1;
      if (distance(seed, offset(startX + next % w, startY + Math.floor(next / w))) <= 24) queue[tail++] = next;
    }
  }
  const rw = right - left + 1, rh = bottom - top + 1;
  if (x < left || x > right || y < top || y > bottom || rw < 8 || rh < 6 || rw < rh * 0.7 ||
    tail < rw * rh * 0.65 || rw > width / 2 || rh > height / 3) return;
  // Straight portions on all four sides must separate the fill from a contrasting exterior.
  for (const fraction of [0.25, 0.5, 0.75]) {
    const u = left + Math.floor((rw - 1) * fraction), v = top + Math.floor((rh - 1) * fraction);
    if ([offset(left - 1, v), offset(right + 1, v), offset(u, top - 1), offset(u, bottom + 1)].some(p => distance(seed, p) < 42)) return;
  }
  return { x: left, y: top, w: rw, h: rh };
}
