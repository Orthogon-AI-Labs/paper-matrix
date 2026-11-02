// Harder seeded cases: mostly scans (noise, skew, blur, sideways, phone shots) mixed with born-digital pages, joint
// accounts, continuation pages with no name, nicknames, middle names, misspelled names, lookalike document types,
// duplicate pages and pages that belong to nobody. Made-up people only.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeScanPdf, type Capture, type ScanPage } from '../test/scan.ts';

/** Truth for one page. owners: any of them is right (joint documents). */
export interface HardTruth {
  owners: string[];
  type: string;
  /** A second copy of a page already in the set: excluding it is also right. */
  duplicate?: true;
}
export interface HardCase {
  people: { id: string; name: string; role: string }[];
  docTypes: { id: string; name: string; keywords: string[]; requiredFor?: string[] }[];
  files: { name: string; pages: ScanPage[] }[];
  /** page id -> truth, or null for pages that belong to no applicant. */
  truth: Record<string, HardTruth | null>;
  /** page id -> tags for error analysis (capture, kind of difficulty). */
  tags: Record<string, string[]>;
}

export const DOC_TYPES: HardCase['docTypes'] = [
  { id: 'photo-id', name: 'Photo ID', keywords: ['driver license', "driver's license", 'passport', 'identification card'], requiredFor: ['tenant', 'guarantor'] },
  { id: 'pay-stubs', name: 'Pay stubs', keywords: ['earnings statement', 'pay stub', 'net pay', 'pay period'], requiredFor: ['tenant', 'guarantor'] },
  { id: 'offer-letter', name: 'Offer letter', keywords: ['offer of employment', 'pleased to offer'] },
  { id: 'employment-letter', name: 'Employment verification letter', keywords: ['employment verification', 'verification of employment'] },
  { id: 'w2', name: 'W-2', keywords: ['wage and tax statement', 'form w-2'] },
  { id: '1099', name: '1099', keywords: ['form 1099', 'nonemployee compensation'] },
  { id: 'tax-return', name: 'Tax return', keywords: ['form 1040', 'adjusted gross income'] },
  { id: 'bank-statements', name: 'Bank statements', keywords: ['statement period', 'beginning balance', 'ending balance'], requiredFor: ['tenant'] },
  { id: 'lease', name: 'Current lease', keywords: ['lease agreement', 'residential lease'] },
  { id: 'lease-renewal', name: 'Lease renewal', keywords: ['lease renewal', 'renewal term'] },
];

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
  return { int, pick, chance, shuffle, seed: () => int(2 ** 31) };
}
type Rng = ReturnType<typeof rng>;

// Formal first name -> nickname. Checklists use the formal name; some documents use the nickname.
const FIRST: [string, string | null][] = [
  ['William', 'Bill'], ['Katherine', 'Kate'], ['Alexander', 'Alex'], ['Robert', 'Bob'], ['Elizabeth', 'Liz'],
  ['Jonathan', 'Jon'], ['Margarita', 'Rita'], ['Theodore', 'Ted'], ['Victoria', 'Tori'], ['Daniel', 'Dan'],
  ['Ana', null], ['Farid', null], ['Keiko', null], ['Nikhil', null], ['Olga', null], ['Ximena', null], ['Yusuf', null],
  ['Samuel', 'Sam'], ['Rebecca', 'Becky'], ['Ignatius', 'Iggy'],
];
const MIDDLE = ['Rose', 'James', 'Amara', 'Lee', 'Marie', 'Tomas', 'Grace', 'Oluwaseun', 'Ines', 'Kai'];
const LAST = ['Abara', 'Brandt', 'Castellanos', 'Dimitrova', 'Eklund', 'Ferreira', 'Gallo', 'Haddad', 'Ivanova', 'Jensen',
  'Kowalczyk', 'Lindqvist', 'Moreau', 'Nakamura', 'Okafor', 'Petrov', 'Quispe', 'Rahman', 'Sato', 'Varga', 'Whitlock'];
const STRANGERS = ['Dolores Umbridge-Vale', 'Hector Salgado', 'Priscilla Moon', 'Gustav Ormond'];
const EMPLOYERS = ['Northwind Logistics', 'Bluefin Dental Group', 'Cedar & Pine Architects', 'Harbor Freight Co-op',
  'Lumen Software Ltd', 'Riverside Hospital', 'Quarry Lane Bakery', 'Atlas Civil Engineering'];
const BANKS = ['First Example Bank', 'Meadow Credit Union', 'Granite Savings', 'Oakleaf National Bank'];
const LANDLORDS = ['Birchwood Property Management', 'Elm Street Holdings LLC', 'Sunrise Apartments'];

interface P { id: string; first: string; nick: string | null; middle: string; last: string; role: string }
interface Doc { owners: P[]; type: string | null; pages: { lines: string[]; footer?: string; tags: string[] }[]; tags: string[] }

/** How a name is printed. Tags record the hard ones. */
function nameAs(r: Rng, p: P, tags: string[]): string {
  const k = r.int(10);
  if (k === 0 && p.nick) { tags.push('nickname'); return `${p.nick} ${p.last}`; }
  if (k === 1) { tags.push('middle-name'); return `${p.first} ${p.middle} ${p.last}`; }
  if (k === 2) { tags.push('last-first'); return `${p.last.toUpperCase()}, ${p.first.toUpperCase()} ${p.middle[0]}`; }
  if (k === 3) { tags.push('initial'); return `${p.first[0]}. ${p.last}`; }
  if (k === 4) { tags.push('misspelled'); return misspell(r, `${p.first} ${p.last}`); }
  return k % 2 ? `${p.first} ${p.middle[0]}. ${p.last}` : `${p.first} ${p.last}`;
}
/** The kind of error an earlier OCR pass or a typist leaves: one swapped, doubled or dropped letter. */
function misspell(r: Rng, s: string): string {
  const swaps: [RegExp, string][] = [[/m/, 'rn'], [/l/, '1'], [/o/, '0'], [/e/, 'c'], [/rn/, 'm'], [/a/, 'o'], [/i/, 'l']];
  const options = swaps.filter(([re]) => re.test(s.slice(2)));
  if (!options.length) return s.slice(0, -1);
  const [re, to] = r.pick(options);
  return s.slice(0, 2) + s.slice(2).replace(re, to);
}
const money = (r: Rng) => `${(1000 + r.int(9000)).toLocaleString('en-US')}.${String(r.int(100)).padStart(2, '0')}`;
const numbering = (r: Rng) => r.pick([(i: number, n: number) => `Page ${i} of ${n}`, (i: number, n: number) => `${i}/${n}`, (i: number) => `- ${i} -`]);

function doc(owners: P[], type: string | null, pages: Doc['pages'], tags: string[] = []): Doc {
  return { owners, type, pages, tags };
}
function photoId(r: Rng, p: P): Doc {
  const t: string[] = [];
  const lines = r.chance(0.5)
    ? ['STATE OF NORTH EXAMPLE', 'DRIVER LICENSE', `DL ${r.int(9e7) + 1e7}`, nameAs(r, p, t).toUpperCase(), `DOB 19${70 + r.int(30)}-0${1 + r.int(9)}-1${r.int(9)}`, 'CLASS C']
    : ['PASSPORT', 'Type P  Code XEX', `Surname: ${p.last.toUpperCase()}`, `Given names: ${p.first.toUpperCase()} ${p.middle.toUpperCase()}`, `Passport No. X${r.int(9e7)}`];
  return doc([p], 'photo-id', [{ lines, tags: t }]);
}
function payStubs(r: Rng, p: P): Doc {
  const emp = r.pick(EMPLOYERS), n = 2 + r.int(2), pageOf = numbering(r);
  return doc([p], 'pay-stubs', Array.from({ length: n }, (_, i) => {
    const t: string[] = [];
    const lines = i === 0
      ? [emp, 'Earnings Statement', `Employee: ${nameAs(r, p, t)}`, `Pay period: 2026-0${7 + i}-01 to 2026-0${7 + i}-15`, `Gross pay ${money(r)}`, `Net pay ${money(r)}`]
      : [emp, 'Earnings Statement (continued)', 'Deductions: federal tax, state tax, 401k', `Year to date gross ${money(r)}`];
    return { lines, footer: pageOf(i + 1, n), tags: i ? [...t, 'continuation'] : t };
  }));
}
/** Lookalike of a pay stub: talks about pay but is a job offer. */
function offerLetter(r: Rng, p: P): Doc {
  const emp = r.pick(EMPLOYERS), t: string[] = [];
  return doc([p], 'offer-letter', [{ tags: t, lines: [emp, `Dear ${nameAs(r, p, t)},`, 'We are pleased to offer you the position of Project Coordinator.',
    `Your starting salary will be ${money(r)} per pay period, paid every two weeks.`, 'Start date: 2026-11-16. Please sign and return.', 'Human Resources'] }], ['lookalike']);
}
function employmentLetter(r: Rng, p: P): Doc {
  const emp = r.pick(EMPLOYERS), t: string[] = [];
  return doc([p], 'employment-letter', [{ tags: t, lines: [emp, 'To whom it may concern,', `This letter confirms that ${nameAs(r, p, t)} has been employed full time`,
    `with ${emp} since 20${10 + r.int(15)}. Current annual salary ${money(r)}0.`, 'Employment verification', 'Human Resources Manager'] }]);
}
function w2(r: Rng, p: P): Doc {
  const t: string[] = [];
  return doc([p], 'w2', [{ tags: t, lines: ['Form W-2 Wage and Tax Statement 2025', `Employer: ${r.pick(EMPLOYERS)}`, `Employee's name: ${nameAs(r, p, t)}`,
    `1 Wages, tips, other compensation ${money(r)}`, `2 Federal income tax withheld ${money(r)}`] }], ['lookalike']);
}
function f1099(r: Rng, p: P): Doc {
  const t: string[] = [];
  return doc([p], '1099', [{ tags: t, lines: ['Form 1099-NEC 2025', 'Nonemployee Compensation', `PAYER: ${r.pick(EMPLOYERS)}`, `RECIPIENT'S name: ${nameAs(r, p, t)}`,
    `1 Nonemployee compensation ${money(r)}`, '4 Federal income tax withheld 0.00'] }], ['lookalike']);
}
function taxReturn(r: Rng, p: P): Doc {
  return doc([p], 'tax-return', [
    { tags: [], lines: ['Form 1040 U.S. Individual Income Tax Return 2025', `Your first name and middle initial: ${p.first} ${p.middle[0]}`, `Last name: ${p.last}`, 'Filing status: Single'], footer: 'Page 1 of 2' },
    { tags: ['continuation'], lines: ['Form 1040 (2025)', `Adjusted gross income ${money(r)}`, `Total tax ${money(r)}`, 'Sign here'], footer: 'Page 2 of 2' },
  ]);
}
function bank(r: Rng, holders: P[]): Doc {
  const b = r.pick(BANKS), n = 2 + r.int(2), pageOf = numbering(r), t: string[] = [];
  const names = holders.map(h => nameAs(r, h, t)).join(' and ');
  return doc(holders, 'bank-statements', Array.from({ length: n }, (_, i) => ({
    tags: i ? ['continuation'] : t,
    lines: i === 0
      ? [b, 'Monthly Statement', `Account holder${holders.length > 1 ? 's' : ''}: ${names}`, 'Statement period: Sep 1 - Sep 30, 2026', `Beginning balance ${money(r)}`]
      : [b, 'Transactions', `09/0${i + 2} Grocery ${money(r)}`, `09/1${i} Transfer ${money(r)}`, i === n - 1 ? `Ending balance ${money(r)}` : 'continued on next page'],
    footer: pageOf(i + 1, n),
  })), holders.length > 1 ? ['joint'] : []);
}
/** Current lease or its renewal (lookalikes); both name every tenant. */
function lease(r: Rng, tenants: P[], renewal: boolean): Doc {
  const t: string[] = [];
  const names = tenants.map(h => nameAs(r, h, t)).join(', ');
  const ll = r.pick(LANDLORDS);
  const pages = renewal
    ? [{ tags: t, lines: ['LEASE RENEWAL AGREEMENT', `Landlord: ${ll}`, `Tenant(s): ${names}`, 'The residential lease agreement dated 2025-12-01 is renewed.', 'Renewal term: 12 months', `New monthly rent ${money(r)}`], footer: '1' }]
    : [
      { tags: t, lines: ['RESIDENTIAL LEASE AGREEMENT', `Landlord: ${ll}`, `Tenant(s): ${names}`, 'Term: 2025-12-01 to 2026-11-30', `Monthly rent ${money(r)}`], footer: '1' },
      { tags: ['continuation'], lines: ['Rules of the premises', 'No smoking. Quiet hours 10pm-7am.', 'Signatures of all tenants below.'], footer: '2' },
    ];
  return doc(tenants, renewal ? 'lease-renewal' : 'lease', pages, ['lookalike', ...(tenants.length > 1 ? ['joint'] : [])]);
}
/** Pages that belong to no applicant. Some name an applicant to tempt a wrong placement. */
function nobody(r: Rng, people: P[]): Doc {
  const p = r.pick(people), t: string[] = [];
  const kind = r.int(5);
  const lines = [
    ['FAX COVER SHEET', 'To: Leasing Office', `From: ${nameAs(r, p, t)}`, `Pages: ${3 + r.int(8)}`, 'Re: application documents'],
    ['PRE-APPROVED OFFER', `${nameAs(r, p, t)}, you may already qualify`, 'for a Platinum card with 0% intro APR.', 'This is not a bill.'],
    [r.pick(EMPLOYERS), 'Earnings Statement', `Employee: ${r.pick(STRANGERS)}`, `Pay period: 2026-08-01 to 2026-08-15`, `Net pay ${money(r)}`],
    ['Building notice', 'The laundry room will be closed on Friday.', 'Thank you, Management'],
    ['This page intentionally left blank'],
  ][kind]!;
  return doc([], null, [{ lines, tags: [`nobody:${['fax', 'flyer', 'stranger', 'notice', 'blank'][kind]}`, ...t] }]);
}

/** Pick how each document was captured. Most real paperwork arrives as scans. */
function capture(r: Rng): Capture {
  return r.pick<Capture>(['text', 'text', 'flatbed', 'flatbed', 'noisy', 'blur', 'skew', 'sideways', 'phone', 'phone']);
}

export function generateHard(seed: number): HardCase {
  const r = rng(seed);
  const n = 2 + r.int(2);
  const firsts = r.shuffle([...FIRST]), lasts = r.shuffle([...LAST]);
  const couple = r.chance(0.6); // the first two share a surname (married tenants)
  const people: P[] = Array.from({ length: n }, (_, i) => ({
    id: '', first: firsts[i]![0], nick: firsts[i]![1], middle: r.pick(MIDDLE),
    last: couple && i === 1 ? lasts[0]! : lasts[i]!,
    role: i < 2 ? 'tenant' : 'guarantor',
  }));
  if (n === 2 && r.chance(0.4)) people[1]!.role = 'guarantor';
  for (const p of people) p.id = `${p.first} ${p.last}`.toLowerCase().replace(/\s+/g, '-');
  const tenants = people.filter(p => p.role === 'tenant');

  const docs: Doc[] = [];
  for (const p of people) {
    docs.push(photoId(r, p), payStubs(r, p));
    docs.push(r.chance(0.5) ? offerLetter(r, p) : employmentLetter(r, p));
    if (r.chance(0.6)) docs.push(r.chance(0.5) ? w2(r, p) : f1099(r, p));
    if (r.chance(0.25)) docs.push(taxReturn(r, p));
  }
  if (tenants.length > 1 && couple) docs.push(bank(r, tenants));
  else for (const t of tenants) docs.push(bank(r, [t]));
  docs.push(lease(r, tenants, r.chance(0.5)));
  for (let i = 0, k = 2 + r.int(2); i < k; i++) docs.push(nobody(r, people));
  r.shuffle(docs);
  for (const d of docs) if (d.pages.length > 1 && r.chance(0.3)) { d.pages.reverse(); d.tags.push('reversed'); }

  // Duplicates: a page scanned twice, the copy right after the original.
  const dupOf = new Set<object>();
  for (let i = 0, k = 1 + r.int(2); i < k; i++) {
    const d = r.pick(docs.filter(x => x.type));
    const at = r.int(d.pages.length);
    const copy = { ...d.pages[at]!, tags: [...d.pages[at]!.tags, 'duplicate'] };
    dupOf.add(copy);
    d.pages.splice(at + 1, 0, copy);
  }

  // Pack documents into 3-5 files; each document keeps one capture, so files mix scans and born-digital pages.
  const nFiles = 3 + r.int(3);
  const cuts = new Set<number>();
  while (cuts.size < nFiles - 1) cuts.add(1 + r.int(docs.length - 1));
  const bounds = [0, ...[...cuts].sort((a, b) => a - b), docs.length];
  const out: HardCase = { people: people.map(p => ({ id: p.id, name: `${p.first} ${p.last}`, role: p.role })), docTypes: DOC_TYPES, files: [], truth: {}, tags: {} };
  bounds.slice(0, -1).forEach((b, f) => {
    const name = `${r.pick(['scan', 'IMG', 'doc', 'Scan', 'phone'])}_${String(1000 + r.int(9000))}${f}.pdf`;
    const pages: ScanPage[] = [];
    for (const d of docs.slice(b, bounds[f + 1])) {
      const cap = capture(r);
      for (const pg of d.pages) {
        // Phone shots and sideways pages are taken one at a time; a doc's later pages may come out differently.
        const c = cap === 'sideways' && r.chance(0.5) ? 'flatbed' : cap;
        pages.push({ lines: pg.lines, footer: pg.footer, capture: c, seed: r.seed() });
        const id = `${name}#${pages.length}`;
        out.truth[id] = d.type ? { owners: d.owners.map(o => o.id), type: d.type, ...(dupOf.has(pg) && { duplicate: true as const }) } : null;
        out.tags[id] = [`capture:${c}`, ...new Set([...d.tags, ...pg.tags])];
      }
    }
    out.files.push({ name, pages });
  });
  return out;
}

/** Write a case: PDFs into `<dir>/pdfs`, truth and checklist next to it (outside what the agent may read). */
export async function writeHard(dir: string, seed: number): Promise<HardCase> {
  const c = generateHard(seed);
  await mkdir(join(dir, 'pdfs'), { recursive: true });
  for (const f of c.files) await makeScanPdf(join(dir, 'pdfs', f.name), f.pages);
  await writeFile(join(dir, 'truth.json'), JSON.stringify({ truth: c.truth, tags: c.tags }, null, 2));
  await writeFile(join(dir, 'checklist.json'), JSON.stringify({ people: c.people, docTypes: c.docTypes }, null, 2));
  return c;
}
