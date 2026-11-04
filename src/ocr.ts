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
export const OCR_ENGINE = 'tesseract-wasm-7/eng-4.0.0-best-int/prep-4/footer-1';
const INSTALL = 'npm install tesseract.js-core@7 @tesseract.js-data/eng@1';
// Tuned on a separate bench of synthetic scans, not on the agent-test sets. A light blur removes speckle; dividing by a
// heavily blurred copy evens out shadows and paper colour (flat-field correction); Tesseract then binarizes with
// Sauvola's local threshold, which copes with what is left of uneven light.
const SMOOTH = 'grayscale(1) blur(1.5px)';
const BACKGROUND = 'grayscale(1) blur(40px) invert(1)';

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

/** Sideways if ink changes more from column to column than from row to row (lines of text are horizontal bands). */
function looksSideways(src: Canvas, make: (w: number, h: number) => Canvas): boolean {
  const w = Math.max(1, Math.round(src.width / 4)), h = Math.max(1, Math.round(src.height / 4));
  const c = make(w, h), x = c.getContext('2d');
  x.filter = 'grayscale(1) blur(1px)';
  x.drawImage(src, 0, 0, w, h);
  const d: Uint8ClampedArray = x.getImageData(0, 0, w, h).data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += d[i]!;
  const mean = sum / (w * h);
  const rows = new Float64Array(h), cols = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    for (let xx = 0; xx < w; xx++) {
      if (d[(y * w + xx) * 4]! < mean - 40) {
        rows[y]! += 1 / w;
        cols[xx]! += 1 / h;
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
function darkest(c: Canvas): number {
  const d: Uint8ClampedArray = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) hist[d[i]!]!++;
  let n = 0;
  for (let v = 0; v < 256; v++) if ((n += hist[v]!) >= c.width * c.height * 0.002) return v;
  return 255;
}

function prepare(src: Canvas, make: (w: number, h: number) => Canvas, rotation: number, stretch: boolean): Canvas {
  const turned = rotation % 180 !== 0;
  const w = turned ? src.height : src.width, h = turned ? src.width : src.height;
  const c = make(w, h), x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, w, h);
  x.translate(w / 2, h / 2);
  x.rotate((rotation * Math.PI) / 180);
  x.filter = SMOOTH;
  x.drawImage(src, -src.width / 2, -src.height / 2);
  // color-dodge computes page / background when the top layer is the inverted background.
  x.globalCompositeOperation = 'color-dodge';
  x.filter = BACKGROUND;
  x.drawImage(src, -src.width / 2, -src.height / 2);
  if (!stretch) return c;
  // Auto-levels for faint or blurred strokes: darken everything that is not paper white until the darkest ink is
  // near black. Only used on a second try, because it also darkens the grain of noisy pages.
  const k = Math.min(3, Math.max(1, (255 - 40) / Math.max(1, 255 - darkest(c))));
  if (k < 1.2) return c;
  const out = make(w, h), y = out.getContext('2d');
  y.filter = `invert(1) brightness(${k.toFixed(2)}) invert(1)`;
  y.drawImage(c, 0, 0);
  return out;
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

/** The canvas as a binary PGM (8-bit grey) file for Tesseract: no compression, so it is quick to make in Node and in a
 * browser worker alike. prepare() greyscales pages already; the weights are Leptonica's, as for a colour PNG. */
function pgm(c: Canvas): Uint8Array {
  const d: Uint8ClampedArray = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const head = new TextEncoder().encode(`P5\n${c.width} ${c.height}\n255\n`);
  const out = new Uint8Array(head.length + c.width * c.height);
  out.set(head);
  for (let i = 0, j = head.length; i < d.length; i += 4, j++) out[j] = Math.round(0.3 * d[i]! + 0.5 * d[i + 1]! + 0.2 * d[i + 2]!);
  return out;
}

function recognize(e: Engine, img: Canvas, dpi: number, rotation: OcrPage['rotation']) {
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
    items: out.map(l => ({ str: l.words.join(' '), y: (img.height - l.top - l.height) * pt })) as Item[],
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
function marginNumber(e: Engine, img: Canvas, make: (w: number, h: number) => Canvas, dpi: number, main: Item[]): number | null {
  const band = Math.round(img.height * MARGIN), pt = 72 / dpi, height = img.height * pt, k = 2;
  const m = readNumber(main, height);
  // A worded number read in running text was never wrong on the bench; skip the re-read (it costs about a second).
  if (m.worded !== null) return m.worded;
  const psm = e.api.GetPageSegMode();
  e.api.SetVariable('tessedit_char_whitelist', NUMBER_CHARS);
  e.api.SetPageSegMode(6); // a block of text
  const items: Item[] = [];
  try {
    for (const top of [img.height - band, 0]) {
      const c = make(img.width * k, band * k);
      c.getContext('2d').drawImage(img, 0, top, img.width, band, 0, 0, img.width * k, band * k);
      e.M.FS.writeFile('/input', pgm(c));
      e.api.SetImageFile(1, 0);
      e.api.Recognize(null);
      for (const l of tsvLines(String(e.api.GetTSVText(0)))) {
        items.push({ str: l.words.join(' '), y: (img.height - top - (l.top + l.height) / k) * pt });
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
 * looks sideways), then with faint strokes darkened, then at the remaining angles. The reading with the most
 * confidently read words wins.
 */
export async function ocrPage(src: Canvas, make: (w: number, h: number) => Canvas, dpi: number): Promise<OcrPage> {
  const e = await load();
  let best: ReturnType<typeof recognize> | undefined;
  const run = (rotations: OcrPage['rotation'][], stretch: boolean) => {
    for (const rot of rotations) {
      const r = recognize(e, prepare(src, make, rot, stretch), dpi, rot);
      if (!best || r.score > best.score) best = r;
    }
  };
  const first: OcrPage['rotation'][] = looksSideways(src, make) ? [90, 270] : [0];
  run(first, false);
  if (best!.words > 0 && best!.confidence < 0.8) run([best!.rotation], true);
  if (best!.words > 0 && best!.confidence < 0.5) run(([0, 90, 180, 270] as const).filter(r => !first.includes(r)), false);
  const { words: _w, score: _s, img, items, ...page } = best!;
  return { ...page, printedNumber: marginNumber(e, img, make, dpi, items) };
}
