// Build the website: static files only, everything the page loads is in the folder (no CDN).
//   node scripts/build-site.ts [out=site-dist]
// The core is compiled from src/ (the same code as the CLI and MCP server) by tsc; pdf.js, pdf-lib, Tesseract and its
// English data are copied from node_modules.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
    `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${CSP.replace("; frame-ancestors 'none'", '')}">\n<meta name="referrer" content="no-referrer">\n<meta name="description" content="Sort PDF pages into a grid of people and document types, in your browser. Files never leave your computer.">`)
    // Installable as an app (Chrome and Edge: Install; Safari on a Mac: File > Add to Dock), working offline.
    .replace('<link rel="icon" href="icon.svg">', '<link rel="icon" href="icon.svg">\n<link rel="manifest" href="manifest.webmanifest">\n'
      + '<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">\n<meta name="theme-color" content="#2f5fd0">');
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

  // App icons, drawn from icon.svg: plain, maskable (the mark inside the middle 80%, for launchers that crop) and Apple's.
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const svg = await loadImage(await readFile(join(ROOT, 'ui/icon.svg')));
  await mkdir(join(out, 'icons'));
  for (const [name, size, inset] of [['icon-192.png', 192, 0], ['icon-512.png', 512, 0], ['maskable-512.png', 512, 0.14], ['apple-touch-icon.png', 180, 0.1]] as const) {
    const c = createCanvas(size, size), x = c.getContext('2d');
    if (inset) {
      x.fillStyle = '#2f5fd0';
      x.fillRect(0, 0, size, size);
    }
    x.drawImage(svg, size * inset, size * inset, size * (1 - 2 * inset), size * (1 - 2 * inset));
    await writeFile(join(out, 'icons', name), c.toBuffer('image/png'));
  }
  await writeFile(join(out, 'manifest.webmanifest'), JSON.stringify({
    name: 'PaperMatrix', short_name: 'PaperMatrix', id: './', start_url: './', scope: './', display: 'standalone',
    description: 'Sort PDF pages into a grid of people and document types. Files never leave your computer.',
    background_color: '#ffffff', theme_color: '#2f5fd0',
    icons: [
      { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  }, null, 2));

  await writeServiceWorker(out);

  // Headers for static hosts that read _headers (Netlify, Cloudflare Pages).
  // sw.js is always revalidated, so installed copies see a new version as soon as it is up.
  await writeFile(join(out, '_headers'), `/*\n${Object.entries(HEADERS).map(([k, x]) => `  ${k}: ${x}`).join('\n')}\n/sw.js\n  cache-control: no-cache\n`);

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

/** sw.js for a built site: every file to keep offline, and a version that changes whenever any file does. */
export async function writeServiceWorker(out: string): Promise<{ version: string; files: string[] }> {
  const files: string[] = [];
  const list = async (d: string): Promise<void> => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = relative(out, join(d, e.name)).split('\\').join('/');
      if (e.isDirectory()) await list(join(d, e.name));
      else if (rel !== 'sw.js' && rel !== '_headers') files.push(rel);
    }
  };
  await list(out);
  const hash = createHash('sha256');
  for (const f of files) hash.update(f).update('\0').update(await readFile(join(out, f))).update('\0');
  const version = hash.digest('hex').slice(0, 16);
  const sw = (await readFile(join(ROOT, 'web/sw.js'), 'utf8')).replace("'__VERSION__'", JSON.stringify(version)).replace('__FILES__', JSON.stringify(files));
  await writeFile(join(out, 'sw.js'), sw);
  return { version, files };
}

if (import.meta.main) {
  const r = await buildSite(process.argv[2]);
  const mb = (n: number) => `${(n / 1e6).toFixed(2)} MB`;
  console.log(`Built ${relative(process.cwd(), r.out) || '.'}: ${mb(r.bytes)} (${mb(r.gzip)} gzipped)`);
  for (const [g, n] of Object.entries(r.groups).sort((a, b) => b[1] - a[1])) console.log(`  ${g.padEnd(18)} ${mb(n)}`);
}
