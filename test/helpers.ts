import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { readPdfText } from '../src/index.ts';

/** One page: body lines near the top, an optional footer, and a marker naming the page. */
export interface FixturePage {
  lines: string[];
  footer?: string;
}

const MARK = 'PMFIX';

export async function makePdf(path: string, name: string, pages: FixturePage[], marker = true): Promise<void> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  pages.forEach((p, i) => {
    const page = doc.addPage([612, 792]);
    p.lines.forEach((line, k) => page.drawText(line, { x: 60, y: 700 - k * 20, size: 12, font }));
    if (marker) page.drawText(`${MARK} ${name}#${i + 1}`, { x: 60, y: 400, size: 8, font });
    if (p.footer) page.drawText(p.footer, { x: 290, y: 30, size: 9, font });
  });
  await writeFile(path, await doc.save());
}

/** The fixture page ids found in a PDF, in page order. */
export async function markers(path: string): Promise<string[]> {
  const pages = await readPdfText(await readFile(path), path);
  return pages.map(p => new RegExp(`${MARK} (\\S+)`).exec(p.text)?.[1] ?? '?');
}

export async function tempDir(): Promise<{ dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'papermatrix-test-'));
  return { dir, done: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * A made-up rental application. The correct grid:
 *   Ana Ruiz (tenant):     Photo ID = ana-license#1; Bank statements = bundle#3,#4; Lease = lease#1,#2
 *   Ben Okafor (guarantor): Pay stubs = bundle#2,#1 (printed page order)
 *   bundle#5 is blank (exclude), bundle#6 is unrelated notes (stays unsorted).
 */
export async function rentalFixture(dir: string): Promise<void> {
  await makePdf(join(dir, 'ana-license.pdf'), 'ana-license.pdf', [
    { lines: ['STATE OF NOWHERE', 'DRIVER LICENSE', 'RUIZ, ANA', 'DOB 1990-01-02'] },
  ]);
  await makePdf(join(dir, 'bundle.pdf'), 'bundle.pdf', [
    { lines: ['Acme Widgets Ltd - Earnings Statement', 'Employee: Ben Okafor', 'Net pay: 2,100.00'], footer: 'Page 2 of 2' },
    { lines: ['Acme Widgets Ltd - Earnings Statement', 'Employee: Ben Okafor', 'Pay period: Sep 2026', 'Gross pay: 3,000.00'], footer: 'Page 1 of 2' },
    { lines: ['First Example Bank', 'Bank Statement for Ana Ruiz', 'Beginning balance 1,000.00'], footer: '1' },
    { lines: ['First Example Bank', 'Ana Ruiz', 'Ending balance 1,250.00'], footer: '2' },
    { lines: ['This page intentionally left blank'] },
    { lines: ['Meeting notes', 'Bring snacks on Friday'] },
  ]);
  await makePdf(join(dir, 'lease.pdf'), 'lease.pdf', [
    { lines: ['Residential Lease Agreement', 'Tenant: Ana Ruiz', 'Guarantor: Ben Okafor', 'Landlord rents the premises'], footer: 'Page 1 of 2' },
    { lines: ['Signatures', 'Ana Ruiz', 'Ben Okafor'], footer: 'Page 2 of 2' },
  ]);
}

export const PEOPLE = [
  { name: 'Ana Ruiz', role: 'tenant' },
  { name: 'Ben Okafor', role: 'guarantor' },
];
