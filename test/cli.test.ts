import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { markers, rentalFixture, tempDir } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const noNet = fileURLToPath(new URL('./no-network.ts', import.meta.url));

/** Run the CLI in a child process with the network blocked. */
function run(dir: string, ...args: string[]): Promise<{ code: number; out: any; stderr: string }> {
  return new Promise(res => {
    const env = { ...process.env, PM_NETWORK_REPORT: '1' };
    execFile(process.execPath, ['--import', noNet, cli, ...args, '--dir', dir, '--json'], { env }, (err, stdout, stderr) => {
      res({ code: err ? (err.code as number) : 0, out: JSON.parse(stdout), stderr });
    });
  });
}

describe('cli', () => {
  let dir: string, done: () => Promise<void>;
  before(async () => {
    ({ dir, done } = await tempDir());
    await rentalFixture(dir);
  });
  after(() => done());

  test('a full session through the CLI', async () => {
    const steps: string[][] = [
      ['open'],
      ['set-people', 'Ana Ruiz:tenant', 'Ben Okafor:guarantor'],
      ['set-doc-types', '--starter', 'rentals'],
      ['assign', '--pages', 'bundle.pdf#2', 'bundle.pdf#1', '--owner', 'Ben', 'Okafor', '--type', 'Pay stubs', '--by', 'person'],
      ['assign', '--pages', 'ana-license.pdf', '--owner', 'Ana Ruiz', '--type', 'photo-id', '--by', 'person'],
      ['exclude', '--pages', 'bundle.pdf#3-6'],
      ['suggest-labels'],
      ['confirm', '--all'],
    ];
    for (const s of steps) {
      const r = await run(dir, ...s);
      assert.equal(r.code, 0, `${s.join(' ')}: ${JSON.stringify(r.out)}`);
      assert.equal(r.out.ok, true);
      assert.doesNotMatch(r.stderr, /PM-NETWORK-ATTEMPT/);
    }
    const lease = await run(dir, 'list', '--by', 'documents');
    const leaseDoc = lease.out.result.documents.find((d: any) => d.pages[0] === 'lease.pdf#1');
    assert.equal(leaseDoc.status, 'unsorted'); // both people named: no owner guess
    await run(dir, 'label', '--doc', leaseDoc.id, '--owner', 'ana-ruiz', '--by', 'person');

    const check = await run(dir, 'check');
    assert.equal(check.code, 2);
    assert.deepEqual(check.out.result.issues.map((i: any) => [i.kind, i.person, i.type]), [
      ['missing', 'Ana Ruiz', 'Pay stubs'],
      ['missing', 'Ana Ruiz', 'Bank statements'], // its pages were excluded
      ['missing', 'Ben Okafor', 'Photo ID'],
    ]);

    const ex = await run(dir, 'export', '--per-person');
    assert.equal(ex.code, 0);
    const files = ex.out.result.files.map((f: any) => f.file);
    assert.deepEqual(await markers(files[0]), ['ana-license.pdf#1', 'lease.pdf#1', 'lease.pdf#2']);
    assert.deepEqual(await markers(files[1]), ['bundle.pdf#2', 'bundle.pdf#1']);
  });

  test('errors come back as JSON with a code and exit 1', async () => {
    const r = await run(dir, 'split', '--doc', 'd999', '--at', 'lease.pdf#2');
    assert.equal(r.code, 1);
    assert.deepEqual(r.out, { ok: false, error: { code: 'unknown_document', message: 'No document "d999".' } });
    assert.equal((await run(dir, 'frobnicate')).out.error.code, 'bad_args');
  });

  test('--input takes the arguments as JSON', async () => {
    const r = await run(dir, 'list', '--input', '{"by":"missing"}');
    assert.deepEqual(r.out.result.missing.map((m: any) => [m.person, m.missing.length, m.needsConfirming]), [
      ['Ana Ruiz', 2, []], ['Ben Okafor', 1, []],
    ]);
  });
});

describe('cli help', () => {
  // ui and mcp start servers: with --help or -h they must print usage and exit instead.
  for (const args of [['ui', '--help'], ['ui', '--dir', '.', '-h'], ['mcp', '--help'], ['export', '-h'], ['-h']]) {
    test(`papermatrix ${args.join(' ')} prints usage and starts nothing`, async () => {
      const r = await new Promise<{ code: number; stdout: string; stderr: string }>(res => {
        execFile(process.execPath, ['--import', noNet, cli, ...args], { timeout: 15_000 }, (err, stdout, stderr) =>
          res({ code: err ? ((err.code as number) ?? -1) : 0, stdout, stderr }));
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^papermatrix <op> \[options\]/);
      assert.match(r.stdout, /\n  ui \[--dir folder\]/);
      assert.doesNotMatch(r.stderr, /PaperMatrix is open/);
    });
  }
});
