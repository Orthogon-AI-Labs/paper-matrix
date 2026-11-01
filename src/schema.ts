import {
  DOC_STATUSES, LABEL_SOURCES, SCHEMA, fail,
  type Doc, type DocType, type HistoryEntry, type Label, type Page, type Person, type Source, type State, type Workspace,
} from './types.ts';

type Obj = Record<string, unknown>;

function bad(path: string, msg: string): never {
  fail('invalid_workspace', `${path}: ${msg}`);
}
function obj(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) bad(path, 'expected an object');
  return v as Obj;
}
function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) bad(path, 'expected an array');
  return v;
}
function str(v: unknown, path: string): string {
  if (typeof v !== 'string' || v === '') bad(path, 'expected a non-empty string');
  return v;
}
function int(v: unknown, path: string, min = 0): number {
  if (!Number.isInteger(v) || (v as number) < min) bad(path, `expected an integer >= ${min}`);
  return v as number;
}
function strs(v: unknown, path: string): string[] {
  return arr(v, path).map((x, i) => str(x, `${path}[${i}]`));
}

function label(v: unknown, path: string): Label | null {
  if (v === null) return null;
  const o = obj(v, path);
  const source = o.source as Label['source'];
  if (!LABEL_SOURCES.includes(source)) bad(`${path}.source`, `expected one of ${LABEL_SOURCES.join(', ')}`);
  const c = o.confidence;
  if (typeof c !== 'number' || !(c >= 0 && c <= 1)) bad(`${path}.confidence`, 'expected a number 0..1');
  if (typeof o.confirmed !== 'boolean') bad(`${path}.confirmed`, 'expected a boolean');
  const l: Label = { value: str(o.value, `${path}.value`), source, confidence: c, confirmed: o.confirmed };
  if (o.note !== undefined) l.note = str(o.note, `${path}.note`);
  return l;
}

function state(o: Obj, path: string): State {
  if (o.schema !== SCHEMA) bad(`${path}.schema`, `expected "${SCHEMA}", got ${JSON.stringify(o.schema)}`);
  const sources: Source[] = arr(o.sources, `${path}.sources`).map((v, i) => {
    const p = `${path}.sources[${i}]`, s = obj(v, p);
    const file = str(s.file, `${p}.file`);
    // Sources are plain file names in the workspace folder; no paths, so a file can't point elsewhere.
    if (/[/\\]/.test(file) || file === '.' || file === '..') bad(`${p}.file`, 'must be a file name, not a path');
    return { file, sha256: str(s.sha256, `${p}.sha256`), pageCount: int(s.pageCount, `${p}.pageCount`, 1) };
  });
  const pages: Page[] = arr(o.pages, `${path}.pages`).map((v, i) => {
    const p = `${path}.pages[${i}]`, s = obj(v, p);
    if (typeof s.excluded !== 'boolean') bad(`${p}.excluded`, 'expected a boolean');
    const pn = s.printedNumber;
    if (pn !== null && !Number.isInteger(pn)) bad(`${p}.printedNumber`, 'expected an integer or null');
    const page: Page = {
      id: str(s.id, `${p}.id`), source: str(s.source, `${p}.source`), index: int(s.index, `${p}.index`),
      printedNumber: pn as number | null, excluded: s.excluded,
    };
    if (s.excludeReason !== undefined) page.excludeReason = str(s.excludeReason, `${p}.excludeReason`);
    return page;
  });
  const people: Person[] = arr(o.people, `${path}.people`).map((v, i) => {
    const p = `${path}.people[${i}]`, s = obj(v, p);
    const person: Person = { id: str(s.id, `${p}.id`), name: str(s.name, `${p}.name`), role: str(s.role, `${p}.role`) };
    if (s.aliases !== undefined) person.aliases = strs(s.aliases, `${p}.aliases`);
    return person;
  });
  const docTypes: DocType[] = arr(o.docTypes, `${path}.docTypes`).map((v, i) => {
    const p = `${path}.docTypes[${i}]`, s = obj(v, p);
    const t: DocType = { id: str(s.id, `${p}.id`), name: str(s.name, `${p}.name`) };
    if (s.rule !== undefined) t.rule = { keywords: strs(obj(s.rule, `${p}.rule`).keywords, `${p}.rule.keywords`) };
    if (s.requiredFor !== undefined) t.requiredFor = strs(s.requiredFor, `${p}.requiredFor`);
    return t;
  });
  const documents: Doc[] = arr(o.documents, `${path}.documents`).map((v, i) => {
    const p = `${path}.documents[${i}]`, s = obj(v, p);
    const status = s.status as Doc['status'];
    if (!DOC_STATUSES.includes(status)) bad(`${p}.status`, `expected one of ${DOC_STATUSES.join(', ')}`);
    return {
      id: str(s.id, `${p}.id`), owner: label(s.owner, `${p}.owner`), type: label(s.type, `${p}.type`),
      pages: strs(s.pages, `${p}.pages`), status,
    };
  });
  const st: State = {
    schema: SCHEMA, sources, pages, people, docTypes, documents,
    order: strs(o.order, `${path}.order`), nextDocId: int(o.nextDocId, `${path}.nextDocId`, 1),
  };
  checkRefs(st, path);
  return st;
}

/** Cross-reference checks: every id points at something that exists, nothing is listed twice. */
function checkRefs(s: State, path: string): void {
  const unique = (ids: string[], what: string) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) bad(path, `duplicate ${what} "${id}"`);
      seen.add(id);
    }
    return seen;
  };
  const files = unique(s.sources.map(x => x.file), 'source file');
  const pageIds = unique(s.pages.map(x => x.id), 'page id');
  const people = unique(s.people.map(x => x.id), 'person id');
  const types = unique(s.docTypes.map(x => x.id), 'doc type id');
  const docIds = unique(s.documents.map(x => x.id), 'document id');
  for (const p of s.pages) if (!files.has(p.source)) bad(path, `page "${p.id}" names unknown source "${p.source}"`);
  const placed = new Set<string>();
  for (const d of s.documents) {
    if (d.pages.length === 0) bad(path, `document "${d.id}" has no pages`);
    for (const pid of d.pages) {
      if (!pageIds.has(pid)) bad(path, `document "${d.id}" names unknown page "${pid}"`);
      if (placed.has(pid)) bad(path, `page "${pid}" is in more than one document`);
      placed.add(pid);
    }
    if (d.owner && !people.has(d.owner.value)) bad(path, `document "${d.id}" owner "${d.owner.value}" is not a person`);
    if (d.type && !types.has(d.type.value)) bad(path, `document "${d.id}" type "${d.type.value}" is not a doc type`);
  }
  for (const pid of pageIds) if (!placed.has(pid)) bad(path, `page "${pid}" is in no document`);
  if (s.order.length !== docIds.size || !s.order.every(id => docIds.has(id))) {
    bad(path, 'order must list every document id exactly once');
  }
  unique(s.order, 'order entry');
}

export function parseWorkspace(v: unknown): Workspace {
  const o = obj(v, 'workspace');
  const st = state(o, 'workspace');
  const history: HistoryEntry[] = arr(o.history ?? [], 'workspace.history').map((h, i) => {
    const p = `workspace.history[${i}]`, e = obj(h, p);
    return { op: str(e.op, `${p}.op`), at: str(e.at, `${p}.at`), state: state(obj(e.state, `${p}.state`), `${p}.state`) };
  });
  return { ...st, history };
}

/** Validate an in-memory state; used after every change as a guard against bugs. */
export function assertValid(s: State): void {
  checkRefs(s, 'workspace');
}
