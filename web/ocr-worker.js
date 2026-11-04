// OCR worker for the website. A classic worker, because the Tesseract engine (tesseract.js-core) is a classic script:
// load it from this site, then PaperMatrix's OCR module. Nothing comes from anywhere else.
'use strict';
const early = [];
onmessage = e => early.push(e);
// WebAssembly SIMD makes OCR about twice as fast; every current browser has it, the plain build is the fallback.
const simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
importScripts(`vendor/tesseract/tesseract-core-${simd ? 'simd-' : ''}lstm.js`);
import('./core/web-ocr.js').then(m => {
  onmessage = m.handle;
  for (const e of early) m.handle(e);
}, err => {
  const msg = String(err?.message ?? err);
  onmessage = e => postMessage({ id: e.data.id, error: msg });
  for (const e of early) postMessage({ id: e.data.id, error: msg });
});
