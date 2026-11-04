#!/usr/bin/env node
import { spawn } from 'node:child_process';
import * as pm from './index.ts';
import type { DocTypeInput, PersonInput } from './index.ts';
import { serve } from './mcp.ts';
import { serveUi } from './ui.ts';

const HELP = `papermatrix <op> [options] [--dir <folder>] [--json]

Sorts the PDFs in a folder into a people x document-type grid. Files never leave this machine.
Scanned pages are read by OCR on this machine (English; PAPERMATRIX_OCR=off turns it off). Page refs look like file.pdf#3 or file.pdf#3-5 or file.pdf (all pages). Document ids look like d3.
Any op also takes --input '<json>' with the op's arguments as a JSON object.

  open                                  index the PDFs in the folder
  set-people "Name:role" ...            replace the people list
  set-doc-types [--starter ${Object.keys(pm.STARTERS).join('|')}] ["Name[:role,role]" ...]
  label|assign (--doc d1 .. | --pages ref ..) [--owner X] [--type Y] [--by person|agent] [--confidence 0.8]
  confirm (--doc d1 .. | --all) [--field owner|type]
  move --pages ref .. --to d2|new [--at 0]
  reorder --doc d1 --pages ref ..   |   reorder --docs d3 d1 d2
  exclude (--pages ref .. | --doc d1 ..) [--reason "blank"]
  restore (--pages ref .. | --doc d1 ..)
  split --doc d1 --at file.pdf#4
  join --docs d1 d2 ..
  order-by-page-number [--docs d1 ..]
  suggest-labels [--docs d1 ..]         local name and keyword matching; results are suggestions
  text (--pages ref .. | --doc d1 ..)   page text; scanned pages are read by OCR
  render-page --page ref [--dpi 100] [--rotate 0|90|180|270] [--out file.png]   render one page to a PNG
  list [--by grid|owner|type|missing|documents]
  check                                 exit code 2 when there are issues
  export [--out folder] [--per-person] [--allow-suggested]
  undo
  ui [--dir folder] [--port 0] [--open]   review and correct in your browser, on this computer only
  mcp [--dir folder] [--root folder ..] [--images]
                                        run the MCP server on stdio; tools may only touch the --root folders
                                        (default: --dir). --dir is the workspace used when a call gives none.
                                        --images adds render_page, which sends page images to the model;
                                        without it the model gets text only.
`;

type Flags = Record<string, string[] | true>;

function parse(argv: string[]): { op?: string; pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = {};
  let cur: string | undefined;
  for (const a of argv) {
    if (a === '-h') {
      flags.h = true;
      cur = undefined;
    } else if (a.startsWith('--')) {
      cur = a.slice(2);
      flags[cur] ??= true;
    } else if (cur) {
      const f = flags[cur];
      flags[cur] = f === true ? [a] : [...f!, a];
    } else pos.push(a);
  }
  return { op: pos.shift(), pos, flags };
}

function main(argv: string[]) {
  const { op, pos, flags } = parse(argv);
  const many = (k: string) => (Array.isArray(flags[k]) ? (flags[k] as string[]) : undefined);
  const one = (k: string) => many(k)?.join(' ');
  const bool = (k: string) => flags[k] !== undefined;
  const num = (k: string) => (one(k) === undefined ? undefined : Number(one(k)));
  const dir = one('dir') ?? process.cwd();
  let input: Record<string, unknown> = {};
  if (one('input')) {
    try {
      input = JSON.parse(one('input')!);
    } catch {
      throw new pm.PaperMatrixError('bad_args', '--input must be JSON.');
    }
  }
  const docs = many('doc') ?? many('docs');
  const nul = (v: string | undefined) => (v === 'none' ? null : v);

  // --help or -h on any operation prints usage and runs nothing (above all, starts no server).
  if (bool('help') || bool('h')) return null;
  switch (op?.replace(/_/g, '-')) {
    case 'open':
      return pm.open(dir, { files: many('files'), ...input });
    case 'set-people':
      return pm.setPeople(dir, {
        people: pos.map((s): PersonInput => {
          const i = s.lastIndexOf(':');
          return i < 0 ? { name: s, role: '' } : { name: s.slice(0, i), role: s.slice(i + 1) };
        }),
        ...input,
      });
    case 'set-doc-types':
      return pm.setDocTypes(dir, {
        starter: one('starter'),
        types: pos.map((s): DocTypeInput => {
          const [name, roles] = s.split(':');
          return { name: name!, requiredFor: roles ? roles.split(',') : undefined };
        }),
        ...input,
      });
    case 'label':
    case 'assign':
      return pm.label(dir, {
        docs, pages: many('pages'), owner: nul(one('owner')), type: nul(one('type')),
        by: one('by') as pm.LabelSource | undefined, confidence: num('confidence'), note: one('note'), ...input,
      });
    case 'confirm':
      return pm.confirm(dir, { docs, all: bool('all'), field: one('field') as 'owner' | 'type' | undefined, ...input });
    case 'move':
      return pm.move(dir, { pages: many('pages') ?? [], to: one('to') ?? '', at: num('at'), ...input });
    case 'reorder':
      return pm.reorder(dir, many('pages') ? { doc: one('doc'), pages: many('pages'), ...input } : { docs, ...input });
    case 'exclude':
      return pm.exclude(dir, { pages: many('pages'), docs, reason: one('reason'), ...input });
    case 'restore':
      return pm.restore(dir, { pages: many('pages'), docs, ...input });
    case 'split':
      return pm.split(dir, { doc: one('doc') ?? '', at: one('at') ?? '', ...input });
    case 'join':
      return pm.join(dir, { docs: docs ?? [], ...input });
    case 'order-by-page-number':
      return pm.orderByPageNumber(dir, { docs, ...input });
    case 'suggest-labels':
      return pm.suggestLabels(dir, { docs, ...input });
    case 'text':
      return pm.text(dir, { pages: many('pages'), docs, ...input });
    case 'list':
      return pm.list(dir, { by: one('by') as pm.ListBy | undefined, ...input });
    case 'check':
      return pm.check(dir);
    case 'export':
      return pm.exportPdfs(dir, { out: one('out'), perPerson: bool('per-person'), allowSuggested: bool('allow-suggested'), ...input });
    case 'undo':
      return pm.undo(dir);
    case 'render-page':
      return pm.renderPage(dir, { page: one('page') ?? '', dpi: num('dpi'), rotate: num('rotate'), out: one('out'), ...input });
    case 'ui':
      return serveUi({ dir, port: num('port') }).then(({ url }) => {
        process.stderr.write(`PaperMatrix is open for ${dir} at\n  ${url}\nOnly this computer can reach it. Press Ctrl+C to stop.\n`);
        if (bool('open')) spawn(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
        return undefined;
      });
    case 'mcp':
      return serve({ roots: many('root') ?? (one('dir') ? [one('dir')!] : []), defaultDir: one('dir'), images: bool('images') }).then(() => undefined);
    case undefined:
    case 'help':
      return null;
    default:
      throw new pm.PaperMatrixError('bad_args', `Unknown op "${op}". Run "papermatrix help".`);
  }
}

const argv = process.argv.slice(2);
const json = argv.includes('--json');
try {
  const result = await main(argv.filter(a => a !== '--json'));
  if (result === undefined) {
    // mcp: the server wrote its own output
  } else if (result === null) process.stdout.write(HELP);
  else process.stdout.write(json ? JSON.stringify({ ok: true, result }) + '\n' : JSON.stringify(result, null, 2) + '\n');
  if (result && typeof result === 'object' && 'issues' in result && result.ok === false) process.exitCode = 2;
} catch (e) {
  const code = e instanceof pm.PaperMatrixError ? e.code : 'internal';
  const message = (e as Error).message;
  if (json) process.stdout.write(JSON.stringify({ ok: false, error: { code, message } }) + '\n');
  else process.stderr.write(`papermatrix: ${message}\n`);
  process.exitCode = 1;
}
