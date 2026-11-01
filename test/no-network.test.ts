import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { after, before, describe, test } from 'node:test';
import * as pm from '../src/index.ts';
import { networkAttempts } from './no-network.ts';
import { PEOPLE, rentalFixture, tempDir } from './helpers.ts';

describe('no network', () => {
  let dir: string, done: () => Promise<void>;
  before(async () => {
    ({ dir, done } = await tempDir());
    await rentalFixture(dir);
  });
  after(() => done());

  test('the blocker is active: outbound calls fail', async () => {
    await assert.rejects(fetch('https://example.com'), /Network blocked/);
    assert.throws(() => http.get('http://example.com'), /Network blocked/);
    assert.throws(() => net.connect(80, 'example.com'), /Network blocked/);
    assert.throws(() => dns.lookup('example.com'), /Network blocked/);
    assert.equal(networkAttempts().length, 4);
    networkAttempts().length = 0;
  });

  test('every operation runs with zero network attempts', async () => {
    await pm.open(dir);
    await pm.setPeople(dir, { people: PEOPLE });
    await pm.setDocTypes(dir, { starter: 'rentals' });
    await pm.orderByPageNumber(dir);
    await pm.suggestLabels(dir);
    await pm.text(dir, { pages: ['lease.pdf'] });
    await pm.label(dir, { pages: ['lease.pdf'], owner: 'Ana Ruiz', by: 'person' });
    await pm.exclude(dir, { pages: ['bundle.pdf#5-6'] });
    await pm.confirm(dir, { all: true });
    await pm.list(dir);
    await pm.check(dir);
    const r = await pm.exportPdfs(dir);
    assert.ok(r.files[0]!.pages.length > 0);
    await pm.undo(dir);
    assert.deepEqual(networkAttempts(), []);
  });
});
