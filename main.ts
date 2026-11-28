// png-squeeze: a small lossless PNG re-compressor, written from scratch.
//
// Reads /input/<id>/image.png (1280x720 RGBA screenshots) and writes the
// smallest lossless PNG it can find for each one to /output/<id>/image.png.
//
// Approach, per image:
//   1. Decode the input PNG (own decoder: bit depth 8, colour types
//      0/2/3/4/6, all five row filters).
//   2. Pick the cheapest colour representation that is still exact:
//      palette (<=256 distinct RGBA colours, tRNS when alpha varies),
//      grey, grey+alpha, RGB, or RGBA.
//   3. Try several filter plans (adaptive per-row choice, fixed Paeth,
//      fixed Sub, fixed Up, fixed None, adaptive with a squared cost),
//      deflate each at level 6, keep the smallest, and re-deflate the
//      winner at level 9.
//   4. Emit only IHDR / PLTE / tRNS / IDAT / IEND with correct CRCs.
//
// Everything is deterministic: fixed candidate order, fixed tie-breaks,
// no clock, no environment, no randomness.

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

const WIDTH = 1280;
const HEIGHT = 720;
const MAX_OUT = 4194304;

// ---------------------------------------------------------------- CRC32

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------- PNG decode

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface Decoded {
  width: number;
  height: number;
  // Always expanded to RGBA, 4 bytes per pixel, row-major.
  rgba: Buffer;
}

function decodePng(buf: Buffer): Decoded {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("not a PNG");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error("unsupported PNG");
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : colourType === 6 ? 4 : 0;
  if (channels === 0) throw new Error("unsupported colour type");
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = Buffer.alloc(width * height * 4);
  const prev = Buffer.alloc(stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const cur = Buffer.alloc(stride);
    const bpp = channels;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[x] = v;
    }
    // Expand the row to RGBA.
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 6) {
        rgba[o] = cur[x * 4];
        rgba[o + 1] = cur[x * 4 + 1];
        rgba[o + 2] = cur[x * 4 + 2];
        rgba[o + 3] = cur[x * 4 + 3];
      } else if (colourType === 2) {
        rgba[o] = cur[x * 3];
        rgba[o + 1] = cur[x * 3 + 1];
        rgba[o + 2] = cur[x * 3 + 2];
        rgba[o + 3] = 255;
      } else if (colourType === 0) {
        const g = cur[x];
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = 255;
      } else if (colourType === 4) {
        const g = cur[x * 2];
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = cur[x * 2 + 1];
      } else if (colourType === 3) {
        const idx = cur[x] * 3;
        rgba[o] = palette ? palette[idx] : 0;
        rgba[o + 1] = palette ? palette[idx + 1] : 0;
        rgba[o + 2] = palette ? palette[idx + 2] : 0;
        rgba[o + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filters

// Filter one row with the given filter type into `out` (length stride+1,
// out[0] is the filter byte). `prev` is the previous raw row (zeros for
// the first row).
function filterRow(
  row: Buffer,
  prev: Buffer,
  bpp: number,
  filter: number,
  out: Buffer,
): void {
  out[0] = filter;
  const n = row.length;
  if (filter === 0) {
    row.copy(out, 1);
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev[x];
    const c = x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[x + 1] = (row[x] - pred) & 0xff;
  }
}

// Cost of a filtered row: sum of |signed byte| values. Zeros are free,
// small residuals cheap -- a good proxy for deflate size.
function rowCostAbs(filtered: Buffer): number {
  let s = 0;
  for (let i = 1; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Squared variant: punishes large residuals more, favours smooth rows.
function rowCostSq(filtered: Buffer): number {
  let s = 0;
  for (let i = 1; i < filtered.length; i++) {
    const v = filtered[i];
    const d = v < 128 ? v : 256 - v;
    s += d * d;
  }
  return s;
}

// Bit-cost table: approximate Huffman cost of a residual byte, from its
// magnitude. Zero is free, tiny residuals cost ~2 bits, large ones ~9.
const BIT_COST: Uint8Array = (() => {
  const t = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const d = v < 128 ? v : 256 - v;
    t[v] = d === 0 ? 0 : 2 + Math.floor(Math.log2(d));
  }
  return t;
})();

function rowCostBits(filtered: Buffer): number {
  let s = 0;
  for (let i = 1; i < filtered.length; i++) s += BIT_COST[filtered[i]];
  return s;
}

// Pick the best filter for one row in a single pass: compute all five
// residuals per byte and accumulate each filter's cost, then the caller
// writes the winner with one filterRow call. Two passes over the row
// instead of five.
function bestFilterForRow(
  row: Buffer,
  prev: Buffer,
  bpp: number,
  useBits: boolean,
): number {
  let c0 = 0;
  let c1 = 0;
  let c2 = 0;
  let c3 = 0;
  let c4 = 0;
  const n = row.length;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev[x];
    const cc = x >= bpp ? prev[x - bpp] : 0;
    const v = row[x];
    const r0 = v;
    const r1 = (v - a) & 0xff;
    const r2 = (v - b) & 0xff;
    const r3 = (v - ((a + b) >> 1)) & 0xff;
    const r4 = (v - paeth(a, b, cc)) & 0xff;
    if (useBits) {
      c0 += BIT_COST[r0];
      c1 += BIT_COST[r1];
      c2 += BIT_COST[r2];
      c3 += BIT_COST[r3];
      c4 += BIT_COST[r4];
    } else {
      c0 += r0 < 128 ? r0 : 256 - r0;
      c1 += r1 < 128 ? r1 : 256 - r1;
      c2 += r2 < 128 ? r2 : 256 - r2;
      c3 += r3 < 128 ? r3 : 256 - r3;
      c4 += r4 < 128 ? r4 : 256 - r4;
    }
  }
  let best = 0;
  let bestCost = c0;
  if (c1 < bestCost) {
    best = 1;
    bestCost = c1;
  }
  if (c2 < bestCost) {
    best = 2;
    bestCost = c2;
  }
  if (c3 < bestCost) {
    best = 3;
    bestCost = c3;
  }
  if (c4 < bestCost) best = 4;
  return best;
}

// Build a fully filtered image for one plan.
// plan: 0 = adaptive min-abs, 1 = fixed Paeth, 2 = fixed Sub,
//       3 = fixed Up, 4 = fixed None, 5 = adaptive min-squared,
//       6 = adaptive min-abs over None/Sub/Paeth only,
//       7 = adaptive min bit-cost.
function applyPlan(rows: Buffer[], bpp: number, plan: number): Buffer {
  const stride = rows[0].length;
  const out = Buffer.alloc(rows.length * (stride + 1));
  const prev = Buffer.alloc(stride);
  const tmp = Buffer.alloc(stride + 1);
  let dst = 0;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (plan === 1 || plan === 2 || plan === 3 || plan === 4) {
      const f = plan === 1 ? 4 : plan === 2 ? 1 : plan === 3 ? 2 : 0;
      filterRow(row, prev, bpp, f, tmp);
    } else if (plan === 0 || plan === 7) {
      const f = bestFilterForRow(row, prev, bpp, plan === 7);
      filterRow(row, prev, bpp, f, tmp);
    } else {
      // Plans 5 and 6 (kept for reference): try every filter, keep the
      // cheapest by the plan's cost.
      const filters = plan === 6 ? [0, 1, 4] : [0, 1, 2, 3, 4];
      const tmp2 = Buffer.alloc(stride + 1);
      let bestCost = Infinity;
      for (const f of filters) {
        filterRow(row, prev, bpp, f, tmp2);
        const cost = plan === 5 ? rowCostSq(tmp2) : rowCostAbs(tmp2);
        if (cost < bestCost) {
          bestCost = cost;
          tmp.set(tmp2);
        }
      }
    }
    tmp.copy(out, dst);
    dst += stride + 1;
    prev.set(row);
  }
  return out;
}

// ---------------------------------------------------------------- Encode

interface Encoded {
  bytes: Buffer;
}

function encodePng(
  width: number,
  height: number,
  colourType: number,
  rows: Buffer[],
  palette: Buffer | null,
  trns: Buffer | null,
): Encoded {
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  // Six plans: the squared-cost and restricted adaptive plans almost
  // never beat min-abs / min-bits, and each adaptive plan costs five
  // filter passes per row, so they are dropped to hold the 60 s budget.
  const plans = [0, 1, 2, 3, 4, 7];
  // Rank plans by a level-6 deflate: cheaper proxies (per-byte bit cost,
  // level-1 deflate) mis-rank close plans on these images, so the full
  // level-6 ranking stays despite the extra work.
  const ranked: { filtered: Buffer; size6: number }[] = [];
  for (const plan of plans) {
    const filtered = applyPlan(rows, bpp, plan);
    const comp = zlib.deflateSync(filtered, { level: 6, memLevel: 9 });
    ranked.push({ filtered, size6: comp.length });
  }
  ranked.sort((a, b) => a.size6 - b.size6);
  // Deflate the two best at level 9 (default strategy, plus Z_FILTERED
  // for the best one).
  const shortlist = ranked.slice(0, 2);
  let bestFinal: Buffer | null = null;
  const tryDeflate = (filtered: Buffer, strategy: number): void => {
    const comp = zlib.deflateSync(filtered, { level: 9, memLevel: 9, strategy });
    if (!bestFinal || comp.length < bestFinal.length) bestFinal = comp;
  };
  tryDeflate(shortlist[0].filtered, zlib.constants.Z_DEFAULT_STRATEGY);
  if (shortlist.length > 1) tryDeflate(shortlist[1].filtered, zlib.constants.Z_DEFAULT_STRATEGY);
  tryDeflate(shortlist[0].filtered, zlib.constants.Z_FILTERED);
  const final = bestFinal as Buffer;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  if (palette) parts.push(chunk("PLTE", palette));
  if (trns) parts.push(chunk("tRNS", trns));
  parts.push(chunk("IDAT", final));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return { bytes: Buffer.concat(parts) };
}

// ---------------------------------------------------------------- Per image

function compressImage(dec: Decoded): Buffer {
  const { width, height, rgba } = dec;
  const npix = width * height;
  // Analyse: alpha, greyness, distinct colours.
  let allOpaque = true;
  let allGrey = true;
  const colourSet = new Set<number>();
  const colourCount = new Map<number, number>();
  let tooMany = false;
  for (let i = 0; i < npix; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (!tooMany) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      colourSet.add(key);
      colourCount.set(key, (colourCount.get(key) || 0) + 1);
      if (colourSet.size > 256) tooMany = true;
    }
  }

  let best: Buffer | null = null;

  const consider = (candidate: Buffer) => {
    if (!best || candidate.length < best.length) best = candidate;
  };

  if (!tooMany) {
    // Palette image: at most 256 distinct RGBA colours. Palette order
    // changes the index stream, so try several orders and keep the best.
    const firstSeen = [...colourSet];
    const lum = (c: number): number =>
      299 * ((c >>> 24) & 0xff) + 587 * ((c >>> 16) & 0xff) + 114 * ((c >>> 8) & 0xff);
    const orderings: number[][] = [
      firstSeen,
      [...firstSeen].sort((a, b) => a - b),
      [...firstSeen].sort((a, b) => lum(a) - lum(b)),
      [...firstSeen].sort((a, b) => (colourCount.get(b) as number) - (colourCount.get(a) as number)),
    ];
    for (const colours of orderings) {
      const indexOf = new Map<number, number>();
      colours.forEach((c, i) => indexOf.set(c, i));
      const palette = Buffer.alloc(colours.length * 3);
      const alphas: number[] = [];
      let maxAlphaIdx = -1;
      colours.forEach((c, i) => {
        palette[i * 3] = (c >>> 24) & 0xff;
        palette[i * 3 + 1] = (c >>> 16) & 0xff;
        palette[i * 3 + 2] = (c >>> 8) & 0xff;
        const a = c & 0xff;
        alphas.push(a);
        if (a !== 255) maxAlphaIdx = i;
      });
      const rows: Buffer[] = [];
      for (let y = 0; y < height; y++) {
        const row = Buffer.alloc(width);
        for (let x = 0; x < width; x++) {
          const o = (y * width + x) * 4;
          const key = (rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3];
          row[x] = indexOf.get(key) as number;
        }
        rows.push(row);
      }
      const trns = maxAlphaIdx >= 0 ? Buffer.from(alphas.slice(0, maxAlphaIdx + 1)) : null;
      consider(encodePng(width, height, 3, rows, palette, trns).bytes);
    }
  }

  // Representation choice, from what the practice set shows: the
  // cheapest representation for each image kind wins by a wide margin,
  // so losing ones are skipped outright to hold the 60 s budget.
  //   palette (<=256 colours, not grey) beats RGB/RGBA by 25%+;
  //   grey beats RGB/RGBA by 23%+ (palette is close, so both stay);
  //   RGB beats RGBA by 6%+ on opaque non-grey images.
  // Palette encodings are tried first (all four orders), then grey.
  if (!tooMany && !allGrey) {
    // Palette only (see the orderings loop above).
    return best as Buffer;
  }

  if (allGrey) {
    if (allOpaque) {
      const rows: Buffer[] = [];
      for (let y = 0; y < height; y++) {
        const row = Buffer.alloc(width);
        for (let x = 0; x < width; x++) row[x] = rgba[(y * width + x) * 4];
        rows.push(row);
      }
      consider(encodePng(width, height, 0, rows, null, null).bytes);
    } else {
      const rows: Buffer[] = [];
      for (let y = 0; y < height; y++) {
        const row = Buffer.alloc(width * 2);
        for (let x = 0; x < width; x++) {
          const o = (y * width + x) * 4;
          row[x * 2] = rgba[o];
          row[x * 2 + 1] = rgba[o + 3];
        }
        rows.push(row);
      }
      consider(encodePng(width, height, 4, rows, null, null).bytes);
    }
    return best as Buffer;
  }

  if (allOpaque) {
    const rows: Buffer[] = [];
    for (let y = 0; y < height; y++) {
      const row = Buffer.alloc(width * 3);
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        row[x * 3] = rgba[o];
        row[x * 3 + 1] = rgba[o + 1];
        row[x * 3 + 2] = rgba[o + 2];
      }
      rows.push(row);
    }
    consider(encodePng(width, height, 2, rows, null, null).bytes);
    return best as Buffer;
  }

  // Full RGBA fallback (always valid).
  {
    const rows: Buffer[] = [];
    for (let y = 0; y < height; y++) {
      rows.push(Buffer.from(rgba.subarray(y * width * 4, (y + 1) * width * 4)));
    }
    consider(encodePng(width, height, 6, rows, null, null).bytes);
  }

  return best as Buffer;
}

// ---------------------------------------------------------------- Main

function main(): void {
  // The harness hands the directories over in the environment (the
  // process driver uses temp dirs); the container mounts them at
  // /input and /output. The paths never change the output bytes.
  const inputRoot = process.env.MAKEFUN_INPUT_DIR || "/input";
  const outputRoot = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const ids = fs
    .readdirSync(inputRoot)
    .filter((d) => fs.statSync(path.join(inputRoot, d)).isDirectory())
    .sort();
  for (const id of ids) {
    const inFile = path.join(inputRoot, id, "image.png");
    if (!fs.existsSync(inFile)) continue;
    const dec = decodePng(fs.readFileSync(inFile));
    const out = compressImage(dec);
    if (out.length > MAX_OUT) throw new Error(`${id}: output ${out.length} exceeds 4 MiB`);
    const outDir = path.join(outputRoot, id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "image.png"), out);
  }
}

main();
