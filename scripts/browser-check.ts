// Check the website in a browser the tests cannot drive (Safari without remote automation, Firefox): build the site,
// serve it on 127.0.0.1, open the browser at a self-check page (test/browser-check/), and compare what it reports with
// Node. The page reports with same-origin requests to this server; nothing else is involved.
//   node scripts/browser-check.ts [app=Safari]     (macOS: opens the app with `open -a`)
// Checks: browser features; the exact OCR input for bench pages (same bytes as Node); OCR text and page numbers (same
// as Node); the sample sorted and exported (pages in grid order); the offline copy: with the server stopped, the page
// reloads from it, sorts and reads the sample again. It cannot see the browser's own network log: it reports the
// origins of everything the page loaded, and any security-policy violation.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import '../src/index.ts';
import { OCR_DPI, ocrInput, ocrPage } from '../src/ocr.ts';
import { renderPages } from '../src/pdf.ts';
import { markers } from '../test/helpers.ts';
import { benchPages, makeScanPdf } from '../test/scan.ts';
import { buildSite, writeServiceWorker } from './build-site.ts';
import { serveSite } from './site-server.ts';

const ROOT = resolve(import.meta.dirname, '..');
const app = process.argv[2] ?? 'Safari';
const tmp = await mkdtemp(join(tmpdir(), 'papermatrix-browser-check-'));
const log = (s: string) => console.log(s);

try {
  // Expected results, from Node.
  const site = join(tmp, 'site'), check = join(site, 'check');
  await buildSite(site);
  for (const f of ['check.html', 'check.js', 'boot.js']) await cp(join(ROOT, 'test/browser-check', f), join(site, f));
  const bench = benchPages(70001);
  await mkdir(check);
  const inputPages = bench.filter(p => p.t === 4 || p.seed === 70023), ocrPages = bench.filter(p => p.t === 2);
  await makeScanPdf(join(check, 'scans.pdf'), inputPages);
  await makeScanPdf(join(check, 'ocr.pdf'), ocrPages);
  const hash = (u: Uint8Array) => createHash('sha256').update(u).digest('hex').slice(0, 16);
  const inputs: string[][] = [], ocr: { text: string; printedNumber: number | null }[] = [];
  await renderPages(await readFile(join(check, 'scans.pdf')), 'scans.pdf', inputPages.map((_, i) => i), OCR_DPI, async (_i, c) => {
    const r = ocrInput(c);
    inputs.push([hash(r.plain), r.darkened ? hash(r.darkened) : '-']);
  });
  let nodeMs = 0;
  await renderPages(await readFile(join(check, 'ocr.pdf')), 'ocr.pdf', ocrPages.map((_, i) => i), OCR_DPI, async (_i, c, make, dpi) => {
    const t0 = performance.now(), p = await ocrPage(c, make, dpi);
    nodeMs += performance.now() - t0;
    ocr.push({ text: p.lines.map(l => l.text).join('\n'), printedNumber: p.printedNumber });
  });
  await writeFile(join(check, 'expected.json'), JSON.stringify({ inputs }));
  await writeServiceWorker(site); // the check page is part of the offline copy too

  // Serve the site; the page posts its results to /report.
  const reports: Record<string, any> = {};
  let waiting: ((r: any) => void) | undefined;
  const serve = (port = 0) => serveSite(site, port, (_p, r: any) => {
    if (r?.phase === 'probe') return;
    if (r?.phase === 'progress') return log(`  ${app}: ${r.step}`);
    if (r?.phase === 'inputs') {
      return log(`  ${app} (${r.visibility}): features ${JSON.stringify(r.features)}\n  OCR input: ${JSON.stringify(r.inputs) === JSON.stringify(inputs)
        ? 'same bytes as Node' : `DIFFERENT from Node: ${JSON.stringify(r.inputs)} vs ${JSON.stringify(inputs)}`} on ${inputs.length} bench pages`);
    }
    reports[r.phase] = r;
    waiting?.(r);
  });
  let server = await serve();
  const next = (phase: string, ms: number) => new Promise<any>((ok, no) => {
    if (reports[phase]) return ok(reports[phase]);
    const t = setTimeout(() => no(new Error(`No ${phase} report from ${app} in ${ms / 1000} s`)), ms);
    waiting = r => { if (r.phase === phase) { clearTimeout(t); ok(r); } };
  });
  log(`Opening ${app} at ${server.url}check.html`);
  execFileSync('open', ['-a', app, `${server.url}check.html`]);

  const on = await next('online', Number(process.env.CHECK_MINUTES ?? 15) * 60_000);
  log(`\n${on.ua}`);
  log(`features: ${JSON.stringify(on.features)}`);
  const sameInputs = JSON.stringify(on.inputs) === JSON.stringify(inputs);
  log(`OCR input: ${sameInputs ? 'same bytes as Node' : 'DIFFERENT from Node'} on ${inputs.length} bench pages`);
  const sameText = on.ocr?.length === ocr.length && on.ocr.every((p: any, i: number) => p.text === ocr[i]!.text && p.printedNumber === ocr[i]!.printedNumber);
  log(`OCR text and page numbers: ${sameText ? 'same as Node' : 'DIFFERENT from Node'} on ${ocr.length} scans; ${Math.round(on.ocrMs / ocr.length)} ms/page (Node ${Math.round(nodeMs / ocr.length)})`);
  const exportOk = async (b64: string | null) => {
    if (!b64) return 'no export';
    const f = join(tmp, 'export.pdf');
    await writeFile(f, Buffer.from(b64, 'base64'));
    const got = await markers(f);
    const ok = JSON.stringify(got.slice(0, 5)) === JSON.stringify(['ana-license.pdf#1', 'bundle.pdf#3', 'bundle.pdf#4', 'lease.pdf#1', 'lease.pdf#2'])
      && JSON.stringify(got.slice(5).filter(m => m !== '?')) === JSON.stringify(['bundle.pdf#2', 'bundle.pdf#1']) && got.length === 8;
    return ok ? 'in grid order (8 pages)' : `WRONG: ${got.join(' ')}`;
  };
  log(`sample: export ${await exportOk(on.export)}; photo read by OCR: ${on.photoReadByOcr}`);
  log(`offline copy: ${JSON.stringify(on.offlineCopy ?? 'none')}`);
  log(`loaded from: ${on.resources.join(', ')}; problems: ${on.problems.length ? on.problems.join(' | ') : 'none'}`);

  if (on.features.serviceWorker) {
    const port = Number(new URL(server.url).port);
    await server.close();
    log('\nServer stopped; the page reloads from its offline copy…');
    await new Promise(r => setTimeout(r, 25_000));
    server = await serve(port);
    const off = await next('offline', 10 * 60_000);
    log(`offline: page controlled by the offline copy: ${off.controlled}; server reachable while it worked: ${off.serverUp}`);
    log(`offline: export ${await exportOk(off.export)}; photo read by OCR: ${off.photoReadByOcr}`);
    log(`offline: loaded from: ${off.resources.join(', ') || '(nothing outside the offline copy)'}; problems: ${off.problems.length ? off.problems.join(' | ') : 'none'}`);
  }
  await server.close();
} finally {
  await rm(tmp, { recursive: true, force: true });
}
