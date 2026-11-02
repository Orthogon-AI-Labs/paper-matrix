import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import * as pm from '../src/index.ts';
import { tempDir } from './helpers.ts';
import { Client } from './mcp-client.ts';
import { networkAttempts } from './no-network.ts';
import { makeScanPdf } from './scan.ts';

const PNG = [0x89, 0x50, 0x4e, 0x47];

/**
 * mixed.pdf: #1 born-digital pay stub (Ben Okafor), #2 flatbed scan of a bank statement (Ana Ruiz, "Page 2 of 2"),
 * #3 sideways phone-style licence (Ben Okafor), #4 noisy scan of the statement's page 1.
 */
async function scanFixture(dir: string) {
  await makeScanPdf(join(dir, 'mixed.pdf'), [
    { capture: 'text', lines: ['Acme Widgets Ltd', 'Earnings Statement', 'Employee: Ben Okafor', 'Net pay 2,100.00'] },
    { capture: 'flatbed', seed: 11, lines: ['First Example Bank', 'Transactions', 'Account holder: Ana Ruiz', 'Ending balance 1,250.00'], footer: 'Page 2 of 2' },
    { capture: 'sideways', seed: 12, lines: ['STATE OF NOWHERE', 'DRIVER LICENSE', 'OKAFOR, BEN', 'DOB 1990-01-02'] },
    { capture: 'noisy', seed: 13, lines: ['First Example Bank', 'Monthly Statement', 'Account holder: Ana Ruiz', 'Beginning balance 1,000.00'], footer: 'Page 1 of 2' },
  ]);
}

describe('scanned pages', () => {
  let dir: string, done: () => Promise<void>;
  before(async () => {
    ({ dir, done } = await tempDir());
    await scanFixture(dir);
  });
  after(() => done());

  test('open reads image-only pages by OCR, offline, and finds their printed page numbers', async () => {
    const r = await pm.open(dir);
    assert.deepEqual(r.scanned, { pages: 3, ocr: 3 });
    const ws = (await pm.load(dir))!;
    assert.deepEqual(ws.pages.map(p => p.printedNumber), [null, 2, null, 1]);
    assert.ok((await stat(join(dir, '.papermatrix-ocr.json'))).size > 0);
    assert.deepEqual(networkAttempts(), []);
  });

  test('text marks each OCR line with its confidence; sideways pages are turned upright', async () => {
    const { pages } = await pm.text(dir, { pages: ['mixed.pdf'] });
    assert.deepEqual(pages.map(p => p.textSource), ['text-layer', 'ocr', 'ocr', 'ocr']);
    assert.match(pages[0]!.text, /^Acme Widgets Ltd/);
    for (const p of pages.slice(1)) {
      for (const line of p.text.split('\n')) assert.match(line, /^\[ocr (0\.\d\d|1\.00)\] \S/);
      assert.ok((p as { ocrConfidence: number }).ocrConfidence > 0.7, `${p.page} confidence`);
    }
    assert.match(pages[1]!.text, /Account holder: Ana Ruiz/);
    assert.match(pages[2]!.text, /OKAFOR, BEN/);
    assert.ok([90, 270].includes((pages[2] as { rotation?: number }).rotation!));
    assert.match(pages[3]!.text, /Account holder: Ana Ruiz/);
  });

  test('suggest_labels uses OCR text', async () => {
    await pm.setPeople(dir, { people: [{ name: 'Ana Ruiz', role: 'tenant' }, { name: 'Ben Okafor', role: 'guarantor' }] });
    await pm.setDocTypes(dir, { starter: 'rentals' });
    await pm.split(dir, { doc: 'd1', at: 'mixed.pdf#2' });
    await pm.split(dir, { doc: 'd2', at: 'mixed.pdf#3' });
    await pm.split(dir, { doc: 'd3', at: 'mixed.pdf#4' });
    await pm.suggestLabels(dir);
    const ws = (await pm.load(dir))!;
    const cell = (page: string) => {
      const d = ws.documents.find(x => x.pages.includes(page))!;
      return [d.owner?.value, d.type?.value];
    };
    assert.deepEqual(cell('mixed.pdf#2'), ['ana-ruiz', 'bank-statements']);
    assert.deepEqual(cell('mixed.pdf#3'), ['ben-okafor', 'photo-id']);
    assert.deepEqual(cell('mixed.pdf#4'), ['ana-ruiz', 'bank-statements']);
  });

  test('render_page writes a PNG, upright for a sideways scan', async () => {
    const r = await pm.renderPage(dir, { page: 'mixed.pdf#3' });
    assert.deepEqual([r.width, r.height, r.dpi], [850, 1100, 100]);
    assert.ok([90, 270].includes(r.rotated));
    assert.equal(r.file, join(dir, '.papermatrix-renders', 'mixed.pdf_3.png'));
    assert.deepEqual([...(await readFile(r.file)).subarray(0, 4)], PNG);
    const plain = await pm.renderPage(dir, { page: 'mixed.pdf#1', dpi: 50, rotate: 0, out: 'p1.png' });
    assert.deepEqual([plain.width, plain.height, plain.rotated], [425, 550, 0]);
    await assert.rejects(pm.renderPage(dir, { page: 'mixed.pdf#9' }), { code: 'unknown_page' });
    await assert.rejects(pm.renderPage(dir, { page: 'mixed.pdf' }), { code: 'bad_args' });
    await assert.rejects(pm.renderPage(dir, { page: 'mixed.pdf#1', dpi: 900 }), { code: 'bad_args' });
    await assert.rejects(pm.renderPage(dir, { page: 'mixed.pdf#1', out: 'x.jpg' }), { code: 'bad_args' });
    assert.deepEqual(networkAttempts(), []);
  });

  test('with OCR off, scanned pages say why they are empty', async () => {
    process.env.PAPERMATRIX_OCR = 'off';
    try {
      const { pages } = await pm.text(dir, { pages: ['mixed.pdf#2'] });
      assert.equal(pages[0]!.textSource, 'none');
      assert.match((pages[0] as { note: string }).note, /OCR is turned off/);
    } finally {
      delete process.env.PAPERMATRIX_OCR;
    }
  });
});

describe('page numbers on scans', () => {
  let dir: string, done: () => Promise<void>;
  before(async () => ({ dir, done } = await tempDir()));
  after(() => done());

  // Footers the full-page OCR misread before: "1/2" as 172, "4/4" as 44, "2 of 2" as "20f2" (pages from the OCR bench).
  test('footers like "1/2" and "2 of 2" are read from the margin, never run together', async () => {
    await makeScanPdf(join(dir, 'footers.pdf'), [
      { capture: 'noisy', seed: 70002, footer: '1/2', lines: ['Northwind Logistics', 'Earnings Statement', 'Employee: Maya R. Okafor', 'Pay period: 2026-08-01 to 2026-08-15', 'Gross pay 4,312.55', 'Net pay 3,120.08'] },
      { capture: 'blur', seed: 70043, footer: '4/4', lines: ['Form W-2 Wage and Tax Statement 2025', "Employee's name: Grace L. Haddad", 'Employer: Lumen Software Ltd', 'Wages, tips 82,400.00'] },
      { capture: 'flatbed', seed: 70041, footer: '2 of 2', lines: ['Form W-2 Wage and Tax Statement 2025', "Employee's name: Grace L. Haddad", 'Employer: Lumen Software Ltd', 'Wages, tips 82,400.00'] },
    ]);
    await pm.open(dir);
    const [a, b, c] = (await pm.load(dir))!.pages.map(p => p.printedNumber);
    assert.deepEqual([a, c], [1, 2]);
    assert.ok(b === 4 || b === null, `4/4 read as ${b}: better no number than a wrong one`);
  });
});

describe('scanned pages over MCP', () => {
  let root: string, done: () => Promise<void>, c: Client;
  before(async () => {
    ({ dir: root, done } = await tempDir());
    await scanFixture(root);
    c = new Client(['--root', root, '--images']);
    await c.init();
  });
  after(async () => {
    assert.equal(await c.close(), 0);
    assert.doesNotMatch(c.stderr, /PM-NETWORK-ATTEMPT/);
    await done();
  });

  test('text returns OCR lines and render_page returns the image', async () => {
    assert.deepEqual((await c.ok('open', { dir: root })).scanned, { pages: 3, ocr: 3 });
    const t = await c.ok('text', { dir: root, pages: ['mixed.pdf#3'] });
    assert.match(t.pages[0].text, /\[ocr \d\.\d\d\] OKAFOR, BEN/);
    const r = await c.call('render_page', { dir: root, page: 'mixed.pdf#2', dpi: 72 });
    assert.equal(r.isError, false);
    assert.equal(r.content[0].type, 'image');
    assert.equal(r.content[0].mimeType, 'image/png');
    assert.deepEqual([...Buffer.from(r.content[0].data, 'base64').subarray(0, 4)], PNG);
    assert.deepEqual([r.data.width, r.data.height], [612, 792]);
    const escape = await c.call('render_page', { dir: root, page: 'mixed.pdf#2', out: '../outside.png' });
    assert.equal(escape.data.error.code, 'path_not_allowed');
  });

  test('without --images the model gets text only: no render_page, no image content', async () => {
    const t = new Client(['--root', root]);
    try {
      const init = await t.init();
      assert.match(init.instructions, /Page images are off/);
      assert.doesNotMatch(init.instructions, /render_page/);
      const { tools } = (await t.request('tools/list')).result;
      assert.ok(!tools.some((x: any) => x.name === 'render_page'));
      assert.ok(tools.every((x: any) => !x.description.includes('render_page')));
      assert.equal((await t.request('tools/call', { name: 'render_page', arguments: { dir: root, page: 'mixed.pdf#2' } })).error.code, -32602);
      const text = await t.call('text', { dir: root, pages: ['mixed.pdf#3'] });
      assert.ok(text.content.every((x: any) => x.type === 'text'));
    } finally {
      assert.equal(await t.close(), 0);
      assert.doesNotMatch(t.stderr, /PM-NETWORK-ATTEMPT/);
    }
  });
});
