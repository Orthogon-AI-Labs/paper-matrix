// Build the website: static files only, everything the page loads is in the folder (no CDN).
//   node scripts/build-site.ts [out=site-dist]
// The core is compiled from src/ (the same code as the CLI and MCP server) by tsc; pdf.js, pdf-lib, Tesseract and its
// English data are copied from node_modules.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { PEOPLE, rentalFixture } from '../test/helpers.ts';
import { makeScanPdf } from '../test/scan.ts';
import { CSP, HEADERS } from './site-policy.ts';

const ROOT = resolve(import.meta.dirname, '..');
const req = createRequire(join(ROOT, 'package.json'));
const pkg = (name: string) => dirname(req.resolve(`${name}/package.json`));

export async function buildSite(out = join(ROOT, 'site-dist')): Promise<{ out: string; bytes: number; gzip: number; groups: Record<string, number> }> {
  out = resolve(out);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  // The core, compiled for the browser (no Node types: a Node-only call in the web code fails the build).
  execFileSync(join(ROOT, 'node_modules/.bin/tsc'), ['-p', join(ROOT, 'tsconfig.site.json'), '--outDir', join(out, 'core')], { stdio: 'inherit' });

  // The page, shared with the local UI; the meta tag carries the policy where a host cannot set headers.
  const html = (await readFile(join(ROOT, 'ui/index.html'), 'utf8')).replace('<meta charset="utf-8">',
    `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${CSP.replace("; frame-ancestors 'none'", '')}">\n<meta name="referrer" content="no-referrer">\n<meta name="description" content="Sort PDF pages into a grid of people and document types, in your browser. Files never leave your computer.">`);
  await writeFile(join(out, 'index.html'), html);
  for (const f of ['style.css', 'dom.js', 'app.js', 'icon.svg']) await cp(join(ROOT, 'ui', f), join(out, f));
  for (const f of ['backend.js', 'ocr-worker.js']) await cp(join(ROOT, 'web', f), join(out, f));

  // Vendor files, served as the site's own.
  const pdfjs = pkg('pdfjs-dist'), v = join(out, 'vendor');
  for (const f of ['build/pdf.min.mjs', 'build/pdf.worker.min.mjs', 'LICENSE']) await cp(join(pdfjs, f), join(v, 'pdfjs', f.replace('build/', '')));
  for (const d of ['standard_fonts', 'cmaps', 'wasm', 'iccs']) await cp(join(pdfjs, d), join(v, 'pdfjs', d), { recursive: true });
  await cp(join(pkg('pdf-lib'), 'dist/pdf-lib.esm.min.js'), join(v, 'pdf-lib.esm.min.js'));
  await cp(join(pkg('pdf-lib'), 'LICENSE.md'), join(v, 'pdf-lib.LICENSE.md'));
  const tess = pkg('tesseract.js-core');
  for (const b of ['tesseract-core-simd-lstm', 'tesseract-core-lstm']) {
    for (const ext of ['.js', '.wasm']) await cp(join(tess, b + ext), join(v, 'tesseract', b + ext));
  }
  await cp(join(tess, 'LICENSE'), join(v, 'tesseract', 'LICENSE'));
  await cp(join(pkg('@tesseract.js-data/eng'), '4.0.0_best_int/eng.traineddata.gz'), join(v, 'tesseract', 'eng.traineddata.gz'));

  // Starter lists, as one file.
  const starters: Record<string, unknown> = {};
  for (const f of (await readdir(join(ROOT, 'starters'))).filter(f => f.endsWith('.json')).sort()) {
    starters[f.slice(0, -5)] = JSON.parse(await readFile(join(ROOT, 'starters', f), 'utf8'));
  }
  await writeFile(join(out, 'starters.json'), JSON.stringify(starters));

  // The sample: the tests' made-up rental application, plus one phone photo of a pay stub (no text layer: OCR).
  const samples = join(out, 'samples');
  await mkdir(samples);
  await rentalFixture(samples);
  await makeScanPdf(join(samples, 'ben-paystub-photo.pdf'), [
    { lines: ['Acme Widgets Ltd', 'Earnings Statement', 'Employee: Ben Okafor', 'Pay period: Aug 2026', 'Net pay 2,050.00'], footer: 'Page 1 of 1', capture: 'phone', seed: 4242 },
  ]);
  const files = (await readdir(samples)).filter(f => f.endsWith('.pdf')).sort();
  await writeFile(join(samples, 'index.json'), JSON.stringify({ files, people: PEOPLE, starter: 'rentals' }));

  // Headers for static hosts that read _headers (Netlify, Cloudflare Pages).
  await writeFile(join(out, '_headers'), `/*\n${Object.entries(HEADERS).map(([k, x]) => `  ${k}: ${x}`).join('\n')}\n`);

  // Size, by part.
  const groups: Record<string, number> = {};
  let bytes = 0, gzip = 0;
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        const n = (await stat(p)).size, rel = relative(out, p);
        const g = rel.startsWith('vendor/') ? rel.split('/').slice(0, 2).join('/') : rel.startsWith('core/') ? 'core' : rel.startsWith('samples/') ? 'samples' : 'page';
        groups[g] = (groups[g] ?? 0) + n;
        bytes += n;
        gzip += gzipSync(await readFile(p)).length;
      }
    }
  };
  await walk(out);
  return { out, bytes, gzip, groups };
}

if (import.meta.main) {
  const r = await buildSite(process.argv[2]);
  const mb = (n: number) => `${(n / 1e6).toFixed(2)} MB`;
  console.log(`Built ${relative(process.cwd(), r.out) || '.'}: ${mb(r.bytes)} (${mb(r.gzip)} gzipped)`);
  for (const [g, n] of Object.entries(r.groups).sort((a, b) => b[1] - a[1])) console.log(`  ${g.padEnd(18)} ${mb(n)}`);
}
