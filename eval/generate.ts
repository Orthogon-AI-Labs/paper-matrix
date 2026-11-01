// Seeded generator for messy rental applications: made-up people, scanned-bundle style PDFs, and the true grid.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePdf, type FixturePage } from '../test/helpers.ts';

export interface Truth {
  /** page id -> correct cell, or null for pages that belong to no one (blank, fax cover). */
  pages: Record<string, { owner: string; type: string } | null>;
}
export interface Checklist {
  people: { id: string; name: string; role: string }[];
  starter: 'rentals';
}

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const chance = (p: number) => next() < p;
  const shuffle = <T>(xs: T[]): T[] => {
    for (let i = xs.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [xs[i], xs[j]] = [xs[j]!, xs[i]!];
    }
    return xs;
  };
  return { int, pick, chance, shuffle };
}
type Rng = ReturnType<typeof rng>;

const FIRST = ['Ana', 'Ben', 'Chloe', 'Dev', 'Elena', 'Farid', 'Grace', 'Hugo', 'Iris', 'Jonas', 'Keiko', 'Liam', 'Maya',
  'Nikhil', 'Olga', 'Pablo', 'Quinn', 'Rosa', 'Samir', 'Tessa', 'Umar', 'Vera', 'Wes', 'Ximena', 'Yusuf', 'Zoe'];
const LAST = ['Abara', 'Brandt', 'Castillo', 'Dimitrov', 'Eklund', 'Ferreira', 'Gallo', 'Haddad', 'Ivanova', 'Jensen',
  'Kowal', 'Lindqvist', 'Moreau', 'Nakamura', 'Okafor', 'Petrov', 'Quispe', 'Rahman', 'Sato', 'Tanaka', 'Varga', 'Whitlock'];
const EMPLOYERS = ['Northwind Logistics', 'Bluefin Dental Group', 'Cedar & Pine Architects', 'Harbor Freight Co-op',
  'Lumen Software Ltd', 'Riverside Hospital', 'Quarry Lane Bakery', 'Atlas Civil Engineering'];
const BANKS = ['First Example Bank', 'Meadow Credit Union', 'Granite Savings', 'Oakleaf National Bank'];
const HR = ['Linda Park', 'Marcus Webb', 'Priya Natarajan', 'Tom Sheridan'];
const MIDDLE = 'ABCDEJKLMRST';

interface P { id: string; first: string; last: string; role: string; middle: string }
interface Doc { owner: P | null; type: string | null; pages: FixturePage[] }

/** The ways a name gets printed on real paperwork. */
function nameAs(r: Rng, p: P): string {
  return r.pick([
    `${p.first} ${p.last}`, `${p.first} ${p.last}`, `${p.last.toUpperCase()}, ${p.first.toUpperCase()}`,
    `${p.first} ${p.middle}. ${p.last}`, `${p.first[0]}. ${p.last}`, `${p.last}, ${p.first} ${p.middle}`,
  ]);
}
const money = (r: Rng) => `${(1000 + r.int(6000)).toLocaleString('en-US')}.${String(r.int(100)).padStart(2, '0')}`;
/** One page-number style per document. */
const numbering = (r: Rng) => r.pick([(i: number, n: number) => `Page ${i} of ${n}`, (i: number, n: number) => `${i}/${n}`, (i: number) => `- ${i} -`]);

function photoId(r: Rng, p: P): Doc {
  const lines = r.chance(0.5)
    ? ['STATE OF NORTH EXAMPLE', 'DRIVER LICENSE', `DL ${r.int(9e7) + 1e7}`, nameAs(r, p).toUpperCase(), `DOB 19${70 + r.int(30)}-0${1 + r.int(9)}-1${r.int(9)}`]
    : ['PASSPORT', 'Type P  Code XEX', `Surname: ${p.last.toUpperCase()}`, `Given names: ${p.first.toUpperCase()} ${p.middle}`, `Passport No. X${r.int(9e7)}`];
  return { owner: p, type: 'photo-id', pages: [{ lines }] };
}
function payStubs(r: Rng, p: P): Doc {
  const emp = r.pick(EMPLOYERS), n = 2 + r.int(2), pageOf = numbering(r);
  const pages = Array.from({ length: n }, (_, i) => ({
    lines: i === 0
      ? [emp, 'Earnings Statement', `Employee: ${nameAs(r, p)}`, `Pay period: 2026-0${7 + i}-01 to 2026-0${7 + i}-15`, `Gross pay ${money(r)}`, `Net pay ${money(r)}`]
      : [emp, 'Earnings Statement (continued)', 'Deductions: federal tax, state tax, 401k', `Year to date gross ${money(r)}`],
    footer: pageOf(i + 1, n),
  }));
  return { owner: p, type: 'pay-stubs', pages };
}
function bank(r: Rng, p: P): Doc {
  const b = r.pick(BANKS), n = 2 + r.int(2), pageOf = numbering(r);
  const pages = Array.from({ length: n }, (_, i) => ({
    lines: i === 0
      ? [b, 'Monthly Statement', `Account holder: ${nameAs(r, p)}`, 'Statement period: Sep 1 - Sep 30, 2026', `Beginning balance ${money(r)}`]
      : [b, 'Transactions', `09/0${i + 2} Grocery ${money(r)}`, `09/1${i} Rent ${money(r)}`, i === n - 1 ? `Ending balance ${money(r)}` : 'continued'],
    footer: pageOf(i + 1, n),
  }));
  return { owner: p, type: 'bank-statements', pages };
}
function letter(r: Rng, p: P): Doc {
  const emp = r.pick(EMPLOYERS);
  return { owner: p, type: 'employment-letter', pages: [{ lines: [emp, 'To whom it may concern,',
    `This letter confirms that ${nameAs(r, p)} has been employed full time`, `with ${emp} since 20${10 + r.int(15)}.`,
    'Employment verification', `Sincerely, ${r.pick(HR)}, HR Manager`] }] };
}
function tax(r: Rng, p: P): Doc {
  return { owner: p, type: 'tax-return', pages: [
    { lines: ['Form 1040 U.S. Individual Income Tax Return 2025', `Your first name and middle initial: ${p.first} ${p.middle}`, `Last name: ${p.last}`, 'Filing status: Single'], footer: 'Page 1 of 2' },
    { lines: ['Form 1040 (2025)', `Adjusted gross income ${money(r)}`, `Total tax ${money(r)}`, 'Sign here'], footer: 'Page 2 of 2' },
  ] };
}
function junk(r: Rng, people: P[]): Doc {
  const lines = r.chance(0.5)
    ? ['FAX COVER SHEET', 'To: Leasing Office', `From: ${nameAs(r, r.pick(people))}`, `Pages: ${3 + r.int(8)}`, 'Re: application documents']
    : ['This page intentionally left blank'];
  return { owner: null, type: null, pages: [{ lines }] };
}

export function generateCase(seed: number) {
  const r = rng(seed);
  const n = 2 + r.int(2);
  const lasts = r.shuffle([...LAST]);
  const firsts = r.shuffle([...FIRST]);
  const shared = r.chance(0.5); // two tenants share a surname
  const people: P[] = Array.from({ length: n }, (_, i) => ({
    id: '', first: firsts[i]!, last: shared && i === 1 ? lasts[0]! : lasts[i]!,
    role: i === n - 1 && n === 3 ? 'guarantor' : i === 0 ? 'tenant' : r.pick(['tenant', 'guarantor']),
    middle: r.pick([...MIDDLE]),
  }));
  for (const p of people) p.id = `${p.first} ${p.last}`.toLowerCase().replace(/\s+/g, '-');

  const docs: Doc[] = [];
  for (const p of people) {
    docs.push(photoId(r, p), payStubs(r, p));
    if (p.role === 'tenant') docs.push(bank(r, p));
    if (r.chance(0.5)) docs.push(letter(r, p));
    if (r.chance(0.3)) docs.push(tax(r, p));
  }
  for (let i = 0, k = 1 + r.int(2); i < k; i++) docs.push(junk(r, people));
  r.shuffle(docs);
  // Scanned out of order: reverse some multi-page documents (their printed numbers still tell the order).
  for (const d of docs) if (d.pages.length > 1 && r.chance(0.3)) d.pages.reverse();

  // Pack documents into 3-4 files with scanner names; documents stay contiguous, people get mixed.
  const nFiles = 3 + r.int(2);
  const cuts = new Set<number>();
  while (cuts.size < nFiles - 1) cuts.add(1 + r.int(docs.length - 1));
  const bounds = [0, ...[...cuts].sort((a, b) => a - b), docs.length];
  const files = bounds.slice(0, -1).map((b, i) => ({
    name: `${r.pick(['scan', 'IMG', 'doc', 'Scan'])}_${String(1000 + r.int(9000))}${i}.pdf`,
    docs: docs.slice(b, bounds[i + 1]),
  }));
  const truth: Truth = { pages: {} };
  for (const f of files) {
    let n = 0;
    for (const d of f.docs) for (const _ of d.pages) truth.pages[`${f.name}#${++n}`] = d.owner ? { owner: d.owner.id, type: d.type! } : null;
  }
  const checklist: Checklist = {
    people: people.map(p => ({ id: p.id, name: `${p.first} ${p.last}`, role: p.role })),
    starter: 'rentals',
  };
  return { files, truth, checklist };
}

/** Write a case: PDFs into `<dir>/pdfs`, truth and checklist next to it (outside what the agent may read). */
export async function writeCase(dir: string, seed: number) {
  const c = generateCase(seed);
  await mkdir(join(dir, 'pdfs'), { recursive: true });
  for (const f of c.files) await makePdf(join(dir, 'pdfs', f.name), f.name, f.docs.flatMap(d => d.pages), false);
  await writeFile(join(dir, 'truth.json'), JSON.stringify(c.truth, null, 2));
  await writeFile(join(dir, 'checklist.json'), JSON.stringify(c.checklist, null, 2));
  return c;
}
