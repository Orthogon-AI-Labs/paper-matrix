// What PaperMatrix needs from the machine it runs on. The core (ops, workspace, pdf, ocr) uses only this, so the CLI,
// the MCP server and the local UI (Node, platform-node.ts) and the website (browser, web.ts) share one core.

/** A 2D canvas: @napi-rs/canvas in Node, a DOM or Offscreen canvas in the browser. */
export interface Canvas {
  width: number;
  height: number;
  getContext(kind: '2d'): any;
}

export type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
export type PdfLib = typeof import('pdf-lib');

export interface Platform {
  name: 'node' | 'web';
  path: {
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    isAbsolute(p: string): boolean;
    dirname(p: string): string;
    basename(p: string): string;
  };
  /** Throws an error with code "ENOENT" when the file is not there. */
  readFile(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  /** Replaces the file whole: a reader never sees half a file. */
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  readdir(dir: string): Promise<{ name: string; file: boolean }[]>;
  mkdir(dir: string): Promise<void>;
  /** Run `fn` with nobody else changing the folder's workspace in between. */
  withLock<T>(dir: string, fn: () => Promise<T>): Promise<T>;
  sha256(bytes: Uint8Array): Promise<string>;
  /** Settings such as PAPERMATRIX_OCR (environment variables in Node). */
  setting(name: string): string | undefined;
  pdfjs(): Promise<PdfJs>;
  /** Where pdf.js finds its fonts and character maps (local files: nothing is fetched from elsewhere). */
  pdfjsOptions: Record<string, unknown>;
  pdfLib(): Promise<PdfLib>;
  /** Why pages cannot be rendered here, or undefined when they can. */
  renderMissing(): string | undefined;
  toPng(c: Canvas): Promise<Uint8Array>;
  /** Why OCR cannot run here, or undefined when it can. */
  ocrMissing(): string | undefined;
  /** OCR one rendered page (ocr.ts ocrPage, in this thread or a worker). */
  ocrPage(c: Canvas, make: (w: number, h: number) => Canvas, dpi: number): Promise<import('./ocr.ts').OcrPage>;
  /** The Tesseract module factory and English data, for ocr.ts where OCR runs. */
  tesseract(): Promise<{ builds: ((opts: object) => Promise<any>)[]; data: Uint8Array }>;
}

let current: Platform | undefined;

export function setPlatform(p: Platform): void {
  current = p;
}

export function platform(): Platform {
  if (!current) throw new Error('PaperMatrix has no platform: import "papermatrix" (Node) or the web entry first.');
  return current;
}

export const notFound = (e: unknown) => (e as { code?: string })?.code === 'ENOENT';
