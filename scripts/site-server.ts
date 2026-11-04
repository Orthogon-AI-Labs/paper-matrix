// A static server for the built website, for previews and the browser tests: 127.0.0.1 only, the same security headers
// as site-dist/_headers, and the right types (application/wasm lets the browser compile Tesseract as it streams).
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { HEADERS } from './site-policy.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.pdf': 'application/pdf',
  '.gz': 'application/octet-stream', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf', '.icc': 'application/octet-stream', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain',
  '.webmanifest': 'application/manifest+json',
};

/** onPost: for scripts/browser-check.ts, which takes the check page's results as POST /report (JSON). */
export async function serveSite(dir: string, port = 0, onPost?: (path: string, body: unknown) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const root = resolve(dir);
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    if (onPost && req.method === 'POST' && path === '/report') {
      let body = '';
      for await (const chunk of req) body += chunk;
      try {
        onPost(path, JSON.parse(body));
        res.writeHead(204, HEADERS).end();
      } catch {
        res.writeHead(400, HEADERS).end();
      }
      return;
    }
    const file = normalize(join(root, path.endsWith('/') ? `${path}index.html` : path));
    if (!file.startsWith(root + '/') || req.method !== 'GET') {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { ...HEADERS, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(body);
    } catch {
      res.writeHead(404, HEADERS).end('Not found');
    }
  });
  await new Promise<void>((ok, no) => server.once('error', no).listen(port, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
    // Stop now: kept-alive connections from the browser would otherwise hold it open (the offline test stops it).
    close: () => new Promise(ok => {
      server.close(() => ok());
      server.closeAllConnections();
    }),
  };
}

if (import.meta.main) {
  const s = await serveSite(process.argv[2] ?? 'site-dist', Number(process.argv[3] ?? 4890));
  console.log(`PaperMatrix website: ${s.url}`);
}
