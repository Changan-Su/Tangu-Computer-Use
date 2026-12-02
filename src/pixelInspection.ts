import { PNG } from 'pngjs';
import { decode } from 'jpeg-js';
import type { AgentToolResultImageContent } from './pi-compat.ts';

type Point = { x: number; y: number };
type Region = Point & { width?: number; height?: number };
export interface PixelInspection { samplePixels?: Point[]; magnify?: Region }

export function decodeScreenshot(image: Pick<AgentToolResultImageContent, 'data' | 'mimeType'>) {
  const bytes = Buffer.from(image.data, 'base64');
  const lossless = image.mimeType === 'image/png';
  if (!lossless && image.mimeType !== 'image/jpeg') throw new Error('Pixel inspection needs a PNG or JPEG screenshot.');
  if (lossless && (bytes.length < 24 || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 16_000_000)) {
    throw new Error('Screenshot too large for pixel inspection.');
  }
  return lossless ? PNG.sync.read(bytes) : decode(bytes, { maxResolutionInMP: 16, maxMemoryUsageInMB: 128 });
}

/** Preserve the original pixels in a 2x nearest-neighbor inspection view. */
export function magnifyRegion(shot: ReturnType<typeof decodeScreenshot>, x: number, y: number, width: number, height: number) {
  const detail = new PNG({width: 2 * width, height: 2 * height});
  for (let row = 0; row < detail.height; row++) {
    for (let col = 0; col < detail.width; col++) {
      const from = 4 * ((y + Math.floor(row / 2)) * shot.width + x + Math.floor(col / 2));
      detail.data.set(shot.data.subarray(from, from + 4), 4 * (row * detail.width + col));
    }
  }
  return detail;
}

/** Attach a readable copy of a compact repaint. The original screenshot stays the coordinate authority. */
export function compactChangeDetail(before: ReturnType<typeof decodeScreenshot>, after: ReturnType<typeof decodeScreenshot>) {
  const {width, height} = after;
  if (width !== before.width || height !== before.height) return;
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      // Ignore small codec differences when choosing the crop. The primary image stays unmodified.
      if (Math.abs(after.data[i] - before.data[i]) < 32 &&
          Math.abs(after.data[i + 1] - before.data[i + 1]) < 32 &&
          Math.abs(after.data[i + 2] - before.data[i + 2]) < 32) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
    if (right - left + 1 > 320 || bottom - top + 1 > 320) return;
  }
  if (right - left < 5 || bottom - top < 5) return;
  const x = Math.max(0, left - 12), y = Math.max(0, top - 12);
  const w = Math.min(width, right + 13) - x, h = Math.min(height, bottom + 13) - y;
  if (w > 320 || h > 320 || w * h >= width * height * 0.6) return;
  return {x, y, w, h, data: PNG.sync.write(magnifyRegion(after, x, y, w, h)).toString('base64')};
}

/** Read the image returned by the provider, in its original coordinate system. */
export function inspectScreenshot(image: AgentToolResultImageContent, { samplePixels, magnify }: PixelInspection) {
  if (samplePixels !== undefined && (!Array.isArray(samplePixels) || samplePixels.length < 1 || samplePixels.length > 8)) {
    throw new Error('Choose between one and eight screenshot pixels.');
  }
  const lossless = image.mimeType === 'image/png';
  const shot = decodeScreenshot(image);
  function checkPoint(p: Point) {
    if (!p || !Number.isInteger(p.x) || !Number.isInteger(p.y) || p.x < 0 || p.x >= shot.width || p.y < 0 || p.y >= shot.height) {
      throw new Error('Coordinates must be whole pixels within the full screenshot.');
    }
  }
  const notes: string[] = [];
  if (samplePixels) {
    const samples = samplePixels.map(p => {
      checkPoint(p);
      const offset = 4 * (shot.width * p.y + p.x);
      return `(${p.x},${p.y}) RGB(${shot.data.subarray(offset, offset + 3).join(',')})`;
    });
    notes.push(`Colors from the ${lossless ? 'lossless PNG' : 'compressed JPEG (approximate colors)'} screenshot: ${samples.join(' | ')}.`);
  }
  let crop: string | undefined;
  let detailDescription: string | undefined;
  if (magnify !== undefined) {
    checkPoint(magnify);
    const centered = magnify.width === undefined && magnify.height === undefined;
    const width = centered ? Math.min(256, shot.width) : magnify.width;
    const height = centered ? Math.min(160, shot.height) : magnify.height;
    if (width === undefined || height === undefined || ![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 320)) {
      throw new Error('Supply both detail dimensions between 1 and 320, or just a center point.');
    }
    const x = centered ? Math.min(shot.width - width, Math.max(0, magnify.x - Math.floor(width / 2))) : magnify.x;
    const y = centered ? Math.min(shot.height - height, Math.max(0, magnify.y - Math.floor(height / 2))) : magnify.y;
    if (x + width > shot.width || y + height > shot.height) {
      throw new Error('Choose a region inside the screenshot with each side between 1 and 320 pixels.');
    }
    crop = PNG.sync.write(magnifyRegion(shot, x, y, width, height)).toString('base64');
    detailDescription = `If the second image is visible, it is a 2× detail of the full screenshot at (${x},${y}), size ${width} × ${height}. For an action at (u,v) in this detail, use x=${x}+floor(u/2), y=${y}+floor(v/2) on the full screenshot.`;
  }
  return { text: notes.join('\n'), crop, detailDescription };
}
