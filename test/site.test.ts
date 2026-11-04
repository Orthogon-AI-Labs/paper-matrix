// The website in a real browser (the installed Chrome, headless): drop PDFs, sort, confirm, export, and prove that
// nothing is requested from anywhere but the site itself. Skipped when Chrome is not installed.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { buildSite } from '../scripts/build-site.ts';
import { serveSite } from '../scripts/site-server.ts';
import { parseWorkspace } from '../src/schema.ts';
import { Chrome, chromePath, type Page } from './chrome.ts';
import { markers, tempDir } from './helpers.ts';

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
