// OCR for pages with no text layer, run on this machine: the Tesseract WASM build (tesseract.js-core) with English
// data from @tesseract.js-data/eng. Both are dependencies of papermatrix. Language data is read from disk; nothing is fetched.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { findPrintedNumber, type Canvas } from './pdf.ts';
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
export const OCR_ENGINE = 'tesseract-wasm-7/eng-4.0.0-best-int/prep-4';
const INSTALL = 'npm install tesseract.js-core@7 @tesseract.js-data/eng@1';
// Tuned on a separate bench of synthetic scans, not on the agent-test sets. A light blur removes speckle; dividing by a
// heavily blurred copy evens out shadows and paper colour (flat-field correction); Tesseract then binarizes with
// Sauvola's local threshold, which copes with what is left of uneven light.
const SMOOTH = 'grayscale(1) blur(1.5px)';
const BACKGROUND = 'grayscale(1) blur(40px) invert(1)';

const req = createRequire(import.meta.url);

/** True unless PAPERMATRIX_OCR=off or the OCR packages are not installed. */
export function ocrAvailable(): boolean {
  if (process.env.PAPERMATRIX_OCR === 'off') return false;
  try {
    req.resolve('tesseract.js-core/package.json');
    req.resolve('@tesseract.js-data/eng/package.json');
    return true;
  } catch {
    return false;
  }
}

interface Engine {
  M: any;
  api: any;
}
let engine: Promise<Engine> | undefined;

function load(): Promise<Engine> {
  if (!ocrAvailable()) fail('ocr_unavailable', `OCR is off or its packages are missing. To read scanned pages on this machine: ${INSTALL}`);
  engine ??= (async () => {
    const core = dirname(req.resolve('tesseract.js-core/package.json'));
    const data = gunzipSync(readFileSync(join(dirname(req.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int', 'eng.traineddata.gz')));
    let last: unknown;
    // Fastest build the runtime supports first.
    for (const build of ['tesseract-core-relaxedsimd-lstm', 'tesseract-core-simd-lstm', 'tesseract-core-lstm']) {
      try {
        const M = await req(join(core, build))({ print: () => {}, printErr: () => {} });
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

function recognize(e: Engine, img: Canvas, dpi: number, rotation: OcrPage['rotation']): OcrPage & { words: number; score: number } {
  e.M.FS.writeFile('/input', img.toBuffer('image/png'));
  e.api.SetImageFile(1, 0);
  e.api.Recognize(null);
  // TSV columns: level page block par line word left top width height conf text. Level 4 = line, 5 = word.
  const lines = new Map<string, { words: string[]; confs: number[]; top: number; height: number }>();
  let score = 0;
  for (const row of String(e.api.GetTSVText(0)).split('\n')) {
    const c = row.split('\t');
    if (c.length < 12) continue;
    const key = `${c[2]}.${c[3]}.${c[4]}`;
    if (c[0] === '4') lines.set(key, { words: [], confs: [], top: Number(c[7]), height: Number(c[9]) });
    else if (c[0] === '5' && c[11]!.trim()) {
      const l = lines.get(key);
      l?.words.push(c[11]!.trim());
      l?.confs.push(Math.max(0, Number(c[10])) / 100);
      // Score real words only: a page read at the wrong angle yields a few junk marks with middling confidence.
      if (/\p{L}{2,}/u.test(c[11]!)) score += Math.max(0, Number(c[10])) / 100;
    }
  }
  e.api.Clear();
  const out = [...lines.values()].filter(l => l.words.length);
  const confs = out.flatMap(l => l.confs);
  const pt = 72 / dpi;
  const items = out.map(l => ({ str: l.words.join(' '), y: (img.height - l.top - l.height) * pt }));
  return {
    lines: out.map(l => ({ text: l.words.join(' '), confidence: round(l.confs.reduce((a, b) => a + b, 0) / l.confs.length) })),
    confidence: confs.length ? round(confs.reduce((a, b) => a + b, 0) / confs.length) : 0,
    rotation,
    printedNumber: findPrintedNumber(items, img.height * pt),
    words: confs.length,
    score,
  };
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
  const { words: _w, score: _s, ...page } = best!;
  return page;
}
