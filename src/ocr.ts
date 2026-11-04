// OCR for pages with no text layer, run on this machine: the Tesseract WASM build (tesseract.js-core) with English
// data from @tesseract.js-data/eng. Both are dependencies of papermatrix, and the website serves them as its own files.
// The platform hands over the engine and data (from disk in Node, from the site in a browser worker); nothing is fetched
// from elsewhere.
import { findPrintedNumber, type Canvas } from './pdf.ts';
import { platform } from './platform.ts';
import { fail } from './types.ts';

export interface OcrLine {
  text: string;
  /** 0..1, Tesseract's mean word confidence for the line. */
  confidence: number;
}
export interface OcrPage {
  lines: OcrLine[];
  /** 0..1, mean over words on the page; 0 when no words were found. */
  confidence: number;
  /** Degrees the page image was turned clockwise to read it upright. */
  rotation: 0 | 90 | 180 | 270;
  printedNumber: number | null;
}

/** Render resolution for OCR. */
export const OCR_DPI = 300;
/** Bump when the pipeline changes, so cached results are redone. */
export const OCR_ENGINE = 'tesseract-wasm-7/eng-4.0.0-best-int/prep-5/footer-1';
const INSTALL = 'npm install tesseract.js-core@7 @tesseract.js-data/eng@1';
// Tuned on a separate bench of synthetic scans, not on the agent-test sets. A light blur removes speckle; dividing by a
// heavily blurred copy evens out shadows and paper colour (flat-field correction); Tesseract then binarizes with
// Sauvola's local threshold, which copes with what is left of uneven light. Done in plain JS on raw pixels, not with
// canvas filters (Safari has none, and Skia's differ by version), so every runtime gives Tesseract the same bytes for
// the same rendered page.
const SMOOTH = 1.5;
const BACKGROUND = 40;

/** True unless OCR is turned off (PAPERMATRIX_OCR=off) or cannot run here. */
export function ocrAvailable(): boolean {
  return !platform().ocrMissing();
}

interface Engine {
  M: any;
  api: any;
}
let engine: Promise<Engine> | undefined;

function load(): Promise<Engine> {
  if (!ocrAvailable()) fail('ocr_unavailable', `OCR is off or its packages are missing. To read scanned pages on this machine: ${INSTALL}`);
  engine ??= (async () => {
    const { builds, data } = await platform().tesseract();
    let last: unknown;
    // Fastest build the runtime supports first.
    for (const build of builds) {
      try {
        const M = await build({ print: () => {}, printErr: () => {} });
        M.FS.writeFile('/eng.traineddata', data);
        const api = new M.TessBaseAPI();
        if (api.Init(null, 'eng', 1 /* LSTM only */) !== 0) throw new Error('Tesseract could not load eng.traineddata');
        api.SetVariable('thresholding_method', '2'); // Sauvola
        return { M, api };
      } catch (e) {
        last = e;
      }
    }
    throw last;
  })();
  engine.catch(() => (engine = undefined));
  return engine;
}

/** A grey image: one byte per pixel, row by row. */
interface Grey { w: number; h: number; d: Uint8Array }

/** The canvas in grey (Rec. 709 luminance, as CSS grayscale()). The only canvas call: reading its pixels. */
function greyOf(c: Canvas): Grey {
  const rgba: Uint8ClampedArray = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const d = new Uint8Array(c.width * c.height);
  for (let i = 0, j = 0; j < d.length; i += 4, j++) d[j] = Math.round(0.2126 * rgba[i]! + 0.7152 * rgba[i + 1]! + 0.0722 * rgba[i + 2]!);
  return { w: c.width, h: c.height, d };
}

/** Gaussian blur of standard deviation sigma (edges repeat the border pixel): an exact kernel when small, else three
 * box blurs. Only IEEE arithmetic in a fixed order (weights rounded, as Math.exp may differ in the last bit between
 * engines), so every runtime gets the same result. */
function blur(src: ArrayLike<number>, w: number, h: number, sigma: number): Float32Array {
  const a = Float32Array.from(src), b = new Float32Array(w * h);
  if (sigma <= 4) {
    const r = Math.ceil(sigma * 3), k = Float64Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)));
    const total = k.reduce((x, y) => x + y, 0);
    for (let i = 0; i < k.length; i++) k[i] = Math.round((k[i]! / total) * 1e6) / 1e6;
    rows(a, b, w, h, r, line => {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let j = 0; j < k.length; j++) sum += k[j]! * line[x + j]!;
        b[line.at0 + x] = sum;
      }
    });
    columns(b, a, w, h, k);
    return a;
  }
  // Box sizes whose three passes match the Gaussian's variance (Wells, 1986).
  let lo = Math.floor(Math.sqrt(4 * sigma * sigma + 1));
  if (lo % 2 === 0) lo--;
  const m = Math.round((12 * sigma * sigma - 3 * lo * lo - 12 * lo - 9) / (-4 * lo - 4));
  for (let pass = 0; pass < 3; pass++) {
    const r = ((pass < m ? lo : lo + 2) - 1) / 2, k = 1 / (2 * r + 1);
    rows(a, b, w, h, r, line => {
      let sum = 0;
      for (let i = 0; i <= 2 * r; i++) sum += line[i]!;
      for (let x = 0; x < w; x++) {
        b[line.at0 + x] = sum * k;
        sum += line[x + 2 * r + 1]! - line[x]!;
      }
    });
    boxColumns(b, a, w, h, r);
  }
  return a;
}

/** Each row of src, padded by r copies of its end pixels on both sides, handed to f (line[x + r] is pixel x). */
function rows(src: Float32Array, _dst: Float32Array, w: number, h: number, r: number, f: (line: Float32Array & { at0: number }) => void) {
  const line = Object.assign(new Float32Array(w + 2 * r + 1), { at0: 0 });
  for (let y = 0; y < h; y++) {
    const o = y * w;
    line.set(src.subarray(o, o + w), r);
    line.fill(src[o]!, 0, r);
    line.fill(src[o + w - 1]!, r + w, w + 2 * r + 1);
    line.at0 = o;
    f(line);
  }
}

/** Kernel k down the columns, a whole row at a time (cache-friendly). */
function columns(src: Float32Array, dst: Float32Array, w: number, h: number, k: Float64Array) {
  const r = (k.length - 1) / 2;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    dst.fill(0, o, o + w);
    for (let j = 0; j < k.length; j++) {
      const s = Math.min(h - 1, Math.max(0, y + j - r)) * w, kj = k[j]!;
      for (let x = 0; x < w; x++) dst[o + x]! += kj * src[s + x]!;
    }
  }
}

/** Running-mean box of radius r down the columns, a whole row at a time. */
function boxColumns(src: Float32Array, dst: Float32Array, w: number, h: number, r: number) {
  const sum = new Float64Array(w), k = 1 / (2 * r + 1), row = (y: number) => Math.min(h - 1, Math.max(0, y)) * w;
  for (let j = -r; j <= r; j++) {
    const s = row(j);
    for (let x = 0; x < w; x++) sum[x]! += src[s + x]!;
  }
  for (let y = 0; y < h; y++) {
    const o = y * w, add = row(y + r + 1), sub = row(y - r);
    for (let x = 0; x < w; x++) {
      dst[o + x] = sum[x]! * k;
      sum[x]! += src[add + x]! - src[sub + x]!;
    }
  }
}

/** Light blur divided by a heavy one: page / background, so paper is white and shadows and tints are gone. */
function flatten(g: Grey): Grey {
  const smooth = blur(g.d, g.w, g.h, SMOOTH), bg = blur(g.d, g.w, g.h, BACKGROUND);
  const d = new Uint8Array(g.d.length);
  for (let i = 0; i < d.length; i++) d[i] = bg[i]! > 0 ? Math.min(255, Math.round((255 * smooth[i]!) / bg[i]!)) : 0;
  return { w: g.w, h: g.h, d };
}

/** Turned clockwise by a multiple of 90 degrees (exact: pixels are only moved). */
function rotate(g: Grey, deg: OcrPage['rotation']): Grey {
  if (deg === 0) return g;
  const { w, h, d } = g, side = deg !== 180, W = side ? h : w, H = side ? w : h, out = new Uint8Array(d.length);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = deg === 90 ? y : deg === 180 ? w - 1 - x : w - 1 - y, sy = deg === 90 ? h - 1 - x : deg === 180 ? h - 1 - y : x;
      out[y * W + x] = d[sy * w + sx]!;
    }
  }
  return { w: W, h: H, d: out };
}

/** Sideways if ink changes more from column to column than from row to row (lines of text are horizontal bands). */
function looksSideways(src: Grey): boolean {
  // A quarter-size copy, sampled (as a bilinear resize does: thin strokes stay dark), then lightly blurred against speckle.
  const w = Math.max(1, Math.floor(src.w / 4)), h = Math.max(1, Math.floor(src.h / 4)), q = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (4 * y + 1) * src.w + 4 * x + 1;
      q[y * w + x] = (src.d[i]! + src.d[i + 1]! + src.d[i + src.w]! + src.d[i + src.w + 1]!) / 4;
    }
  }
  const d = blur(q, w, h, 1);
  let sum = 0;
  for (const v of d) sum += v;
  const mean = sum / (w * h);
  const rows = new Float64Array(h), cols = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[y * w + x]! < mean - 40) {
        rows[y]! += 1 / w;
        cols[x]! += 1 / h;
      }
    }
  }
  const jumps = (a: Float64Array) => {
    let s = 0;
    for (let i = 1; i < a.length; i++) s += (a[i]! - a[i - 1]!) ** 2;
    return s / Math.max(1, a.length - 1);
  };
  return jumps(cols) > jumps(rows);
}

/** Grey level below which the darkest 0.2% of pixels fall. */
function darkest(g: Grey): number {
  const hist = new Uint32Array(256);
  for (const v of g.d) hist[v]!++;
  let n = 0;
  for (let v = 0; v < 256; v++) if ((n += hist[v]!) >= g.d.length * 0.002) return v;
  return 255;
}

/** Auto-levels for faint or blurred strokes: darken everything that is not paper white until the darkest ink is near
 * black. Only used on a second try, because it also darkens the grain of noisy pages. Undefined when it would change
 * nothing much (the second try would read the same image). */
function stretch(g: Grey): Grey | undefined {
  const k = Math.min(3, Math.max(1, (255 - 40) / Math.max(1, 255 - darkest(g))));
  if (k < 1.2) return undefined;
  const d = new Uint8Array(g.d.length);
  for (let i = 0; i < d.length; i++) d[i] = 255 - Math.min(255, Math.round(k * (255 - g.d[i]!)));
  return { w: g.w, h: g.h, d };
}

/** Rows top..top+band of g at twice the size, each pixel doubled (glyph edges stay sharp; a smoothed enlargement made
 * Tesseract read a 2 as a 9). */
function enlarge(g: Grey, top: number, band: number): Grey {
  const W = g.w * 2, H = band * 2, d = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = (top + (y >> 1)) * g.w, o = y * W;
    for (let x = 0; x < W; x++) d[o + x] = g.d[row + (x >> 1)]!;
  }
  return { w: W, h: H, d };
}

interface TsvLine { words: string[]; confs: number[]; top: number; height: number }

/** Lines from Tesseract's TSV. Columns: level page block par line word left top width height conf text; 4 = line, 5 = word. */
function tsvLines(tsv: string, onWord?: (text: string, conf: number) => void): TsvLine[] {
  const lines = new Map<string, TsvLine>();
  for (const row of tsv.split('\n')) {
    const c = row.split('\t');
    if (c.length < 12) continue;
    const key = `${c[2]}.${c[3]}.${c[4]}`;
    if (c[0] === '4') lines.set(key, { words: [], confs: [], top: Number(c[7]), height: Number(c[9]) });
    else if (c[0] === '5' && c[11]!.trim()) {
      const l = lines.get(key), conf = Math.max(0, Number(c[10])) / 100;
      l?.words.push(c[11]!.trim());
      l?.confs.push(conf);
      onWord?.(c[11]!, conf);
    }
  }
  return [...lines.values()].filter(l => l.words.length);
}

type Item = { str: string; y: number };

/** A binary PGM (8-bit grey) file for Tesseract: no compression, so it is quick to make anywhere. */
function pgm(g: Grey): Uint8Array {
  const head = new TextEncoder().encode(`P5\n${g.w} ${g.h}\n255\n`);
  const out = new Uint8Array(head.length + g.d.length);
  out.set(head);
  out.set(g.d, head.length);
  return out;
}

function recognize(e: Engine, img: Grey, dpi: number, rotation: OcrPage['rotation']) {
  e.M.FS.writeFile('/input', pgm(img));
  e.api.SetImageFile(1, 0);
  e.api.Recognize(null);
  let score = 0;
  // Score real words only: a page read at the wrong angle yields a few junk marks with middling confidence.
  const out = tsvLines(String(e.api.GetTSVText(0)), (text, conf) => { if (/\p{L}{2,}/u.test(text)) score += conf; });
  e.api.Clear();
  const confs = out.flatMap(l => l.confs);
  const pt = 72 / dpi;
  return {
    lines: out.map(l => ({ text: l.words.join(' '), confidence: round(l.confs.reduce((a, b) => a + b, 0) / l.confs.length) })),
    confidence: confs.length ? round(confs.reduce((a, b) => a + b, 0) / confs.length) : 0,
    rotation,
    words: confs.length,
    score,
    img,
    items: out.map(l => ({ str: l.words.join(' '), y: (img.h - l.top - l.height) * pt })) as Item[],
  };
}

// Page numbers are small, and running-text OCR misreads them: "1/2" as "172" or "12", "2 of 2" as "20f2".
const NUMBER_CHARS = '0123456789/-Pagepgof. ';
const MARGIN = 0.12;

/** "20f2", "10of2", "Page20!3": "of" read as 0f/0t/!, spaces lost. Rewritten as "i of n", keeping i <= n. Stray marks
 * at either end ("4.", "of 4§") are dropped. */
function fixOf(str: string): string {
  str = str.trim().replace(/^[^\p{L}\p{N}-]+|[^\p{L}\p{N}-]+$/gu, '');
  const m = /^((?:page|pg\.?|p\.)?)(\d{1,4}?)(0?)[0oO][fFt!](\d{1,4})$/i.exec(str.replace(/\s+/g, ''));
  if (!m) return str;
  const n = Number(m[4]), long = Number(m[2]! + m[3]!), short = Number(m[2]);
  const i = m[3] && long <= n ? long : short;
  return i >= 1 && i <= n ? `${m[1] ? 'Page ' : ''}${i} of ${n}` : str;
}

const BARE = /^[-–—]?\s*(\d+)\s*[-–—]?$/;

/** The page number in these lines, by strength: from "Page i" or "i of n"; from a lone digit; from any bare number
 * (OCR makes "12" out of "1/2"). Page 0 does not exist, so it counts as nothing. */
function readNumber(items: Item[], height: number) {
  const fixed = items.map(i => ({ ...i, str: fixOf(i.str) }));
  const find = (keep: (s: string) => boolean) => {
    const n = findPrintedNumber(fixed.filter(i => keep(i.str.trim())), height);
    return n !== null && n >= 1 ? n : null;
  };
  return { worded: find(s => !BARE.test(s)), digit: find(s => BARE.exec(s)?.[1]?.length === 1), any: find(() => true) };
}

/**
 * Two reads of the margins: the full-page OCR, and an enlarged re-read limited to the characters page numbers use. The
 * re-read is better at "1/2" and "of", but turns specks into digits. So: a worded number ("Page i", "i of n") from either
 * read wins, the full-page read first; a lone digit needs the full-page read; a bare longer number needs both reads.
 * A missing number is better than a wrong one: ordering and matching pages trust it. Tuned on the OCR bench.
 */
function marginNumber(e: Engine, img: Grey, dpi: number, main: Item[]): number | null {
  const band = Math.round(img.h * MARGIN), pt = 72 / dpi, height = img.h * pt, k = 2;
  const m = readNumber(main, height);
  // A worded number read in running text was never wrong on the bench; skip the re-read (it costs about a second).
  if (m.worded !== null) return m.worded;
  const psm = e.api.GetPageSegMode();
  e.api.SetVariable('tessedit_char_whitelist', NUMBER_CHARS);
  e.api.SetPageSegMode(6); // a block of text
  const items: Item[] = [];
  try {
    for (const top of [img.h - band, 0]) {
      e.M.FS.writeFile('/input', pgm(enlarge(img, top, band)));
      e.api.SetImageFile(1, 0);
      e.api.Recognize(null);
      for (const l of tsvLines(String(e.api.GetTSVText(0)))) {
        items.push({ str: l.words.join(' '), y: (img.h - top - (l.top + l.height) / k) * pt });
      }
    }
  } finally {
    e.api.SetVariable('tessedit_char_whitelist', '');
    e.api.SetPageSegMode(psm);
    e.api.Clear();
  }
  const b = readNumber(items, height);
  if (b.worded !== null) return b.worded;
  if (m.digit !== null) return b.digit === null || b.digit === m.digit ? m.digit : null;
  return b.any !== null && b.any === m.any ? b.any : null;
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * OCR one rendered page, retrying only when a reading is weak: first upright (or at 90 and 270 degrees when the page
 * looks sideways), then with faint strokes darkened (also when nothing was read: a faint page can read as nothing at
 * all), then at the remaining angles. The reading with the most confidently read words wins. `make` is unused (the
 * image work is done on raw pixels) and kept for the platform interface.
 */
export async function ocrPage(src: Canvas, _make: unknown, dpi: number): Promise<OcrPage> {
  const e = await load();
  const grey = greyOf(src), flat = flatten(grey);
  let best: ReturnType<typeof recognize> | undefined;
  const run = (rotations: OcrPage['rotation'][], darken: boolean) => {
    for (const rot of rotations) {
      const img = darken ? stretch(rotate(flat, rot)) : rotate(flat, rot);
      if (!img) continue;
      const r = recognize(e, img, dpi, rot);
      if (!best || r.score > best.score) best = r;
    }
  };
  const first: OcrPage['rotation'][] = looksSideways(grey) ? [90, 270] : [0];
  run(first, false);
  if (best!.confidence < 0.8) run([best!.rotation], true);
  if (best!.words > 0 && best!.confidence < 0.5) run(([0, 90, 180, 270] as const).filter(r => !first.includes(r)), false);
  const { words: _w, score: _s, img, items, ...page } = best!;
  return { ...page, printedNumber: marginNumber(e, img, dpi, items) };
}

/** The exact bytes Tesseract gets for the first try and the darkened one (PGM), for comparing runtimes. */
export function ocrInput(src: Canvas, rotation: OcrPage['rotation'] = 0): { plain: Uint8Array; darkened?: Uint8Array } {
  const img = rotate(flatten(greyOf(src)), rotation), dark = stretch(img);
  return { plain: pgm(img), ...(dark && { darkened: pgm(dark) }) };
}
