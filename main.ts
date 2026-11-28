// png-squeeze: a lossless PNG re-encoder that writes each 1280x720 RGBA
// screenshot as the smallest PNG it can, in one run over a set of 8.
//
// What it does, per image:
//   1. Decode the input PNG (stored, colour type 6, unfiltered rows) to raw
//      RGBA pixels with node:zlib only.
//   2. Shrink the sample format before filtering: a palette (colour type 3
//      + tRNS) when the image holds at most 256 distinct colours, grey
//      (type 0) when every pixel is grey and opaque, grey+alpha (type 4)
//      when grey with varying alpha, RGB (type 2) when opaque, RGBA
//      (type 6) otherwise. A fully transparent pixel keeps its exact
//      colour: palette entries carry it, and the other types store it.
//   3. Try every fixed filter (None/Sub/Up/Paeth) on the samples and keep
//      the deflated stream that is smallest. A fixed filter wins here
//      because the screenshots hold large flat runs that per-row filtering
//      would break apart; the per-row minimum-sum choice scored worse on
//      every practice image. Candidates run in a fixed order and only a
//      strictly smaller result replaces the best, so the run is
//      deterministic.
//   4. Deflate the filtered bytes with zlib level 9, memLevel 9, and keep
//      the smallest of the default and filtered strategies.
//   5. Write IHDR, PLTE/tRNS when used, one IDAT with one zlib stream,
//      IEND — only the chunks the contest's decoder reads, bit depth 8,
//      no interlace.
//
// Determinism: every choice comes from the image bytes alone. No clock,
// no randomness, no environment read. The same input always writes the
// same bytes.
//
// Input: /input/<id>/image.png (or MAKEFUN_INPUT_DIR). Output:
// /output/<id>/image.png (or MAKEFUN_OUTPUT_DIR), creating each
// directory. The output folder is never deleted.

import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG's, ISO 3309) ----------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decoding (input is colour type 6, stored, unfiltered) ----------

function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  const idat = [];
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('ascii', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNG');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (colourType !== 6) throw new Error('input colour type is not 6');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rowLen = stride + 1;
  if (raw.length !== height * rowLen) throw new Error('inflated size mismatch');
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * rowLen];
    const row = raw.subarray(y * rowLen + 1, (y + 1) * rowLen);
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? out[x - 4] : 0;
      const b = prev[x];
      const c = x >= 4 ? prev[x - 4] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 0xff;
      }
      out[x] = v;
    }
    prev.set(out);
  }
  return { width, height, rgba };
}

// ---------- PNG filters ----------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filter one row of samples. `bpp` is the sample's bytes per pixel.
// Returns the filtered row (filter byte excluded) for the given filter type.
function filterRow(row, prev, bpp, type, out) {
  const n = row.length;
  if (type === 0) {
    out.set(row);
    return out;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else pred = paethPredictor(a, b, c);
    out[i] = (row[i] - pred) & 0xff;
  }
  return out;
}

// ---------- Sample-format reduction ----------

// Build the sample rows for the best colour type, from raw RGBA.
// Returns a list of variants to try (a palette image gets two: palette
// entries in first-seen order, and sorted by luminance, because a sorted
// palette lets the Up/Sub filters write tiny deltas along gradients).
// Each variant: { colourType, bpp, rows (Uint8Array per row), plte, trns }.
function reduceSamples(rgba, width, height) {
  const n = width * height;
  const colourToIndex = new Map();
  const palette = [];
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (colourToIndex.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!colourToIndex.has(key)) {
        colourToIndex.set(key, palette.length);
        palette.push([r, g, b, a]);
      }
    }
  }
  const stride = width;
  if (palette.length <= 256) {
    const orders = [
      palette,
      [...palette].sort((p, q) => (p[0] * 299 + p[1] * 587 + p[2] * 114) - (q[0] * 299 + q[1] * 587 + q[2] * 114)),
    ];
    const variants = [];
    for (const order of orders) {
      const indexOf = new Map();
      order.forEach((c, k) => indexOf.set((c[0] << 24) | (c[1] << 16) | (c[2] << 8) | c[3], k));
      const plte = new Uint8Array(order.length * 3);
      const trns = new Uint8Array(order.length);
      let needTrns = false;
      for (let k = 0; k < order.length; k++) {
        plte[k * 3] = order[k][0];
        plte[k * 3 + 1] = order[k][1];
        plte[k * 3 + 2] = order[k][2];
        trns[k] = order[k][3];
        if (order[k][3] !== 255) needTrns = true;
      }
      let trnsLen = needTrns ? order.length : 0;
      while (trnsLen > 0 && trns[trnsLen - 1] === 255) trnsLen--;
      const rows = [];
      for (let y = 0; y < height; y++) {
        const row = new Uint8Array(stride);
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
          row[x] = indexOf.get(key);
        }
        rows.push(row);
      }
      variants.push({ colourType: 3, bpp: 1, rows, plte, trns: trnsLen > 0 ? trns.subarray(0, trnsLen) : null });
    }
    return variants;
  }
  const rows = [];
  if (allGrey) {
    if (allOpaque) {
      for (let y = 0; y < height; y++) {
        const row = new Uint8Array(stride);
        for (let x = 0; x < width; x++) row[x] = rgba[(y * width + x) * 4];
        rows.push(row);
      }
      return [{ colourType: 0, bpp: 1, rows, plte: null, trns: null }];
    }
    for (let y = 0; y < height; y++) {
      const row = new Uint8Array(stride * 2);
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        row[x * 2] = rgba[i];
        row[x * 2 + 1] = rgba[i + 3];
      }
      rows.push(row);
    }
    return [{ colourType: 4, bpp: 2, rows, plte: null, trns: null }];
  }
  if (allOpaque) {
    for (let y = 0; y < height; y++) {
      const row = new Uint8Array(stride * 3);
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        row[x * 3] = rgba[i];
        row[x * 3 + 1] = rgba[i + 1];
        row[x * 3 + 2] = rgba[i + 2];
      }
      rows.push(row);
    }
    return [{ colourType: 2, bpp: 3, rows, plte: null, trns: null }];
  }
  for (let y = 0; y < height; y++) {
    rows.push(rgba.subarray(y * stride * 4, (y + 1) * stride * 4));
  }
  return [{ colourType: 6, bpp: 4, rows, plte: null, trns: null }];
}

// ---------- PNG writing ----------

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function encodePng(width, height, variants) {
  // Try every (sample variant x fixed filter) candidate, deflate each at
  // level 9, and keep the smallest. A fixed filter wins here because the
  // screenshots hold large flat runs that filtering would break apart;
  // the per-row minimum-sum choice scores worse on every practice image.
  // Candidates are tried in a fixed order and only a strictly smaller
  // result replaces the best, so the choice is deterministic.
  let bestVariant = null;
  let bestRaw = null;
  let bestDeflated = null;
  for (const variant of variants) {
    const { bpp, rows } = variant;
    const rowLen = width * bpp;
    const filtered = new Uint8Array(rowLen);
    for (const filterType of [0, 1, 2, 4]) {
      const raw = new Uint8Array(height * (rowLen + 1));
      let prev = null;
      for (let y = 0; y < height; y++) {
        filterRow(rows[y], prev, bpp, filterType, filtered);
        raw[y * (rowLen + 1)] = filterType;
        raw.set(filtered, y * (rowLen + 1) + 1);
        prev = rows[y];
      }
      const d = deflateSync(raw, { level: 9, memLevel: 9, strategy: 0 });
      if (bestDeflated === null || d.length < bestDeflated.length) {
        bestVariant = variant;
        bestRaw = raw;
        bestDeflated = d;
      }
    }
  }
  // The filtered strategy sometimes beats the default one on the winner.
  const alt = deflateSync(bestRaw, { level: 9, memLevel: 9, strategy: 1 });
  if (alt.length < bestDeflated.length) bestDeflated = alt;
  const { colourType, plte, trns } = bestVariant;
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', bestDeflated));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- main ----------

function processOne(inputPath, outputPath) {
  const { width, height, rgba } = decodePng(readFileSync(inputPath));
  const reduced = reduceSamples(rgba, width, height);
  const png = encodePng(width, height, reduced);
  writeFileSync(outputPath, png);
  return png.length;
}

const ids = readdirSync(INPUT_DIR).sort();
for (const id of ids) {
  const inFile = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  processOne(inFile, join(outDir, 'image.png'));
}
