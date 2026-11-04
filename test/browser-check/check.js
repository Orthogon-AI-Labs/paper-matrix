// The website's self-check, for browsers the tests cannot drive (scripts/browser-check.ts opens this page in one).
// Online: what the browser supports, OCR input bytes and OCR text (compared with Node by the script), the sample sorted
// and exported, and the offline copy installed. Then the script stops the server, this page reloads from the offline
// copy and sorts and reads the sample again, reports once the server is back, and removes its offline copy.
const out = { ua: navigator.userAgent, problems: [] };
addEventListener('securitypolicyviolation', e => out.problems.push(`policy: ${e.violatedDirective} ${e.blockedURI}`));
addEventListener('error', e => out.problems.push(`error: ${e.message}`));
addEventListener('unhandledrejection', e => out.problems.push(`rejection: ${e.reason?.message ?? e.reason}`));
const say = t => {
  document.getElementById('status').textContent = t;
  fetch('report', { method: 'POST', body: JSON.stringify({ phase: 'progress', step: t }) }).catch(() => {});
};
const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
const hex = async u => [...new Uint8Array(await crypto.subtle.digest('SHA-256', u))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
const bytes = async url => new Uint8Array(await (await fetch(url)).arrayBuffer());
const send = body => fetch('report', { method: 'POST', body: JSON.stringify(body) });
const PHASE = 'papermatrix-check-phase';
const phase = (() => { try { return localStorage.getItem(PHASE) ?? 'online'; } catch { return 'online'; } })();

function features() {
  const c = new OffscreenCanvas(8, 8), x = c.getContext('2d');
  x.fillStyle = '#000'; x.fillRect(3, 3, 2, 2);
  x.filter = 'blur(2px)';
  x.drawImage(c, 0, 0);
  const filterWorks = x.filter === 'blur(2px)' && x.getImageData(0, 0, 1, 1).data[3] > 0;
  return {
    folder: typeof window.showDirectoryPicker === 'function', serviceWorker: 'serviceWorker' in navigator,
    canvasFilter: filterWorks, offscreenCanvas: typeof OffscreenCanvas === 'function',
    decompressionStream: typeof DecompressionStream === 'function',
    wasmSimd: WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])),
    standalone: matchMedia('(display-mode: standalone)').matches,
  };
}

/** The sample, as on the start screen; labelled as a person would; exported. */
async function sortSample(core) {
  const list = await (await fetch('samples/index.json')).json();
  const files = await Promise.all(list.files.map(async n => new File([await (await fetch(`samples/${n}`)).blob()], n, { type: 'application/pdf' })));
  core.useMemory();
  await core.addFiles(files);
  await core.op('set_people', { people: list.people });
  await core.op('set_doc_types', { starter: list.starter });
  await core.op('suggest_labels', {});
  await core.op('label', { pages: ['bundle.pdf#1-2'], owner: 'Ben Okafor', type: 'Pay stubs' });
  await core.op('label', { pages: ['bundle.pdf#3-4'], owner: 'Ana Ruiz', type: 'Bank statements' });
  await core.op('exclude', { pages: ['bundle.pdf#5-6'], reason: 'blank page and meeting notes' });
  await core.op('label', { pages: ['lease.pdf'], owner: 'Ana Ruiz', type: 'Lease' });
  await core.op('order_by_page_number', {});
  const s = await core.state();
  await core.op('confirm', { all: true }).catch(() => core.op('confirm', { docs: s.ws.documents.map(d => d.id) }));
  const photo = JSON.stringify(await core.op('text', { pages: ['ben-paystub-photo.pdf#1'] }));
  const r = await core.op('export', {});
  const file = r.files?.[0]?.file ?? r.result?.files?.[0]?.file;
  return { photoReadByOcr: /Ben Okafor/.test(photo), export: file ? b64(await core.webPlatform.readFile(file)) : null };
}

async function online() {
  out.features = features();
  say('Comparing OCR input…');
  const core = await import('./core/web.js');
  await core.init();
  const scans = await bytes('check/scans.pdf'), n = (await (await fetch('check/expected.json')).json()).inputs.length;
  say('Core loaded; rendering scans…');
  out.visibility = document.visibilityState; // opened by a script, Safari's tab may be hidden: it must still work
  const { renderPages } = await import('./core/pdf.js'), { ocrInput } = await import('./core/ocr.js');
  out.inputs = [];
  await renderPages(scans, 'scans.pdf', [...Array(n).keys()], 300, async (i, c) => {
    const t = performance.now();
    const r = ocrInput(c);
    say(`Scan ${i + 1} of ${n}: ${c.width}x${c.height}, input in ${Math.round(performance.now() - t)} ms`);
    out.inputs.push([await hex(r.plain), r.darkened ? await hex(r.darkened) : '-']);
  });
  await send({ phase: 'inputs', inputs: out.inputs, features: out.features, visibility: out.visibility, ua: out.ua });
  say('Reading scans (OCR in a worker)…');
  {
    // One small page straight to the OCR worker, to see that it starts (and its error if not).
    const w = new Worker('ocr-worker.js'), c = new OffscreenCanvas(400, 120), x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 120); x.fillStyle = '#000'; x.font = '40px Helvetica'; x.fillText('Hello Safari', 20, 75);
    const bitmap = await createImageBitmap(c);
    say('OCR worker: sending a test page');
    const r = await new Promise(ok => {
      w.onmessage = e => ok(e.data.page ? `read "${e.data.page.lines.map(l => l.text).join(' ')}"` : `error ${e.data.error}`);
      w.onerror = e => ok(`worker error: ${e.message} ${e.filename}:${e.lineno}`);
      w.postMessage({ id: 1, bitmap, dpi: 300 }, [bitmap]);
    });
    say(`OCR worker: ${r}`);
    w.terminate();
  }
  const offOcr = core.onOcr(k => say(`OCR: ${k} page(s) read`));
  const t0 = performance.now();
  out.ocr = (await core.benchOcr(await bytes('check/ocr.pdf'))).map(p => ({ text: p.lines.map(l => l.text).join('\n'), printedNumber: p.printedNumber, rotation: p.rotation, ms: Math.round(p.ms) }));
  out.ocrMs = Math.round(performance.now() - t0);
  offOcr();
  say('Sorting the sample…');
  Object.assign(out, await sortSample(core));
  say('Installing the offline copy…');
  if (out.features.serviceWorker) {
    const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(ok => navigator.serviceWorker.addEventListener('controllerchange', ok, { once: true }));
    out.offlineCopy = { active: reg.active?.state, cachedFiles: (await (await caches.open((await caches.keys())[0])).keys()).length };
  }
  out.resources = [...new Set(performance.getEntriesByType('resource').map(e => new URL(e.name).origin))];
  await send({ phase: 'online', ...out });
  if (!out.features.serviceWorker) return say('Done (no service worker in this browser).');
  try { localStorage.setItem(PHASE, 'offline'); } catch {}
  say('The server is being stopped; reloading from the offline copy…');
  setTimeout(() => location.reload(), 4000);
}

async function offline() {
  try { localStorage.removeItem(PHASE); } catch {}
  out.controlled = !!navigator.serviceWorker.controller;
  out.serverUp = await fetch('report', { method: 'POST', body: '{"phase":"probe"}' }).then(() => true, () => false);
  say('Offline: sorting the sample from the offline copy…');
  try {
    const core = await import('./core/web.js');
    await core.init();
    Object.assign(out, await sortSample(core));
  } catch (e) {
    out.problems.push(`offline: ${e.message}`);
  }
  out.resources = [...new Set(performance.getEntriesByType('resource').map(e => new URL(e.name).origin))];
  say('Waiting for the server to report back…');
  for (;;) {
    try {
      if ((await send({ phase: 'offline', ...out })).ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  // Leave nothing behind in this browser.
  for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  for (const k of await caches.keys()) await caches.delete(k);
  say('Done. You can close this tab.');
}

(phase === 'offline' ? offline() : online()).catch(async e => {
  out.problems.push(`failed: ${e.message}`);
  say(`Failed: ${e.message}`);
  await send({ phase, failed: true, ...out }).catch(() => {});
});
