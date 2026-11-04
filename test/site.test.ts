// The website in a real browser (the installed Chrome, headless): drop PDFs, sort, confirm, export, and prove that
// nothing is requested from anywhere but the site itself. Skipped when Chrome is not installed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { buildSite, writeServiceWorker } from '../scripts/build-site.ts';
import { serveSite } from '../scripts/site-server.ts';
import '../src/index.ts';
import { OCR_DPI, ocrInput } from '../src/ocr.ts';
import { renderPages } from '../src/pdf.ts';
import { parseWorkspace } from '../src/schema.ts';
import { Chrome, chromePath, type Page } from './chrome.ts';
import { markers, tempDir } from './helpers.ts';
import { benchPages, makeScanPdf } from './scan.ts';

describe('website', { skip: chromePath() ? false : 'Chrome is not installed (set CHROME_PATH)' }, () => {
  let tmp: Awaited<ReturnType<typeof tempDir>>, site: Awaited<ReturnType<typeof serveSite>>, chrome: Chrome, page: Page;
  let origin = '', samples = '';
  const core = (body: string) => page.eval(`import('./core/web.js').then(async c => { ${body} })`);
  const op = (name: string, args: object) => core(`return c.op(${JSON.stringify(name)}, ${JSON.stringify(args)})`);

  before(async () => {
    tmp = await tempDir();
    await buildSite(join(tmp.dir, 'site'));
    samples = join(tmp.dir, 'site', 'samples');
    site = await serveSite(join(tmp.dir, 'site'));
    origin = new URL(site.url).origin;
    chrome = await Chrome.launch();
    page = await chrome.page(site.url);
  });
  after(async () => {
    await chrome?.close();
    await site?.close();
    await tmp?.done();
  });

  test('drop PDFs, sort, confirm, export: the export is in grid order', async () => {
    await page.waitFor(`!document.getElementById('start').hidden`);
    const files: string[] = JSON.parse(await readFile(join(samples, 'index.json'), 'utf8')).files;
    assert.ok(await page.eval(`PerformanceObserver.supportedEntryTypes.includes('longtask')`));
    await page.eval(`window.longTasks = []; new PerformanceObserver(l => l.getEntries().forEach(e => longTasks.push(e.duration))).observe({ type: 'longtask' })`);
    await page.setFiles('#addPdfs', files.map(f => join(samples, f)));
    await page.waitFor(`document.querySelectorAll('#tray .card').length === 4`, 120_000);
    assert.match(await page.eval(`document.getElementById('mode').textContent`), /Not saved: kept in this tab only/);

    // People and types, through the dialog.
    await page.click('#setup');
    await page.eval(`(() => { const $ = id => document.getElementById(id);
      $('peopleIn').value = 'Ana Ruiz: tenant\\nBen Okafor: guarantor';
      $('starterIn').value = 'rentals'; $('starterIn').dispatchEvent(new Event('change'));
      $('setupGo').click(); })()`);
    await page.waitFor(`document.querySelectorAll('#grid tbody tr').length === 2`);

    // Sort: local suggestions, then the moves a person makes by dragging (the same calls), then confirm in the page.
    await page.click('#suggest');
    await page.waitFor(`document.querySelector('.card .confirm')`);
    await op('label', { pages: ['bundle.pdf#1-2'], owner: 'Ben Okafor', type: 'Pay stubs' });
    await op('label', { pages: ['bundle.pdf#3-4'], owner: 'Ana Ruiz', type: 'Bank statements' });
    await op('exclude', { pages: ['bundle.pdf#5-6'], reason: 'blank page and meeting notes' });
    await op('label', { pages: ['lease.pdf'], owner: 'Ana Ruiz', type: 'Lease' });
    await page.click('#order');
    await page.waitFor(`document.querySelector('#stats').textContent.includes('0 unsorted')`);
    await page.eval(`document.querySelectorAll('.card .confirm').forEach(b => b.click())`);
    await page.waitFor(`/0 to check/.test(document.querySelector('#stats').textContent)`);

    await page.click('#exportBtn');
    await page.click('#exportGo');
    await page.waitFor(`document.querySelector('#exportLinks a')`);
    assert.equal(await page.eval(`document.querySelector('#exportLinks a').download`), 'papermatrix.pdf');
    const b64 = await core(`const b = await c.webPlatform.readFile('/papermatrix-export/papermatrix.pdf');
      let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768)); return btoa(s);`);
    const out = join(tmp.dir, 'export.pdf');
    await writeFile(out, Buffer.from(b64, 'base64'));
    // Ana: photo ID, bank statements, lease; Ben: pay stubs (the bundle's two pages in printed order, and the photo).
    const got = await markers(out);
    assert.deepEqual(got.slice(0, 5), ['ana-license.pdf#1', 'bundle.pdf#3', 'bundle.pdf#4', 'lease.pdf#1', 'lease.pdf#2']);
    assert.deepEqual(got.slice(5).filter(m => m !== '?'), ['bundle.pdf#2', 'bundle.pdf#1']);
    assert.equal(got.length, 8);
    const longest = Math.max(0, ...await page.eval<number[]>('longTasks'));
    console.log(`# longest main-thread task while reading, sorting and exporting: ${Math.round(longest)} ms`);
  });

  test('Save progress and Open saved work carry the work over, with the same PDFs', async () => {
    const r = await core(`const b = await c.savedWork(); c.useMemory();
      return c.openSaved(new File([b], '.papermatrix.json'));`);
    assert.equal(r.missing.length, 4, 'a fresh tab has the work but not the PDFs');
    await page.setFiles('#addPdfs', (JSON.parse(await readFile(join(samples, 'index.json'), 'utf8')).files as string[]).map(f => join(samples, f)));
    await page.waitFor(`import('./core/web.js').then(c => c.state()).then(s => !s.check.issues.some(i => i.kind === 'source_missing'))`);
    const s = await core(`return c.state()`);
    assert.deepEqual(s.ws.documents.map((d: { status: string }) => d.status).sort(), ['confirmed', 'confirmed', 'confirmed', 'confirmed', 'confirmed', 'excluded']);
    // Left: what the sample really lacks (Ana's pay stubs, Ben's photo ID).
    assert.deepEqual(s.check.issues.map((i: { kind: string }) => i.kind), ['missing', 'missing']);
  });

  test('in a folder (File System Access), the work and exports are files the CLI reads', async () => {
    // The origin-private file system has the same directory-handle API as a folder the person picks.
    const r = await core(`const root = await navigator.storage.getDirectory();
      const f = await root.getFileHandle('one.pdf', { create: true }), w = await f.createWritable();
      await w.write(await (await fetch('samples/lease.pdf')).arrayBuffer()); await w.close();
      const opened = await c.useFolder(root);
      await c.op('set_people', { people: [{ name: 'Ana Ruiz', role: 'tenant' }] });
      await c.op('set_doc_types', { starter: 'rentals' });
      await c.op('label', { pages: ['one.pdf'], owner: 'Ana Ruiz', type: 'Lease' });
      await c.op('export', {});
      const names = []; for await (const [n] of root.entries()) names.push(n);
      const ws = await (await (await root.getFileHandle('.papermatrix.json')).getFile()).text();
      const pdf = await (await (await root.getDirectoryHandle('papermatrix-export')).getFileHandle('papermatrix.pdf')).getFile();
      return { added: opened.added, names: names.sort(), ws, size: pdf.size };`);
    assert.deepEqual(r.added, ['one.pdf']);
    assert.deepEqual(r.names, ['.papermatrix.json', 'one.pdf', 'papermatrix-export'], 'no lock left behind');
    const ws = parseWorkspace(JSON.parse(r.ws)); // the CLI's own reader
    assert.equal(ws.documents[0]!.status, 'confirmed');
    assert.ok(r.size > 500);
  });

  let app: Page;
  test('installs as an app, then works with the site gone: reload offline and sort the sample', async () => {
    app = await chrome.page(site.url);
    await app.waitFor(`navigator.serviceWorker.controller?.state === 'activated'`, 120_000);
    // Chrome reads the manifest and finds nothing that stops it offering Install.
    assert.deepEqual((await app.send('Page.getAppManifest')).errors, []);
    assert.deepEqual((await app.send('Page.getInstallabilityErrors')).installabilityErrors, []);
    assert.equal(await app.eval(`caches.keys().then(k => k.length)`), 1);

    await site.close(); // nothing is serving the site now
    const before = { sw: chrome.fromServiceWorker.length };
    await app.goto(site.url);
    await app.waitFor(`!document.getElementById('start').hidden`);
    await app.eval(`[...document.querySelectorAll('#start button')].find(b => b.textContent === 'Try a sample').click()`);
    await app.waitFor(`document.querySelectorAll('#tray .card').length === 4 && document.querySelectorAll('#grid tbody tr').length === 2`, 120_000);
    await app.click('#suggest');
    await app.waitFor(`document.querySelector('.card .confirm')`);
    await app.click('#order');
    await app.waitFor(`document.querySelector('.card .confirm')`);
    await app.eval(`document.querySelectorAll('.card .confirm').forEach(b => b.click())`);
    // The phone photo has no text layer: it was read by OCR, from the cached Tesseract and language data.
    const s = await app.eval(`import('./core/web.js').then(c => c.op('text', { pages: ['ben-paystub-photo.pdf#1'] }))`);
    assert.match(JSON.stringify(s), /Ben Okafor/);
    await app.click('#exportBtn');
    await app.click('#exportGo');
    await app.waitFor(`document.querySelector('#exportLinks a')`);
    const served = chrome.fromServiceWorker.slice(before.sw);
    for (const f of ['index.html', 'core/web.js', 'vendor/tesseract/eng.traineddata.gz', 'samples/ben-paystub-photo.pdf']) {
      assert.ok(served.some(u => u.endsWith(f) || (f === 'index.html' && u === site.url)), `${f} came from the offline copy`);
    }
    console.log(`# offline: ${served.length} responses from the offline copy, site server stopped`);
  });

  test('an update reaches the installed copy: it downloads while the old one runs, then the page offers to switch', async () => {
    // A new version of the site: one file changed, so sw.js changes (as after a rebuild).
    const dir = join(tmp.dir, 'site');
    await writeFile(join(dir, 'style.css'), `${await readFile(join(dir, 'style.css'), 'utf8')}\n/* version 2 */\n`);
    const { version } = await writeServiceWorker(dir);
    site = await serveSite(dir, Number(new URL(site.url).port));
    await app.eval(`navigator.serviceWorker.getRegistration().then(r => r.update())`);
    await app.waitFor(`document.getElementById('updateApp')`, 120_000);
    assert.doesNotMatch(await app.eval(`fetch('style.css').then(r => r.text())`), /version 2/, 'the open page keeps the version it started with');
    await app.click('#updateApp'); // the new version takes over and the page reloads into it
    await app.waitFor(`caches.keys().then(k => k.join() === 'papermatrix-${version}')`, 60_000);
    await app.waitFor(`navigator.serviceWorker.controller && !document.getElementById('updateApp')`);
    assert.match(await app.eval(`fetch('style.css').then(r => r.text())`), /version 2/);
  });

  test('OCR input is the same bytes as in Node: the page as pdf.js draws it, and what Tesseract is given', async () => {
    // OCR bench pages: one document in every kind of capture, and the faint licence. Preprocessing is plain JS on raw
    // pixels, so no canvas filter plays a part; pdf.js decodes and draws the scans itself, not through the browser's
    // image decoder or OffscreenCanvas (with those, 4 of the 30 bench pages came out different).
    const pages = benchPages(70001).filter(p => p.t === 4 || p.seed === 70023);
    const file = join(tmp.dir, 'scans.pdf');
    await makeScanPdf(file, pages);
    const bytes = await readFile(file);
    const hash = (u: Uint8Array) => createHash('sha256').update(u).digest('hex').slice(0, 16);
    const node: string[][] = [];
    await renderPages(bytes, 'scans.pdf', pages.map((_, i) => i), OCR_DPI, async (_i, c) => {
      const r = ocrInput(c);
      node.push([hash(r.plain), r.darkened ? hash(r.darkened) : '-']);
    });
    const fresh = await chrome.page(site.url);
    const web = await fresh.eval<string[][]>(`(async () => {
      const { renderPages } = await import('./core/pdf.js'), { ocrInput } = await import('./core/ocr.js');
      const hash = async u => [...new Uint8Array(await crypto.subtle.digest('SHA-256', u))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
      const bytes = Uint8Array.from(atob(${JSON.stringify(bytes.toString('base64'))}), x => x.charCodeAt(0));
      const out = [];
      await renderPages(bytes, 'scans.pdf', ${JSON.stringify(pages.map((_, i) => i))}, ${OCR_DPI}, async (_i, c) => {
        const r = ocrInput(c);
        out.push([await hash(r.plain), r.darkened ? await hash(r.darkened) : '-']);
      });
      return out;
    })()`);
    assert.deepEqual(web, node);
  });

  test('nothing was requested from anywhere but the site, by the page or its workers', () => {
    const outside = chrome.requests.filter(u => !u.startsWith(`${origin}/`) && !/^(blob|data):/.test(u));
    assert.deepEqual(outside, []);
    // The workers were watched too: Tesseract and its data are fetched by the OCR worker, pdf.js's by its worker.
    for (const f of ['tesseract-core-simd-lstm.wasm', 'eng.traineddata.gz', 'pdf.worker.min.mjs']) {
      assert.ok(chrome.requests.some(u => u.endsWith(f)), `saw ${f}`);
    }
    assert.deepEqual(chrome.problems, [], 'no errors and no security-policy violations');
    console.log(`# ${chrome.requests.length} requests, all to ${origin}`);
  });

  test('control: the recorder does see a request to another origin', async () => {
    // A page without the site's policy asks for a reserved name that never resolves (and Chrome cannot look it up).
    const before = chrome.requests.length;
    const control = await chrome.page('data:text/html,<img src="http://papermatrix-control.invalid/x.png">');
    await control.waitFor(`document.querySelector('img').complete`);
    assert.ok(chrome.requests.slice(before).includes('http://papermatrix-control.invalid/x.png'));
  });
});
