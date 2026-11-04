import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import * as pm from '../src/index.ts';
import { uiHandler } from '../src/ui.ts';
import { makePdf, tempDir } from './helpers.ts';
import { networkAttempts } from './no-network.ts';

const PORT = 4870, TOKEN = 'test-token-123', HOST = `127.0.0.1:${PORT}`;

/** Drive the handler with an in-memory request: no socket, so the network stays blocked. */
async function req(dir: string, method: string, url: string, o: { body?: unknown; headers?: Record<string, string> } = {}) {
  const raw = o.body === undefined ? [] : [Buffer.from(typeof o.body === 'string' ? o.body : JSON.stringify(o.body))];
  const r = Object.assign(Readable.from(raw), {
    method, url,
    headers: { host: HOST, 'x-papermatrix-token': TOKEN, ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers },
  }) as unknown as IncomingMessage;
  let status = 0, headers: Record<string, string> = {}, body = Buffer.alloc(0);
  const res = {
    writeHead(s: number, h: Record<string, string>) { status = s; headers = h; },
    end(b: string | Buffer) { body = Buffer.from(b); },
  } as unknown as ServerResponse;
  await uiHandler({ dir, token: TOKEN, port: PORT })(r, res);
  const json = headers['content-type']?.startsWith('application/json') ? JSON.parse(body.toString()) : undefined;
  return { status, headers, body, json };
}

describe('local UI server', () => {
  let dir: string, done: () => Promise<void>;
  before(async () => {
    const t = await tempDir();
    done = t.done;
    dir = await realpath(t.dir);
    await makePdf(join(dir, 'mixed.pdf'), 'mixed.pdf', [
      { lines: ['Acme Widgets Ltd', 'Earnings Statement', 'Employee: Ben Okafor', 'Net pay 2,100.00'] },
      { lines: ['First Example Bank', 'Statement period', 'Account holder: Ana Ruiz', 'Ending balance 1,250.00'] },
    ]);
    await pm.open(dir);
    await pm.setPeople(dir, { people: [{ name: 'Ana Ruiz', role: 'tenant' }, { name: 'Ben Okafor', role: 'tenant' }] });
    await pm.setDocTypes(dir, { starter: 'rentals' });
  });
  after(() => done());

  test('serves the page with a strict policy that loads nothing from elsewhere', async () => {
    const r = await req(dir, 'GET', '/', { headers: { 'x-papermatrix-token': '' } });
    assert.equal(r.status, 200);
    assert.match(r.body.toString(), /<title>PaperMatrix<\/title>/);
    assert.match(r.headers['content-security-policy']!, /default-src 'none'.*connect-src 'self'/);
    assert.doesNotMatch(r.body.toString(), /https?:\/\/(?!x\b)/, 'no outside URLs in the page');
    const csp = r.headers['content-security-policy']!;
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/, 'no inline script or style, no other origins');
    assert.doesNotMatch(r.body.toString(), /<script>|\sstyle=|\son[a-z]+=/, 'nothing inline for the policy to block');
    for (const f of ['/app.js', '/dom.js', '/backend.js', '/style.css']) {
      const x = await req(dir, 'GET', f, { headers: { 'x-papermatrix-token': '' } });
      assert.equal(x.status, 200, f);
      assert.doesNotMatch(x.body.toString(), /https?:\/\/(?!x\b)/, `no outside URLs in ${f}`);
    }
  });

  test('refuses other hosts, other sites and a wrong token', async () => {
    assert.equal((await req(dir, 'GET', '/', { headers: { host: 'evil.example:4870' } })).status, 403);
    assert.equal((await req(dir, 'GET', '/api/state', { headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await req(dir, 'GET', '/api/state', { headers: { 'x-papermatrix-token': 'nope' } })).status, 401);
    assert.equal((await req(dir, 'POST', '/api/op', { body: { op: 'undo' }, headers: { 'x-papermatrix-token': '' } })).status, 401);
  });

  test('state, then a person drags a page into a cell: the label is confirmed', async () => {
    const s = await req(dir, 'GET', '/api/state');
    assert.equal(s.json.ws.documents.length, 1);
    assert.equal(s.json.ws.history, undefined, 'undo history stays on disk');
    assert.equal((await req(dir, 'GET', `/api/state?v=${s.json.version}`)).json.same, true);

    const r = await req(dir, 'POST', '/api/op', { body: { op: 'label', args: { pages: ['mixed.pdf#2'], owner: 'ana-ruiz', type: 'bank-statements' } } });
    assert.equal(r.status, 200);
    const ws = (await pm.load(dir))!;
    const d = ws.documents.find(x => x.pages.includes('mixed.pdf#2'))!;
    assert.deepEqual([d.status, d.owner?.source, d.owner?.confirmed], ['confirmed', 'person', true]);
    assert.notEqual((await req(dir, 'GET', `/api/state?v=${s.json.version}`)).json.same, true);

    await req(dir, 'POST', '/api/op', { body: { op: 'undo' } });
    assert.equal((await pm.load(dir))!.documents.length, 1);
  });

  test('operations keep their argument checks and the folder guard', async () => {
    const bad = await req(dir, 'POST', '/api/op', { body: { op: 'label', args: { pages: ['mixed.pdf#9'], owner: 'ana-ruiz' } } });
    assert.deepEqual([bad.status, bad.json.error.code], [400, 'unknown_page']);
    assert.equal((await req(dir, 'POST', '/api/op', { body: { op: 'open' } })).status, 400);
    assert.equal((await req(dir, 'POST', '/api/op', { body: { op: 'render_page', args: { page: 'mixed.pdf#1' } } })).status, 400);
    const escape = await req(dir, 'POST', '/api/op', { body: { op: 'export', args: { out: '/tmp/elsewhere' } } });
    assert.equal(escape.json.error.code, 'path_not_allowed');
    assert.equal((await req(dir, 'POST', '/api/op', { body: '{nope' })).status, 400);
    assert.equal((await req(dir, 'POST', '/api/op', { body: 'x'.repeat(2 << 20) })).status, 400);
  });

  test('page images are rendered on this machine', async () => {
    const r = await req(dir, 'GET', '/api/page.png?page=mixed.pdf%231&dpi=36');
    assert.equal(r.status, 200);
    assert.deepEqual([...r.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal((await req(dir, 'GET', '/api/page.png?page=..%2F..%2Fetc&dpi=36')).status, 400);
    assert.deepEqual(networkAttempts(), []);
  });
  test('open_review starts the page for the agent\'s folder and returns the full address with its code', async () => {
    process.env.PAPERMATRIX_NO_BROWSER = '1';
    const { callTool, closeReviews } = await import('../src/mcp.ts');
    try {
      const o = { roots: [dir], defaultDir: dir };
      const a = (await callTool(o, 'open_review', {})).structuredContent as { url: string; opened: boolean };
      assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/#[\w-]{20,}$/);
      assert.equal(a.opened, false);
      assert.equal(((await callTool(o, 'open_review', {})).structuredContent as { url: string }).url, a.url, 'one page per folder');
      assert.equal(((await callTool(o, 'open_review', { dir: '/' })) as { isError?: boolean }).isError, true, 'only allowed folders');
    } finally {
      await closeReviews();
      delete process.env.PAPERMATRIX_NO_BROWSER;
    }
  });
});
