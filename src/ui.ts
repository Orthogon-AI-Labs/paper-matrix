// Local web UI: a person reviews and corrects the grid in a browser. Served on 127.0.0.1 only; files never leave
// this machine and the page loads nothing from the internet. Every change goes through the same checked operations
// as the MCP tools (callTool), recorded as made by a person, so the person's labels are confirmed.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import * as pm from './index.ts';
import { callTool, type ServerOptions } from './mcp.ts';

const PAGE = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const MAX_BODY = 1 << 20;
/** Operations the page may run. Each is the MCP tool of the same name, with its argument checks. */
const OPS = new Set(['label', 'confirm', 'split', 'join', 'move', 'reorder', 'order_by_page_number', 'exclude', 'restore',
  'suggest_labels', 'set_people', 'set_doc_types', 'check', 'export', 'undo', 'text']);
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface UiOptions {
  dir: string;
  /** Sent by the page in a header; the URL carries it after "#", which browsers never send to the server. */
  token: string;
  port: number;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** The request handler, separate from the socket so tests can drive it without a network. */
export function uiHandler(o: UiOptions): Handler {
  const mcp: ServerOptions = { roots: [o.dir], defaultDir: o.dir, images: true, person: true };
  const hosts = new Set([`127.0.0.1:${o.port}`, `localhost:${o.port}`]);
  const token = Buffer.from(o.token);
  const send = (res: ServerResponse, status: number, body: string | Buffer, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer', 'content-security-policy': CSP });
    res.end(body);
  };
  const fail = (res: ServerResponse, status: number, code: string, message: string) => send(res, status, JSON.stringify({ error: { code, message } }));
  const call = async (name: string, args: unknown) =>
    await callTool(mcp, name, args) as { structuredContent: any; isError?: boolean; content: { type: string; data?: string }[] };

  return async (req, res) => {
    // Another site in the browser, or a DNS-rebinding name for 127.0.0.1, gets nothing.
    if (!hosts.has(req.headers.host ?? '')) return fail(res, 403, 'bad_host', 'Open the UI at the address it printed.');
    const origin = req.headers.origin;
    if (origin && !hosts.has(origin.replace(/^http:\/\//, ''))) return fail(res, 403, 'bad_origin', 'Requests from other sites are refused.');
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, PAGE, 'text/html; charset=utf-8');
    const given = Buffer.from(String(req.headers['x-papermatrix-token'] ?? ''));
    if (given.length !== token.length || !timingSafeEqual(given, token)) return fail(res, 401, 'bad_token', 'Missing or wrong token.');

    try {
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const ws = await pm.load(o.dir);
        if (!ws) return send(res, 200, JSON.stringify({ dir: o.dir, open: false }));
        const { history, ...rest } = ws;
        const body = JSON.stringify({ ...rest, canUndo: history.length > 0 });
        const version = createHash('sha256').update(body).digest('hex').slice(0, 16);
        if (url.searchParams.get('v') === version) return send(res, 200, JSON.stringify({ same: true }));
        const check = (await call('check', {})).structuredContent;
        return send(res, 200, `{"dir":${JSON.stringify(o.dir)},"open":true,"version":"${version}","check":${JSON.stringify(check)},"ws":${body}}`);
      }
      if (req.method === 'GET' && url.pathname === '/api/page.png') {
        const page = url.searchParams.get('page') ?? '';
        const dpi = Number(url.searchParams.get('dpi') ?? 50);
        const r = await call('render_page', { page, dpi, out: `.papermatrix-renders/ui/${page.replace(/[^\w.-]+/g, '_')}-${dpi}.png` });
        if (r.isError) return fail(res, 400, r.structuredContent.error.code, r.structuredContent.error.message);
        return send(res, 200, Buffer.from(r.content.find(c => c.type === 'image')!.data!, 'base64'), 'image/png');
      }
      if (req.method === 'POST' && url.pathname === '/api/op') {
        if (!String(req.headers['content-type']).startsWith('application/json')) return fail(res, 415, 'bad_args', 'Send JSON.');
        const { op, args } = JSON.parse(await body(req)) as { op?: string; args?: unknown };
        if (!op || !OPS.has(op)) return fail(res, 400, 'bad_args', `Unknown operation: ${op}`);
        const r = await call(op, args ?? {});
        return send(res, r.isError ? 400 : 200, JSON.stringify(r.structuredContent));
      }
      if (req.method === 'POST' && url.pathname === '/api/open') {
        // Index the folder the UI was started on (also picks up PDFs added since).
        return send(res, 200, JSON.stringify(await pm.open(o.dir)));
      }
      return fail(res, 404, 'not_found', 'No such address.');
    } catch (e) {
      if (e instanceof SyntaxError) return fail(res, 400, 'bad_args', 'Body must be JSON.');
      if (e instanceof pm.PaperMatrixError) return fail(res, 400, e.code, e.message);
      return fail(res, 500, 'internal', (e as Error).message);
    }
  };
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((ok, no) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        no(new pm.PaperMatrixError('bad_args', 'Request too large.'));
        req.destroy();
      } else parts.push(c);
    });
    req.on('end', () => ok(Buffer.concat(parts).toString('utf8')));
    req.on('error', no);
  });
}

/** Serve the UI for one folder on 127.0.0.1 until the process stops. Resolves with the address to open. */
export async function serveUi(a: { dir: string; port?: number }): Promise<{ url: string; close: () => Promise<void> }> {
  const dir = await realpath(resolve(a.dir));
  const token = randomBytes(24).toString('base64url');
  const opts: UiOptions = { dir, token, port: 0 };
  let handler: Handler | undefined;
  const server = createServer((req, res) => void handler!(req, res));
  await new Promise<void>((ok, no) => {
    server.once('error', no);
    server.listen(a.port ?? 0, '127.0.0.1', ok);
  });
  opts.port = (server.address() as { port: number }).port;
  handler = uiHandler(opts);
  return {
    url: `http://127.0.0.1:${opts.port}/#${token}`,
    close: () => new Promise(ok => server.close(() => ok())),
  };
}
