import { randomBytes } from 'node:crypto';
import { open as openFile, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertValid, parseWorkspace } from './schema.ts';
import { sha256 } from './pdf.ts';
import {
  HISTORY_LIMIT, SCHEMA, WORKSPACE_FILE, fail,
  type Doc, type DocType, type Person, type Source, type State, type Workspace,
} from './types.ts';

export function workspacePath(dir: string): string {
  return join(dir, WORKSPACE_FILE);
}

export function emptyWorkspace(): Workspace {
  return { schema: SCHEMA, sources: [], pages: [], people: [], docTypes: [], documents: [], order: [], nextDocId: 1, history: [] };
}

/** Load and validate the workspace. Returns null if there is none yet. */
export async function load(dir: string): Promise<Workspace | null> {
  let raw: string;
  try {
    raw = await readFile(workspacePath(dir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    fail('invalid_workspace', `${WORKSPACE_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  return parseWorkspace(json);
}

export async function loadOrFail(dir: string): Promise<Workspace> {
  const ws = await load(dir);
  if (!ws) fail('no_workspace', `No ${WORKSPACE_FILE} in ${dir}. Run "open" first.`);
  return ws;
}

/** Write via a temp file and rename, so a crash never leaves half a file. */
export async function save(dir: string, ws: Workspace): Promise<void> {
  const path = workspacePath(dir);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(ws, null, 2) + '\n', 'utf8');
  await rename(tmp, path);
}

export function snapshot(ws: State): State {
  const { schema, sources, pages, people, docTypes, documents, order, nextDocId } = ws;
  return structuredClone({ schema, sources, pages, people, docTypes, documents, order, nextDocId });
}

/** Drop empty documents, keep order in step with documents, and recompute statuses. */
export function normalize(ws: State): void {
  ws.documents = ws.documents.filter(d => d.pages.length > 0);
  const ids = new Set(ws.documents.map(d => d.id));
  ws.order = ws.order.filter(id => ids.has(id));
  for (const d of ws.documents) if (!ws.order.includes(d.id)) ws.order.push(d.id);
  const pages = pageMap(ws);
  for (const d of ws.documents) {
    if (d.pages.every(p => pages.get(p)!.excluded)) d.status = 'excluded';
    else if (!d.owner || !d.type) d.status = 'unsorted';
    else if (d.owner.confirmed && d.type.confirmed) d.status = 'confirmed';
    else d.status = 'suggested';
  }
}

const LOCK_FILE = '.papermatrix.lock';
const LOCK_WAIT_MS = 10_000;
/** A lock older than this is from a process that hung or crashed mid-change. */
const LOCK_STALE_MS = 60_000;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Hold the folder's lock while `fn` runs, so a person in the UI, an agent over MCP and the CLI never overwrite each
 * other's changes: each change loads, edits and saves the workspace with nobody else in between.
 */
export async function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const path = join(dir, LOCK_FILE);
  const mine = JSON.stringify({ pid: process.pid, at: Date.now(), id: randomBytes(8).toString('hex') });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      const f = await openFile(path, 'wx');
      await f.writeFile(mine);
      await f.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let holder: { pid?: number; at?: number } = {};
    try {
      holder = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      // being written or just removed: try again
    }
    if (holder.pid && (!alive(holder.pid) || Date.now() - (holder.at ?? 0) > LOCK_STALE_MS)) {
      await unlink(path).catch(() => {});
      continue;
    }
    if (Date.now() > deadline) fail('busy', `Another change to ${dir} is in progress (${LOCK_FILE}). Try again.`);
    await new Promise(r => setTimeout(r, wait + Math.random() * wait));
  }
  try {
    return await fn();
  } finally {
    if ((await readFile(path, 'utf8').catch(() => '')) === mine) await unlink(path).catch(() => {});
  }
}

/**
 * Run one change under the folder's lock: load, apply, validate, record undo history, save.
 * If `fn` throws, nothing is written.
 */
export async function mutate<T>(dir: string, op: string, fn: (ws: Workspace) => T | Promise<T>): Promise<T> {
  return withLock(dir, async () => change(dir, op, fn, await loadOrFail(dir)));
}

/** mutate without taking the lock: the caller holds it and loaded `ws` under it. */
export async function change<T>(dir: string, op: string, fn: (ws: Workspace) => T | Promise<T>, ws: Workspace): Promise<T> {
  const before = snapshot(ws);
  const result = await fn(ws);
  normalize(ws);
  assertValid(ws);
  if (JSON.stringify(snapshot(ws)) !== JSON.stringify(before)) {
    ws.history.push({ op, at: new Date().toISOString(), state: before });
    if (ws.history.length > HISTORY_LIMIT) ws.history.splice(0, ws.history.length - HISTORY_LIMIT);
    await save(dir, ws);
  }
  return result;
}

export function pageMap(ws: State) {
  return new Map(ws.pages.map(p => [p.id, p]));
}

export function newDoc(ws: State, pages: string[]): Doc {
  const doc: Doc = { id: `d${ws.nextDocId++}`, owner: null, type: null, pages, status: 'unsorted' };
  ws.documents.push(doc);
  return doc;
}

export function getDoc(ws: State, id: string): Doc {
  const d = ws.documents.find(x => x.id === id);
  if (!d) fail('unknown_document', `No document "${id}".`);
  return d;
}

export function docOfPage(ws: State, pageId: string): Doc {
  const d = ws.documents.find(x => x.pages.includes(pageId));
  if (!d) fail('unknown_page', `Page "${pageId}" is in no document.`);
  return d;
}

/**
 * Resolve page refs to page ids. A ref is `file.pdf#3`, `file.pdf#3-5`, or `file.pdf` (all pages).
 * Duplicates are an error.
 */
export function resolvePages(ws: State, refs: string[]): string[] {
  if (refs.length === 0) fail('bad_args', 'No pages given.');
  const out: string[] = [];
  for (const ref of refs) {
    const hash = ref.lastIndexOf('#');
    const file = hash < 0 ? ref : ref.slice(0, hash);
    const src = ws.sources.find(s => s.file === file);
    if (!src) fail('unknown_page', `No source file "${file}" (from "${ref}").`);
    let from = 1, to = src.pageCount;
    if (hash >= 0) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(ref.slice(hash + 1));
      if (!m) fail('bad_args', `Bad page ref "${ref}". Use file.pdf#3 or file.pdf#3-5.`);
      from = Number(m[1]);
      to = m[2] ? Number(m[2]) : from;
      if (from < 1 || to > src.pageCount || from > to) {
        fail('unknown_page', `"${ref}" is outside ${file} (pages 1-${src.pageCount}).`);
      }
    }
    for (let n = from; n <= to; n++) out.push(`${file}#${n}`);
  }
  if (new Set(out).size !== out.length) fail('bad_args', 'A page is listed more than once.');
  return out;
}

function findBy<T extends { id: string; name: string }>(list: T[], ref: string, what: string): T {
  const key = ref.trim().toLowerCase();
  const hit = list.find(x => x.id === ref) ?? list.find(x => x.name.toLowerCase() === key);
  if (!hit) fail(`unknown_${what.replace(' ', '_')}`, `No ${what} "${ref}". Known: ${list.map(x => x.name).join(', ') || 'none'}.`);
  return hit;
}
export const findPerson = (ws: State, ref: string): Person => findBy(ws.people, ref, 'person');
export const findDocType = (ws: State, ref: string): DocType => findBy(ws.docTypes, ref, 'doc type');

export function slug(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
}

/** Read a source file and make sure it is the file we indexed. */
export async function readSource(dir: string, src: Source): Promise<Uint8Array> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(join(dir, src.file));
  } catch {
    fail('source_missing', `Source file "${src.file}" is missing.`);
  }
  if (sha256(bytes) !== src.sha256) fail('source_changed', `Source file "${src.file}" changed since it was opened.`);
  return bytes;
}
