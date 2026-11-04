// OCR bench: scan-like pages from test/scan.ts (every image capture x 5 texts), read by the shipped pipeline.
// Reports character error rate, names read exactly, printed page numbers read right / wrong / not found, and time per
// page. Seeds 70001+ are used by nothing else; BENCH_SEED=71001 gives a fresh set to check changes tuned on the default.
//   pnpm bench:ocr              (Node: @napi-rs/canvas, Tesseract WASM in this process)
//   pnpm bench:ocr --browser    (the website in the installed Chrome: pdf.js, OffscreenCanvas, Tesseract in a Web Worker)
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../src/platform-node.ts';
import { OCR_DPI, ocrPage } from '../src/ocr.ts';
import { renderPages } from '../src/pdf.ts';
import { BENCH_NAMES as NAMES, benchPages, makeScanPdf } from '../test/scan.ts';
import type { OcrPage } from '../src/ocr.ts';

const pages = benchPages(Number(process.env.BENCH_SEED ?? 70001));

function lev(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let p = d[0]!;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j]!;
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1));
      p = t;
    }
  }
  return d[b.length]!;
}
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

const dir = await mkdtemp(join(tmpdir(), 'papermatrix-ocr-bench-'));
try {
  await makeScanPdf(join(dir, 'bench.pdf'), pages);
  const rows: Record<string, { cer: number; name: boolean; ms: number; conf: number; num: 'right' | 'wrong' | 'none' }[]> = {};
  const read: { r: OcrPage; ms: number }[] = [];
  const bytes = await readFile(join(dir, 'bench.pdf'));
  if (process.argv.includes('--browser')) read.push(...await inBrowser(bytes, dir));
  else {
    await renderPages(bytes, 'bench.pdf', pages.map((_, i) => i), OCR_DPI, async (_i, c, make, dpi) => {
      const t0 = performance.now();
      read.push({ r: await ocrPage(c, make, dpi), ms: performance.now() - t0 });
    });
  }
  read.forEach(({ r, ms }, i) => {
    const p = pages[i]!, got = norm(r.lines.map(l => l.text).join(' ')), want = norm([...p.lines, p.footer ?? ''].join(' '));
    if (process.env.BENCH_DEBUG && p.capture === process.env.BENCH_DEBUG) console.log(p.seed, r.rotation, r.confidence, JSON.stringify(got.slice(0, 90)));
    if (process.env.BENCH_DEBUG === 'numbers' && r.printedNumber !== p.number) console.log(p.seed, p.capture, JSON.stringify(p.footer), '->', r.printedNumber, JSON.stringify(r.lines.at(-1)?.text));
    (rows[p.capture] ??= []).push({
      cer: Math.min(1, lev(got, want) / want.length), name: got.includes(norm(NAMES[p.t]!)), ms, conf: r.confidence,
      num: r.printedNumber === p.number ? 'right' : r.printedNumber === null ? 'none' : 'wrong',
    });
  });
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const nums = (rs: { num: string }[]) => `numbers ${['right', 'wrong', 'none'].map(k => rs.filter(r => r.num === k).length).join('/')}`;
  for (const [cap, rs] of Object.entries(rows)) {
    console.log(`${cap.padEnd(9)} CER ${(avg(rs.map(r => r.cer)) * 100).toFixed(1)}%  names ${rs.filter(r => r.name).length}/${rs.length}`
      + `  ${nums(rs)}  conf ${avg(rs.map(r => r.conf)).toFixed(2)}  ${avg(rs.map(r => r.ms)).toFixed(0)} ms/page`);
  }
  const all = Object.values(rows).flat();
  console.log(`all       CER ${(avg(all.map(r => r.cer)) * 100).toFixed(1)}%  names ${all.filter(r => r.name).length}/${all.length}  ${nums(all)} (right/wrong/none)  ${avg(all.map(r => r.ms)).toFixed(0)} ms/page`);
} finally {
  await rm(dir, { recursive: true, force: true });
}

/** The same pages through the website, in Chrome. Timed in the page, per page: render on the main thread, OCR in the
 * worker. Also reports the longest main-thread task, to show the page stays responsive. */
async function inBrowser(bytes: Uint8Array, dir: string): Promise<{ r: OcrPage; ms: number }[]> {
  const { buildSite } = await import('../scripts/build-site.ts');
  const { serveSite } = await import('../scripts/site-server.ts');
  const { Chrome } = await import('../test/chrome.ts');
  await buildSite(join(dir, 'site'));
  const site = await serveSite(join(dir, 'site'));
  const chrome = await Chrome.launch();
  try {
    const page = await chrome.page(site.url);
    await page.eval(`window.longTasks = []; new PerformanceObserver(l => l.getEntries().forEach(e => longTasks.push(e.duration))).observe({ type: 'longtask' })`);
    const out = await page.eval<(OcrPage & { ms: number })[]>(`import('./core/web.js').then(c =>
      c.benchOcr(Uint8Array.from(atob(${JSON.stringify(Buffer.from(bytes).toString('base64'))}), x => x.charCodeAt(0))))`);
    const long = await page.eval<number[]>('longTasks');
    console.log(`browser: ${await page.eval('navigator.userAgent')}`);
    console.log(`longest main-thread task: ${Math.round(Math.max(0, ...long))} ms (${long.length} over 50 ms)`);
    return out.map(({ ms, ...r }) => ({ r, ms }));
  } finally {
    await chrome.close();
    await site.close();
  }
}
