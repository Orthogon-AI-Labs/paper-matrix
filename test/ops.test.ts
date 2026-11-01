import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import * as pm from '../src/index.ts';
import { PEOPLE, makePdf, rentalFixture, tempDir } from './helpers.ts';

describe('operations', () => {
  let dir: string, done: () => Promise<void>;
  beforeEach(async () => {
    ({ dir, done } = await tempDir());
    await rentalFixture(dir);
    await pm.open(dir);
    await pm.setPeople(dir, { people: PEOPLE });
    await pm.setDocTypes(dir, { starter: 'rentals' });
  });
  afterEach(() => done());

  const ws = async () => (await pm.load(dir))!;
  const docOf = async (page: string) => (await ws()).documents.find(d => d.pages.includes(page))!;
  const raw = () => readFile(join(dir, pm.WORKSPACE_FILE), 'utf8');

  test('labelling some pages of a document carves them into a new one', async () => {
    const r = await pm.label(dir, { pages: ['bundle.pdf#3-4'], owner: 'ana-ruiz', type: 'Bank statements', by: 'person' });
    const d = await docOf('bundle.pdf#3');
    assert.equal(d.id, r.docs[0]);
    assert.deepEqual(d.pages, ['bundle.pdf#3', 'bundle.pdf#4']);
    assert.equal(d.status, 'confirmed');
    assert.deepEqual(d.owner, { value: 'ana-ruiz', source: 'person', confidence: 1, confirmed: true });
    assert.deepEqual((await docOf('bundle.pdf#1')).pages, ['bundle.pdf#1', 'bundle.pdf#2', 'bundle.pdf#5', 'bundle.pdf#6']);
    // The new document sits right after the one it came from.
    const w = await ws();
    assert.equal(w.order.indexOf(d.id), w.order.indexOf((await docOf('bundle.pdf#1')).id) + 1);
  });

  test('label defaults to an agent suggestion; owner only leaves it unsorted', async () => {
    await pm.label(dir, { pages: ['ana-license.pdf'], owner: 'Ana Ruiz' });
    const d = await docOf('ana-license.pdf#1');
    assert.deepEqual([d.owner!.source, d.owner!.confirmed, d.status], ['agent', false, 'unsorted']);
  });

  test('label rejects unknown people and types', async () => {
    await assert.rejects(pm.label(dir, { pages: ['lease.pdf'], owner: 'Zed' }), { code: 'unknown_person' });
    await assert.rejects(pm.label(dir, { pages: ['lease.pdf'], type: 'Nope' }), { code: 'unknown_doc_type' });
    await assert.rejects(pm.label(dir, { pages: ['lease.pdf#3'], type: 'Lease' }), { code: 'unknown_page' });
  });

  test('a failed operation writes nothing', async () => {
    const before = await raw();
    await assert.rejects(pm.join(dir, { docs: ['d1', 'd99'] }), { code: 'unknown_document' });
    assert.equal(await raw(), before);
  });

  test('move pages into another document at a position, and into a new one', async () => {
    const lease = await docOf('lease.pdf#1');
    await pm.move(dir, { pages: ['bundle.pdf#6'], to: lease.id, at: 1 });
    assert.deepEqual((await docOf('lease.pdf#1')).pages, ['lease.pdf#1', 'bundle.pdf#6', 'lease.pdf#2']);
    const r = await pm.move(dir, { pages: ['bundle.pdf#6'], to: 'new' });
    assert.deepEqual((await docOf('bundle.pdf#6')).id, r.doc);
  });

  test('moving every page out removes the empty document', async () => {
    const lic = await docOf('ana-license.pdf#1');
    await pm.move(dir, { pages: ['ana-license.pdf#1'], to: (await docOf('lease.pdf#1')).id });
    const w = await ws();
    assert.ok(!w.documents.some(d => d.id === lic.id));
    assert.ok(!w.order.includes(lic.id));
  });

  test('reorder pages in a document and documents in order', async () => {
    const lease = await docOf('lease.pdf#1');
    await assert.rejects(pm.reorder(dir, { doc: lease.id, pages: ['lease.pdf#2'] }), { code: 'bad_args' });
    await pm.reorder(dir, { doc: lease.id, pages: ['lease.pdf#2', 'lease.pdf#1'] });
    assert.deepEqual((await docOf('lease.pdf#1')).pages, ['lease.pdf#2', 'lease.pdf#1']);
    const [a, b, c] = (await ws()).order;
    await pm.reorder(dir, { docs: [c!, a!] });
    assert.deepEqual((await ws()).order, [c, b, a]);
  });

  test('split and join', async () => {
    const bundle = await docOf('bundle.pdf#1');
    await assert.rejects(pm.split(dir, { doc: bundle.id, at: 'bundle.pdf#1' }), { code: 'bad_args' });
    await pm.label(dir, { docs: [bundle.id], owner: 'ben-okafor', by: 'person' });
    const s = await pm.split(dir, { doc: bundle.id, at: 'bundle.pdf#3' });
    const tail = (await ws()).documents.find(d => d.id === s.docs[1])!;
    assert.deepEqual([tail.owner, tail.status], [null, 'unsorted']); // the new part starts unlabelled
    await pm.label(dir, { docs: [tail.id], owner: 'ana-ruiz', by: 'person' });
    const j = await pm.join(dir, { docs: [bundle.id, tail.id] });
    const d = (await ws()).documents.find(x => x.id === j.doc)!;
    assert.equal(d.pages.length, 6);
    assert.equal(d.owner!.value, 'ben-okafor');
    assert.deepEqual(j.dropped, [`${tail.id}.owner=ana-ruiz`]);
  });

  test('exclude and restore pages, and whole documents', async () => {
    await pm.exclude(dir, { pages: ['bundle.pdf#5'], reason: 'blank' });
    let p = (await ws()).pages.find(x => x.id === 'bundle.pdf#5')!;
    assert.deepEqual([p.excluded, p.excludeReason], [true, 'blank']);
    await pm.restore(dir, { pages: ['bundle.pdf#5'] });
    p = (await ws()).pages.find(x => x.id === 'bundle.pdf#5')!;
    assert.deepEqual([p.excluded, p.excludeReason], [false, undefined]);
    const lease = await docOf('lease.pdf#1');
    await pm.exclude(dir, { docs: [lease.id] });
    assert.equal((await docOf('lease.pdf#1')).status, 'excluded');
  });

  test('suggestions never overwrite person or agent labels', async () => {
    await pm.label(dir, { pages: ['bundle.pdf#1-2'], owner: 'ana-ruiz', by: 'person' });
    await pm.label(dir, { pages: ['lease.pdf'], type: 'Photo ID', by: 'agent' });
    await pm.suggestLabels(dir);
    const stub = await docOf('bundle.pdf#1');
    assert.deepEqual([stub.owner!.value, stub.owner!.source, stub.type!.value, stub.type!.source],
      ['ana-ruiz', 'person', 'pay-stubs', 'rule']);
    assert.equal((await docOf('lease.pdf#1')).type!.source, 'agent');
  });

  test('confirm one field', async () => {
    await pm.suggestLabels(dir);
    const lic = await docOf('ana-license.pdf#1');
    const r = await pm.confirm(dir, { docs: [lic.id], field: 'owner' });
    assert.deepEqual(r.confirmed, [`${lic.id}.owner`]);
    const d = await docOf('ana-license.pdf#1');
    assert.deepEqual([d.owner!.confirmed, d.type!.confirmed, d.status], [true, false, 'suggested']);
  });

  test('a suggested document does not fill a required cell until confirmed', async () => {
    const kinds = async () => (await pm.check(dir)).issues
      .filter(i => i.person === 'Ben Okafor' && i.type === 'Pay stubs').map(i => i.kind);
    assert.deepEqual(await kinds(), ['missing']);
    const r = await pm.label(dir, { pages: ['bundle.pdf#1-2'], owner: 'ben-okafor', type: 'pay-stubs', by: 'agent' });
    assert.deepEqual(await kinds(), ['needs_confirming']);
    await pm.confirm(dir, { docs: r.docs, field: 'owner' }); // half confirmed is still not confirmed
    assert.deepEqual(await kinds(), ['needs_confirming']);
    await pm.confirm(dir, { docs: r.docs });
    assert.deepEqual(await kinds(), []);
  });

  test('removing a person sends their documents back to Unsorted', async () => {
    await pm.label(dir, { pages: ['lease.pdf'], owner: 'ben-okafor', type: 'lease', by: 'person' });
    const r = await pm.setPeople(dir, { people: [PEOPLE[0]!] });
    const d = await docOf('lease.pdf#1');
    assert.deepEqual(r.cleared, [d.id]);
    assert.deepEqual([d.owner, d.status], [null, 'unsorted']);
  });

  test('undo steps back one change at a time', async () => {
    const start = (await ws()).documents;
    await pm.label(dir, { pages: ['bundle.pdf#3-4'], owner: 'ana-ruiz', by: 'person' });
    await pm.exclude(dir, { pages: ['bundle.pdf#5'] });
    assert.equal((await pm.undo(dir)).undid, 'exclude');
    assert.equal((await ws()).pages.find(p => p.id === 'bundle.pdf#5')!.excluded, false);
    assert.equal((await pm.undo(dir)).undid, 'label');
    assert.deepEqual((await ws()).documents, start);
  });

  test('a no-op change adds no undo step', async () => {
    const n = (await ws()).history.length;
    await pm.orderByPageNumber(dir, { docs: [(await docOf('lease.pdf#1')).id] });
    assert.equal((await ws()).history.length, n);
  });

  test('undo history is capped', async () => {
    for (let i = 0; i < pm.HISTORY_LIMIT + 5; i++) {
      await pm.exclude(dir, { pages: ['bundle.pdf#5'], reason: `r${i}` });
    }
    assert.equal((await ws()).history.length, pm.HISTORY_LIMIT);
  });

  test('a corrupt workspace file is refused with a clear error', async () => {
    await writeFile(join(dir, pm.WORKSPACE_FILE), '{"schema":"papermatrix/1"');
    await assert.rejects(pm.list(dir), { code: 'invalid_workspace', message: /not valid JSON/ });
  });

  test('open adds new files later as new documents, and reports missing ones', async () => {
    await makePdf(join(dir, 'late.pdf'), 'late.pdf', [{ lines: ['Passport', 'Ben Okafor'] }]);
    const r = await pm.open(dir);
    assert.deepEqual([r.added, r.documents], [['late.pdf'], 4]);
    await rm(join(dir, 'late.pdf'));
    assert.deepEqual((await pm.open(dir)).missing, ['late.pdf']);
    assert.ok((await pm.check(dir)).issues.some(i => i.kind === 'source_missing' && i.file === 'late.pdf'));
  });

  test('render_page is not in milestone 1', async () => {
    await assert.rejects(pm.renderPage(), { code: 'not_implemented' });
  });
});
