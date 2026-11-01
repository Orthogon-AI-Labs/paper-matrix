// Agent eval: the local `claude` CLI, headless, sorts generated cases through the PaperMatrix MCP server only.
// Scores page placement (owner + type) against the generated truth.
//   pnpm eval:agent --split dev --cases 3 --runs 1 [--model <id>] [--concurrency 3]
// Held-out cases use separate seeds; for them only aggregate scores are printed.
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as pm from '../src/index.ts';
import type { Workspace } from '../src/index.ts';
import { writeCase, type Checklist, type Truth } from './generate.ts';

const { values: opt } = parseArgs({
  options: {
    split: { type: 'string', default: 'dev' },
    cases: { type: 'string', default: '3' },
    runs: { type: 'string', default: '1' },
    model: { type: 'string' },
    concurrency: { type: 'string', default: '3' },
    budget: { type: 'string', default: '5' },
  },
});
if (opt.split !== 'dev' && opt.split !== 'heldout') throw new Error('--split must be dev or heldout');
const heldout = opt.split === 'heldout';
const SEED_BASE = heldout ? 9001 : 1;
const repo = fileURLToPath(new URL('..', import.meta.url));
const outRoot = join(repo, 'eval', 'out', opt.split);

function prompt(dir: string, c: Checklist): string {
  return [
    `The folder ${dir} holds the scanned paperwork for a rental application.`,
    `People: ${c.people.map(p => `${p.name} (${p.role})`).join('; ')}.`,
    'Use the rentals document types.',
    'Sort every page into the right person and document type using the papermatrix tools.',
    'Leave out pages that are not one of the applicants\' documents.',
    'Do not confirm labels and do not export: I will review first. End with a two-line summary.',
  ].join('\n');
}

function claude(dir: string, text: string): Promise<{ ok: boolean; json?: any; stderr: string }> {
  const server = {
    command: process.execPath,
    args: ['--import', join(repo, 'test', 'no-network.ts'), join(repo, 'src', 'cli.ts'), 'mcp', '--root', dir],
  };
  const cfg = JSON.stringify({ mcpServers: { papermatrix: server } });
  const args = [
    '-p', text, '--mcp-config', cfg, '--strict-mcp-config', '--tools', '', '--allowedTools', 'mcp__papermatrix',
    '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json', '--max-budget-usd', opt.budget!,
    ...(opt.model ? ['--model', opt.model] : []),
  ];
  return new Promise(res => {
    const child = execFile('claude', args, { cwd: dir, timeout: 20 * 60_000, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
      try {
        res({ ok: !err, json: JSON.parse(stdout), stderr });
      } catch {
        res({ ok: false, stderr: stderr || String(err) });
      }
    });
    child.stdin?.end();
  });
}

interface Miss { page: string; want: unknown; got: unknown }

async function score(dir: string, truth: Truth) {
  let ws: Workspace;
  try {
    ws = JSON.parse(await readFile(join(dir, '.papermatrix.json'), 'utf8'));
  } catch {
    return { correct: 0, total: Object.keys(truth.pages).length, misses: [] as Miss[], note: 'no workspace' };
  }
  const misses: Miss[] = [];
  let correct = 0;
  for (const [page, want] of Object.entries(truth.pages)) {
    const p = ws.pages.find(x => x.id === page);
    const d = ws.documents.find(x => x.pages.includes(page));
    const placed = p && d && !p.excluded && d.owner && d.type ? { owner: d.owner.value, type: d.type.value } : null;
    const ok = want === null ? placed === null : placed?.owner === want.owner && placed?.type === want.type;
    if (ok) correct++;
    else misses.push({ page, want, got: placed });
  }
  return { correct, total: Object.keys(truth.pages).length, misses };
}

/** Write a case and score the rules-only baseline, once per seed even when runs overlap. */
const prepared = new Map<number, Promise<{ c: Awaited<ReturnType<typeof writeCase>>; caseDir: string; baseline: number }>>();
function prepare(seed: number) {
  if (!prepared.has(seed)) prepared.set(seed, (async () => {
    const caseDir = join(outRoot, `seed-${seed}`);
    await rm(caseDir, { recursive: true, force: true });
    const c = await writeCase(caseDir, seed);
    // Baseline with no agent: the free local rules alone.
    const base = join(caseDir, 'baseline');
    await cp(join(caseDir, 'pdfs'), base, { recursive: true });
    await pm.open(base);
    await pm.setPeople(base, { people: c.checklist.people });
    await pm.setDocTypes(base, { starter: c.checklist.starter });
    await pm.suggestLabels(base);
    return { c, caseDir, baseline: (await score(base, c.truth)).correct };
  })());
  return prepared.get(seed)!;
}

async function runOne(seed: number, run: number) {
  const { c, caseDir, baseline } = await prepare(seed);
  const dir = join(caseDir, `run-${run}`);
  await rm(dir, { recursive: true, force: true });
  await cp(join(caseDir, 'pdfs'), dir, { recursive: true });
  const started = Date.now();
  const r = await claude(dir, prompt(dir, c.checklist));
  const s = await score(dir, c.truth);
  const result = {
    seed, run, ...s, accuracy: s.correct / s.total, baseline, seconds: Math.round((Date.now() - started) / 1000),
    agentOk: r.ok && !r.json?.is_error, turns: r.json?.num_turns, costUsd: r.json?.total_cost_usd,
    models: Object.keys(r.json?.modelUsage ?? {}), summary: r.json?.result, error: r.ok ? undefined : r.stderr.slice(0, 500),
  };
  await writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2));
  return result;
}

const jobs: [number, number][] = [];
for (let i = 0; i < Number(opt.cases); i++) for (let k = 1; k <= Number(opt.runs); k++) jobs.push([SEED_BASE + i, k]);
await mkdir(outRoot, { recursive: true });
const results: Awaited<ReturnType<typeof runOne>>[] = [];
const workers = Array.from({ length: Number(opt.concurrency) }, async () => {
  for (let j = jobs.shift(); j; j = jobs.shift()) {
    const r = await runOne(...j);
    results.push(r);
    console.log(`seed ${r.seed} run ${r.run}: ${r.correct}/${r.total} (${(r.accuracy * 100).toFixed(1)}%)`
      + ` rules-only=${r.baseline}/${r.total} turns=${r.turns} cost=$${r.costUsd?.toFixed(2)} ${r.seconds}s${r.agentOk ? '' : ' AGENT-ERROR'}`);
    if (!heldout) for (const m of r.misses) console.log(`   miss ${m.page}: want ${JSON.stringify(m.want)} got ${JSON.stringify(m.got)}`);
  }
});
await Promise.all(workers);
const correct = results.reduce((a, r) => a + r.correct, 0), total = results.reduce((a, r) => a + r.total, 0);
const summary = {
  split: opt.split, runs: results.length, cases: Number(opt.cases), runsPerCase: Number(opt.runs),
  models: [...new Set(results.flatMap(r => r.models))], pages: total, correct, accuracy: correct / total,
  rulesOnlyBaseline: results.reduce((a, r) => a + r.baseline, 0) / total,
  worstRun: Math.min(...results.map(r => r.accuracy)), costUsd: results.reduce((a, r) => a + (r.costUsd ?? 0), 0),
};
await writeFile(join(outRoot, `summary-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify({ summary, results }, null, 2));
console.log(JSON.stringify(summary, null, 2));
