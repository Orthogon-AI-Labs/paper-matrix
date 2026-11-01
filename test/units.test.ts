import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { findPrintedNumber, suggestOwner, suggestType, STARTERS } from '../src/index.ts';
import { parseWorkspace } from '../src/schema.ts';
import { emptyWorkspace } from '../src/workspace.ts';

describe('findPrintedNumber', () => {
  const H = 792;
  const at = (str: string, y: number) => ({ str, y });
  test('footer forms', () => {
    assert.equal(findPrintedNumber([at('Page 3 of 9', 30)], H), 3);
    assert.equal(findPrintedNumber([at('4/9', 30)], H), 4);
    assert.equal(findPrintedNumber([at('- 7 -', 30)], H), 7);
    assert.equal(findPrintedNumber([at('12', 20)], H), 12);
  });
  test('header used when footer has none', () => {
    assert.equal(findPrintedNumber([at('page 5', 770)], H), 5);
  });
  test('"Page N" beats a bare number; numbers in the body are ignored', () => {
    assert.equal(findPrintedNumber([at('2026', 25), at('Page 2', 30)], H), 2);
    assert.equal(findPrintedNumber([at('42', 400)], H), null);
    assert.equal(findPrintedNumber([at('Total 42', 30)], H), null);
  });
});

describe('suggest', () => {
  const people = [
    { id: 'ana', name: 'Ana Ruiz', role: 'tenant' },
    { id: 'jose', name: 'José Núñez', role: 'guarantor', aliases: ['Pepe Núñez'] },
    { id: 'ben', name: 'Ben Ode', role: 'guarantor' },
  ];
  test('one name found', () => {
    assert.equal(suggestOwner('Statement for ANA  RUIZ', people).pick?.value, 'ana');
  });
  test('accents, "Last, First" and aliases', () => {
    assert.equal(suggestOwner('NUNEZ, JOSE', people).pick?.value, 'jose');
    assert.equal(suggestOwner('dear pepe nunez', people).pick?.value, 'jose');
  });
  test('whole words only', () => {
    assert.equal(suggestOwner('Benjamin Odessa', people).pick, null);
  });
  test('two people named: no guess', () => {
    const g = suggestOwner('Ana Ruiz and Ben Ode', people);
    assert.equal(g.pick, null);
    assert.deepEqual(g.ambiguous, ['ana', 'ben']);
  });
  test('type: most keywords wins, ties give no guess', () => {
    const types = STARTERS.rentals!;
    const g = suggestType('Earnings statement. Net pay 100. Pay period May.', types);
    assert.equal(g.pick?.value, 'pay-stubs');
    assert.equal(g.pick?.confidence, 0.8);
    const tie = suggestType('passport ... bank statement', types);
    assert.equal(tie.pick, null);
    assert.deepEqual(tie.ambiguous.sort(), ['bank-statements', 'photo-id']);
  });
});

describe('workspace schema', () => {
  const valid = () => ({
    ...emptyWorkspace(),
    sources: [{ file: 'a.pdf', sha256: 'x', pageCount: 2 }],
    pages: [
      { id: 'a.pdf#1', source: 'a.pdf', index: 0, printedNumber: null, excluded: false },
      { id: 'a.pdf#2', source: 'a.pdf', index: 1, printedNumber: 2, excluded: false },
    ],
    people: [{ id: 'ana', name: 'Ana', role: 'tenant' }],
    documents: [{
      id: 'd1', pages: ['a.pdf#1', 'a.pdf#2'], status: 'unsorted',
      owner: { value: 'ana', source: 'rule', confidence: 0.9, confirmed: false }, type: null,
    }],
    order: ['d1'],
    nextDocId: 2,
  });
  const rejects = (mut: (w: any) => void, msg: RegExp) => {
    const w = structuredClone(valid());
    mut(w);
    assert.throws(() => parseWorkspace(JSON.parse(JSON.stringify(w))), { code: 'invalid_workspace', message: msg });
  };
  test('accepts a valid workspace', () => {
    assert.equal(parseWorkspace(valid()).documents[0]!.owner!.value, 'ana');
  });
  test('rejects a different schema version', () => rejects(w => (w.schema = 'papermatrix/0'), /schema/));
  test('rejects a path as a source file', () => rejects(w => {
    w.sources[0].file = '../a.pdf';
    w.pages.forEach((p: any) => (p.source = '../a.pdf'));
  }, /file name/));
  test('rejects a page in two documents', () => rejects(w => {
    w.documents.push({ id: 'd2', pages: ['a.pdf#1'], status: 'unsorted', owner: null, type: null });
    w.order.push('d2');
  }, /more than one document/));
  test('rejects a page in no document', () => rejects(w => (w.documents[0].pages = ['a.pdf#1']), /in no document/));
  test('rejects a label naming an unknown person', () => rejects(w => (w.documents[0].owner.value = 'zed'), /not a person/));
  test('rejects a bad label source and confidence', () => {
    rejects(w => (w.documents[0].owner.source = 'guess'), /source/);
    rejects(w => (w.documents[0].owner.confidence = 2), /confidence/);
  });
  test('rejects order out of step with documents', () => rejects(w => (w.order = []), /order/));
});
