import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import * as pm from '../src/index.ts';
import { PEOPLE, markers, rentalFixture, tempDir } from './helpers.ts';

// One full pass over the rental fixture, step by step, ending in page-by-page export checks.
describe('rental grid end to end', () => {
  let dir: string, done: () => Promise<void>;
  before(async () => {
    ({ dir, done } = await tempDir());
    await rentalFixture(dir);
  });
  after(() => done());

  const doc = async (page: string) => {
    const ws = (await pm.load(dir))!;
    return ws.documents.find(d => d.pages.includes(page))!;
  };

  test('open indexes each file as one unsorted document', async () => {
    const r = await pm.open(dir);
    assert.equal(r.created, true);
    assert.deepEqual(r.added, ['ana-license.pdf', 'bundle.pdf', 'lease.pdf']);
    assert.equal(r.pages, 9);
    assert.equal(r.documents, 3);
    const ws = (await pm.load(dir))!;
    assert.ok(ws.documents.every(d => d.status === 'unsorted'));
    const printed = Object.fromEntries(ws.pages.map(p => [p.id, p.printedNumber]));
    assert.deepEqual(printed, {
      'ana-license.pdf#1': null,
      'bundle.pdf#1': 2, 'bundle.pdf#2': 1, 'bundle.pdf#3': 1, 'bundle.pdf#4': 2, 'bundle.pdf#5': null, 'bundle.pdf#6': null,
      'lease.pdf#1': 1, 'lease.pdf#2': 2,
    });
  });

  test('opening again adds nothing', async () => {
    const r = await pm.open(dir);
    assert.deepEqual([r.created, r.added, r.changed, r.missing, r.documents], [false, [], [], [], 3]);
  });

  test('people and starter doc types', async () => {
    await pm.setPeople(dir, { people: PEOPLE });
    const r = await pm.setDocTypes(dir, { starter: 'rentals' });
    assert.equal(r.docTypes[0]!.id, 'photo-id');
  });

  test('split the bundle into its documents', async () => {
    const bundle = await doc('bundle.pdf#1');
    await pm.split(dir, { doc: bundle.id, at: 'bundle.pdf#3' });
    await pm.split(dir, { doc: (await doc('bundle.pdf#3')).id, at: 'bundle.pdf#5' });
    await pm.split(dir, { doc: (await doc('bundle.pdf#5')).id, at: 'bundle.pdf#6' });
    const ws = (await pm.load(dir))!;
    assert.deepEqual(ws.order.map(id => ws.documents.find(d => d.id === id)!.pages), [
      ['ana-license.pdf#1'], ['bundle.pdf#1', 'bundle.pdf#2'], ['bundle.pdf#3', 'bundle.pdf#4'],
      ['bundle.pdf#5'], ['bundle.pdf#6'], ['lease.pdf#1', 'lease.pdf#2'],
    ]);
  });

  test('order by printed page number fixes the reversed pay stubs only', async () => {
    const r = await pm.orderByPageNumber(dir);
    assert.deepEqual((await doc('bundle.pdf#1')).pages, ['bundle.pdf#2', 'bundle.pdf#1']);
    assert.equal(r.changed.length, 1);
  });

  test('suggest labels: names and keywords, ambiguity stays unsorted', async () => {
    const r = await pm.suggestLabels(dir);
    const ws = (await pm.load(dir))!;
    const cell = (page: string) => {
      const d = ws.documents.find(x => x.pages.includes(page))!;
      return [d.owner?.value ?? null, d.type?.value ?? null, d.status];
    };
    assert.deepEqual(cell('ana-license.pdf#1'), ['ana-ruiz', 'photo-id', 'suggested']);
    assert.deepEqual(cell('bundle.pdf#1'), ['ben-okafor', 'pay-stubs', 'suggested']);
    assert.deepEqual(cell('bundle.pdf#3'), ['ana-ruiz', 'bank-statements', 'suggested']);
    assert.deepEqual(cell('bundle.pdf#5'), [null, null, 'unsorted']);
    assert.deepEqual(cell('bundle.pdf#6'), [null, null, 'unsorted']);
    // Lease names both people: no owner guess, but the type is clear.
    assert.deepEqual(cell('lease.pdf#1'), [null, 'lease', 'unsorted']);
    const lease = r.suggestions.find(s => s.type?.value === 'lease')!;
    assert.deepEqual(lease.ambiguousOwner, ['ana-ruiz', 'ben-okafor']);
    for (const d of ws.documents) {
      for (const l of [d.owner, d.type]) if (l) assert.deepEqual([l.source, l.confirmed], ['rule', false]);
    }
  });

  test('exclude the blank page; agent labels the lease owner as a suggestion', async () => {
    await pm.exclude(dir, { pages: ['bundle.pdf#5'], reason: 'blank' });
    const lease = await doc('lease.pdf#1');
    await pm.label(dir, { docs: [lease.id], owner: 'Ana Ruiz', by: 'agent', confidence: 0.7, note: 'named first as tenant' });
    const d = await doc('lease.pdf#1');
    assert.deepEqual(d.owner, { value: 'ana-ruiz', source: 'agent', confidence: 0.7, confirmed: false, note: 'named first as tenant' });
    assert.equal(d.status, 'suggested');
    assert.equal((await doc('bundle.pdf#5')).status, 'excluded');
  });

  test('check lists unsorted, unconfirmed, needs-confirming and missing cells', async () => {
    const r = await pm.check(dir);
    assert.equal(r.ok, false);
    const kinds = (k: string) => r.issues.filter(i => i.kind === k);
    const cells = (k: string) => kinds(k).map(i => [i.person, i.type]).sort();
    assert.equal(kinds('unsorted').length, 1); // bundle#6
    assert.equal(kinds('unconfirmed').length, 8); // 4 docs x owner+type
    // Suggested documents do not fill a required cell; they are listed apart from missing ones.
    assert.deepEqual(cells('needs_confirming'), [['Ana Ruiz', 'Bank statements'], ['Ana Ruiz', 'Photo ID'], ['Ben Okafor', 'Pay stubs']]);
    assert.deepEqual(cells('missing'), [['Ana Ruiz', 'Pay stubs'], ['Ben Okafor', 'Photo ID']]);
    const m = await pm.list(dir, { by: 'missing' });
    assert.deepEqual(m.missing, [
      { person: 'Ana Ruiz', role: 'tenant', missing: ['Pay stubs'], needsConfirming: ['Photo ID', 'Bank statements'] },
      { person: 'Ben Okafor', role: 'guarantor', missing: ['Photo ID'], needsConfirming: ['Pay stubs'] },
    ]);
  });

  test('export refuses unconfirmed suggestions', async () => {
    await assert.rejects(pm.exportPdfs(dir), { code: 'unconfirmed' });
  });

  test('confirm, then export one ordered PDF, checked page by page', async () => {
    const c = await pm.confirm(dir, { all: true });
    assert.equal(c.confirmed.length, 8);
    const r = await pm.exportPdfs(dir);
    assert.equal(r.files.length, 1);
    assert.deepEqual(await markers(r.files[0]!.file), [
      'ana-license.pdf#1', 'bundle.pdf#3', 'bundle.pdf#4', 'lease.pdf#1', 'lease.pdf#2', 'bundle.pdf#2', 'bundle.pdf#1',
    ]);
    assert.deepEqual(r.files[0]!.pages.map(p => p.page), await markers(r.files[0]!.file));
    assert.equal(r.skipped.unsorted.length, 1);
    assert.equal(r.skipped.excluded.length, 1);
  });

  test('export one PDF per person', async () => {
    const r = await pm.exportPdfs(dir, { perPerson: true, out: 'per-person' });
    const byName = Object.fromEntries(await Promise.all(r.files.map(async f => [f.file.split('/').at(-1), await markers(f.file)])));
    assert.deepEqual(byName, {
      'ana-ruiz.pdf': ['ana-license.pdf#1', 'bundle.pdf#3', 'bundle.pdf#4', 'lease.pdf#1', 'lease.pdf#2'],
      'ben-okafor.pdf': ['bundle.pdf#2', 'bundle.pdf#1'],
    });
  });

  test('grid view puts every document in its cell', async () => {
    const g = await pm.list(dir);
    const ana = g.grid!.find(p => p.person === 'Ana Ruiz')!;
    assert.deepEqual(ana.cells.filter(c => c.docs.length).map(c => [c.type, c.docs.flatMap(d => d.pages)]), [
      ['Photo ID', ['ana-license.pdf#1']],
      ['Bank statements', ['bundle.pdf#3', 'bundle.pdf#4']],
      ['Lease', ['lease.pdf#1', 'lease.pdf#2']],
    ]);
    assert.deepEqual(g.unsorted!.map(d => d.pages), [['bundle.pdf#6']]);
  });

  test('a changed source file is reported and blocks export', async () => {
    const path = join(dir, 'lease.pdf');
    const original = await readFile(path);
    await writeFile(path, Buffer.concat([original, Buffer.from('\n% edited\n')]));
    const r = await pm.check(dir);
    assert.ok(r.issues.some(i => i.kind === 'source_changed' && i.file === 'lease.pdf'));
    assert.deepEqual((await pm.open(dir)).changed, ['lease.pdf']);
    await assert.rejects(pm.exportPdfs(dir), { code: 'source_changed' });
    await writeFile(path, original);
  });
});
