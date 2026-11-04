import { OCR_DPI, OCR_ENGINE, ocrAvailable, type OcrPage } from './ocr.ts';
import { canRender, readPdfText, renderPages, sha256, writePdf, type Canvas } from './pdf.ts';
import { platform } from './platform.ts';
import { STARTERS } from './starters.ts';
import { suggestOwner, suggestType } from './suggest.ts';
import {
  LABEL_SOURCES, fail,
  type Doc, type DocType, type Label, type LabelSource, type Person, type State, type Workspace,
} from './types.ts';
import {
  change, docOfPage, emptyWorkspace, findDocType, findPerson, getDoc, load, loadOrFail, mutate, newDoc, normalize, pageMap,
  readSource, resolvePages, save, slug, withLock, workspacePath,
} from './workspace.ts';

// ---------- open ----------

export interface OpenResult {
  workspace: string;
  created: boolean;
  added: string[];
  changed: string[];
  missing: string[];
  sources: number;
  pages: number;
  documents: number;
  /** Pages of the new files with no text layer: how many were read by OCR, and why the rest were not. */
  scanned?: { pages: number; ocr: number; note?: string };
}

/**
 * Create or load the workspace in `dir` and index any new PDFs in it (not subfolders).
 * Each new file starts as one unsorted document. Changed or missing files are reported, not touched.
 */
export async function open(dir: string, a: { files?: string[] } = {}): Promise<OpenResult> {
  const existing = await load(dir);
  const ws = existing ?? emptyWorkspace();
  const { path } = platform();
  const names = a.files ?? (await platform().readdir(dir))
    .filter(e => e.file && /\.pdf$/i.test(e.name)).map(e => e.name).sort();
  for (const f of names) if (path.basename(f) !== f) fail('bad_args', `"${f}" must be a file name in the workspace folder.`);
  const known = new Map(ws.sources.map(s => [s.file, s]));
  const added: string[] = [], changed: string[] = [], missing: string[] = [];
  const fresh: { file: string; bytes: Uint8Array; sha: string }[] = [];
  for (const file of names) {
    let bytes: Uint8Array;
    try {
      bytes = await platform().readFile(path.join(dir, file));
    } catch {
      fail('source_missing', `Cannot read "${file}".`);
    }
    const src = known.get(file), sha = await sha256(bytes);
    if (!src) fresh.push({ file, bytes, sha });
    else if (src.sha256 !== sha) changed.push(file);
  }
  for (const s of ws.sources) {
    if (!names.includes(s.file) && !a.files) missing.push(s.file);
  }
  // Read all new files before changing anything, so one bad file adds nothing.
  const read: { file: string; bytes: Uint8Array; sha: string; pages: { text: string; printedNumber: number | null }[] }[] = [];
  for (const f of fresh) read.push({ ...f, pages: await readPdfText(f.bytes, f.file) });
  // OCR pages with no text layer now, so their printed page numbers are known and later reads hit the cache.
  const scans = read.map(f => ({
    file: f.file, bytes: f.bytes, sha: f.sha,
    indexes: f.pages.flatMap((p, i) => (hasTextLayer(p.text) ? [] : [i])),
  })).filter(t => t.indexes.length);
  let scanned: OpenResult['scanned'];
  if (scans.length) {
    const total = scans.reduce((n, t) => n + t.indexes.length, 0);
    const note = ocrMissingNote();
    if (note) scanned = { pages: total, ocr: 0, note };
    else {
      const done = await ocrSources(dir, scans);
      for (const f of read) {
        const t = scans.find(x => x.file === f.file);
        for (const idx of t?.indexes ?? []) f.pages[idx]!.printedNumber ??= done.get(`${t!.sha}:${idx}`)?.printedNumber ?? null;
      }
      scanned = { pages: total, ocr: done.size };
    }
  }
  const apply = (w: Workspace) => {
    for (const f of read) {
      if (w.sources.some(s => s.file === f.file)) continue; // added by someone else while we read
      w.sources.push({ file: f.file, sha256: f.sha, pageCount: f.pages.length });
      const ids = f.pages.map((p, i) => {
        const id = `${f.file}#${i + 1}`;
        w.pages.push({ id, source: f.file, index: i, printedNumber: p.printedNumber, excluded: false });
        return id;
      });
      newDoc(w, ids);
      added.push(f.file);
    }
  };
  // Reading and OCR ran unlocked (they can be slow); apply them to the workspace as it is now.
  const now = await withLock(dir, async () => {
    const cur = await load(dir);
    if (cur) {
      await change(dir, 'open', apply, cur);
      return cur;
    }
    const w = emptyWorkspace();
    apply(w);
    normalize(w);
    await save(dir, w);
    return w;
  });
  return {
    workspace: workspacePath(dir), created: !existing, added, changed, missing,
    sources: now.sources.length, pages: now.pages.length, documents: now.documents.length, ...(scanned && { scanned }),
  };
}

// ---------- people and doc types ----------

export interface PersonInput { id?: string; name: string; role: string; aliases?: string[] }

/** Replace the people list. Labels pointing at removed people are cleared (those documents go to Unsorted). */
export async function setPeople(dir: string, a: { people: PersonInput[] }) {
  return mutate(dir, 'set_people', ws => {
    const people = withIds(a.people, 'person', p => {
      if (!p.role?.trim()) fail('bad_args', `Person "${p.name}" needs a role.`);
      const out: Person = { id: '', name: p.name.trim(), role: p.role.trim().toLowerCase() };
      if (p.aliases?.length) out.aliases = p.aliases;
      return out;
    });
    ws.people = people;
    return { people, cleared: clearDangling(ws, 'owner', new Set(people.map(p => p.id))) };
  });
}

export interface DocTypeInput { id?: string; name: string; keywords?: string[]; requiredFor?: string[] }

/** Replace the doc type list, from a starter list and/or given types. */
export async function setDocTypes(dir: string, a: { starter?: string; types?: DocTypeInput[] }) {
  return mutate(dir, 'set_doc_types', ws => {
    let input: DocTypeInput[] = [];
    if (a.starter) {
      const s = STARTERS[a.starter];
      if (!s) fail('bad_args', `No starter "${a.starter}". Known: ${Object.keys(STARTERS).join(', ')}.`);
      input = s.map(t => ({ id: t.id, name: t.name, keywords: t.rule?.keywords, requiredFor: t.requiredFor }));
    }
    input = [...input, ...(a.types ?? [])];
    const types = withIds(input, 'doc type', t => {
      const out: DocType = { id: '', name: t.name.trim() };
      if (t.keywords?.length) out.rule = { keywords: t.keywords };
      if (t.requiredFor?.length) out.requiredFor = t.requiredFor.map(r => r.trim().toLowerCase());
      return out;
    });
    ws.docTypes = types;
    return { docTypes: types, cleared: clearDangling(ws, 'type', new Set(types.map(t => t.id))) };
  });
}

function withIds<I extends { id?: string; name: string }, O extends { id: string }>(
  input: I[], what: string, make: (i: I) => O,
): O[] {
  if (!Array.isArray(input)) fail('bad_args', `Expected a list of ${what}s.`);
  const seen = new Set<string>();
  return input.map(i => {
    if (!i?.name?.trim()) fail('bad_args', `Each ${what} needs a name.`);
    const o = make(i);
    o.id = i.id?.trim() || slug(i.name);
    if (seen.has(o.id)) fail('bad_args', `Two ${what}s share the id "${o.id}".`);
    seen.add(o.id);
    return o;
  });
}

function clearDangling(ws: State, field: 'owner' | 'type', keep: Set<string>): string[] {
  const cleared: string[] = [];
  for (const d of ws.documents) {
    const l = d[field];
    if (l && !keep.has(l.value)) {
      d[field] = null;
      cleared.push(d.id);
    }
  }
  return cleared;
}

// ---------- labelling ----------

export interface LabelArgs {
  docs?: string[];
  pages?: string[];
  /** Person id or name; null clears. */
  owner?: string | null;
  /** Doc type id or name; null clears. */
  type?: string | null;
  /** Who is labelling. Defaults to "agent", which stays suggested until confirmed. */
  by?: LabelSource;
  confidence?: number;
  note?: string;
}

/**
 * Put documents (or a set of pages) into a grid cell.
 * Pages that are not a whole document become a new document first.
 * Labels by a person are confirmed; labels by an agent or rule are suggestions.
 */
export async function label(dir: string, a: LabelArgs) {
  return mutate(dir, 'label', ws => {
    const by = a.by ?? 'agent';
    if (!LABEL_SOURCES.includes(by)) fail('bad_args', `"by" must be one of ${LABEL_SOURCES.join(', ')}.`);
    if (a.owner === undefined && a.type === undefined) fail('bad_args', 'Give an owner, a type, or both.');
    const confidence = by === 'person' ? 1 : (a.confidence ?? 0.5);
    if (!(confidence >= 0 && confidence <= 1)) fail('bad_args', 'confidence must be 0..1.');
    const docs = targetDocs(ws, a, true);
    const make = (value: string): Label => {
      const l: Label = { value, source: by, confidence, confirmed: by === 'person' };
      if (a.note) l.note = a.note;
      return l;
    };
    const owner = a.owner == null ? a.owner : findPerson(ws, a.owner).id;
    const type = a.type == null ? a.type : findDocType(ws, a.type).id;
    for (const d of docs) {
      if (owner !== undefined) d.owner = owner === null ? null : make(owner);
      if (type !== undefined) d.type = type === null ? null : make(type);
    }
    return { docs: docs.map(d => d.id) };
  });
}

/** Docs named directly, or the document formed by the given pages. */
function targetDocs(ws: State, a: { docs?: string[]; pages?: string[] }, carvePages: boolean): Doc[] {
  if (a.docs?.length && a.pages?.length) fail('bad_args', 'Give docs or pages, not both.');
  if (a.docs?.length) return a.docs.map(id => getDoc(ws, id));
  if (a.pages?.length) {
    const ids = resolvePages(ws, a.pages);
    if (carvePages) return [carve(ws, ids)];
    return [...new Set(ids.map(id => docOfPage(ws, id)))];
  }
  fail('bad_args', 'Give docs or pages.');
}

/** Return the document that is exactly these pages, making it if needed. */
function carve(ws: State, ids: string[]): Doc {
  const same = ws.documents.find(d => d.pages.length === ids.length && ids.every(id => d.pages.includes(id)));
  if (same) {
    same.pages = ids;
    return same;
  }
  const firstDoc = docOfPage(ws, ids[0]!);
  for (const id of ids) {
    const d = docOfPage(ws, id);
    d.pages = d.pages.filter(p => p !== id);
  }
  const doc = newDoc(ws, ids);
  ws.order.splice(ws.order.indexOf(firstDoc.id) + 1, 0, doc.id);
  return doc;
}

/** Mark labels as confirmed. With `all`, confirms every suggestion. */
export async function confirm(dir: string, a: { docs?: string[]; all?: boolean; field?: 'owner' | 'type' }) {
  return mutate(dir, 'confirm', ws => {
    if (!a.all && !a.docs?.length) fail('bad_args', 'Give docs, or all.');
    if (a.field && a.field !== 'owner' && a.field !== 'type') fail('bad_args', 'field must be owner or type.');
    const docs = a.all ? ws.documents : a.docs!.map(id => getDoc(ws, id));
    const confirmed: string[] = [];
    for (const d of docs) {
      for (const f of a.field ? [a.field] : (['owner', 'type'] as const)) {
        const l = d[f];
        if (l && !l.confirmed) {
          l.confirmed = true;
          confirmed.push(`${d.id}.${f}`);
        }
      }
    }
    return { confirmed };
  });
}

// ---------- structure ----------

/** Move pages into another document (at a position, default the end), or into a new one with to: "new". */
export async function move(dir: string, a: { pages: string[]; to: string; at?: number }) {
  return mutate(dir, 'move', ws => {
    const ids = resolvePages(ws, a.pages);
    if (a.to === 'new') return { doc: carve(ws, ids).id };
    const target = getDoc(ws, a.to);
    for (const id of ids) {
      const d = docOfPage(ws, id);
      d.pages = d.pages.filter(p => p !== id);
    }
    const at = a.at ?? target.pages.length;
    if (!Number.isInteger(at) || at < 0 || at > target.pages.length) fail('bad_args', `at must be 0..${target.pages.length}.`);
    target.pages.splice(at, 0, ...ids);
    return { doc: target.id };
  });
}

/** Reorder pages inside one document (give all of them), or reorder documents among themselves. */
export async function reorder(dir: string, a: { doc?: string; pages?: string[]; docs?: string[] }) {
  return mutate(dir, 'reorder', ws => {
    if (a.doc) {
      const d = getDoc(ws, a.doc);
      const ids = resolvePages(ws, a.pages ?? []);
      if (ids.length !== d.pages.length || !ids.every(id => d.pages.includes(id))) {
        fail('bad_args', `List every page of ${d.id} exactly once: ${d.pages.join(', ')}.`);
      }
      d.pages = ids;
      return { doc: d.id, pages: ids };
    }
    if (!a.docs?.length) fail('bad_args', 'Give doc and pages, or docs.');
    if (new Set(a.docs).size !== a.docs.length) fail('bad_args', 'A document is listed more than once.');
    a.docs.forEach(id => getDoc(ws, id));
    // The listed docs keep the slots they held, filled in the new order.
    const slots = ws.order.map((id, i) => (a.docs!.includes(id) ? i : -1)).filter(i => i >= 0);
    slots.forEach((slot, k) => (ws.order[slot] = a.docs![k]!));
    return { order: ws.order };
  });
}

export async function exclude(dir: string, a: { pages?: string[]; docs?: string[]; reason?: string }) {
  return setExcluded(dir, 'exclude', a, true);
}
export async function restore(dir: string, a: { pages?: string[]; docs?: string[] }) {
  return setExcluded(dir, 'restore', a, false);
}
async function setExcluded(dir: string, op: string, a: { pages?: string[]; docs?: string[]; reason?: string }, value: boolean) {
  return mutate(dir, op, ws => {
    const ids = a.docs?.length ? a.docs.flatMap(id => getDoc(ws, id).pages) : resolvePages(ws, a.pages ?? []);
    const pages = pageMap(ws);
    for (const id of ids) {
      const p = pages.get(id)!;
      p.excluded = value;
      if (value && a.reason) p.excludeReason = a.reason;
      else delete p.excludeReason;
    }
    return { pages: ids };
  });
}

/** Start a new, unlabelled document at page `at`. */
export async function split(dir: string, a: { doc: string; at: string }) {
  return mutate(dir, 'split', ws => {
    const d = getDoc(ws, a.doc);
    const [at] = resolvePages(ws, [a.at]);
    const i = d.pages.indexOf(at!);
    if (i < 0) fail('bad_args', `${a.at} is not in ${d.id}.`);
    if (i === 0) fail('bad_args', `${a.at} is already the first page of ${d.id}.`);
    const doc = newDoc(ws, d.pages.splice(i));
    ws.order.splice(ws.order.indexOf(d.id) + 1, 0, doc.id);
    return { docs: [d.id, doc.id] };
  });
}

/** Merge documents into the first, pages in the given order. Labels: the first non-empty one, in order. */
export async function join(dir: string, a: { docs: string[] }) {
  return mutate(dir, 'join', ws => {
    if (!a.docs || a.docs.length < 2) fail('bad_args', 'Give at least two documents.');
    if (new Set(a.docs).size !== a.docs.length) fail('bad_args', 'A document is listed more than once.');
    const docs = a.docs.map(id => getDoc(ws, id));
    const [first, ...rest] = docs as [Doc, ...Doc[]];
    const dropped: string[] = [];
    for (const d of rest) {
      first.pages.push(...d.pages);
      d.pages = [];
      for (const f of ['owner', 'type'] as const) {
        if (!first[f]) first[f] = d[f];
        else if (d[f] && d[f]!.value !== first[f]!.value) dropped.push(`${d.id}.${f}=${d[f]!.value}`);
      }
    }
    return { doc: first.id, dropped };
  });
}

/**
 * Sort pages by their printed page number. Pages without a number stay where they are;
 * numbered pages are sorted among the positions numbered pages held.
 */
export async function orderByPageNumber(dir: string, a: { docs?: string[] } = {}) {
  return mutate(dir, 'order_by_page_number', ws => {
    const pages = pageMap(ws);
    const docs = a.docs?.length ? a.docs.map(id => getDoc(ws, id)) : ws.documents;
    const changed: string[] = [];
    for (const d of docs) {
      const slots = d.pages.map((id, i) => (pages.get(id)!.printedNumber != null ? i : -1)).filter(i => i >= 0);
      const sorted = slots.map(i => d.pages[i]!).sort((x, y) => pages.get(x)!.printedNumber! - pages.get(y)!.printedNumber!);
      const next = [...d.pages];
      slots.forEach((slot, k) => (next[slot] = sorted[k]!));
      if (next.join() !== d.pages.join()) {
        d.pages = next;
        changed.push(d.id);
      }
    }
    return { changed };
  });
}

// ---------- suggestions ----------

export interface Suggestion {
  doc: string;
  owner?: { value: string; confidence: number; note: string };
  type?: { value: string; confidence: number; note: string };
  ambiguousOwner?: string[];
  ambiguousType?: string[];
}

/**
 * Free, local labelling: a person's name in the text, and doc type keywords.
 * Only fills empty labels (or replaces earlier unconfirmed rule labels). Results are suggestions.
 * When several people or types match equally, nothing is guessed and the document stays unsorted.
 */
export async function suggestLabels(dir: string, a: { docs?: string[] } = {}) {
  const ws = await loadOrFail(dir);
  const texts = await pageTexts(dir, ws);
  return mutate(dir, 'suggest_labels', w => {
    const pages = pageMap(w);
    const docs = a.docs?.length ? a.docs.map(id => getDoc(w, id)) : w.documents;
    const out: Suggestion[] = [];
    const open = (l: Label | null) => !l || (l.source === 'rule' && !l.confirmed);
    for (const d of docs) {
      if (d.status === 'excluded') continue;
      const text = d.pages.filter(id => !pages.get(id)!.excluded).map(id => texts.get(id)?.text ?? '').join('\n');
      const s: Suggestion = { doc: d.id };
      if (open(d.owner) && w.people.length) {
        const g = suggestOwner(text, w.people);
        if (g.pick) {
          d.owner = { ...g.pick, source: 'rule', confirmed: false };
          s.owner = g.pick;
        }
        else if (g.ambiguous.length) s.ambiguousOwner = g.ambiguous;
      }
      if (open(d.type) && w.docTypes.length) {
        const g = suggestType(text, w.docTypes);
        if (g.pick) {
          d.type = { ...g.pick, source: 'rule', confirmed: false };
          s.type = g.pick;
        }
        else if (g.ambiguous.length) s.ambiguousType = g.ambiguous;
      }
      if (Object.keys(s).length > 1) out.push(s);
    }
    return { suggestions: out };
  });
}

// ---------- page text and scans ----------

/** A page has a usable text layer when it holds at least this many non-space characters. */
const MIN_TEXT = 20;
const hasTextLayer = (t: string) => t.replace(/\s/g, '').length >= MIN_TEXT;
const OCR_CACHE = '.papermatrix-ocr.json';

interface PageContent {
  text: string;
  source: 'text-layer' | 'ocr' | 'none';
  ocr?: OcrPage;
}

/** Why scanned pages cannot be read by OCR here, or undefined when they can. */
function ocrMissingNote(): string | undefined {
  if (!canRender()) return 'Scanned page: rendering is not installed (npm install @napi-rs/canvas), so OCR cannot run.';
  if (!ocrAvailable()) {
    return platform().ocrMissing() === 'off'
      ? 'Scanned page: OCR is turned off (PAPERMATRIX_OCR=off). Look at it with render-page.'
      : 'Scanned page: the OCR packages are missing (npm install tesseract.js-core@7 @tesseract.js-data/eng@1). Look at it with render-page.';
  }
  return undefined;
}

type OcrCache = { engine: string; pages: Record<string, OcrPage> };

async function readOcrCache(dir: string): Promise<OcrCache> {
  try {
    const c = JSON.parse(await platform().readText(platform().path.join(dir, OCR_CACHE))) as OcrCache;
    if (c.engine === OCR_ENGINE && c.pages && typeof c.pages === 'object') return c;
  } catch {
    // missing or unreadable: start over
  }
  return { engine: OCR_ENGINE, pages: {} };
}

/** OCR the given pages (keyed "sha256:index"), reusing cached results; new results are saved next to the workspace. */
async function ocrSources(dir: string, todo: { file: string; bytes: Uint8Array; sha: string; indexes: number[] }[]) {
  const cache = await readOcrCache(dir);
  const out = new Map<string, OcrPage>();
  let added = false;
  for (const t of todo) {
    const missing = t.indexes.filter(i => {
      const hit = cache.pages[`${t.sha}:${i}`];
      if (hit) out.set(`${t.sha}:${i}`, hit);
      return !hit;
    });
    if (!missing.length) continue;
    await renderPages(t.bytes, t.file, missing, OCR_DPI, async (i, canvas, make, dpi) => {
      const page = await platform().ocrPage(canvas, make, dpi);
      cache.pages[`${t.sha}:${i}`] = page;
      out.set(`${t.sha}:${i}`, page);
      added = true;
    });
  }
  if (added) await platform().writeFile(platform().path.join(dir, OCR_CACHE), JSON.stringify(cache) + '\n');
  return out;
}

async function pageTexts(dir: string, ws: State, only?: Set<string>): Promise<Map<string, PageContent>> {
  const out = new Map<string, PageContent>();
  const scans: { file: string; bytes: Uint8Array; sha: string; indexes: number[]; ids: string[] }[] = [];
  for (const src of ws.sources) {
    const ids = ws.pages.filter(p => p.source === src.file && (!only || only.has(p.id)));
    if (!ids.length) continue;
    const bytes = await readSource(dir, src);
    const text = await readPdfText(bytes, src.file);
    const scan = { file: src.file, bytes, sha: src.sha256, indexes: [] as number[], ids: [] as string[] };
    for (const p of ids) {
      const t = text[p.index]?.text ?? '';
      if (hasTextLayer(t)) out.set(p.id, { text: t, source: 'text-layer' });
      else {
        out.set(p.id, { text: t, source: 'none' });
        scan.indexes.push(p.index);
        scan.ids.push(p.id);
      }
    }
    if (scan.indexes.length) scans.push(scan);
  }
  if (scans.length && !ocrMissingNote()) {
    const done = await ocrSources(dir, scans);
    for (const s of scans) {
      s.indexes.forEach((idx, k) => {
        const ocr = done.get(`${s.sha}:${idx}`);
        if (ocr) out.set(s.ids[k]!, { text: ocr.lines.map(l => l.text).join('\n'), source: 'ocr', ocr });
      });
    }
  }
  return out;
}

/**
 * Page text, so an agent can read pages and label them. `maxChars` cuts each page's text.
 * Pages with no text layer are read by OCR when it is installed: each line is marked "[ocr 0.93]" with its confidence.
 */
export async function text(dir: string, a: { pages?: string[]; docs?: string[]; maxChars?: number }) {
  const ws = await loadOrFail(dir);
  const ids = a.docs?.length ? a.docs.flatMap(id => getDoc(ws, id).pages) : resolvePages(ws, a.pages ?? []);
  const texts = await pageTexts(dir, ws, new Set(ids));
  const pages = pageMap(ws);
  const note = ocrMissingNote();
  return {
    pages: ids.map(id => {
      const c = texts.get(id) ?? { text: '', source: 'none' as const };
      const body = c.ocr ? c.ocr.lines.map(l => `[ocr ${l.confidence.toFixed(2)}] ${l.text}`).join('\n') : c.text;
      return {
        page: id, doc: docOfPage(ws, id).id, printedNumber: pages.get(id)!.printedNumber,
        excluded: pages.get(id)!.excluded, textSource: c.source,
        ...(c.ocr && { ocrConfidence: c.ocr.confidence, ...(c.ocr.rotation && { rotation: c.ocr.rotation }) }),
        ...cut(body, a.maxChars),
        ...(c.source === 'none' && { note: note ?? 'No text found on this page.' }),
      };
    }),
  };
}

function cut(t: string, max?: number): { text: string; truncated?: true } {
  return max !== undefined && t.length > max ? { text: t.slice(0, max), truncated: true } : { text: t };
}

// ---------- reading the grid ----------

export interface DocView {
  id: string;
  owner: string | null;
  type: string | null;
  status: Doc['status'];
  pages: string[];
  excludedPages?: string[];
}

function view(ws: State, d: Doc): DocView {
  const pages = pageMap(ws);
  const name = (list: { id: string; name: string }[], l: Label | null) => (l ? list.find(x => x.id === l.value)!.name : null);
  const v: DocView = { id: d.id, owner: name(ws.people, d.owner), type: name(ws.docTypes, d.type), status: d.status, pages: d.pages };
  const ex = d.pages.filter(id => pages.get(id)!.excluded);
  if (ex.length) v.excludedPages = ex;
  return v;
}

function ordered(ws: State): Doc[] {
  return ws.order.map(id => getDoc(ws, id));
}

export type ListBy = 'grid' | 'owner' | 'type' | 'missing' | 'documents';

/** Read the grid: by owner, by type, missing-for-whom, a flat document list, or the full grid (default). */
export async function list(dir: string, a: { by?: ListBy } = {}) {
  const ws = await loadOrFail(dir);
  const docs = ordered(ws);
  const sorted = docs.filter(d => d.status !== 'unsorted' && d.status !== 'excluded');
  const unsorted = docs.filter(d => d.status === 'unsorted').map(d => view(ws, d));
  const excluded = docs.filter(d => d.status === 'excluded').map(d => view(ws, d));
  switch (a.by ?? 'grid') {
    case 'grid':
      return {
        grid: ws.people.map(p => ({
          person: p.name, role: p.role,
          cells: ws.docTypes.map(t => ({
            type: t.name,
            required: !!t.requiredFor?.includes(p.role),
            docs: sorted.filter(d => d.owner!.value === p.id && d.type!.value === t.id).map(d => view(ws, d)),
          })),
        })),
        unsorted, excluded,
      };
    case 'owner':
      return {
        byOwner: ws.people.map(p => ({ person: p.name, role: p.role, docs: sorted.filter(d => d.owner!.value === p.id).map(d => view(ws, d)) })),
        unsorted, excluded,
      };
    case 'type':
      return {
        byType: ws.docTypes.map(t => ({ type: t.name, docs: sorted.filter(d => d.type!.value === t.id).map(d => view(ws, d)) })),
        unsorted, excluded,
      };
    case 'missing':
      return { missing: missing(ws) };
    case 'documents':
      return { documents: docs.map(d => view(ws, d)) };
    default:
      fail('bad_args', 'by must be grid, owner, type, missing or documents.');
  }
}

/**
 * Required (person, type) cells that are not done. A cell is filled only by a confirmed document.
 * `needsConfirming`: the cell holds suggested documents only. `missing`: nothing at all.
 */
function missing(ws: State) {
  const cells = (status: Doc['status']) => new Set(ws.documents
    .filter(d => d.status === status)
    .map(d => `${d.owner!.value}\u0000${d.type!.value}`));
  const confirmed = cells('confirmed'), suggested = cells('suggested');
  return ws.people
    .map(p => {
      const open = ws.docTypes.filter(t => t.requiredFor?.includes(p.role) && !confirmed.has(`${p.id}\u0000${t.id}`));
      const pending = (t: DocType) => suggested.has(`${p.id}\u0000${t.id}`);
      return {
        person: p.name, role: p.role,
        missing: open.filter(t => !pending(t)).map(t => t.name),
        needsConfirming: open.filter(pending).map(t => t.name),
      };
    })
    .filter(m => m.missing.length || m.needsConfirming.length);
}

export interface Issue {
  kind: 'no_people' | 'no_doc_types' | 'unsorted' | 'unconfirmed' | 'needs_confirming' | 'missing'
    | 'source_missing' | 'source_changed';
  message: string;
  doc?: string;
  person?: string;
  type?: string;
  file?: string;
}

/** Everything that stands between the workspace and a clean export. */
export async function check(dir: string) {
  const ws = await loadOrFail(dir);
  const issues: Issue[] = [];
  if (!ws.people.length) issues.push({ kind: 'no_people', message: 'No people yet. Use set_people.' });
  if (!ws.docTypes.length) issues.push({ kind: 'no_doc_types', message: 'No document types yet. Use set_doc_types.' });
  for (const src of ws.sources) {
    try {
      await readSource(dir, src);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'source_missing' || code === 'source_changed') {
        issues.push({ kind: code, file: src.file, message: (e as Error).message });
      } else throw e;
    }
  }
  for (const d of ordered(ws)) {
    if (d.status === 'unsorted') {
      const need = [!d.owner && 'owner', !d.type && 'type'].filter(Boolean).join(' and ');
      issues.push({ kind: 'unsorted', doc: d.id, message: `${d.id} (${d.pages.join(', ')}) has no ${need}.` });
    }
    if (d.status === 'suggested') {
      for (const f of ['owner', 'type'] as const) {
        if (!d[f]!.confirmed) {
          issues.push({ kind: 'unconfirmed', doc: d.id, message: `${d.id} ${f} was suggested by ${d[f]!.source}; confirm it.` });
        }
      }
    }
  }
  for (const m of missing(ws)) {
    for (const t of m.needsConfirming) {
      issues.push({ kind: 'needs_confirming', person: m.person, type: t, message: `${m.person} (${m.role}) has a ${t} that is only suggested; confirm it.` });
    }
    for (const t of m.missing) {
      issues.push({ kind: 'missing', person: m.person, type: t, message: `${m.person} (${m.role}) has no ${t}.` });
    }
  }
  return { ok: issues.length === 0, issues };
}

// ---------- export ----------

export interface ExportArgs {
  /** Output folder. Default: `<dir>/papermatrix-export`. */
  out?: string;
  /** One PDF per person instead of one PDF. */
  perPerson?: boolean;
  /** Include documents whose labels are still suggestions. Default false: refuse. */
  allowSuggested?: boolean;
}

/**
 * Write ordered PDFs: people in list order, then doc types in list order, then documents in order.
 * Unsorted documents and excluded pages are left out and reported.
 */
export async function exportPdfs(dir: string, a: ExportArgs = {}) {
  const ws = await loadOrFail(dir);
  const { path } = platform();
  const out = path.resolve(dir, a.out ?? 'papermatrix-export');
  const docs = ordered(ws);
  const unconfirmed = docs.filter(d => d.status === 'suggested');
  if (unconfirmed.length && !a.allowSuggested) {
    fail('unconfirmed', `Some labels are only suggestions: ${unconfirmed.map(d => d.id).join(', ')}. Confirm them, or export with allowSuggested.`);
  }
  const pages = pageMap(ws);
  const sourcePaths = new Set(ws.sources.map(s => path.resolve(dir, s.file)));
  const bytes = new Map<string, Uint8Array>();
  for (const s of ws.sources) bytes.set(s.file, await readSource(dir, s));

  const groups = a.perPerson ? ws.people.map(p => ({ name: `${slug(p.name)}.pdf`, people: [p] })) : [{ name: 'papermatrix.pdf', people: ws.people }];
  if (new Set(groups.map(g => g.name)).size !== groups.length) fail('bad_args', 'Two people share a file name; rename one.');
  await platform().mkdir(out);
  const files = [];
  for (const g of groups) {
    const manifest: { page: string; doc: string; person: string; type: string }[] = [];
    for (const p of g.people) {
      for (const t of ws.docTypes) {
        for (const d of docs) {
          if ((d.status !== 'confirmed' && d.status !== 'suggested') || d.owner!.value !== p.id || d.type!.value !== t.id) continue;
          for (const id of d.pages) {
            if (!pages.get(id)!.excluded) manifest.push({ page: id, doc: d.id, person: p.name, type: t.name });
          }
        }
      }
    }
    if (!manifest.length) continue;
    const pdf = await writePdf(manifest.map(m => {
      const pg = pages.get(m.page)!;
      return { bytes: bytes.get(pg.source)!, file: pg.source, index: pg.index };
    }));
    const file = path.join(out, g.name);
    if (sourcePaths.has(file)) fail('bad_args', `Refusing to overwrite source file ${file}.`);
    await platform().writeFile(file, pdf);
    files.push({ file, pages: manifest });
  }
  const left = (s: Doc['status']) => docs.filter(d => d.status === s).map(d => d.id);
  return { files, skipped: { unsorted: left('unsorted'), excluded: left('excluded') } };
}

// ---------- undo ----------

export async function undo(dir: string) {
  return withLock(dir, async () => {
    const ws = await loadOrFail(dir);
    const last = ws.history.pop();
    if (!last) fail('nothing_to_undo', 'Nothing to undo.');
    Object.assign(ws, last.state);
    await save(dir, ws);
    return { undid: last.op, at: last.at, remaining: ws.history.length };
  });
}

const RENDERS = '.papermatrix-renders';

/**
 * Render one page to PNG bytes. Scans that OCR found sideways or upside down are turned upright unless `rotate` is
 * given (degrees clockwise).
 */
export async function renderPageImage(dir: string, a: { page: string; dpi?: number; rotate?: number }) {
  const ws = await loadOrFail(dir);
  if (typeof a.page !== 'string' || !a.page.includes('#')) fail('bad_args', 'Give one page, e.g. "scan.pdf#3".');
  const [id] = resolvePages(ws, [a.page]);
  const page = pageMap(ws).get(id!)!;
  const src = ws.sources.find(s => s.file === page.source)!;
  const dpi = a.dpi ?? 100;
  if (!(dpi >= 36 && dpi <= 300)) fail('bad_args', 'dpi must be between 36 and 300.');
  if (a.rotate !== undefined && ![0, 90, 180, 270].includes(a.rotate)) fail('bad_args', 'rotate must be 0, 90, 180 or 270.');
  const rotate = a.rotate ?? (await readOcrCache(dir)).pages[`${src.sha256}:${page.index}`]?.rotation ?? 0;
  let png: Uint8Array | undefined, width = 0, height = 0;
  await renderPages(await readSource(dir, src), src.file, [page.index], dpi, async (_i, canvas, make) => {
    let img: Canvas = canvas;
    if (rotate) {
      const turned = rotate % 180 !== 0;
      img = make(turned ? canvas.height : canvas.width, turned ? canvas.width : canvas.height);
      const x = img.getContext('2d');
      x.translate(img.width / 2, img.height / 2);
      x.rotate((rotate * Math.PI) / 180);
      x.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    }
    png = await platform().toPng(img);
    ({ width, height } = img);
  });
  return { page: id!, png: png!, width, height, dpi, rotated: rotate };
}

/**
 * Render one page to a PNG file on this machine (default `<dir>/.papermatrix-renders/<page>.png`), so a person or a
 * vision-capable agent can look at it. Scans that OCR found sideways or upside down are turned upright unless
 * `rotate` is given (degrees clockwise).
 */
export async function renderPage(dir: string, a: { page: string; dpi?: number; rotate?: number; out?: string }) {
  const { path } = platform();
  if (typeof a.page !== 'string' || !a.page.includes('#')) fail('bad_args', 'Give one page, e.g. "scan.pdf#3".');
  if (a.out !== undefined && !/\.png$/i.test(a.out)) fail('bad_args', 'out must end in .png.');
  const r = await renderPageImage(dir, a);
  const out = path.resolve(dir, a.out ?? path.join(RENDERS, `${r.page.replace(/[^\w.-]+/g, '_')}.png`));
  await platform().mkdir(path.dirname(out));
  await platform().writeFile(out, r.png);
  return { page: r.page, file: out, width: r.width, height: r.height, dpi: r.dpi, rotated: r.rotated, bytes: r.png.length };
}
