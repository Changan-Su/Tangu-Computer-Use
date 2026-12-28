/**
 * Baseline JPEG decoder for window screenshots, used by Live steps before every step. jpeg-js needs 65 to 90 ms of CPU
 * for a window 1600 pixels wide, a large part of the 300 ms a picture may be old. This needs 24 to 31 ms: most blocks of a
 * window are one flat color, and those skip the inverse transform.
 *
 * It reads only what the macOS helper writes: 8-bit baseline, three components with halved color resolution, one
 * interleaved scan. For anything else it returns undefined and the caller uses jpeg-js. The same goes for damaged data:
 * every restart interval and the picture itself must end exactly where the file says. `check:live-steps` compares the two
 * decoders pixel by pixel, also on damaged files.
 *
 * libjpeg-turbo as WebAssembly saves another 3 to 8 ms per picture but adds about 455 KB to the bundle, and the smaller
 * MozJPEG build returns a picture for a file that was cut off, which must never be compared.
 */
export interface Pixels { width: number; height: number; data: Uint8Array }
interface Huffman { fast: Int16Array; max: Int32Array; offset: Int32Array; values: Uint8Array }
interface Component { id: number; h: number; v: number; q: number; dc: number; ac: number; pred: number; stride: number; plane: Uint8Array }

const ZIGZAG = new Uint8Array([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);
/** Codes up to this many bits are found with one table lookup. */
const FAST = 9;

function huffman(counts: Uint8Array, values: Uint8Array): Huffman {
  const fast = new Int16Array(1 << FAST).fill(-1), max = new Int32Array(18).fill(-1), offset = new Int32Array(18);
  let code = 0, k = 0;
  for (let length = 1; length <= 16; length++) {
    offset[length] = k - code;
    for (let i = 0; i < counts[length - 1]; i++, k++, code++) {
      if (length <= FAST) fast.fill((length << 8) | values[k], code << (FAST - length), (code + 1) << (FAST - length));
    }
    if (counts[length - 1]) max[length] = code - 1;
    code <<= 1;
  }
  return { fast, max, offset, values };
}

/** Inverse transform of one dequantized block, in 12-bit fixed point. */
const work = new Int32Array(64);
function transform(d: Int32Array, out: Uint8Array, at: number, stride: number): void {
  for (let pass = 0; pass < 2; pass++) {
    const src = pass ? work : d, step = pass ? 1 : 8, next = pass ? 8 : 1;
    for (let i = 0; i < 8; i++) {
      const o = i * next;
      const s0 = src[o], s1 = src[o + step], s2 = src[o + 2 * step], s3 = src[o + 3 * step], s4 = src[o + 4 * step], s5 = src[o + 5 * step], s6 = src[o + 6 * step], s7 = src[o + 7 * step];
      if (!pass && !(s1 | s2 | s3 | s4 | s5 | s6 | s7)) {
        work[i] = work[i + 8] = work[i + 16] = work[i + 24] = work[i + 32] = work[i + 40] = work[i + 48] = work[i + 56] = s0 << 2;
        continue;
      }
      const e = (s2 + s6) * 2217, a2 = e - s6 * 7567, a3 = e + s2 * 3135, round = pass ? 65536 + (128 << 17) : 512;
      const b0 = ((s0 + s4) << 12) + round, b1 = ((s0 - s4) << 12) + round;
      const x0 = b0 + a3, x3 = b0 - a3, x1 = b1 + a2, x2 = b1 - a2;
      const p5 = (s7 + s3 + s5 + s1) * 4816, p1 = p5 - (s7 + s1) * 3685, p2 = p5 - (s5 + s3) * 10497, p3 = (s7 + s3) * -8034, p4 = (s5 + s1) * -1597;
      const t3 = s1 * 6149 + p1 + p4, t2 = s3 * 12586 + p2 + p3, t1 = s5 * 8410 + p2 + p4, t0 = s7 * 1223 + p1 + p3;
      if (pass) {
        const row = at + i * stride;
        out[row] = clamp((x0 + t3) >> 17); out[row + 7] = clamp((x0 - t3) >> 17);
        out[row + 1] = clamp((x1 + t2) >> 17); out[row + 6] = clamp((x1 - t2) >> 17);
        out[row + 2] = clamp((x2 + t1) >> 17); out[row + 5] = clamp((x2 - t1) >> 17);
        out[row + 3] = clamp((x3 + t0) >> 17); out[row + 4] = clamp((x3 - t0) >> 17);
      } else {
        work[i] = (x0 + t3) >> 10; work[i + 56] = (x0 - t3) >> 10;
        work[i + 8] = (x1 + t2) >> 10; work[i + 48] = (x1 - t2) >> 10;
        work[i + 16] = (x2 + t1) >> 10; work[i + 40] = (x2 - t1) >> 10;
        work[i + 24] = (x3 + t0) >> 10; work[i + 32] = (x3 - t0) >> 10;
      }
    }
  }
}
const clamp = (v: number): number => v < 0 ? 0 : v > 255 ? 255 : v;

export function decodeBaseline(bytes: Uint8Array): Pixels | undefined {
  const quant: Int32Array[] = [], dcTables: Huffman[] = [], acTables: Huffman[] = [];
  let parts: Component[] = [], width = 0, height = 0, restart = 0, pos = 2;
  const u16 = (i: number) => (bytes[i] << 8) | bytes[i + 1];
  if (u16(0) !== 0xffd8) return undefined;
  for (;;) {
    if (pos + 4 > bytes.length || bytes[pos] !== 0xff) return undefined;
    const marker = bytes[pos + 1], end = pos + 2 + u16(pos + 2);
    let p = pos + 4;
    if (marker === 0xff) { pos++; continue; }
    if (end > bytes.length) return undefined;
    if (marker === 0xdb) {
      while (p < end) {
        const wide = bytes[p] >> 4, table = quant[bytes[p++] & 15] = new Int32Array(64);
        for (let i = 0; i < 64; i++) { table[i] = wide ? u16(p) : bytes[p]; p += wide ? 2 : 1; }
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        const kind = bytes[p++], counts = bytes.subarray(p, p + 16), total = counts.reduce((n, c) => n + c, 0);
        (kind >> 4 ? acTables : dcTables)[kind & 15] = huffman(counts, bytes.subarray(p + 16, p + 16 + total));
        p += 16 + total;
      }
    } else if (marker === 0xdd) restart = u16(p);
    // Adobe files may hold other color spaces.
    else if (marker === 0xee && bytes[p] === 0x41 && bytes[p + 11] !== 1) return undefined;
    else if (marker === 0xc0) {
      height = u16(p + 1); width = u16(p + 3);
      if (bytes[p] !== 8 || bytes[p + 5] !== 3 || !width || !height || width * height > 16_000_000) return undefined;
      parts = [0, 1, 2].map((i) => ({ id: bytes[p + 6 + i * 3], h: bytes[p + 7 + i * 3] >> 4, v: bytes[p + 7 + i * 3] & 15, q: bytes[p + 8 + i * 3], dc: 0, ac: 0, pred: 0, stride: 0, plane: work as unknown as Uint8Array }));
    } else if (marker >= 0xc1 && marker <= 0xcf) return undefined;
    else if (marker === 0xda) {
      if (parts.length !== 3 || bytes[p] !== 3) return undefined;
      for (let i = 0; i < 3; i++) {
        if (parts[i].id !== bytes[p + 1 + i * 2]) return undefined;
        parts[i].dc = bytes[p + 2 + i * 2] >> 4; parts[i].ac = bytes[p + 2 + i * 2] & 15;
      }
      pos = end;
      break;
    }
    pos = end;
  }
  const [luma, blue, red] = parts;
  if (luma.h !== 2 || luma.v !== 2 || blue.h !== 1 || blue.v !== 1 || red.h !== 1 || red.v !== 1) return undefined;
  if (parts.some((c) => !quant[c.q] || !dcTables[c.dc] || !acTables[c.ac])) return undefined;
  const across = Math.ceil(width / (8 * luma.h)), down = Math.ceil(height / (8 * luma.v));
  for (const c of parts) { c.stride = across * c.h * 8; c.plane = new Uint8Array(c.stride * down * c.v * 8); }

  let bits = 0, have = 0, bad = false;
  const fill = () => {
    while (have <= 24) {
      let b = pos < bytes.length ? bytes[pos] : 0xff;
      if (b === 0xff) { if (bytes[pos + 1] === 0) pos += 2; else { b = 0; missing += 8; } } else pos++;
      bits = (bits << 8) | b; have += 8;
    }
  };
  /** Bits made up after the end of the data. The last block may look at them but must not use them. */
  let missing = 0;
  const symbol = (t: Huffman): number => {
    if (have < 16) fill();
    const top = (bits >>> (have - 16)) & 0xffff, hit = t.fast[top >> (16 - FAST)];
    if (hit >= 0) { have -= hit >> 8; return hit & 255; }
    for (let length = FAST + 1; length <= 16; length++) {
      const code = top >> (16 - length);
      if (code <= t.max[length]) { have -= length; return t.values[t.offset[length] + code]; }
    }
    bad = true;
    return 0;
  };
  const value = (n: number): number => {
    if (!n) return 0;
    if (have < n) fill();
    have -= n;
    const v = (bits >>> have) & ((1 << n) - 1);
    return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
  };
  /** True when all data before the next marker was used: only the padding of the last byte is left, and that is all ones. */
  const ended = (): boolean => {
    const rest = have - missing;
    return rest >= 0 && rest < 8 && bytes[pos] === 0xff && ((bits >>> missing) & ((1 << rest) - 1)) === (1 << rest) - 1;
  };
  const block = new Int32Array(64);
  let left = restart, interval = 0;
  for (let my = 0; my < down; my++) for (let mx = 0; mx < across; mx++) {
    if (restart && !left--) {
      if (!ended() || bytes[pos + 1] !== 0xd0 + (interval++ & 7)) return undefined;
      pos += 2; bits = have = missing = 0; left = restart - 1;
      for (const c of parts) c.pred = 0;
    }
    for (const c of parts) {
      const q = quant[c.q], ac = acTables[c.ac], dc = dcTables[c.dc];
      for (let by = 0; by < c.v; by++) for (let bx = 0; bx < c.h; bx++) {
        c.pred += value(symbol(dc) & 15);
        const at = ((my * c.v + by) * c.stride + mx * c.h + bx) * 8;
        let flat = true;
        for (let k = 1; k < 64; k++) {
          const s = symbol(ac), size = s & 15;
          if (!size) { if (s !== 0xf0) break; k += 15; continue; }
          k += s >> 4;
          if (k > 63) { bad = true; break; }
          block[ZIGZAG[k]] = value(size) * q[k];
          flat = false;
        }
        if (bad || have < missing) return undefined;
        const first = c.pred * q[0];
        if (flat) {
          const level = clamp(((first + 4) >> 3) + 128);
          for (let row = 0, o = at; row < 8; row++, o += c.stride) c.plane.fill(level, o, o + 8);
        } else {
          block[0] = first;
          transform(block, c.plane, at, c.stride);
          block.fill(0);
        }
      }
    }
  }

  if (!ended() || bytes[pos + 1] !== 0xd9) return undefined;

  const data = new Uint8Array(width * height * 4), Y = luma.plane, B = blue.plane, R = red.plane;
  for (let y = 0, o = 0; y < height; y++) {
    const line = y * luma.stride, tint = (y >> 1) * blue.stride;
    for (let x = 0; x < width; x++, o += 4) {
      const l = Y[line + x], b = B[tint + (x >> 1)] - 128, r = R[tint + (x >> 1)] - 128;
      if (b | r) {
        data[o] = clamp(l + ((r * 5743 + 2048) >> 12));
        data[o + 1] = clamp(l - ((b * 1410 + r * 2925 + 2048) >> 12));
        data[o + 2] = clamp(l + ((b * 7258 + 2048) >> 12));
      } else data[o] = data[o + 1] = data[o + 2] = l;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}
