// MCP server over stdio: newline-delimited JSON-RPC 2.0, per the MCP spec (2025-11-25).
// Hand-written to avoid the SDK's dependency tree; it covers what a tools-only server needs.
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import * as pm from './index.ts';
import { openUrl } from './open-url.ts';
import { TOOLS, runTool, toolList, toolsFor, type Guard, type ServerOptions } from './tools.ts';

export { validate, type ServerOptions } from './tools.ts';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const VERSION: string = createRequire(import.meta.url)('../package.json').version;

// ---------- open_review: the person's view, from the agent ----------

const reviews = new Map<string, { url: string; close: () => Promise<void> }>();
TOOLS.push({
  name: 'open_review', title: 'Open the review page for the person', idempotent: true,
  description: 'Start the local review page for this folder (on 127.0.0.1, with a secret code in the address) and open it in the '
    + "person's browser, so they can check and correct the grid themselves: drag pages, fix labels, confirm, export. Their "
    + 'labels count as confirmed. Returns the full address (give it to the person if the browser did not open). The page runs until '
    + 'this server stops; calling again reuses it.',
  input: {},
  run: async dir => {
    let r = reviews.get(dir);
    if (!r) {
      const { serveUi } = await import('./ui.ts');
      r = await serveUi({ dir });
      reviews.set(dir, r);
    }
    return { url: r.url, opened: openUrl(r.url) };
  },
});

/** Stop the review pages open_review started (tests; the process exiting stops them too). */
export async function closeReviews(): Promise<void> {
  await Promise.all([...reviews.values()].map(r => r.close()));
  reviews.clear();
}

// ---------- folder guard ----------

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

export function makeGuard(roots: string[]): Guard {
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

const instructions = (o: ServerOptions) => `PaperMatrix sorts the pages of a folder of PDFs into a grid: people (rows) x document types (columns), then exports ordered PDFs. Files stay on this machine (OCR${o.images ? ' and rendering run' : ' runs'} locally); page text${o.images ? ' and images' : ''} you read ${o.images ? 'are' : 'is'} sent to your model.${o.images ? '' : ' Page images are off on this server: work from text, and name pages you cannot read so the user can look at them.'}
Typical flow: open -> set_people and set_doc_types -> list(by="documents") -> text to read pages${o.images ? ' (render_page to look at scans)' : ''} -> split mixed documents and label pages (or suggest_labels, then check its picks) -> check -> confirm only when the user has checked -> export.
Pages are "file.pdf#3"; documents are "d1". A document needs both an owner and a type to sit in a cell; anything unclear stays unsorted rather than guessed.
Pages with no name on them (a statement's page 2, a pay stub's continuation, a tax return's second page) belong to the document they continue: look at the neighbouring pages for the same header and page numbering. Scans are often out of order, so a continuation can come just before its first page. When two people have look-alike documents, keep each continuation with the nearest matching first page.`;

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

/** Run one tool call against the allowed folders on disk. */
export function callTool(o: ServerOptions, name: string, args: unknown) {
  return runTool(o, makeGuard(o.roots), name, args);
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
