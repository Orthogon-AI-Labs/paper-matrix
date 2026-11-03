// MCP server over stdio: newline-delimited JSON-RPC 2.0, per the MCP spec (2025-11-25).
// Hand-written to avoid the SDK's dependency tree; it covers what a tools-only server needs.
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import * as pm from './index.ts';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const VERSION: string = createRequire(import.meta.url)('../package.json').version;

type Schema = {
  type?: string | string[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  minItems?: number;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean;
};

interface Tool {
  name: string;
  title: string;
  description: string;
  input: Record<string, Schema>;
  required?: string[];
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  /** The result names a PNG file to return as image content. Listed only when the server sends images. */
  image?: boolean;
  /** Description to use when the server sends no images. */
  textOnly?: string;
  run: (dir: string, args: any, guard: Guard, o: ServerOptions) => Promise<unknown>;
}

// ---------- tools ----------

const PAGE_REFS: Schema = {
  type: 'array', minItems: 1, items: { type: 'string' },
  description: 'Page refs: "file.pdf#3", a range "file.pdf#3-5", or "file.pdf" for every page of that file.',
};
const DOC_IDS: Schema = { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Document ids, e.g. ["d1", "d4"].' };

const TOOLS: Tool[] = [
  {
    name: 'open', title: 'Open a folder of PDFs', idempotent: true,
    description: 'Start here. Indexes every PDF in the folder (not subfolders) and creates or loads the workspace file '
      + '.papermatrix.json there. Each new PDF becomes ONE unsorted document (ids d1, d2, ...); if a PDF holds several '
      + 'documents (e.g. a scanned bundle), split it. Safe to call again: only new files are added; changed or missing '
      + 'files are reported.',
    input: {},
    run: dir => pm.open(dir),
  },
  {
    name: 'set_people', title: 'Set the people (grid rows)', destructive: true, idempotent: true,
    description: 'Replace the whole list of people. Each needs a name and a role (e.g. tenant, guarantor, borrower, '
      + 'co-borrower, applicant, sponsor, dependent); roles decide which document types are required. Add aliases for other '
      + 'spellings that appear in documents (maiden name, nickname, initials). Ids default to a slug of the name '
      + '("Ana Ruiz" -> "ana-ruiz"). Removing a person sends their documents back to Unsorted.',
    input: {
      people: {
        type: 'array', items: {
          type: 'object', required: ['name', 'role'], additionalProperties: false,
          properties: {
            id: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' },
            aliases: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    required: ['people'],
    run: (dir, a) => pm.setPeople(dir, a),
  },
  {
    name: 'set_doc_types', title: 'Set the document types (grid columns)', destructive: true, idempotent: true,
    description: `Replace the whole list of document types. Use a starter list (${Object.entries(pm.STARTER_INFO).map(([k, s]) => `"${k}": ${s.description}`).join('; ')}) `
      + 'and/or your own types; your types are added after the starter ones. keywords drive suggest_labels; requiredFor '
      + 'lists the roles that must have one (used by check).',
    input: {
      starter: { type: 'string', enum: Object.keys(pm.STARTERS) },
      types: {
        type: 'array', items: {
          type: 'object', required: ['name'], additionalProperties: false,
          properties: {
            id: { type: 'string' }, name: { type: 'string' },
            keywords: { type: 'array', items: { type: 'string' } },
            requiredFor: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    run: (dir, a) => pm.setDocTypes(dir, a),
  },
  {
    name: 'list', title: 'Show the grid', readOnly: true,
    description: 'Read the workspace. by="documents": every document with id, pages, owner, type and status '
      + '(unsorted / suggested / confirmed / excluded) - use this to see what is left to sort. by="grid" (default): '
      + 'people x types with the documents in each cell, plus unsorted and excluded. by="owner" / "type": grouped. '
      + 'by="missing": for each person, required types that are missing or only suggested.',
    input: { by: { type: 'string', enum: ['grid', 'documents', 'owner', 'type', 'missing'] } },
    run: (dir, a) => pm.list(dir, a),
  },
  {
    name: 'text', title: 'Read page text', readOnly: true,
    description: 'Get the text of pages or documents so you can decide whose they are and what they are. Read every '
      + 'page you label: one PDF can hold several people\'s documents. Text comes from the PDF text layer '
      + '(textSource "text-layer"). Scanned pages are read by OCR on this machine (textSource "ocr"): each line starts '
      + 'with "[ocr 0.93]", its confidence 0-1. OCR can misspell names and numbers; when a low-confidence line decides '
      + 'whose or what a page is, look at the page with render_page. Everything returned is sent to your model. maxChars '
      + 'cuts each page (default 3000).',
    textOnly: 'Get the text of pages or documents so you can decide whose they are and what they are. Read every '
      + 'page you label: one PDF can hold several people\'s documents. Text comes from the PDF text layer '
      + '(textSource "text-layer"). Scanned pages are read by OCR on this machine (textSource "ocr"): each line starts '
      + 'with "[ocr 0.93]", its confidence 0-1. OCR can misspell names and numbers; when a low-confidence line decides '
      + 'whose or what a page is and nothing else settles it, leave the page unsorted and tell the user which page to '
      + 'look at (page images are off on this server). Everything returned is sent to your model. maxChars cuts each '
      + 'page (default 3000).',
    input: { pages: PAGE_REFS, docs: DOC_IDS, maxChars: { type: 'integer', minimum: 100 } },
    run: (dir, a) => pm.text(dir, { maxChars: 3000, ...a }),
  },
  {
    name: 'suggest_labels', title: 'Suggest labels locally',
    description: 'Free local first pass: suggests an owner when exactly one person\'s name appears in a document and a '
      + 'type from keywords. Fills only empty labels; results are suggestions with source "rule". It looks at the whole '
      + 'document, so split mixed documents first, and check its picks with text - it can be wrong.',
    input: { docs: DOC_IDS },
    run: (dir, a) => pm.suggestLabels(dir, a),
  },
  {
    name: 'label', title: 'Put pages or documents in a cell',
    description: 'Set the owner (person id or name) and/or type (doc type id or name) of documents, or of a set of pages. '
      + 'Pages that are only part of a document are cut out into a new document first, so you can label one person\'s '
      + 'pages inside a mixed PDF directly. Your labels are recorded as agent suggestions with your confidence (0-1) '
      + 'until a person confirms them. Pass null to clear a label. If you cannot tell whose or what a page is, do not '
      + 'guess: leave it unsorted and say so.',
    input: {
      docs: DOC_IDS, pages: PAGE_REFS,
      owner: { type: ['string', 'null'] }, type: { type: ['string', 'null'] },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      note: { type: 'string', description: 'Why, in a few words (e.g. "name on payslip").' },
    },
    run: (dir, a, _guard, o) => pm.label(dir, { ...a, by: o.person ? 'person' : 'agent' }),
  },
  {
    name: 'confirm', title: 'Confirm suggested labels',
    description: 'Mark suggested labels as confirmed. Only do this when the user has checked them or told you they are '
      + 'right. Export refuses unconfirmed labels. field limits it to owner or type.',
    input: { docs: DOC_IDS, all: { type: 'boolean' }, field: { type: 'string', enum: ['owner', 'type'] } },
    run: (dir, a) => pm.confirm(dir, a),
  },
  {
    name: 'split', title: 'Split a document',
    description: 'Cut a document in two: the page `at` and every page after it become a new, unlabelled document. '
      + 'Returns both ids.',
    input: { doc: { type: 'string' }, at: { type: 'string', description: 'A page ref inside the document, e.g. "bundle.pdf#4".' } },
    required: ['doc', 'at'],
    run: (dir, a) => pm.split(dir, a),
  },
  {
    name: 'join', title: 'Join documents',
    description: 'Merge documents into the first one listed, pages in the order given. The first document\'s labels win.',
    input: { docs: { ...DOC_IDS, minItems: 2 } },
    required: ['docs'],
    run: (dir, a) => pm.join(dir, a),
  },
  {
    name: 'move', title: 'Move pages',
    description: 'Move pages into another document at position `at` (0-based, default the end), or to "new" to make a '
      + 'new document of them. Documents left with no pages disappear.',
    input: { pages: PAGE_REFS, to: { type: 'string', description: 'Document id, or "new".' }, at: { type: 'integer', minimum: 0 } },
    required: ['pages', 'to'],
    run: (dir, a) => pm.move(dir, a),
  },
  {
    name: 'reorder', title: 'Reorder pages or documents',
    description: 'Either give doc + pages (every page of that document, in the new order), or give docs (those documents '
      + 'are reordered among the positions they already hold). Export goes person by person, type by type, then in this order.',
    input: { doc: { type: 'string' }, pages: PAGE_REFS, docs: DOC_IDS },
    run: (dir, a) => pm.reorder(dir, a),
  },
  {
    name: 'order_by_page_number', title: 'Order pages by printed page number', idempotent: true,
    description: 'Sort the pages inside documents by the page number printed on them ("Page 2 of 3", "- 4 -"). Pages with '
      + 'no printed number stay where they are. Omit docs to do every document.',
    input: { docs: DOC_IDS },
    run: (dir, a) => pm.orderByPageNumber(dir, a),
  },
  {
    name: 'exclude', title: 'Exclude pages', idempotent: true,
    description: 'Leave pages out of export (blank pages, fax covers, duplicates). Nothing is deleted; restore undoes it.',
    input: { pages: PAGE_REFS, docs: DOC_IDS, reason: { type: 'string' } },
    run: (dir, a) => pm.exclude(dir, a),
  },
  {
    name: 'restore', title: 'Restore excluded pages', idempotent: true,
    description: 'Put excluded pages back so they are exported again. Give pages, or docs for all their pages.',
    input: { pages: PAGE_REFS, docs: DOC_IDS },
    run: (dir, a) => pm.restore(dir, a),
  },
  {
    name: 'check', title: 'Check what is left', readOnly: true,
    description: 'List everything between the workspace and a clean export: unsorted documents, unconfirmed labels, '
      + 'required cells that are missing or only suggested (needs_confirming), and changed or missing source files. '
      + 'ok is true when nothing is left.',
    input: {},
    run: dir => pm.check(dir),
  },
  {
    name: 'export', title: 'Export ordered PDFs',
    description: 'Write the sorted pages as PDF: one file, or one per person. Order: people in list order, then document '
      + 'types in list order, then documents. Unsorted documents and excluded pages are left out. Refuses unconfirmed '
      + 'labels unless allowSuggested is true. out defaults to <dir>/papermatrix-export and must be inside an allowed folder.',
    input: { out: { type: 'string' }, perPerson: { type: 'boolean' }, allowSuggested: { type: 'boolean' } },
    run: async (dir, a, guard) => {
      if (a.out !== undefined) a.out = await guard(resolve(dir, a.out), 'out');
      return pm.exportPdfs(dir, a);
    },
  },
  {
    name: 'render_page', title: 'Look at a page', readOnly: true, image: true,
    description: 'Render one page as a PNG image and return it, so you can see it: use it when text is empty, OCR '
      + 'confidence is low, or the layout matters (a photo ID, a form, a signature). Scans OCR found sideways are turned '
      + 'upright unless rotate is given. The PNG is also saved under <dir>/.papermatrix-renders (or out, which must be '
      + 'inside an allowed folder). The image is sent to your model. dpi 36-300, default 100.',
    input: {
      page: { type: 'string', description: 'One page ref, e.g. "scan.pdf#3".' },
      dpi: { type: 'integer', minimum: 36, maximum: 300 },
      rotate: { type: 'integer', enum: [0, 90, 180, 270], description: 'Degrees clockwise; overrides the OCR guess.' },
      out: { type: 'string' },
    },
    required: ['page'],
    run: async (dir, a, guard) => {
      if (a.out !== undefined) a.out = await guard(resolve(dir, a.out), 'out');
      return pm.renderPage(dir, a);
    },
  },
  {
    name: 'undo', title: 'Undo the last change', destructive: true,
    description: 'Undo the most recent change to the workspace (up to 50 steps back).',
    input: {},
    run: dir => pm.undo(dir),
  },
];

// ---------- input validation (the JSON Schema subset used above) ----------

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

export function validate(s: Schema, v: unknown, path = 'arguments'): string | null {
  if (s.type) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    const t = typeOf(v);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) return `${path} must be ${types.join(' or ')}`;
  }
  if (s.enum && !s.enum.includes(v)) return `${path} must be one of ${s.enum.map(e => JSON.stringify(e)).join(', ')}`;
  if (typeof v === 'number') {
    if (s.minimum !== undefined && v < s.minimum) return `${path} must be >= ${s.minimum}`;
    if (s.maximum !== undefined && v > s.maximum) return `${path} must be <= ${s.maximum}`;
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) return `${path} needs at least ${s.minItems} item(s)`;
    for (let i = 0; i < v.length; i++) {
      const e = s.items && validate(s.items, v[i], `${path}[${i}]`);
      if (e) return e;
    }
  }
  if (typeOf(v) === 'object' && s.properties) {
    const o = v as Record<string, unknown>;
    for (const r of s.required ?? []) if (o[r] === undefined) return `${path}.${r} is required`;
    for (const [k, val] of Object.entries(o)) {
      const ps = s.properties[k];
      if (!ps) {
        if (s.additionalProperties === false) return `${path}.${k} is not a known argument`;
        continue;
      }
      const e = validate(ps, val, `${path}.${k}`);
      if (e) return e;
    }
  }
  return null;
}

// ---------- folder guard ----------

/** Resolves a path, following symlinks, and fails unless it is inside an allowed root. */
type Guard = (path: string, what: string) => Promise<string>;

async function real(p: string): Promise<string> {
  // The path may not exist yet (an export folder): resolve the nearest existing parent.
  try {
    return await realpath(p);
  } catch {
    const up = dirname(p);
    if (up === p) return p;
    return resolve(await real(up), relative(up, p));
  }
}

function makeGuard(roots: string[]): Guard {
  return async (path, what) => {
    const r = await real(path);
    const ok = roots.some(root => {
      const rel = relative(root, r);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!ok) pm.fail('path_not_allowed', `${what} "${path}" is outside the allowed folders: ${roots.join(', ')}.`);
    return r;
  };
}

// ---------- server ----------

export interface ServerOptions {
  /** Folders the server may touch. */
  roots: string[];
  /** Workspace used when a call gives no dir. */
  defaultDir?: string;
  /** Offer render_page, which sends page images to the model. Off unless asked for: then only text is sent. */
  images?: boolean;
  /** Calls come from a person (the local UI), so their labels are confirmed. MCP clients are agents: never set it there. */
  person?: boolean;
}

const toolsFor = (o: ServerOptions) => TOOLS.filter(t => o.images || !t.image);

function toolList(o: ServerOptions) {
  return toolsFor(o).map(t => {
    const dir: Schema = {
      type: 'string',
      description: o.defaultDir
        ? `Folder holding the PDFs. Default: ${o.defaultDir}.`
        : 'Absolute path of the folder holding the PDFs.',
    };
    const required = [...(t.required ?? []), ...(o.defaultDir ? [] : ['dir'])];
    return {
      name: t.name, title: t.title, description: (!o.images && t.textOnly) || t.description,
      inputSchema: {
        type: 'object', properties: { dir, ...t.input }, additionalProperties: false,
        ...(required.length ? { required } : {}),
      },
      annotations: {
        title: t.title, readOnlyHint: !!t.readOnly, destructiveHint: !!t.destructive,
        idempotentHint: !!t.idempotent, openWorldHint: false,
      },
    };
  });
}

const instructions = (o: ServerOptions) => `PaperMatrix sorts the pages of a folder of PDFs into a grid: people (rows) x document types (columns), then exports ordered PDFs. Files stay on this machine (OCR${o.images ? ' and rendering run' : ' runs'} locally); page text${o.images ? ' and images' : ''} you read ${o.images ? 'are' : 'is'} sent to your model.${o.images ? '' : ' Page images are off on this server: work from text, and name pages you cannot read so the user can look at them.'}
Typical flow: open -> set_people and set_doc_types -> list(by="documents") -> text to read pages${o.images ? ' (render_page to look at scans)' : ''} -> split mixed documents and label pages (or suggest_labels, then check its picks) -> check -> confirm only when the user has checked -> export.
Pages are "file.pdf#3"; documents are "d1". A document needs both an owner and a type to sit in a cell; anything unclear stays unsorted rather than guessed.
Pages with no name on them (a statement's page 2, a pay stub's continuation, a tax return's second page) belong to the document they continue: look at the neighbouring pages for the same header and page numbering. Scans are often out of order, so a continuation can come just before its first page. When two people have look-alike documents, keep each continuation with the nearest matching first page.`;

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

export async function callTool(o: ServerOptions, name: string, args: unknown) {
  const ok = (result: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
  const err = (code: string, message: string) => {
    const e = { error: { code, message } };
    return { content: [{ type: 'text', text: JSON.stringify(e) }], structuredContent: e, isError: true };
  };
  const tool = toolsFor(o).find(t => t.name === name);
  if (!tool) return err('bad_args', `Unknown tool: ${name}`);
  const schema = toolList(o).find(t => t.name === name)!.inputSchema as Schema;
  const a = { ...((args ?? {}) as Record<string, unknown>) };
  const bad = validate(schema, a);
  if (bad) return err('bad_args', bad);
  try {
    const guard = makeGuard(o.roots);
    const given = (a.dir as string | undefined) ?? o.defaultDir!;
    if (!isAbsolute(given) && !o.defaultDir) return err('bad_args', 'dir must be an absolute path.');
    const dir = await guard(resolve(o.defaultDir ?? '/', given), 'dir');
    delete a.dir;
    const result = await tool.run(dir, a, guard, o);
    const reply = ok(result);
    if (tool.image) {
      const data = (await readFile((result as { file: string }).file)).toString('base64');
      reply.content.unshift({ type: 'image', data, mimeType: 'image/png' } as never);
    }
    return reply;
  } catch (e) {
    if (e instanceof pm.PaperMatrixError) return err(e.code, e.message);
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return err('fs_error', (e as Error).message);
    return err('internal', (e as Error).message);
  }
}

/** Handle one JSON-RPC message; returns the response, or undefined for notifications. */
export async function handle(o: ServerOptions, m: Msg): Promise<object | undefined> {
  const isRequest = m.id !== undefined && m.id !== null;
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } });
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return error(-32600, 'Invalid request');
  if (!isRequest) return undefined; // notifications: initialized, cancelled, ... need no reply
  switch (m.method) {
    case 'initialize': {
      const asked = m.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'papermatrix', title: 'PaperMatrix', version: VERSION },
        instructions: instructions(o),
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: toolList(o) });
    case 'tools/call': {
      const name = m.params?.name;
      if (!toolsFor(o).some(t => t.name === name)) return error(-32602, `Unknown tool: ${name}`);
      return reply(await callTool(o, name, m.params?.arguments));
    }
    default:
      return error(-32601, `Method not found: ${m.method}`);
  }
}

/** Serve MCP on stdin/stdout until stdin closes. Calls run one at a time, in order. */
export async function serve(o: ServerOptions): Promise<void> {
  if (!o.roots.length) pm.fail('bad_args', 'Give at least one --root <folder> (or --dir <folder>) the server may use.');
  o.roots = await Promise.all(o.roots.map(r => realpath(resolve(r))));
  if (o.defaultDir) o.defaultDir = await makeGuard(o.roots)(resolve(o.defaultDir), '--dir');
  // stdout carries protocol messages only.
  console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a);
  const send = (msg: object) => process.stdout.write(JSON.stringify(msg) + '\n');
  let queue = Promise.resolve();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let msg: Msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    queue = queue.then(async () => {
      const out = Array.isArray(msg)
        ? { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } }
        : await handle(o, msg).catch(e => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: String(e?.message ?? e) } }));
      if (out) send(out);
    });
  }
  await queue;
}
