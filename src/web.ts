// The website's platform: PaperMatrix running in a browser tab. Files are read and written in the browser, either in a
// folder the person picks (File System Access: Chrome, Edge) or in this tab's memory (every browser; "Save progress"
// downloads the workspace). Nothing is uploaded: the site has no server to send files to, and its Content Security
// Policy allows connections to its own address only. pdf.js, pdf-lib and Tesseract are the site's own files.
import { setPlatform, type Canvas, type Platform } from './platform.ts';
import { addStarters } from './starters.ts';
import type { OcrPage as OcrPageResult } from './ocr.ts';
import { fail } from './types.ts';

const VENDOR = new URL('../vendor/', import.meta.url);
const enoent = (p: string) => Object.assign(new Error(`No such file: ${p}`), { code: 'ENOENT' });

// ---------- paths: one folder, "/" ----------

function norm(p: string): string {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') out.pop();
    else out.push(s);
  }
  return '/' + out.join('/');
}
const path: Platform['path'] = {
  join: (...ps) => norm(ps.join('/')),
  resolve: (...ps) => norm(ps.reduce((r, p) => (p.startsWith('/') ? p : `${r}/${p}`), '/')),
  isAbsolute: p => p.startsWith('/'),
  dirname: p => norm(`${p}/..`),
  basename: p => p.split('/').filter(Boolean).pop() ?? '',
};
const parts = (p: string) => norm(p).split('/').filter(Boolean);

// ---------- where files live ----------

export interface Store {
  kind: 'folder' | 'memory';
  /** The folder's name, or "this tab". */
  name: string;
  read(p: string): Promise<Uint8Array>;
  write(p: string, data: Uint8Array): Promise<void>;
  list(dir: string): Promise<{ name: string; file: boolean }[]>;
  mkdir(dir: string): Promise<void>;
  remove(p: string): Promise<void>;
}

function memoryStore(): Store {
  const files = new Map<string, Uint8Array>(), dirs = new Set(['/']);
  return {
    kind: 'memory', name: 'this tab',
    async read(p) {
      const f = files.get(norm(p));
      if (!f) throw enoent(p);
      return f.slice();
    },
    async write(p, data) {
      if (!dirs.has(path.dirname(p))) throw enoent(path.dirname(p));
      files.set(norm(p), data.slice());
    },
    async list(dir) {
      const d = norm(dir), pre = d === '/' ? '/' : `${d}/`;
      const out = new Map<string, boolean>();
      for (const k of [...files.keys(), ...dirs]) {
        if (k === d || !k.startsWith(pre)) continue;
        const [first, ...rest] = k.slice(pre.length).split('/');
        out.set(first!, (out.get(first!) ?? false) || (!rest.length && files.has(k)));
      }
      return [...out].map(([name, file]) => ({ name, file }));
    },
    async mkdir(dir) {
      let cur = '';
      for (const s of parts(dir)) dirs.add((cur += `/${s}`));
    },
    async remove(p) {
      files.delete(norm(p));
    },
  };
}

type Dir = FileSystemDirectoryHandle;
function folderStore(root: Dir): Store {
  const walk = async (segs: string[], create: boolean) => {
    let d = root;
    for (const s of segs) d = await d.getDirectoryHandle(s, { create });
    return d;
  };
  const notFound = (e: unknown, p: string) => {
    const n = (e as DOMException)?.name;
    return n === 'NotFoundError' || n === 'TypeMismatchError' ? enoent(p) : e;
  };
  const fileHandle = async (p: string, create = false) => {
    const segs = parts(p), name = segs.pop();
    if (!name) throw enoent(p);
    try {
      return await (await walk(segs, create)).getFileHandle(name, { create });
    } catch (e) {
      throw notFound(e, p);
    }
  };
  return {
    kind: 'folder', name: root.name,
    async read(p) {
      return new Uint8Array(await (await (await fileHandle(p)).getFile()).arrayBuffer());
    },
    async write(p, data) {
      // A writable stream writes to a swap file and replaces the file on close: a reader never sees half a file.
      const w = await (await fileHandle(p, true)).createWritable();
      await w.write(data as Uint8Array<ArrayBuffer>);
      await w.close();
    },
    async list(dir) {
      let d: Dir;
      try {
        d = await walk(parts(dir), false);
      } catch (e) {
        throw notFound(e, dir);
      }
      const out: { name: string; file: boolean }[] = [];
      for await (const [name, h] of (d as unknown as AsyncIterable<[string, FileSystemHandle]>)) out.push({ name, file: h.kind === 'file' });
      return out;
    },
    async mkdir(dir) {
      await walk(parts(dir), true);
    },
    async remove(p) {
      const segs = parts(p), name = segs.pop()!;
      await (await walk(segs, false)).removeEntry(name).catch(() => {});
    },
  };
}

let store: Store | undefined;
const s = () => store ?? fail('no_folder', 'Choose a folder or add PDFs first.');

// ---------- the lock ----------

let chain: Promise<unknown> = Promise.resolve();
const LOCK = '/.papermatrix.lock', LOCK_WAIT_MS = 10_000, LOCK_STALE_MS = 60_000;

/** In a folder, the CLI or an agent may be changing the same workspace: honour its lock file and hold one ourselves.
 * The browser cannot create a file exclusively, so this re-reads after writing; the CLI's lock is exclusive. */
async function folderLock<T>(fn: () => Promise<T>): Promise<T> {
  const st = s(), mine = JSON.stringify({ pid: 0, at: Date.now(), id: crypto.randomUUID(), by: 'browser' });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    let held: { at?: number } | undefined;
    try {
      held = JSON.parse(new TextDecoder().decode(await st.read(LOCK)));
    } catch (e) {
      if ((e as { code?: string }).code !== 'ENOENT') held = {}; // being written: wait
    }
    if (held?.at && Date.now() - held.at > LOCK_STALE_MS) await st.remove(LOCK);
    else if (!held) {
      await st.write(LOCK, new TextEncoder().encode(mine));
      if (new TextDecoder().decode(await st.read(LOCK).catch(() => new Uint8Array())) === mine) break;
    }
    if (Date.now() > deadline) fail('busy', 'Another change to this folder is in progress (.papermatrix.lock). Try again.');
    await new Promise(r => setTimeout(r, wait + Math.random() * wait));
  }
  try {
    return await fn();
  } finally {
    if (new TextDecoder().decode(await st.read(LOCK).catch(() => new Uint8Array())) === mine) await st.remove(LOCK);
  }
}

function withLock<T>(_dir: string, fn: () => Promise<T>): Promise<T> {
  const run = chain.then(() => (s().kind === 'folder' ? folderLock(fn) : fn()));
  chain = run.catch(() => {});
  return run;
}

// ---------- OCR in a worker, so the page never freezes ----------

let worker: Worker | undefined, seq = 0;
const waiting = new Map<number, { ok: (p: OcrPageResult) => void; no: (e: Error) => void }>();
const ocrListeners = new Set<(done: number) => void>();
let ocrDone = 0;

function ocrWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('../ocr-worker.js', import.meta.url));
  worker.onmessage = (e: MessageEvent<{ id: number; page?: OcrPageResult; error?: string }>) => {
    const w = waiting.get(e.data.id);
    waiting.delete(e.data.id);
    if (e.data.page) w?.ok(e.data.page);
    else w?.no(new Error(`OCR failed: ${e.data.error}`));
  };
  worker.onerror = e => {
    for (const w of waiting.values()) w.no(new Error(`OCR could not start: ${e.message}`));
    waiting.clear();
    worker = undefined;
  };
  return worker;
}

async function ocrPage(c: Canvas, _make: unknown, dpi: number): Promise<OcrPageResult> {
  const bitmap = await createImageBitmap(c as unknown as HTMLCanvasElement);
  const id = ++seq;
  const page = await new Promise<OcrPageResult>((ok, no) => {
    waiting.set(id, { ok, no });
    ocrWorker().postMessage({ id, bitmap, dpi }, [bitmap]);
  });
  ocrDone++;
  for (const f of ocrListeners) f(ocrDone);
  return page;
}

/** Called after each scanned page is read, with the count so far. */
export function onOcr(f: (done: number) => void): () => void {
  ocrListeners.add(f);
  return () => ocrListeners.delete(f);
}

// ---------- the platform ----------

const setting = (name: string) =>
  name === 'PAPERMATRIX_OCR' ? new URLSearchParams(location.search).get('ocr') ?? undefined : undefined;

let pdfjsLoaded: Promise<any> | undefined;
export const webPlatform: Platform = {
  name: 'web',
  path,
  readFile: p => s().read(p),
  readText: async p => new TextDecoder().decode(await s().read(p)),
  writeFile: (p, data) => s().write(p, typeof data === 'string' ? new TextEncoder().encode(data) : data),
  readdir: dir => s().list(dir),
  mkdir: dir => s().mkdir(dir),
  withLock,
  async sha256(bytes) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
    return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
  },
  setting,
  pdfjs() {
    pdfjsLoaded ??= import(new URL('pdfjs/pdf.min.mjs', VENDOR).href).then(lib => {
      lib.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', VENDOR).href;
      return lib;
    });
    return pdfjsLoaded;
  },
  // All from this site: no eval (the CSP forbids it), fonts, character maps, colour profiles and decoders local.
  // pdf.js decodes images itself, as in Node, not with the browser's decoder or OffscreenCanvas: in Chrome and Edge,
  // scans then render to the same pixels as in the CLI, so OCR reads them the same (test/site.test.ts). Safari's canvas
  // scales images its own way, so its pixels differ slightly (pnpm check:browser Safari).
  pdfjsOptions: {
    isEvalSupported: false, isImageDecoderSupported: false, isOffscreenCanvasSupported: false,
    standardFontDataUrl: new URL('pdfjs/standard_fonts/', VENDOR).href,
    cMapUrl: new URL('pdfjs/cmaps/', VENDOR).href,
    wasmUrl: new URL('pdfjs/wasm/', VENDOR).href,
    iccUrl: new URL('pdfjs/iccs/', VENDOR).href,
  },
  pdfLib: () => import(new URL('pdf-lib.esm.min.js', VENDOR).href),
  renderMissing: () => undefined,
  async toPng(c) {
    const any = c as unknown as { convertToBlob?: (o: object) => Promise<Blob>; toBlob?: (f: (b: Blob | null) => void, t: string) => void };
    const blob = any.convertToBlob
      ? await any.convertToBlob({ type: 'image/png' })
      : await new Promise<Blob>((ok, no) => any.toBlob!(b => (b ? ok(b) : no(new Error('Could not make a PNG.'))), 'image/png'));
    return new Uint8Array(await blob.arrayBuffer());
  },
  ocrMissing: () => (setting('PAPERMATRIX_OCR') === 'off' ? 'off' : undefined),
  ocrPage: ocrPage as Platform['ocrPage'],
  tesseract: () => fail('internal', 'Tesseract runs in the OCR worker (web-ocr.ts).'),
};

setPlatform(webPlatform);

// ---------- the review page's backend ----------

const DIR = '/';
type Tools = typeof import('./tools.ts');
type Core = typeof import('./core.ts');
let tools: Tools, pm: Core;
const options = { roots: [DIR], defaultDir: DIR, images: true, person: true };
// One folder: every path is inside it (paths cannot climb above "/").
const guard = async (p: string) => path.resolve(DIR, p);

/** Load the starter lists and the tools. Call once before anything else. */
export async function init(): Promise<void> {
  if (tools) return;
  const r = await fetch(new URL('../starters.json', import.meta.url));
  if (!r.ok) throw new Error(`Could not load starters.json (${r.status}).`);
  addStarters(await r.json());
  // After the starters: the tools describe them when they load.
  [tools, pm] = await Promise.all([import('./tools.ts'), import('./core.ts')]);
}

export const canUseFolder = () => typeof (globalThis as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';

/** Work in a folder the person picks; indexes the PDFs in it (OCR for scans). */
export async function useFolder(handle?: Dir) {
  const h = handle ?? await (globalThis as unknown as { showDirectoryPicker(o: object): Promise<Dir> }).showDirectoryPicker({ mode: 'readwrite', id: 'papermatrix' });
  store = folderStore(h);
  return pm.open(DIR);
}

/** Work in this tab's memory. */
export function useMemory(): void {
  store = memoryStore();
}

export const mode = () => store && { kind: store.kind, name: store.name };

/** Add PDFs to the folder (never replacing a file already there), then index them. */
export async function addFiles(files: File[]) {
  const st = s(), skipped: string[] = [];
  for (const f of files) {
    if (!/\.pdf$/i.test(f.name) || f.name.includes('/') || f.name.startsWith('.')) {
      skipped.push(`${f.name} (not a PDF)`);
      continue;
    }
    const exists = await st.read(`/${f.name}`).then(() => true, () => false);
    if (exists) skipped.push(`${f.name} (already here)`);
    else await st.write(`/${f.name}`, new Uint8Array(await f.arrayBuffer()));
  }
  return { ...(await pm.open(DIR)), skipped };
}

/** Open a workspace file saved earlier (from this site or the CLI). Its PDFs are added separately. */
export async function openSaved(file: File) {
  const text = await file.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    fail('invalid_workspace', `${file.name} is not a PaperMatrix workspace file.`);
  }
  const { parseWorkspace } = await import('./schema.ts');
  const ws = parseWorkspace(json);
  await s().write(pm.workspacePath(DIR), new TextEncoder().encode(JSON.stringify(ws, null, 2) + '\n'));
  const have = new Set((await s().list(DIR)).map(e => e.name));
  return { sources: ws.sources.map(x => x.file), missing: ws.sources.map(x => x.file).filter(f => !have.has(f)) };
}

/** The workspace file, for "Save progress". */
export async function savedWork(): Promise<Blob | undefined> {
  const bytes = await s().read(pm.workspacePath(DIR)).catch(() => undefined);
  return bytes && new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/json' });
}

export const state = (v?: string) => tools.pageState(options, guard, DIR, v);
export const open = () => pm.open(DIR);

export async function op(name: string, args: Record<string, unknown> = {}) {
  if (!tools.PAGE_OPS.has(name)) fail('bad_args', `Unknown operation: ${name}`);
  const r = await tools.runTool(options, guard, name, args) as { structuredContent: any; isError?: boolean };
  if (r.isError) fail(r.structuredContent.error.code, r.structuredContent.error.message);
  return r.structuredContent;
}

/** A page as a PNG object URL. */
export async function png(page: string, dpi: number): Promise<string> {
  const r = await pm.renderPageImage(DIR, { page, dpi });
  return URL.createObjectURL(new Blob([r.png as Uint8Array<ArrayBuffer>], { type: 'image/png' }));
}

/** Exported files as downloads (object URLs). */
export async function downloads(files: { file: string }[]) {
  return Promise.all(files.map(async f => ({
    name: path.basename(f.file),
    url: URL.createObjectURL(new Blob([await s().read(f.file) as Uint8Array<ArrayBuffer>], { type: 'application/pdf' })),
  })));
}

/** For the OCR bench: read every page of a PDF the way open() does, timing each page. */
export async function benchOcr(bytes: Uint8Array) {
  const { renderPages } = await import('./pdf.ts');
  const { OCR_DPI } = await import('./ocr.ts');
  const out: (OcrPageResult & { ms: number })[] = [];
  const task = (await webPlatform.pdfjs()).getDocument({ data: bytes.slice(), ...webPlatform.pdfjsOptions });
  const n = (await task.promise).numPages;
  await task.destroy();
  await renderPages(bytes, 'bench.pdf', [...Array(n).keys()], OCR_DPI, async (_i, c, make, dpi) => {
    const t0 = performance.now();
    out.push({ ...(await ocrPage(c, make, dpi)), ms: performance.now() - t0 });
  });
  return out;
}
