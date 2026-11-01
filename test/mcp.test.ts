import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { markers, rentalFixture, tempDir } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const noNet = fileURLToPath(new URL('./no-network.ts', import.meta.url));

/** A minimal MCP client over the server's stdio, with the network blocked in the server process. */
class Client {
  proc: ChildProcessWithoutNullStreams;
  stderr = '';
  private next = 1;
  private waiting = new Map<number | null, (m: any) => void>();
  constructor(args: string[]) {
    this.proc = spawn(process.execPath, ['--import', noNet, cli, 'mcp', ...args], {
      env: { ...process.env, PM_NETWORK_REPORT: '1' },
    });
    this.proc.stderr.on('data', d => (this.stderr += d));
    createInterface({ input: this.proc.stdout }).on('line', line => {
      const m = JSON.parse(line);
      this.waiting.get(m.id)?.(m);
      this.waiting.delete(m.id);
    });
  }
  raw(line: string, id: number | null): Promise<any> {
    return new Promise(res => {
      this.waiting.set(id, res);
      this.proc.stdin.write(line + '\n');
    });
  }
  request(method: string, params?: unknown): Promise<any> {
    const id = this.next++;
    return this.raw(JSON.stringify({ jsonrpc: '2.0', id, method, params }), id);
  }
  notify(method: string) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }
  async init(version = '2025-11-25') {
    const r = await this.request('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    this.notify('notifications/initialized');
    return r.result;
  }
  /** Call a tool; returns structuredContent, and checks the text content says the same. */
  async call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: any }> {
    const r = await this.request('tools/call', { name, arguments: args });
    assert.ok(r.result, `tools/call ${name} gave a JSON-RPC error: ${JSON.stringify(r.error)}`);
    assert.deepEqual(JSON.parse(r.result.content[0].text), r.result.structuredContent);
    return { isError: !!r.result.isError, data: r.result.structuredContent };
  }
  async ok(name: string, args: Record<string, unknown>) {
    const r = await this.call(name, args);
    assert.equal(r.isError, false, `${name}: ${JSON.stringify(r.data)}`);
    return r.data;
  }
  close(): Promise<number | null> {
    this.proc.stdin.end();
    return new Promise(res => this.proc.on('close', res));
  }
}

describe('mcp server', () => {
  let root: string, dir: string, done: () => Promise<void>, c: Client;
  before(async () => {
    ({ dir: root, done } = await tempDir());
    dir = join(root, 'case-1');
    await mkdir(dir);
    await rentalFixture(dir);
    c = new Client(['--root', root]);
  });
  after(async () => {
    assert.equal(await c.close(), 0);
    assert.doesNotMatch(c.stderr, /PM-NETWORK-ATTEMPT/);
    await done();
  });

  test('initialize negotiates the protocol version', async () => {
    const r = await c.init();
    assert.equal(r.protocolVersion, '2025-11-25');
    assert.deepEqual(r.capabilities, { tools: { listChanged: false } });
    assert.equal(r.serverInfo.name, 'papermatrix');
    assert.match(r.instructions, /sent to your model/);
    const old = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(old.result.protocolVersion, '2025-06-18');
    const unknown = await c.request('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
    assert.equal(unknown.result.protocolVersion, '2025-11-25');
    assert.deepEqual((await c.request('ping')).result, {});
  });

  test('lists one tool per operation, each with a description and input schema', async () => {
    const { tools } = (await c.request('tools/list')).result;
    assert.deepEqual(tools.map((t: any) => t.name).sort(), [
      'check', 'confirm', 'exclude', 'export', 'join', 'label', 'list', 'move', 'open', 'order_by_page_number',
      'reorder', 'restore', 'set_doc_types', 'set_people', 'split', 'suggest_labels', 'text', 'undo',
    ]);
    for (const t of tools) {
      assert.ok(t.description.length > 30, t.name);
      assert.equal(t.inputSchema.type, 'object');
      assert.ok(t.inputSchema.required.includes('dir'), `${t.name} requires dir when the server has no --dir`);
      assert.equal(t.annotations.openWorldHint, false);
    }
    const label = tools.find((t: any) => t.name === 'label');
    assert.equal(label.inputSchema.properties.by, undefined); // agents cannot label as a person
  });

  test('a full sort and export through MCP calls', async () => {
    const opened = await c.ok('open', { dir });
    assert.deepEqual([opened.pages, opened.documents], [9, 3]);
    await c.ok('set_people', { dir, people: [{ name: 'Ana Ruiz', role: 'tenant' }, { name: 'Ben Okafor', role: 'guarantor' }] });
    await c.ok('set_doc_types', { dir, starter: 'rentals' });
    const { documents } = await c.ok('list', { dir, by: 'documents' });
    const bundle = documents.find((d: any) => d.pages[0] === 'bundle.pdf#1');
    const lease = documents.find((d: any) => d.pages[0] === 'lease.pdf#1');
    const t = await c.ok('text', { dir, docs: [bundle.id], maxChars: 200 });
    assert.match(t.pages[0].text, /Earnings Statement/);

    await c.ok('label', { dir, pages: ['bundle.pdf#1-2'], owner: 'Ben Okafor', type: 'Pay stubs', confidence: 0.95, note: 'name on payslip' });
    await c.ok('label', { dir, pages: ['bundle.pdf#3-4'], owner: 'ana-ruiz', type: 'bank-statements', confidence: 0.9 });
    await c.ok('exclude', { dir, pages: ['bundle.pdf#5'], reason: 'blank' });
    await c.ok('order_by_page_number', { dir });
    await c.ok('suggest_labels', { dir });
    await c.ok('label', { dir, docs: [lease.id], owner: 'Ana Ruiz', confidence: 0.7 });

    const chk = await c.ok('check', { dir });
    assert.equal(chk.ok, false);
    const kinds = new Set(chk.issues.map((i: any) => i.kind));
    assert.ok(kinds.has('needs_confirming') && kinds.has('unsorted') && kinds.has('unconfirmed'));

    const refused = await c.call('export', { dir });
    assert.deepEqual([refused.isError, refused.data.error.code], [true, 'unconfirmed']);

    const conf = await c.ok('confirm', { dir, all: true });
    assert.ok(conf.confirmed.length >= 8);
    const ex = await c.ok('export', { dir, perPerson: true, out: 'out' });
    const files = Object.fromEntries(await Promise.all(ex.files.map(async (f: any) => [f.file.split('/').at(-1), await markers(f.file)])));
    assert.deepEqual(files, {
      'ana-ruiz.pdf': ['ana-license.pdf#1', 'bundle.pdf#3', 'bundle.pdf#4', 'lease.pdf#1', 'lease.pdf#2'],
      'ben-okafor.pdf': ['bundle.pdf#2', 'bundle.pdf#1'],
    });
    assert.deepEqual(ex.skipped.unsorted.length, 1); // bundle#6, unrelated notes

    const u = await c.ok('undo', { dir });
    assert.equal(u.undid, 'confirm');
  });

  test('paths outside the allowed root are refused', async () => {
    const outside = await tempDir();
    try {
      await rentalFixture(outside.dir);
      for (const d of [outside.dir, join(root, '..'), join(dir, '..', '..')]) {
        const r = await c.call('open', { dir: d });
        assert.deepEqual([r.isError, r.data.error.code], [true, 'path_not_allowed'], d);
      }
      // A symlink inside the root that points outside it.
      await symlink(outside.dir, join(root, 'sneaky'));
      const s = await c.call('open', { dir: join(root, 'sneaky') });
      assert.equal(s.data.error.code, 'path_not_allowed');
      // An export folder outside the root.
      const e = await c.call('export', { dir, out: join(outside.dir, 'x'), allowSuggested: true });
      assert.equal(e.data.error.code, 'path_not_allowed');
      const e2 = await c.call('export', { dir, out: '../../escape', allowSuggested: true });
      assert.equal(e2.data.error.code, 'path_not_allowed');
      const rel = await c.call('list', { dir: 'case-1' });
      assert.deepEqual([rel.isError, rel.data.error.code], [true, 'bad_args']);
    } finally {
      await outside.done();
    }
  });

  test('errors come back as tool errors and the server keeps running', async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['split', { dir, doc: 'd999', at: 'lease.pdf#2' }, 'unknown_document'],
      ['label', { dir, pages: ['nope.pdf#1'], owner: 'Ana Ruiz' }, 'unknown_page'],
      ['label', { dir, docs: ['d1'], owner: 'Zed Nobody' }, 'unknown_person'],
      ['label', { dir, docs: ['d1'], owner: 'Ana Ruiz', by: 'person' }, 'bad_args'],
      ['label', { dir, docs: 'd1', owner: 'Ana Ruiz' }, 'bad_args'],
      ['label', { dir, docs: ['d1'], owner: 'Ana Ruiz', confidence: 3 }, 'bad_args'],
      ['set_doc_types', { dir, starter: 'pets' }, 'bad_args'],
      ['open', {}, 'bad_args'],
      ['list', { dir: join(root, 'empty-but-allowed') }, 'no_workspace'],
    ];
    for (const [name, args, code] of cases) {
      const r = await c.call(name, args);
      assert.deepEqual([r.isError, r.data.error.code], [true, code], `${name} ${JSON.stringify(args)}: ${JSON.stringify(r.data)}`);
    }
    const unknownTool = await c.request('tools/call', { name: 'render_page', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);
    assert.equal((await c.request('resources/list')).error.code, -32601);
    assert.equal((await c.raw('{not json', null)).error.code, -32700);
    assert.deepEqual((await c.request('ping')).result, {});
  });
});

describe('mcp server with a default --dir', () => {
  test('dir becomes optional and relative dirs resolve inside it', async () => {
    const { dir, done } = await tempDir();
    await rentalFixture(dir);
    const c = new Client(['--dir', dir]);
    try {
      await c.init();
      const { tools } = (await c.request('tools/list')).result;
      assert.ok(tools.every((t: any) => !t.inputSchema.required?.includes('dir')));
      assert.equal((await c.ok('open', {})).documents, 3);
      assert.equal((await c.ok('list', { dir: '.', by: 'documents' })).documents.length, 3);
      assert.equal((await c.call('list', { dir: '..' })).data.error.code, 'path_not_allowed');
    } finally {
      assert.equal(await c.close(), 0);
      await done();
    }
  });

  test('refuses to start without an allowed folder', async () => {
    const c = new Client([]);
    assert.equal(await c.close(), 1);
    assert.match(c.stderr, /--root/);
  });
});
