import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { fail } from './types.ts';

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjsPromise: Promise<PdfJs> | undefined;

/** Load pdfjs once. It warns on load that the optional canvas package is absent; we only read text, so hide that. */
function pdfjs(): Promise<PdfJs> {
  pdfjsPromise ??= (async () => {
    const warn = console.warn;
    console.warn = (...a: unknown[]) => {
      if (typeof a[0] === 'string' && /napi-rs\/canvas|Cannot polyfill/.test(a[0])) return;
      warn(...a);
    };
    try {
      return await import('pdfjs-dist/legacy/build/pdf.mjs');
    } finally {
      console.warn = warn;
    }
  })();
  return pdfjsPromise;
}

// Local font and CMap data, so pdfjs reads from disk and never fetches.
const pdfjsDir = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const standardFontDataUrl = join(pdfjsDir, 'standard_fonts') + '/';
const cMapUrl = join(pdfjsDir, 'cmaps') + '/';

export interface PageText {
  text: string;
  printedNumber: number | null;
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const PAGE_WORD = /^(?:page|pg\.?|p\.)\s*(\d{1,4})(?:\s*(?:of|\/)\s*\d{1,4})?$/i;
const N_OF_M = /^(\d{1,4})\s*(?:of|\/)\s*\d{1,4}$/i;
const BARE = /^[-–—]?\s*(\d{1,4})\s*[-–—]?$/;

/** Find a page number printed in the top or bottom margin. Prefers "Page N" over bare digits, footer over header. */
export function findPrintedNumber(items: { str: string; y: number }[], height: number): number | null {
  const margin = height * 0.12;
  const zones = [items.filter(i => i.y <= margin), items.filter(i => i.y >= height - margin)];
  for (const re of [PAGE_WORD, N_OF_M, BARE]) {
    for (const zone of zones) {
      for (const i of zone) {
        const m = re.exec(i.str.trim());
        if (m) return Number(m[1]);
      }
    }
  }
  return null;
}

type PdfDoc = Awaited<ReturnType<PdfJs['getDocument']>['promise']>;

/** Open a PDF with pdfjs, run `fn`, and always free it. Fails on encrypted or broken files. */
async function withPdf<T>(bytes: Uint8Array, file: string, fn: (doc: PdfDoc) => Promise<T>): Promise<T> {
  const lib = await pdfjs();
  const task = lib.getDocument({
    data: new Uint8Array(bytes), // pdfjs takes ownership of the buffer
    useWorkerFetch: false,
    useWasm: false,
    disableFontFace: true,
    useSystemFonts: false,
    standardFontDataUrl,
    cMapUrl,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    await task.destroy();
    fail('pdf_unreadable', `${file}: ${(e as Error).message}`);
  }
  try {
    return await fn(doc);
  } finally {
    await task.destroy();
  }
}

/** Read the text of every page. Fails on encrypted or broken files. */
export function readPdfText(bytes: Uint8Array, file: string): Promise<PageText[]> {
  return withPdf(bytes, file, async doc => {
    const out: PageText[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const [, bottom = 0, , top = 0] = page.view;
      const items: { str: string; y: number }[] = [];
      let text = '';
      for (const it of content.items) {
        if (!('str' in it)) continue;
        text += it.str + (it.hasEOL ? '\n' : ' ');
        if (it.str.trim()) items.push({ str: it.str, y: (it.transform[5] as number) - bottom });
      }
      out.push({ text: text.replace(/[ \t]+/g, ' ').trim(), printedNumber: findPrintedNumber(items, top - bottom) });
      page.cleanup();
    }
    return out;
  });
}

/** A canvas from @napi-rs/canvas (a dependency of papermatrix, and an optional one of pdfjs-dist). */
export interface Canvas {
  width: number;
  height: number;
  getContext(kind: '2d'): any;
  toBuffer(mime: 'image/png'): Buffer;
}

/** True when @napi-rs/canvas can be loaded, so pages can be rendered. */
export function canRender(): boolean {
  try {
    createRequire(join(pdfjsDir, 'package.json'))('@napi-rs/canvas');
    return true;
  } catch {
    return false;
  }
}

/**
 * Render pages to canvases at `dpi`, one at a time; `fn` gets each canvas and a factory for scratch canvases.
 * Pixel count is capped so a huge page cannot exhaust memory.
 */
export async function renderPages(
  bytes: Uint8Array, file: string, indexes: number[], dpi: number,
  fn: (index: number, canvas: Canvas, make: (w: number, h: number) => Canvas, dpi: number) => Promise<void>,
): Promise<void> {
  if (!canRender()) fail('render_unavailable', 'Rendering needs the @napi-rs/canvas package (installed with papermatrix; its platform binary may be missing). Run: npm install @napi-rs/canvas');
  await withPdf(bytes, file, async doc => {
    const factory = doc.canvasFactory as { create(w: number, h: number): { canvas: Canvas; context: any } };
    const make = (w: number, h: number) => factory.create(w, h).canvas;
    for (const i of indexes) {
      if (i < 0 || i >= doc.numPages) fail('unknown_page', `${file} has no page ${i + 1}.`);
      const page = await doc.getPage(i + 1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(dpi / 72, Math.sqrt(MAX_PIXELS / (base.width * base.height)));
      const vp = page.getViewport({ scale });
      const { canvas, context } = factory.create(Math.ceil(vp.width), Math.ceil(vp.height));
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: context, viewport: vp, canvas: canvas as any }).promise;
      page.cleanup();
      await fn(i, canvas, make, scale * 72);
    }
  });
}
const MAX_PIXELS = 12_000_000;

/** Build one PDF from (source bytes, page index) pairs, in order. */
export async function writePdf(parts: { bytes: Uint8Array; file: string; index: number }[]): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  const loaded = new Map<string, PDFDocument>();
  for (const part of parts) {
    let src = loaded.get(part.file);
    if (!src) {
      try {
        src = await PDFDocument.load(part.bytes, { updateMetadata: false });
      } catch (e) {
        fail('pdf_unreadable', `${part.file}: ${(e as Error).message}`);
      }
      loaded.set(part.file, src);
    }
    const [copy] = await out.copyPages(src, [part.index]);
    out.addPage(copy!);
  }
  out.setProducer('PaperMatrix');
  out.setCreator('PaperMatrix');
  return out.save();
}
