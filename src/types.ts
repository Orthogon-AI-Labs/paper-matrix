export const SCHEMA = 'papermatrix/1';
export const WORKSPACE_FILE = '.papermatrix.json';
export const HISTORY_LIMIT = 50;

/** Who made a label: a person (human), an agent (model), or a local rule. */
export type LabelSource = 'person' | 'agent' | 'rule';
export const LABEL_SOURCES: readonly LabelSource[] = ['person', 'agent', 'rule'];

export interface Label {
  /** Person id (for owner) or doc type id (for type). */
  value: string;
  source: LabelSource;
  /** 0..1. Person labels are 1. */
  confidence: number;
  /** Agent and rule labels stay false ("suggested") until confirmed. */
  confirmed: boolean;
  note?: string;
}

export interface Person {
  id: string;
  name: string;
  role: string;
  aliases?: string[];
}

export interface DocTypeRule {
  /** Case-insensitive phrases; a page matches when any appears in its text. */
  keywords: string[];
}

export interface DocType {
  id: string;
  name: string;
  rule?: DocTypeRule;
  /** Roles that must have at least one document of this type. */
  requiredFor?: string[];
}

export type DocStatus = 'unsorted' | 'suggested' | 'confirmed' | 'excluded';
export const DOC_STATUSES: readonly DocStatus[] = ['unsorted', 'suggested', 'confirmed', 'excluded'];

export interface Doc {
  id: string;
  owner: Label | null;
  type: Label | null;
  /** Page ids in reading order. */
  pages: string[];
  /** Derived from labels and exclusions; kept in the file for readers. */
  status: DocStatus;
}

export interface Source {
  /** File name relative to the workspace folder. */
  file: string;
  sha256: string;
  pageCount: number;
}

export interface Page {
  /** `<file>#<n>`, n is 1-based. */
  id: string;
  source: string;
  index: number;
  /** Page number printed on the page, if one was found. */
  printedNumber: number | null;
  excluded: boolean;
  excludeReason?: string;
}

export interface State {
  schema: typeof SCHEMA;
  sources: Source[];
  pages: Page[];
  people: Person[];
  docTypes: DocType[];
  documents: Doc[];
  /** Document ids in export order (within each grid cell). */
  order: string[];
  nextDocId: number;
}

export interface HistoryEntry {
  op: string;
  at: string;
  state: State;
}

export interface Workspace extends State {
  history: HistoryEntry[];
}

export class PaperMatrixError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PaperMatrixError';
    this.code = code;
  }
}

export function fail(code: string, message: string): never {
  throw new PaperMatrixError(code, message);
}
