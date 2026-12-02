// Inspection of native screenshot pixels only. The anchors identify visible ink, never a control's semantics.
import { PNG } from 'pngjs';
import { decodeScreenshot, magnifyRegion } from './pixelInspection.ts';
import type { LookImage } from './vendor/outline.ts';

interface Point { x: number; y: number }
interface LabelLine { left: number; right: number; top: number; bottom: number; color: number; words: Point[] }
type Shot = ReturnType<typeof decodeScreenshot>;

function colorDistance(data: Uint8Array, a: number, b: number): number {
  return Math.max(Math.abs(data[a] - data[b]), Math.abs(data[a + 1] - data[b + 1]), Math.abs(data[a + 2] - data[b + 2]));
}

// Recognize a thin colored underline with broken runs of matching glyph ink immediately above it.
// The conservative color and shape checks leave ordinary controls and window dividers unlabelled.
function underlinedWords(shot: Shot, point: Point, bounds: {x:number; y:number; w:number; h:number}): Point[] {
  const {data,width} = shot;
  const offset = (x: number, y: number) => (y * width + x) * 4;
  const lines: LabelLine[] = [];
  const end = bounds.x + bounds.w;
  for (let y = bounds.y + 2; y < bounds.y + bounds.h - 2; y++) {
    for (let x = bounds.x; x < end; x++) {
      const color = offset(x,y);
      const chroma = Math.max(data[color],data[color+1],data[color+2]) - Math.min(data[color],data[color+1],data[color+2]);
      if (chroma < 40 || colorDistance(data,color,offset(x,y+2)) < 65 || colorDistance(data,color,offset(x,y-2)) < 65) continue;
      let right = x + 1;
      while (right < end && colorDistance(data,color,offset(right,y)) <= 25) right++;
      const left = x;
      x = right - 1;
      if (right - left < 8) continue;
      const ink: Point[] = [];
      let top = y, gaps = 0;
      for (let row = y - 2; row >= Math.max(bounds.y, y - 48); row--) {
        const before = ink.length;
        for (let col = left; col < right; col++) {
          if (colorDistance(data,color,offset(col,row)) <= 65) ink.push({x:col,y:row});
        }
        if (before !== ink.length) { top = row; gaps = 0; }
        else if (++gaps > (ink.length ? 1 : 5)) break;
      }
      const height = y - top;
      if (height < 5 || ink.length < height || ink.length > (right-left)*height*0.55) continue;
      // Inter-letter spaces are smaller than word spaces. Group by the local glyph height.
      const columns = [...new Set(ink.map(p => p.x))].sort((a,b) => a-b);
      const words: Point[] = [];
      const minGap = Math.max(3, Math.round(height * 0.25));
      for (let i = 0; i < columns.length;) {
        let last = i;
        while (last+1 < columns.length && columns[last+1] - columns[last] < minGap) last++;
        const start = columns[i], finish = columns[last];
        if (finish - start >= height * 0.55) {
          const cx = (start + finish) / 2, cy = (top + y - 2) / 2;
          const distance = (p: Point) => (p.x-cx)**2 + (p.y-cy)**2;
          const pixels = ink.filter(p => p.x >= start && p.x <= finish);
          words.push(pixels.reduce((a,b) => distance(a) <= distance(b) ? a : b));
        }
        i = last+1;
      }
      if (words.length) lines.push({left,right,top,bottom:y,color,words});
    }
  }
  const distanceToLine = (l: LabelLine) => Math.hypot(Math.max(l.left-point.x,0,point.x-l.right),Math.max(l.top-point.y,0,point.y-l.bottom));
  const nearest = lines.sort((a,b) => distanceToLine(a) - distanceToLine(b))[0];
  if (!nearest) return [];
  const height = nearest.bottom-nearest.top;
  if (distanceToLine(nearest) > height) return [];
  const related = lines.filter(l => l === nearest || (colorDistance(data,l.color,nearest.color) <= 25 &&
    Math.abs(l.left-nearest.left) <= height && Math.abs(l.top-nearest.top) <= 2.5*height));
  const distance = (p: Point) => Math.hypot(p.x-point.x,p.y-point.y);
  const distinct: Point[] = [];
  // A wrapped line gives a clearly distinct landing spot. Within a line, prefer a different word.
  const otherLines = related.filter(l => Math.abs(l.top-nearest.top) > height/2);
  const candidates = [...otherLines.flatMap(l => l.words).sort((a,b) => distance(b)-distance(a)),
    ...nearest.words.sort((a,b) => distance(b)-distance(a))];
  for (const p of candidates) {
    if (distance(p) >= height && distinct.every(other => Math.hypot(other.x-p.x,other.y-p.y) >= height)) distinct.push(p);
    if (distinct.length === 2) break;
  }
  return distinct;
}

/** A read-only detail of an identifiable label near an unverified click. Keep the full frame actionable. */
export function inspectMissedLink(image: LookImage, point: Point): {text: string; crop: string} | undefined {
  const shot = decodeScreenshot({mimeType:image.mimeType ?? 'image/jpeg', data:image.jpegBase64});
  if (image.width !== shot.width || image.height !== shot.height || point.x < 0 || point.y < 0 || point.x >= shot.width || point.y >= shot.height) return;
  const w = Math.min(256,shot.width), h = Math.min(160,shot.height);
  const x = Math.max(0,Math.min(shot.width-w,point.x-Math.floor(w/2)));
  const y = Math.max(0,Math.min(shot.height-h,point.y-Math.floor(h/2)));
  const points = underlinedWords(shot,point,{x,y,w,h});
  if (!points.length) return;
  const detail = magnifyRegion(shot,x,y,w,h);
  // Hollow high-contrast crosshairs leave the original point and glyph centers visible.
  const marker = (p: Point, color: number[]) => {
    const cx = 2*(p.x-x), cy = 2*(p.y-y);
    for (let n = -8; n <= 8; n++) {
      if (Math.abs(n) < 4) continue;
      for (const [col,row] of [[cx+n,cy],[cx,cy+n]]) {
        if (col >= 0 && col < detail.width && row >= 0 && row < detail.height) detail.data.set(color,4*(row*detail.width+col));
      }
    }
  };
  marker(point,[240,65,0,255]);
  for (const p of points) marker(p,[0,150,92,255]);
  const labels = points.map(p => '(' + p.x + ', ' + p.y + ')').join(' and ');
  return {crop:PNG.sync.write(detail).toString('base64'), text:
    ' The first image is the full actionable screenshot. The second image is a 2× inspection detail from (' + x + ', ' + y + '), size ' + w + ' × ' + h +
    '. Orange marks the last click at (' + point.x + ', ' + point.y + '). Green marks distinct ink within nearby underlined text at full-image coordinates ' + labels +
    '. Compare the words with the requested link. If one belongs to that link, use its printed full-image coordinates. Use wait_for with visualChange:true if the page is already loading.'};
}
