import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import * as pm from '../src/index.ts';
import { makePdf, tempDir } from './helpers.ts';

const run = promisify(execFile);
const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const NO_NET = join(import.meta.dirname, 'no-network.ts');
const N = 8;

describe('changes from several places at once', () => {
  let dir: string, done: () => Promise<void>;
  before(async () => {
    ({ dir, done } = await tempDir());
    await makePdf(join(dir, 'pile.pdf'), 'pile.pdf', Array.from({ length: N }, (_, i) => ({ lines: [`Page ${i + 1}`] })));
    await pm.open(dir);
  });
  after(() => done());

  test('in one process (the UI serving several clicks): none is lost', async () => {
    await Promise.all(Array.from({ length: N }, (_, i) => pm.exclude(dir, { pages: [`pile.pdf#${i + 1}`] })));
    const ws = (await pm.load(dir))!;
    assert.equal(ws.pages.filter(p => p.excluded).length, N);
    assert.equal(ws.history.length, N);
  });

  test('in separate processes (a person in the UI, an agent over MCP, the CLI): none is lost', async () => {
    await Promise.all(Array.from({ length: N }, (_, i) =>
      run(process.execPath, ['--import', NO_NET, CLI, 'restore', '--pages', `pile.pdf#${i + 1}`, '--dir', dir, '--json'])));
    const ws = (await pm.load(dir))!;
    assert.equal(ws.pages.filter(p => p.excluded).length, 0);
    assert.equal(ws.history.length, 2 * N);
    assert.ok(!(await readdir(dir)).includes('.papermatrix.lock'), 'lock released');
  });

  test('a lock left by a process that died is taken over', async () => {
    await writeFile(join(dir, '.papermatrix.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    await pm.exclude(dir, { pages: ['pile.pdf#1'] });
    assert.equal((await pm.load(dir))!.pages[0]!.excluded, true);
    assert.ok(!(await readdir(dir)).includes('.papermatrix.lock'));
  });
});
