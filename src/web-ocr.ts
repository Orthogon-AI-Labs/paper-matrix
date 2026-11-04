// The website's OCR worker (loaded by web/ocr-worker.js, which first loads the Tesseract engine script). Runs ocr.ts,
// the same pipeline as the CLI, on OffscreenCanvas, so reading a scan never freezes the page.
import { ocrPage } from './ocr.ts';
import { setPlatform, type Canvas, type Platform } from './platform.ts';

declare const TesseractCore: (opts: object) => Promise<unknown>;
const TESS = new URL('../vendor/tesseract/', import.meta.url);
const make = (w: number, h: number) => new OffscreenCanvas(w, h) as unknown as Canvas;
const notHere = (): never => {
  throw new Error('Not available in the OCR worker.');
};

setPlatform({
  name: 'web',
  ocrMissing: () => undefined,
  async tesseract() {
    // The English data ships gzipped (2.9 MB); the browser unzips it.
    const r = await fetch(new URL('eng.traineddata.gz', TESS));
    if (!r.ok || !r.body) throw new Error(`Could not load the OCR language data (${r.status}).`);
    const data = new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    return { builds: [opts => TesseractCore({ ...opts, locateFile: (f: string) => new URL(f, TESS).href })], data };
  },
  ocrPage: notHere, pdfjs: notHere, pdfLib: notHere, readFile: notHere, readText: notHere, writeFile: notHere,
  readdir: notHere, mkdir: notHere, withLock: notHere, sha256: notHere, toPng: notHere,
  setting: () => undefined, renderMissing: () => undefined, pdfjsOptions: {},
  path: { join: notHere, resolve: notHere, isAbsolute: notHere, dirname: notHere, basename: notHere },
} satisfies Platform);

/** One page: { id, bitmap, dpi } in, { id, page } or { id, error } out. */
export async function handle(e: MessageEvent<{ id: number; bitmap: ImageBitmap; dpi: number }>): Promise<void> {
  const { id, bitmap, dpi } = e.data;
  try {
    const c = make(bitmap.width, bitmap.height);
    c.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    postMessage({ id, page: await ocrPage(c, make, dpi) });
  } catch (err) {
    postMessage({ id, error: String((err as Error)?.message ?? err) });
  }
}
