import type { DocType } from './types.ts';

/** A starter list: one JSON file per field of work in `starters/`. Add a file to add a field (see CONTRIBUTING.md). */
export interface Starter {
  description: string;
  /** Roles the required types refer to, e.g. tenant, guarantor. */
  roles: string[];
  docTypes: DocType[];
}

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string' && x.trim() !== '');

/** Check one starter file; returns the problems found (empty when it is fine). */
export function checkStarter(name: string, s: unknown): string[] {
  const bad: string[] = [];
  if (!ID.test(name)) bad.push(`file name "${name}" must be lowercase words joined by "-"`);
  const o = s as Partial<Starter>;
  if (!o || typeof o !== 'object') return [...bad, 'must be a JSON object'];
  if (typeof o.description !== 'string' || !o.description.trim()) bad.push('description must be a non-empty string');
  if (!isStrings(o.roles) || !o.roles.length) bad.push('roles must be a non-empty list of strings');
  if (!Array.isArray(o.docTypes) || !o.docTypes.length) return [...bad, 'docTypes must be a non-empty list'];
  const ids = new Set<string>();
  o.docTypes.forEach((t, i) => {
    const at = `docTypes[${i}]`;
    if (typeof t?.id !== 'string' || !ID.test(t.id)) bad.push(`${at}.id must be lowercase words joined by "-"`);
    else if (ids.has(t.id)) bad.push(`${at}.id "${t.id}" is used twice`);
    else ids.add(t.id);
    if (typeof t?.name !== 'string' || !t.name.trim()) bad.push(`${at}.name must be a non-empty string`);
    if (t?.requiredFor !== undefined && (!isStrings(t.requiredFor) || t.requiredFor.some(r => !o.roles?.includes(r)))) {
      bad.push(`${at}.requiredFor must list roles from "roles"`);
    }
    if (t?.rule !== undefined && !isStrings(t.rule.keywords)) bad.push(`${at}.rule.keywords must be a list of strings`);
  });
  return bad;
}

/** The starter lists, by file name. Filled by the platform (from starters/ in Node, starters.json on the website). */
export const STARTER_INFO: Record<string, Starter> = {};

/** Editable starting points for set_doc_types. Keywords are matched case-insensitively. */
export const STARTERS: Record<string, DocType[]> = {};

/** Check and add starter lists ({ name: parsed JSON }); a bad one throws, saying what to fix. */
export function addStarters(files: Record<string, unknown>): void {
  for (const [name, s] of Object.entries(files)) {
    const bad = checkStarter(name, s);
    if (bad.length) throw new Error(`starters/${name}.json: ${bad.join('; ')}`);
    STARTER_INFO[name] = s as Starter;
    STARTERS[name] = (s as Starter).docTypes;
  }
}
