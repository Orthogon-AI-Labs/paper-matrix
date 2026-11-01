import type { DocType, Person } from './types.ts';

/** Lowercase, strip accents, unify apostrophes, collapse whitespace. */
export function norm(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, ' ');
}

function phrase(p: string): RegExp {
  const words = norm(p).trim().split(' ').map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.join('\\s*')}(?![\\p{L}\\p{N}])`, 'u');
}

/** Full name, aliases, and "Last, First". */
export function nameForms(p: Person): string[] {
  const forms = [p.name, ...(p.aliases ?? [])];
  const parts = p.name.trim().split(/\s+/);
  if (parts.length >= 2) forms.push(`${parts.at(-1)}, ${parts.slice(0, -1).join(' ')}`);
  return forms;
}

export interface Pick {
  value: string;
  confidence: number;
  note: string;
}
export interface Guess {
  pick: Pick | null;
  /** Set when several candidates tie; the page then stays unsorted. */
  ambiguous: string[];
}

/** Owner: exactly one person's name appears. Two or more people named means no guess. */
export function suggestOwner(text: string, people: Person[]): Guess {
  const t = norm(text);
  const hits = people.flatMap(p => {
    const form = nameForms(p).find(f => phrase(f).test(t));
    return form ? [{ p, form }] : [];
  });
  if (hits.length === 1) {
    const { p, form } = hits[0]!;
    return { pick: { value: p.id, confidence: 0.9, note: `name "${form}" found in text` }, ambiguous: [] };
  }
  return { pick: null, ambiguous: hits.length > 1 ? hits.map(h => h.p.id) : [] };
}

/** Type: the doc type with the most distinct keyword matches wins; a tie means no guess. */
export function suggestType(text: string, types: DocType[]): Guess {
  const t = norm(text);
  const scored = types
    .map(dt => ({ dt, found: (dt.rule?.keywords ?? []).filter(k => phrase(k).test(t)) }))
    .filter(s => s.found.length > 0)
    .sort((a, b) => b.found.length - a.found.length);
  const [best, next] = scored;
  if (!best) return { pick: null, ambiguous: [] };
  if (next && next.found.length === best.found.length) {
    return { pick: null, ambiguous: scored.filter(s => s.found.length === best.found.length).map(s => s.dt.id) };
  }
  return {
    pick: {
      value: best.dt.id,
      confidence: Math.min(0.9, 0.5 + 0.1 * best.found.length),
      note: `keywords: ${best.found.join(', ')}`,
    },
    ambiguous: [],
  };
}
