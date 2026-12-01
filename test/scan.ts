// Scan-like fixture pages: text drawn into a JPEG with the faults of real scans and phone photos, then put in a PDF
// with no text layer. Shared by the tests and the agent-test generator. Made-up content only.
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas, GlobalFonts, type SKRSContext2D } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts } from 'pdf-lib';

/** How a page reached the PDF. "text" is born digital (a text layer); the rest are images only. */
export type Capture = 'text' | 'flatbed' | 'noisy' | 'blur' | 'skew' | 'sideways' | 'phone';
export const CAPTURES: readonly Capture[] = ['text', 'flatbed', 'noisy', 'blur', 'skew', 'sideways', 'phone'];

export interface ScanPage {
  lines: string[];
  footer?: string;
  capture?: Capture;
  /** Varies noise and angles; the same seed gives the same page. */
  seed?: number;
}

function rand(seed: number) {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One font file, loaded by path, so a fixture has the same letters on every computer. A font asked for by name is
// whatever the system has ("Helvetica" is Liberation Sans on most Linux installs), and OCR reads those differently.
// Liberation Sans comes with pdfjs-dist, so nothing is added to the repo or the install.
const FONT = 'PaperMatrix Fixture Sans';
const FONT_FILE = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts', 'LiberationSans-Regular.ttf');
if (!GlobalFonts.registerFromPath(FONT_FILE, FONT)) throw new Error(`Cannot load the fixture font ${FONT_FILE}`);

function draw(x: SKRSContext2D, p: ScanPage, s: number, font: string, ink: string) {
  x.fillStyle = ink;
  x.font = `${12 * s}px "${font}"`;
  p.lines.forEach((l, k) => x.fillText(l, 60 * s, (92 + k * 20) * s));
  if (p.footer) {
    x.font = `${9 * s}px "${font}"`;
    x.fillText(p.footer, 290 * s, 762 * s);
  }
}

/** One page as a JPEG, plus whether it lies on its side. */
export function scanImage(p: ScanPage): { jpg: Buffer; sideways: boolean } {
  const r = rand(p.seed ?? 1);
  const between = (a: number, b: number) => a + (b - a) * r();
  const cap = p.capture ?? 'flatbed';
  const dpi = cap === 'phone' ? between(100, 130) : cap === 'noisy' ? between(150, 200) : between(180, 240);
  const s = dpi / 72, W = Math.round(612 * s), H = Math.round(792 * s);
  const c = createCanvas(W, H), x = c.getContext('2d');
  const paper = cap === 'phone' ? `rgb(${between(205, 235) | 0},${between(195, 225) | 0},${between(170, 205) | 0})` : '#fdfdfb';
  x.fillStyle = paper;
  x.fillRect(0, 0, W, H);
  if (cap === 'phone') {
    // Uneven light: a shadow across one side.
    const g = x.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, `rgba(0,0,0,${between(0.15, 0.35)})`);
    x.fillStyle = g;
    x.fillRect(0, 0, W, H);
  }
  x.save();
  const angle = cap === 'skew' ? between(2, 5) * (r() < 0.5 ? -1 : 1) : cap === 'phone' ? between(-2.5, 2.5) : between(-0.6, 0.6);
  x.translate(W / 2, H / 2);
  x.rotate((angle * Math.PI) / 180);
  x.translate(-W / 2, -H / 2);
  if (cap === 'blur') x.filter = `blur(${between(1.2, 2.2) * s / 2.8}px)`;
  r(); // Once chose among system fonts; still drawn, so each seed keeps its noise and angle.
  draw(x, p, s, FONT, cap === 'phone' ? '#2a2a33' : '#1a1a1a');
  x.restore();
  const amp = cap === 'phone' ? between(18, 28) : cap === 'noisy' ? between(15, 25) : 6;
  const specks = cap === 'noisy' ? 0.004 : cap === 'phone' ? 0.001 : 0.0002;
  const img = x.getImageData(0, 0, W, H), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (r() - 0.5) * 2 * amp;
    const speck = r() < specks ? -120 : 0;
    for (let k = 0; k < 3; k++) d[i + k] = Math.max(0, Math.min(255, d[i + k]! + n + speck));
  }
  x.putImageData(img, 0, 0);
  const quality = cap === 'phone' ? between(35, 50) : between(55, 75);
  if (cap !== 'sideways') return { jpg: c.toBuffer('image/jpeg', quality), sideways: false };
  const t = createCanvas(H, W), y = t.getContext('2d');
  const cw = r() < 0.5;
  y.translate(cw ? H : 0, cw ? 0 : W);
  y.rotate(cw ? Math.PI / 2 : -Math.PI / 2);
  y.drawImage(c, 0, 0);
  return { jpg: t.toBuffer('image/jpeg', quality), sideways: true };
}

/** Write a PDF mixing born-digital pages and image-only scans. */
export async function makeScanPdf(path: string, pages: ScanPage[]): Promise<void> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const p of pages) {
    if ((p.capture ?? 'flatbed') === 'text') {
      const page = doc.addPage([612, 792]);
      p.lines.forEach((line, k) => page.drawText(line, { x: 60, y: 700 - k * 20, size: 12, font }));
      if (p.footer) page.drawText(p.footer, { x: 290, y: 30, size: 9, font });
      continue;
    }
    const { jpg, sideways } = scanImage(p);
    const img = await doc.embedJpg(jpg);
    const page = doc.addPage(sideways ? [792, 612] : [612, 792]);
    page.drawImage(img, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  }
  await writeFile(path, await doc.save());
}

// The OCR bench's pages (eval/ocr-bench.ts): every image capture x 5 made-up documents.
const BENCH_TEXTS = [
  ['Northwind Logistics', 'Earnings Statement', 'Employee: Maya R. Okafor', 'Pay period: 2026-08-01 to 2026-08-15', 'Gross pay 4,312.55', 'Net pay 3,120.08'],
  ['Meadow Credit Union', 'Monthly Statement', 'Account holders: Jonas Eklund and Tessa Eklund', 'Statement period: Sep 1 - Sep 30, 2026', 'Beginning balance 2,910.44'],
  ['STATE OF NORTH EXAMPLE', 'DRIVER LICENSE', 'DL 48211907', 'VARGA, SAMIR', 'DOB 1988-04-12'],
  ['Form W-2 Wage and Tax Statement 2025', "Employee's name: Grace L. Haddad", 'Employer: Lumen Software Ltd', 'Wages, tips 82,400.00'],
  ['RESIDENTIAL LEASE RENEWAL', 'Tenant: Pablo Castillo', 'Renewal term: 12 months from 2026-12-01', 'Monthly rent 2,450.00'],
];
export const BENCH_NAMES = ['Maya R. Okafor', 'Tessa Eklund', 'VARGA, SAMIR', 'Grace L. Haddad', 'Pablo Castillo'];
// Footer styles seen on statements and stubs, and no footer (a number found there is invented); i of n varies with the seed.
const FOOTERS = [(i: number, n: number) => `Page ${i} of ${n}`, (i: number, n: number) => `${i}/${n}`, (i: number) => `- ${i} -`,
  (i: number) => `${i}`, (i: number, n: number) => `${i} of ${n}`, () => undefined];

/** The bench's pages from a seed (70001 is the default set, 71001 a fresh one): t is the document, number the footer's. */
export function benchPages(base: number) {
  return BENCH_TEXTS.flatMap((lines, t) => CAPTURES.filter(c => c !== 'text').map((capture, k) => {
    const seed = base + t * 10 + k, n = 2 + (seed % 3), i = 1 + (seed % n);
    const footer = FOOTERS[(t + k) % FOOTERS.length]!(i, n);
    return { lines, footer, number: footer === undefined ? null : i, capture, seed, t };
  }));
}
