import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import * as pm from '../src/index.ts';

// Contributed starter lists are checked here, so a bad file fails `pnpm test` with a message saying what to fix.
test('every starter file is valid and loads', async () => {
  const files = (await readdir(new URL('../starters/', import.meta.url))).filter(f => f.endsWith('.json'));
  assert.ok(files.length >= 5);
  for (const f of files) {
    const s = JSON.parse(await readFile(new URL(`../starters/${f}`, import.meta.url), 'utf8'));
    assert.deepEqual(pm.checkStarter(f.slice(0, -5), s), [], f);
  }
  assert.deepEqual(Object.keys(pm.STARTERS).sort(), files.map(f => f.slice(0, -5)).sort());
});

test('checkStarter says what is wrong', () => {
  const bad = pm.checkStarter('Tax Prep', {
    description: '', roles: ['client'],
    docTypes: [{ id: 'w2', name: 'W-2', requiredFor: ['spouse'] }, { id: 'w2', name: '' }, { id: 'Bad Id', name: 'x', rule: { keywords: 'w-2' } }],
  });
  assert.deepEqual(bad, [
    'file name "Tax Prep" must be lowercase words joined by "-"',
    'description must be a non-empty string',
    'docTypes[0].requiredFor must list roles from "roles"',
    'docTypes[1].id "w2" is used twice',
    'docTypes[1].name must be a non-empty string',
    'docTypes[2].id must be lowercase words joined by "-"',
    'docTypes[2].rule.keywords must be a list of strings',
  ]);
});
