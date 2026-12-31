import type { CheckStep, Frame, Seen } from './liveSteps.ts';
import { macosHelper } from './vendor/platform/macos/helper.ts';

interface Label { text: string; x: number; y: number; width: number; height: number }
export interface SearchField {
  left: number; y: number; height: number; frameWidth: number; frameHeight: number;
  header?: { x: number; y: number };
  magnifier?: boolean;
}
const searchField = /^(?:[qo.]?\s*(?:搜索|查找|search)(?:\.{3}|…)?)$/i;
const sameText = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

function contrast(rgb: Uint8Array, i: number, bg: number): number {
  return Math.max(Math.abs(rgb[i] - rgb[bg]), Math.abs(rgb[i + 1] - rgb[bg + 1]), Math.abs(rgb[i + 2] - rgb[bg + 2]));
}

// Count separate bands of ink seen in two adjacent columns. A single noisy pixel cannot add a stroke.
function verticalStrokes(rgb: Uint8Array, width: number, left: number, right: number, y: number, half: number, background: number): number {
  let previous = 0, peak = 0;
  for (let x = left; x <= right; x++) {
    let count = 0, filled = false;
    for (let row = y - half; row <= y + half; row++) {
      const ink = contrast(rgb, 4 * (row * width + x), 4 * (row * width + background)) >= 54;
      if (ink && !filled) count++;
      filled = ink;
    }
    peak = Math.max(peak, Math.min(count, previous));
    previous = count;
  }
  return peak;
}

/** Local recognition on the exact JPEG the model used. Never put these labels into a prompt, trace or chat. */
export class VoiceScreen {
  constructor(private width: number, private height: number, private labels: Label[], private pixels?: Uint8Array) {}

  /** Recognition describes glyphs. Buttons also have padding on both sides. */
  at(x: number, y: number): string[] {
    return this.labels.filter(b => Math.abs(y - b.y) <= b.height / 2 + 18 &&
      Math.abs(x - b.x) <= b.width / 2 + 48).map(b => b.text);
  }

  /** Some square covers repeat their centered title as a left-aligned caption.
   * Require both visible edges and a gap before the caption. Never move a point between them. */
  private onCaptionedCover(hits: Label[], x: number, y: number): boolean {
    const { width, height, pixels } = this;
    if (!pixels || pixels.length !== width * height * 4 || hits.length !== 2) return false;
    const [title, caption] = hits[0].y < hits[1].y ? hits : [hits[1], hits[0]];
    const h = Math.max(title.height, caption.height), gap = caption.y - title.y;
    const left = caption.x - caption.width / 2, side = (title.x - left) * 2;
    const right = left + side, bottom = title.y + gap / 2, top = bottom - side;
    if (h < 8 || gap < 1.5 * h || gap > 3.5 * h || side < 4 * h || side > 10 * h ||
        Math.min(title.height, caption.height) < 0.6 * h || Math.max(title.width, caption.width) > side - h ||
        left < h || right >= width - h || top < 0 || caption.y + h >= height) return false;
    const inside = x > left + h / 2 && x < right - h / 2 && y > top + h / 2 && y < bottom - h / 2;
    const onCaption = Math.abs(x - caption.x) <= (caption.width + h) / 2 && x >= left && x < right &&
      Math.abs(y - caption.y) <= caption.height / 2;
    if ((!inside && !onCaption) || this.labels.some(b => !hits.includes(b) && b.y > title.y &&
        b.y < caption.y && b.x > left && b.x < right)) return false;
    const index = (u: number, v: number) => 4 * (Math.round(v) * width + Math.round(u));
    for (const direction of [-1, 1]) {
      const edge = title.x + direction * side / 2;
      const border = (v: number) => contrast(pixels, index(edge + direction * h / 3, v), index(edge - direction * h * 0.65, v));
      if ([top + h, top + side / 2, title.y].some(v => border(v) < 45) ||
          [bottom + h / 2, caption.y + h * 0.75].some(v => border(v) > 30)) return false;
    }
    return true;
  }

  /** Refine a small miss beside one printed label. A competing row or a distant match never supplies a point. */
  navigationPoint({ x, y, shown }: CheckStep): { x: number; y: number } | false | undefined {
    const name = sameText(shown);
    const hits = this.labels.filter(b => sameText(b.text) === name);
    if (!hits.length) return; // An icon or unreadable text supplies no new evidence.
    if (hits.length > 2 || hits.some(box => !this.entire(box, name))) return false;
    if (hits.length === 2) return this.onCaptionedCover(hits, x, y) ? { x, y } : false;
    const [box] = hits;
    const dx = Math.abs(x - box.x), dy = Math.abs(y - box.y);
    if (dx <= box.width / 2 && dy <= box.height / 2) return;
    const pad = Math.min(12, box.height / 2);
    if (dy > box.height / 2 + pad || dx > box.width / 2 + pad ||
        this.labels.some(b => b !== box && Math.abs(x - b.x) <= b.width / 2 + pad && Math.abs(y - b.y) <= b.height / 2 + pad)) return false;
    // Long labels can span a row. Move at most one line height on either axis.
    const move = Math.min(24, box.height);
    const aim = { x: Math.round(Math.max(x - move, Math.min(x + move, box.x))), y: Math.round(box.y) };
    if (Math.abs(y - aim.y) > move || aim.x >= this.width || aim.y >= this.height ||
        Math.abs(aim.x - box.x) >= box.width / 2 || Math.abs(aim.y - box.y) >= box.height / 2) return false;
    return aim;
  }

  // Vision can split "Sakura Lee" into two observations. Neither half proves a full name.
  private entire(b: Label, name: string, icon?: Label): boolean {
    return sameText(b.text) === name && !this.labels.some(other => other !== b && other !== icon &&
      Math.abs(other.y - b.y) < b.height / 2 && Math.abs(other.x - b.x) < (b.width + other.width) / 2 + b.height * 0.75);
  }

  /** A sidebar row can sit quite high in the window. Only the title band counts. */
  private title(name: string) {
    const matches = this.labels.filter(b => b.x >= this.width * 0.25 && b.y <= this.height * 0.12 && this.entire(b, name));
    return matches.length === 1 ? matches[0] : undefined;
  }

  hasRecipient(name: string): boolean {
    return !!this.title(sameText(name));
  }

  titleCheck(shown: string, expected: string): CheckStep | undefined {
    if (sameText(shown) !== sameText(expected)) return;
    const title = this.title(sameText(shown));
    if (title) return { action: 'check', x: Math.round(title.x), y: Math.round(title.y), shown };
  }

  /** A retry may point at a unique title. The model still needs to read it on the new picture. */
  titlePoint(name: string): string | undefined {
    const title = this.title(sameText(name));
    return title && `${Math.round(title.x)} ${Math.round(title.y)}`;
  }

  private searchBox(b: Label) {
    return b.y < this.height * 0.2 && b.x < this.width * 0.45 && searchField.test(sameText(b.text));
  }

  /** The normal list may contain only longer names. An empty search field is not a list of search results. */
  unsearched(name: string): boolean {
    const wanted = sameText(name);
    if (!wanted || this.labels.some(b => this.entire(b, wanted))) return false;
    const field = this.labels.find(b => this.searchBox(b));
    return !!field && this.labels.some(b => b.y > field.y && b.x < this.width * 0.45 &&
      sameText(b.text).startsWith(wanted) && sameText(b.text) !== wanted);
  }

  searchAt(x: number, y: number): boolean {
    return !!this.searchFieldAt(x, y);
  }

  searchFieldAt(x: number, y: number, recipient?: string): SearchField | undefined {
    // On a wide window the space beside a left-aligned placeholder can contain another button.
    const hits = this.labels.filter(b => this.searchBox(b) && Math.abs(y - b.y) <= b.height * 0.6 &&
      x >= b.x - b.width / 2 - b.height / 4 && x <= b.x + b.width / 2 + Math.min(this.width * 0.1, 5 * b.height) &&
      !this.labels.some(other => other !== b && Math.abs(other.y - b.y) < b.height / 2 &&
        other.x > b.x && other.x - other.width / 2 <= x));
    if (hits.length !== 1) return;
    const box = hits[0], title = recipient ? this.title(sameText(recipient)) : undefined;
    return {
      left: box.x - box.width / 2, y: box.y, height: box.height, frameWidth: this.width, frameHeight: this.height,
      header: title && { x: title.x, y: title.y },
      magnifier: sameText(box.text).startsWith('q'),
    };
  }

  /** A field label cannot turn a name or an unrelated button into a search box. */
  fieldAt(x: number, y: number): boolean {
    return this.labels.every(b => Math.abs(x - b.x) > b.width / 2 + 10 || Math.abs(y - b.y) > b.height / 2 + 6 ||
      searchField.test(sameText(b.text)) || /^(?:type a message|输入消息|message)$/i.test(sameText(b.text)));
  }

  /** Only identify a toolbar when several evenly spaced icons and the controls on the opposite
   * side share a row. A solitary symbol might be a one-character draft. */
  private toolbar(title: Label | undefined, right: number, bottom: number) {
    const { width, height, pixels } = this;
    if (!pixels || pixels.length !== width * height * 4) return;
    const left = title ? Math.max(0, Math.floor(title.x - title.width / 2) - 12) : Math.floor(width * 0.14);
    if (right - left < width * 0.25) return;
    const middle = Math.floor(title ? (left + right) / 2 : width * 0.65);
    const gap = width * (title ? 0.012 : 0.006);
    const marked = (x: number, y: number) => {
      const i = 4 * (y * width + x), ref = 4 * (y * width + middle);
      return Math.max(Math.abs(pixels[i] - pixels[ref]), Math.abs(pixels[i+1] - pixels[ref+1]),
        Math.abs(pixels[i+2] - pixels[ref+2])) >= 40;
    };
    const bands = (y: number) => {
      const runs: { start: number; end: number }[] = [];
      for (let x = left; x < width - 8; x++) {
        if (!marked(x, y)) continue;
        const last = runs.at(-1);
        if (!last || x - last.end > gap) runs.push({ start: x, end: x });
        else last.end = x;
      }
      return runs;
    };
    const rows: { y: number; buttons: ReturnType<typeof bands> }[] = [];
    for (let y = Math.round(height * 0.65); y < height * 0.9 && y < bottom; y += 2) {
      const runs = bands(y);
      if (runs.length < 4 || runs.at(-1)!.start < width * 0.8) continue;
      // For an unreadable submit control search the whole row. Only the strict,
      // title-aligned version of this test can ever establish an empty composer.
      const buttons = runs.filter(r => r.end - r.start < width * 0.04);
      for (let i = 0; i < runs.length - 3; i++) {
        const a = runs[i], b = runs[i + 1], c = runs[i + 2];
        if (title && (i || a.start - left >= width * 0.045 || c.end - left >= width * 0.23)) break;
        if (!title && a.start > width * 0.6) break;
        const d = b.start - a.start, e = c.start - b.start;
        if (Math.min(d, e) > width * (title ? 0.02 : 0.015) && Math.abs(d - e) < width * 0.018 &&
            [a, b, c].every(r => r.end - r.start < width * 0.04)) {
          rows.push({ y, buttons });
          break;
        }
      }
    }
    if (rows.length < 3 || (title && rows.at(-1)!.y - rows[0].y > width * 0.04)) return;
    return { left, rows, bands, marked };
  }

  /** An unreadable button below chat controls can submit a draft on the very first click. */
  nearSubmit(x: number, y: number): boolean {
    if (x < this.width * 0.75 || y < this.height * 0.88) return false;
    return !!this.toolbar(undefined, x, y);
  }

  private emptyEditor(title: Label, send: Label, point?: { x: number; y: number }): boolean {
    const { width, height } = this;
    const right = Math.floor(send.x - send.width / 2);
    const toolbar = this.toolbar(title, right, send.y - send.height);
    if (!toolbar) return false;
    const { left, rows, bands, marked } = toolbar;
    // In an unfocused field a single letter can look just like a caret. A contrasting
    // background on either side of the Send label can veto input, never authorize it.
    const before = Math.round(send.x - send.width * 0.65), after = Math.round(send.x + send.width * 0.65);
    const center = Math.round(send.y);
    if (before < left || after >= width || center >= height || marked(before, center) || marked(after, center)) return false;
    const margin = Math.floor(width * 0.008), top = rows.at(-1)!.y + margin;
    if (send.y - send.height - top < title.height) return false;
    // A small rounding error near either edge can put a click on the toolbar or Send.
    const inset = Math.ceil(width * 0.005);
    if (point && (point.x < left + inset || point.x >= right - inset ||
        point.y < top + inset || point.y >= send.y - send.height - inset)) return false;
    // A full stop and a caret can fit in five columns. Inspect every row and accept
    // at most one continuous, narrow, vertical stroke at the start of the first line.
    let first = -1, last = -1, start = width, end = 0;
    for (let y = top; y < send.y - send.height; y++) {
      const ink = bands(y);
      if (!ink.length) continue;
      if (first < 0) first = y;
      else if (y !== last + 1) return false;
      last = y;
      start = Math.min(start, ink[0].start);
      end = Math.max(end, ink.at(-1)!.end);
      if (end - start >= 4) return false;
    }
    if (first >= 0 && (first - top > title.height || start - left > title.height ||
        last - first + 1 < Math.max(6, title.height * 0.35) || last - first + 1 > title.height * 1.5)) {
      return false;
    }
    // Vision can group several buttons into one label. Require aligned ink at both ends.
    const icons = (b: Label) => {
      if (b.y < rows[0].y - margin || b.y > rows.at(-1)!.y + margin / 2 || b.y + b.height / 2 > top + margin / 2 || b.width > width * 0.25) return false;
      const x1 = b.x - b.width / 2, x2 = b.x + b.width / 2;
      return rows.some(({ buttons }) => {
        const hits = buttons.filter(r => r.start <= x2 && r.end >= x1);
        return hits.length >= (b.width <= b.height * 1.6 ? 1 : 2) &&
          hits[0].start - x1 <= 2 * margin && x2 - hits.at(-1)!.end <= 2 * margin;
      });
    };
    return !this.labels.some(b => b !== send && b.y > height * 0.77 &&
      b.x >= left && b.x < right && /\S/u.test(b.text) && !icons(b));
  }

  /** A write needs an empty composer in this chat. A proposed field click must fall inside that area. */
  hasDraft(recipient: string, point?: { x: number; y: number }): boolean {
    const title = this.title(sameText(recipient));
    if (!title) return false;
    const buttons = this.labels.filter(b => b.x >= this.width * 0.55 && b.y >= this.height * 0.75 &&
      /^(?:send|发送)(?:\(s\))?$/.test(sameText(b.text).replace(/\s/g, '')));
    return buttons.length !== 1 || !this.emptyEditor(title, buttons[0], point);
  }

  // Vision can join the colored caret to the last glyph as an extra l. Only inspect the typed query.
  private queryMatches(b: Label, text: string, name: string, result: Label, field?: SearchField): boolean {
    // Vision can put the magnifier and the first letter in one token. Require the icon in both frames.
    const joined = text === 'q' + name && sameText(b.text) === text;
    const exact = text === name || joined;
    // Only consider a single extra stroke on text close in width to the independently read row.
    if (!exact && text !== name + 'l') return false;
    const wide = !exact && Math.abs(b.width - result.width) >= b.height / 2;
    if (wide && sameText(b.text) !== 'q ' + text) return false;
    const checkIcon = joined || wide;
    const { width, height, pixels } = this;
    const h = Math.round(b.height), end = Math.round(b.x + b.width / 2), mid = Math.round(b.y);
    const left = checkIcon ? Math.round(b.x - b.width / 2) : end - h, right = end + Math.ceil(h / 5), half = Math.floor(h / 2);
    if (!pixels || pixels.length !== width * height * 4 || h < 10 || h > height / 8 ||
        left < 0 || right >= width || mid - half < 0 || mid + half >= height) return exact && !joined;
    if (checkIcon && (!field?.magnifier || b.width > width * 0.45 || Math.abs(left - field.left) > h / 3)) return false;
    const runs: { start: number; end: number; colored: number; top: number; bottom: number }[] = [];
    for (let x = left; x < right; x++) {
      let colored = 0, top = height, bottom = -1;
      for (let y = mid - half; y <= mid + half; y++) {
        const i = 4 * (y * width + x), bg = 4 * (y * width + right);
        const r = pixels[i], g = pixels[i + 1], blue = pixels[i + 2];
        if (contrast(pixels, i, bg) < 54) continue;
        if (Math.max(r, g, blue) - Math.min(r, g, blue) >= 54) colored++;
        top = Math.min(top, y);
        bottom = y;
      }
      if (bottom < top) continue;
      const prior = runs.at(-1);
      if (!prior || x !== prior.end + 1) runs.push({ start: x, end: x, colored, top, bottom });
      else {
        prior.end = x;
        prior.colored = Math.max(prior.colored, colored);
        prior.top = Math.min(prior.top, top);
        prior.bottom = Math.max(prior.bottom, bottom);
      }
    }
    if (checkIcon) {
      // A joined magnifier must have a hollow lens, a handle and a gap before the first glyph.
      const [lens, first] = runs;
      if (!first || lens.colored || lens.end - lens.start < h / 2 || lens.end - lens.start > h ||
          Math.abs(lens.bottom - lens.top - (lens.end - lens.start)) > h / 5 ||
          first.start - lens.end < h / 3 || first.start - lens.end > h ||
          Math.abs(end - first.start - result.width) >= b.height / 2) return false;
      const ink = (u: number, v: number) => {
        const x = lens.start + Math.round((lens.end - lens.start) * u);
        const y = lens.top + Math.round((lens.bottom - lens.top) * v);
        const i = 4 * (y * width + x), bg = 4 * (y * width + right);
        return contrast(pixels, i, bg) >= 54;
      };
      if (ink(0.4, 0.4) || !ink(0.05, 0.4) || !ink(0.75, 0.4) || !ink(0.4, 0.05) ||
          !ink(0.4, 0.75) || !ink(0.9, 0.9)) return false;
    }
    // A narrow letter followed by the actual caret is not a recognition error.
    const caret = runs.at(-1), glyph = runs.at(-2);
    if (!caret || !glyph || caret.start < end - h * 0.45 || caret.end > end ||
        caret.end - caret.start + 1 > h / 5 || caret.colored < h * 0.75) return exact;
    const w = glyph.end - glyph.start + 1, tall = glyph.bottom - glyph.top + 1;
    if (exact) return /[il1|]$/.test(name) || tall < h / 2 || w > tall / 4;
    if (w < h / 4 || w < tall * 0.7 || tall > h * 0.65) return false;
    const edge = Math.round(result.x + result.width / 2), cy = Math.round(result.y), ref = edge + Math.ceil(h / 5);
    if (edge < half || ref >= width || cy < half || cy + half >= height) return false;
    // A query missing strokes visible in the result is not evidence of a stray caret.
    return verticalStrokes(pixels, width, glyph.start, glyph.end, mid, half, right) >=
      verticalStrokes(pixels, width, edge - half, edge, cy, half, ref);
  }

  /** A matching row elsewhere (in particular in the conversation list) does not establish the active chat. */
  matches(point: CheckStep, header = false, expected?: string, search?: SearchField): boolean {
    const name = sameText(point.shown);
    if (expected && name !== sameText(expected)) return false;
    if (!name || (header && (point.x < this.width * 0.25 || point.y > this.height * 0.12))) return false;
    const hit = this.labels.find(b => Math.abs(point.y - b.y) <= b.height / 2 + 10 &&
      Math.abs(point.x - b.x) <= b.width / 2 + 32 && this.entire(b, name) &&
      (!header || (b.x >= this.width * 0.25 && b.y <= this.height * 0.12)));
    if (!hit) return false;
    // Even two exact, vertically aligned search results need disambiguation.
    if (header) return this.title(name) === hit;
    if (search) {
      if (search.frameWidth !== this.width || search.frameHeight !== this.height) return false;
      // The query can be directly above an identical result. Exclude it only at the verified field.
      const sidebar = this.labels.filter(b => b.x < this.width * 0.45);
      const field = sidebar.filter(b => Math.abs(b.y - search.y) <= search.height * 0.6 &&
        Math.abs(b.x - b.width / 2 - search.left) <= search.height * 1.6).sort((a, b) => a.x - b.x);
      // Vision can read the magnifier separately or join it to the query. Never strip it from a result.
      const value = field.at(-1), icon = field.length === 2 ? field[0] : undefined;
      if (!value || field.length > 2 || (icon && (!/^[qo.]$/i.test(sameText(icon.text)) ||
          Math.round(icon.x + icon.width / 2) > Math.round(value.x - value.width / 2)))) return false;
      const text = sameText(value.text);
      const query = icon || text === name ? text : text.replace(/^[qo.] /, '');
      if (!this.entire(value, text, icon) || !this.queryMatches(value, query, name, hit, icon ? undefined : search)) return false;
      // On narrow windows the title band and the sidebar overlap. Only ignore a known, stationary title.
      const title = search.header && this.title(name);
      const unchanged = title && search.header &&
        Math.hypot(title.x - search.header.x, title.y - search.header.y) <= title.height / 2;
      const rows = sidebar.filter(b => b !== value && !(unchanged && b === title) && this.entire(b, name));
      return rows.length === 1 && rows[0] === hit && hit.y - hit.height / 2 > search.y + search.height / 2 &&
        !(hit.x >= this.width * 0.25 && hit.y <= this.height * 0.12);
    }
    return !expected || !this.labels.some(b => b !== hit &&
      Math.abs(b.x - hit.x) < hit.height * 2 && this.entire(b, name));
  }
}

export async function readVoiceScreen(seen: Seen, size: Frame, signal: AbortSignal, checkComposer = false) {
  const labels = await macosHelper.command<Label[]>('voiceLabels', {
    lookId: seen.lookId, pid: seen.pid, windowId: seen.windowId, jpegBase64: seen.image.data, checkComposer,
  }, { signal, timeoutMs: 20_000 });
  if (!Array.isArray(labels) || !labels.length || labels.some(b => !b || typeof b.text !== 'string' ||
    ![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.width <= 0 || b.height <= 0 || b.x < 0 || b.x > size.width || b.y < 0 || b.y > size.height)) return;
  return new VoiceScreen(size.width, size.height, labels, size.data);
}
