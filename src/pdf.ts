import { platform, type PdfJs } from './platform.ts';
import { fail } from './types.ts';

export type { Canvas } from './platform.ts';
import type { Canvas } from './platform.ts';

export interface PageText {
  text: string;
  printedNumber: number | null;
}

export function sha256(bytes: Uint8Array): Promise<string> {
  return platform().sha256(bytes);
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
  const lib = await platform().pdfjs();
  const task = lib.getDocument({
    data: new Uint8Array(bytes), // pdfjs takes ownership of the buffer
    ...platform().pdfjsOptions,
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

/** True when pages can be rendered here (Node: when @napi-rs/canvas loads). */
export function canRender(): boolean {
  return !platform().renderMissing();
}

/**
 * Render pages to canvases at `dpi`, one at a time; `fn` gets each canvas and a factory for scratch canvases.
 * Pixel count is capped so a huge page cannot exhaust memory.
 */
export async function renderPages(
  bytes: Uint8Array, file: string, indexes: number[], dpi: number,
  fn: (index: number, canvas: Canvas, make: (w: number, h: number) => Canvas, dpi: number) => Promise<void>,
): Promise<void> {
  const missing = platform().renderMissing();
  if (missing) fail('render_unavailable', missing);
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
      // The print intent: pages as they print (and export), drawn without requestAnimationFrame, which a browser pauses
      // in a hidden tab (reading PDFs there would stall). Node never uses it, so both draw the same pixels.
      await page.render({ canvasContext: context, viewport: vp, canvas: canvas as any, intent: 'print' }).promise;
      page.cleanup();
      await fn(i, canvas, make, scale * 72);
    }
  });
}
const MAX_PIXELS = 12_000_000;

/** Build one PDF from (source bytes, page index) pairs, in order. */
export async function writePdf(parts: { bytes: Uint8Array; file: string; index: number }[]): Promise<Uint8Array> {
  const { PDFDocument } = await platform().pdfLib();
  const out = await PDFDocument.create();
  const loaded = new Map<string, Awaited<ReturnType<typeof PDFDocument.load>>>();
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
