// Agent eval: the local `claude` CLI, headless, sorts generated cases through the PaperMatrix MCP server only.
// Scores page placement (owner + type) against the generated truth: right, wrong, or left unsorted.
//   pnpm eval:agent [--set hard|basic] --split dev --cases 3 --runs 1 [--model <id>] [--concurrency 3] [--timeout 20] [--tool papermatrix|none]
// Held-out cases use separate seeds; for them only aggregate scores are printed.
// "hard" cases are mostly scans (OCR) with lookalike types, joint documents and nameless pages; the harness opens the
// folder and sets people and document types first, so the agent only sorts. "basic" is the milestone-2 set.
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as pm from '../src/index.ts';
import type { Workspace } from '../src/index.ts';
import { writeCase, type Checklist, type Truth } from './generate.ts';
import { writeHard, type HardCase, type HardTruth } from './hard.ts';

const { values: opt } = parseArgs({
  options: {
    set: { type: 'string', default: 'hard' },
    split: { type: 'string', default: 'dev' },
    cases: { type: 'string', default: '3' },
    from: { type: 'string', default: '0' },
    'prepare-only': { type: 'boolean', default: false },
    rescore: { type: 'boolean', default: false },
    runs: { type: 'string', default: '1' },
    model: { type: 'string' },
    concurrency: { type: 'string', default: '3' },
    budget: { type: 'string', default: '3' },
    // Minutes per agent run; local models (e.g. through Ollama) need longer.
    timeout: { type: 'string', default: '20' },
    // none: no PaperMatrix; the agent gets the PDFs and Claude Code's file tools and writes answer.json (hard set only).
    tool: { type: 'string', default: 'papermatrix' },
    // Like the server: page images go to the model only with --images on. Results up to 2026-11-02 used on.
    images: { type: 'string', default: 'off' },
  },
});
if (opt.split !== 'dev' && opt.split !== 'heldout') throw new Error('--split must be dev or heldout');
if (opt.images !== 'on' && opt.images !== 'off') throw new Error('--images must be on or off');
const images = opt.images === 'on';
if (opt.tool !== 'papermatrix' && opt.tool !== 'none') throw new Error('--tool must be papermatrix or none');
const noTool = opt.tool === 'none';
if (noTool && opt.set !== 'hard') throw new Error('--tool none needs --set hard');
if (!(Number(opt.timeout) > 0)) throw new Error('--timeout must be a positive number of minutes');
if (opt.set !== 'hard' && opt.set !== 'basic') throw new Error('--set must be hard or basic');
const heldout = opt.split === 'heldout';
const hard = opt.set === 'hard';
// Hard held-out seeds (30001+) were not used by anything before the held-out run.
const SEED_BASE = hard ? (heldout ? 30001 : 101) : heldout ? 9001 : 1;
const repo = fileURLToPath(new URL('..', import.meta.url));
const outRoot = join(repo, 'eval', 'out', hard ? `hard-${opt.split}` : opt.split);
const modelTag = (opt.model ?? 'default').replace(/[^\w.-]+/g, '_') + (noTool ? '-notool' : images ? '' : '-text');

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

function hardPrompt(dir: string): string {
  return [
    `The folder ${dir} holds the scanned paperwork for a rental application. It is already open in PaperMatrix, with the`,
    'applicants and the document types set (see them with list).',
    'Sort every page into the right person and document type using the papermatrix tools.',
    'Many pages are scans: their text comes from OCR with a confidence per line'
      + (images ? ', and you can look at any page with render_page.' : '.'),
    'A document that names two applicants (a joint account, a lease) goes under either one of them.',
    'Leave out pages that are not one of the applicants\' documents. If you cannot tell whose or what a page is, leave it',
    'unsorted rather than guess.',
    'Do not confirm labels and do not export: I will review first. End with a two-line summary.',
  ].join('\n');
}

/** No PaperMatrix: the same task and rules, answered as a file the scorer reads instead of a workspace. */
function noToolPrompt(dir: string, c: HardCase): string {
  return [
    `The folder ${dir} holds the scanned paperwork for a rental application, as PDF files. Many pages are scans or phone`,
    'photos with no text layer. You can read files, write files, and run pdftotext, pdftoppm, pdfinfo and ls.',
    `Applicants (id: name, role): ${c.people.map(p => `${p.id}: ${p.name}, ${p.role}`).join('; ')}.`,
    `Document types (id: name): ${c.docTypes.map(t => `${t.id}: ${t.name}`).join('; ')}.`,
    'Sort every page into the right applicant and document type. Pages are named file.pdf#n, n counting from 1.',
    'A document that names two applicants (a joint account, a lease) goes under either one of them.',
    'Leave out pages that are not one of the applicants\' documents, and the second copy of a duplicated page.',
    'If you cannot tell whose or what a page is, leave it unsorted rather than guess.',
    `Write your answer to ${join(dir, 'answer.json')}: an object with one key per page, each value either`,
    '{"owner": "<applicant id>", "type": "<document type id>"}, "leave-out" or "unsorted".',
    'End with a two-line summary.',
  ].join('\n');
}

function claude(dir: string, text: string): Promise<{ ok: boolean; json?: any; stderr: string }> {
  const server = {
    command: process.execPath,
    args: ['--import', join(repo, 'test', 'no-network.ts'), join(repo, 'src', 'cli.ts'), 'mcp', '--root', dir, ...(images ? ['--images'] : [])],
  };
  const cfg = JSON.stringify({ mcpServers: { papermatrix: server } });
  // No-tool runs: local PDF tools only (no installs, no network), and no reading the generated answers in eval/out.
  const tools = noTool
    ? ['--tools', 'Read,Write,Bash', '--allowedTools', 'Read', 'Write', 'Bash(pdftotext:*)', 'Bash(pdftoppm:*)', 'Bash(pdfinfo:*)',
      'Bash(ls:*)', '--disallowedTools', `Read(/${join(repo, 'eval')}/**)`]
    : ['--tools', '', '--allowedTools', 'mcp__papermatrix'];
  const args = [
    '-p', text, '--mcp-config', noTool ? '{"mcpServers":{}}' : cfg, '--strict-mcp-config', ...tools,
    '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json', '--max-budget-usd', opt.budget!,
    ...(opt.model ? ['--model', opt.model] : []),
  ];
  return new Promise(res => {
    const child = execFile('claude', args, { cwd: dir, timeout: Number(opt.timeout) * 60_000, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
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

type Outcome = 'right' | 'wrong' | 'unsorted';
interface HardMiss { page: string; outcome: Outcome; want: HardTruth | null; got: unknown; tags: string[] }

/** Right: in the true cell (any named owner), or left out when it belongs to nobody, or a duplicate left out. */
async function scoreHard(dir: string, c: HardCase, fromAnswer = false) {
  const counts = { right: 0, wrong: 0, unsorted: 0 };
  const misses: HardMiss[] = [];
  let ws: Workspace | undefined;
  let answer: Record<string, unknown> | undefined;
  try {
    if (fromAnswer) answer = JSON.parse(await readFile(join(dir, 'answer.json'), 'utf8'));
    else ws = JSON.parse(await readFile(join(dir, '.papermatrix.json'), 'utf8'));
  } catch {
    // no workspace or answer: everything counts as unsorted
  }
  const placedAt = (page: string): { p?: { excluded?: boolean }; placed: { owner: string; type: string } | null } => {
    if (answer) {
      const a = answer[page] as { owner?: unknown; type?: unknown } | string | undefined;
      if (a === 'leave-out') return { p: { excluded: true }, placed: null };
      return { placed: a && typeof a === 'object' && typeof a.owner === 'string' && typeof a.type === 'string' ? { owner: a.owner, type: a.type } : null };
    }
    const p = ws?.pages.find(x => x.id === page);
    const d = ws?.documents.find(x => x.pages.includes(page));
    return { p, placed: p && d && !p.excluded && d.owner && d.type ? { owner: d.owner.value, type: d.type.value } : null };
  };
  const inCell = (page: string, want: HardTruth) => {
    const { placed } = placedAt(page);
    return !!placed && want.owners.includes(placed.owner) && placed.type === want.type;
  };
  // A duplicate is generated right after its original (file#n+1 copies file#n). Leaving out either one of the pair
  // is right, as long as the other copy is in the right cell.
  const partner = (page: string): string | undefined => {
    const [file, n] = page.split('#') as [string, string];
    if (c.truth[page]?.duplicate) return `${file}#${Number(n) - 1}`;
    const next = `${file}#${Number(n) + 1}`;
    return c.truth[next]?.duplicate ? next : undefined;
  };
  for (const [page, want] of Object.entries(c.truth)) {
    const { p, placed } = placedAt(page);
    let outcome: Outcome;
    if (!want) outcome = placed ? 'wrong' : 'right';
    else if (placed) outcome = inCell(page, want) ? 'right' : 'wrong';
    else {
      const twin = partner(page);
      outcome = p?.excluded && twin && inCell(twin, want) ? 'right' : 'unsorted';
    }
    counts[outcome]++;
    if (outcome !== 'right') misses.push({ page, outcome, want, got: placed ?? (p?.excluded ? 'excluded' : 'unsorted'), tags: c.tags[page]! });
  }
  return { ...counts, total: Object.keys(c.truth).length, misses };
}

/** Open the folder and set people and doc types, as a person would before handing it to an agent. */
async function setUp(dir: string, c: HardCase) {
  await pm.open(dir);
  await pm.setPeople(dir, { people: c.people });
  await pm.setDocTypes(dir, { types: c.docTypes });
}

const preparedHard = new Map<number, Promise<{ c: HardCase; caseDir: string; baseline: Awaited<ReturnType<typeof scoreHard>> }>>();
function prepareHard(seed: number) {
  if (!preparedHard.has(seed)) preparedHard.set(seed, (async () => {
    const caseDir = join(outRoot, `seed-${seed}`);
    const base = join(caseDir, 'baseline');
    let c: HardCase;
    try {
      // Reuse a case written earlier (OCR is the slow part); the generator is deterministic per seed.
      c = JSON.parse(await readFile(join(caseDir, 'case.json'), 'utf8'));
      await readFile(join(base, '.papermatrix-ocr.json'));
    } catch {
      await rm(caseDir, { recursive: true, force: true });
      c = await writeHard(caseDir, seed);
      await cp(join(caseDir, 'pdfs'), base, { recursive: true });
      await setUp(base, c);
      await pm.suggestLabels(base);
      await writeFile(join(caseDir, 'case.json'), JSON.stringify({ ...c, files: c.files.map(f => ({ name: f.name, pages: [] })) }));
    }
    return { c, caseDir, baseline: await scoreHard(base, c) };
  })());
  return preparedHard.get(seed)!;
}

async function runHard(seed: number, run: number) {
  const { c, caseDir, baseline } = await prepareHard(seed);
  const dir = join(caseDir, `${modelTag}-run-${run}`);
  let r: Awaited<ReturnType<typeof claude>>;
  const started = Date.now();
  if (opt.rescore) {
    // Score an earlier run's workspace again (after a scorer fix); no model is called.
    const old = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'));
    r = { ok: old.agentOk, stderr: old.error ?? '', json: { num_turns: old.turns, total_cost_usd: old.costUsd, result: old.summary,
      modelUsage: Object.fromEntries(old.models.map((m: string) => [m, {}])) } };
  } else {
    await rm(dir, { recursive: true, force: true });
    if (noTool) {
      // Run away from eval/out (where the answers are), then keep the PDFs and answer with the other runs.
      const work = await mkdtemp(join(tmpdir(), 'pm-notool-'));
      await cp(join(caseDir, 'pdfs'), work, { recursive: true });
      r = await claude(work, noToolPrompt(work, c));
      await cp(work, dir, { recursive: true });
      await rm(work, { recursive: true, force: true });
    } else {
      await cp(join(caseDir, 'pdfs'), dir, { recursive: true });
      await cp(join(caseDir, 'baseline', '.papermatrix-ocr.json'), join(dir, '.papermatrix-ocr.json'));
      await setUp(dir, c);
      r = await claude(dir, hardPrompt(dir));
    }
  }
  const s = await scoreHard(dir, c, noTool);
  let renders = 0;
  try {
    renders = (await readdir(join(dir, '.papermatrix-renders'))).length;
  } catch {
    // none
  }
  const result = {
    seed, run, right: s.right, wrong: s.wrong, unsorted: s.unsorted, total: s.total, misses: s.misses,
    baseline: { right: baseline.right, wrong: baseline.wrong, unsorted: baseline.unsorted },
    renders, seconds: opt.rescore ? undefined : Math.round((Date.now() - started) / 1000),
    agentOk: r.ok && !r.json?.is_error, turns: r.json?.num_turns, costUsd: r.json?.total_cost_usd as number | undefined,
    models: Object.keys(r.json?.modelUsage ?? {}), usage: r.json?.modelUsage, summary: r.json?.result,
    error: r.ok ? undefined : r.stderr.slice(0, 500),
  };
  if (!opt.rescore) await writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2));
  return result;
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
const first = SEED_BASE + Number(opt.from);
for (let i = 0; i < Number(opt.cases); i++) for (let k = 1; k <= Number(opt.runs); k++) jobs.push([first + i, k]);
await mkdir(outRoot, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

if (hard) {
  // Write every case first (OCR is CPU-bound), then run the agents.
  for (let i = 0; i < Number(opt.cases); i++) await prepareHard(first + i);
  if (opt['prepare-only']) process.exit(0);
  const results: Awaited<ReturnType<typeof runHard>>[] = [];
  const workers = Array.from({ length: Number(opt.concurrency) }, async () => {
    for (let j = jobs.shift(); j; j = jobs.shift()) {
      const r = await runHard(...j);
      results.push(r);
      console.log(`seed ${r.seed} run ${r.run}: right ${r.right}/${r.total} wrong ${r.wrong} unsorted ${r.unsorted}`
        + ` (rules-only right ${r.baseline.right} wrong ${r.baseline.wrong}) renders=${r.renders} turns=${r.turns}`
        + ` cost=$${r.costUsd?.toFixed(2)} ${r.seconds}s${r.agentOk ? '' : ' AGENT-ERROR'}`);
      if (!heldout) for (const m of r.misses) console.log(`   ${m.outcome} ${m.page} [${m.tags.join(',')}]: want ${JSON.stringify(m.want)} got ${JSON.stringify(m.got)}`);
    }
  });
  await Promise.all(workers);
  const sum = (k: 'right' | 'wrong' | 'unsorted' | 'total') => results.reduce((a, r) => a + r[k], 0);
  const base = (k: 'right' | 'wrong' | 'unsorted') => results.reduce((a, r) => a + r.baseline[k], 0);
  const total = sum('total'), cost = results.reduce((a, r) => a + (r.costUsd ?? 0), 0);
  // Error analysis by difficulty tag (dev only): how often pages with each tag end wrong or unsorted.
  const byTag: Record<string, { pages: number; wrong: number; unsorted: number }> = {};
  if (!heldout) {
    for (const r of results) {
      const { c } = await prepareHard(r.seed);
      for (const [page, tags] of Object.entries(c.tags)) {
        const miss = r.misses.find(m => m.page === page);
        for (const t of tags) {
          const b = (byTag[t] ??= { pages: 0, wrong: 0, unsorted: 0 });
          b.pages++;
          if (miss) b[miss.outcome as 'wrong' | 'unsorted']++;
        }
      }
    }
  }
  const pct = (n: number) => Math.round((n / total) * 1000) / 10;
  const summary = {
    set: 'hard', split: opt.split, tool: opt.tool, images, model: opt.model ?? 'default', models: [...new Set(results.flatMap(r => r.models))],
    runs: results.length, cases: Number(opt.cases), runsPerCase: Number(opt.runs), pages: total,
    rightPct: pct(sum('right')), wrongPct: pct(sum('wrong')), unsortedPct: pct(sum('unsorted')),
    right: sum('right'), wrong: sum('wrong'), unsorted: sum('unsorted'),
    rulesOnly: { rightPct: pct(base('right')), wrongPct: pct(base('wrong')), unsortedPct: pct(base('unsorted')) },
    worstRunRightPct: Math.min(...results.map(r => Math.round((r.right / r.total) * 1000) / 10)),
    agentErrors: results.filter(r => !r.agentOk).length, rendersPerRun: results.reduce((a, r) => a + r.renders, 0) / results.length,
    costUsd: Math.round(cost * 100) / 100, costPerRunUsd: Math.round((cost / results.length) * 1000) / 1000,
    ...(!heldout && { byTag }),
  };
  await writeFile(join(outRoot, `summary-${modelTag}${opt.rescore ? '-rescored' : ''}-${stamp}.json`), JSON.stringify({ summary, results: heldout ? results.map(({ misses: _, summary: _s, ...r }) => r) : results }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} else {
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
  await writeFile(join(outRoot, `summary-${stamp}.json`), JSON.stringify({ summary, results }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}
