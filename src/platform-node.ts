// The Node platform: files on disk, a lock file per folder, @napi-rs/canvas, and OCR in this process. Imported first
// by every Node entry (index.ts), so the CLI, the MCP server and the local UI all run on it.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, open as openFile, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ocrPage } from './ocr.ts';
import { setPlatform, type Canvas, type PdfJs, type Platform } from './platform.ts';
import { addStarters } from './starters.ts';
import { fail } from './types.ts';

const req = createRequire(import.meta.url);
const pdfjsDir = path.dirname(req.resolve('pdfjs-dist/package.json'));

const LOCK_FILE = '.papermatrix.lock';
const LOCK_WAIT_MS = 10_000;
/** A lock older than this is from a process that hung or crashed mid-change. */
const LOCK_STALE_MS = 60_000;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Hold the folder's lock file while `fn` runs, so a person in the UI, an agent over MCP and the CLI never overwrite
 * each other's changes: each change loads, edits and saves the workspace with nobody else in between.
 */
async function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(dir, LOCK_FILE);
  const mine = JSON.stringify({ pid: process.pid, at: Date.now(), id: randomBytes(8).toString('hex') });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      const f = await openFile(lock, 'wx');
      await f.writeFile(mine);
      await f.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let holder: { pid?: number; at?: number } = {};
    try {
      holder = JSON.parse(await readFile(lock, 'utf8'));
    } catch {
      // being written or just removed: try again
    }
    // A lock from the website has no process id (pid 0): only its age says it is stale.
    if (holder.at && ((holder.pid && !alive(holder.pid)) || Date.now() - holder.at > LOCK_STALE_MS)) {
      await unlink(lock).catch(() => {});
      continue;
    }
    if (Date.now() > deadline) fail('busy', `Another change to ${dir} is in progress (${LOCK_FILE}). Try again.`);
    await new Promise(r => setTimeout(r, wait + Math.random() * wait));
  }
  try {
    return await fn();
  } finally {
    if ((await readFile(lock, 'utf8').catch(() => '')) === mine) await unlink(lock).catch(() => {});
  }
}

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

function canRender(): boolean {
  try {
    createRequire(path.join(pdfjsDir, 'package.json'))('@napi-rs/canvas');
    return true;
  } catch {
    return false;
  }
}

const ocrInstalled = () => {
  try {
    req.resolve('tesseract.js-core/package.json');
    req.resolve('@tesseract.js-data/eng/package.json');
    return true;
  } catch {
    return false;
  }
};

export const nodePlatform: Platform = {
  name: 'node',
  path: { join: path.join, resolve: path.resolve, isAbsolute: path.isAbsolute, dirname: path.dirname, basename: path.basename },
  readFile: async p => new Uint8Array(await readFile(p)),
  readText: p => readFile(p, 'utf8'),
  async writeFile(p, data) {
    // Via a temp file and rename, so a crash never leaves half a file.
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, p);
  },
  readdir: async dir => (await readdir(dir, { withFileTypes: true })).map(e => ({ name: e.name, file: e.isFile() })),
  mkdir: async dir => void (await mkdir(dir, { recursive: true })),
  withLock,
  sha256: async bytes => createHash('sha256').update(bytes).digest('hex'),
  setting: name => process.env[name],
  pdfjs,
  // Local font and CMap data, so pdfjs reads from disk and never fetches.
  pdfjsOptions: {
    useWorkerFetch: false, useWasm: false, disableFontFace: true, useSystemFonts: false,
    standardFontDataUrl: path.join(pdfjsDir, 'standard_fonts') + '/', cMapUrl: path.join(pdfjsDir, 'cmaps') + '/',
  },
  pdfLib: () => import('pdf-lib'),
  renderMissing: () => (canRender() ? undefined
    : 'Rendering needs the @napi-rs/canvas package (installed with papermatrix; its platform binary may be missing). Run: npm install @napi-rs/canvas'),
  toPng: async c => new Uint8Array((c as Canvas & { toBuffer(m: string): Buffer }).toBuffer('image/png')),
  ocrMissing() {
    if (process.env.PAPERMATRIX_OCR === 'off') return 'off';
    return ocrInstalled() ? undefined : 'missing';
  },
  ocrPage,
  async tesseract() {
    const core = path.dirname(req.resolve('tesseract.js-core/package.json'));
    const data = gunzipSync(readFileSync(path.join(path.dirname(req.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int', 'eng.traineddata.gz')));
    // Fastest build the runtime supports first.
    const builds = ['tesseract-core-relaxedsimd-lstm', 'tesseract-core-simd-lstm', 'tesseract-core-lstm'].map(b => (opts: object) => req(path.join(core, b))(opts));
    return { builds, data: new Uint8Array(data) };
  },
};

setPlatform(nodePlatform);

// Starter lists ship as JSON files in starters/ (see CONTRIBUTING.md).
const starterDir = new URL('../starters/', import.meta.url);
addStarters(Object.fromEntries(readdirSync(starterDir).filter(f => f.endsWith('.json')).sort()
  .map(f => [f.slice(0, -5), JSON.parse(readFileSync(new URL(f, starterDir), 'utf8'))])));
