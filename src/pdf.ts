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

/** Read the text of every page. Fails on encrypted or broken files. */
export async function readPdfText(bytes: Uint8Array, file: string): Promise<PageText[]> {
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
  } finally {
    await task.destroy();
  }
}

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
