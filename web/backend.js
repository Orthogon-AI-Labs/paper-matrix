// The review page's backend on the website: PaperMatrix's core runs in this tab (core/web.js). Files are read in the
// browser and never uploaded. This file adds the start screen, the saving mode, and downloads.
import * as core from './core/web.js';
import { $, el, toast } from './dom.js';

let ui;
const fileInput = (accept, multiple, onFiles) => {
  const i = el('input', { type: 'file', accept, class: 'hidden-input', ...(multiple && { multiple: true }) });
  i.addEventListener('change', () => { if (i.files.length) onFiles([...i.files]); i.value = ''; });
  document.body.append(i);
  return i;
};
const pdfInput = fileInput('application/pdf,.pdf', true, files => addFiles(files));
pdfInput.id = 'addPdfs';
const savedInput = fileInput('application/json,.json', false, ([f]) => openSaved(f));
savedInput.id = 'openSaved';

async function busy(what, fn) {
  toast(what, false, 0);
  const off = core.onOcr(n => toast(`${what} Read ${n} scanned page${n === 1 ? '' : 's'} so far.`, false, 0));
  try {
    const r = await fn();
    toast('Done.');
    return r;
  } catch (e) {
    toast(e.message, true);
  } finally {
    off();
  }
}

async function addFiles(files) {
  if (!core.mode()) core.useMemory();
  const r = await busy(`Reading ${files.length} file${files.length === 1 ? '' : 's'} in this browser…`, () => core.addFiles(files));
  if (r?.skipped.length) toast(`Not added: ${r.skipped.join(', ')}`, true);
  await started();
}

async function openSaved(f) {
  if (!core.mode()) core.useMemory();
  const r = await busy(`Opening ${f.name}…`, () => core.openSaved(f));
  await started();
  if (r?.missing.length) toast(`Now add the PDFs this work was done on: ${r.missing.join(', ')}`, true, 15000);
}

async function chooseFolder() {
  try {
    const h = await window.showDirectoryPicker({ mode: 'readwrite', id: 'papermatrix' });
    await busy(`Reading the PDFs in “${h.name}”…`, () => core.useFolder(h));
    await started();
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, true);
  }
}

async function trySample() {
  const list = await (await fetch('samples/index.json')).json();
  const files = await Promise.all(list.files.map(async n => new File([await (await fetch(`samples/${n}`)).blob()], n, { type: 'application/pdf' })));
  core.useMemory();
  await busy('Reading the sample in this browser…', async () => {
    await core.addFiles(files);
    await core.op('set_people', { people: list.people });
    await core.op('set_doc_types', { starter: list.starter });
  });
  await started();
}

const download = (blob, name) => el('a', { href: URL.createObjectURL(blob), download: name, text: name });

async function saveProgress() {
  const b = await core.savedWork();
  if (!b) return toast('Nothing to save yet.', true);
  const a = download(b, '.papermatrix.json');
  document.body.append(a); a.click(); a.remove();
  toast('Saved .papermatrix.json to your downloads. Open it here later with “Open saved work”, then add the same PDFs.', false, 8000);
}

/** The header says plainly where the work is kept. */
function showMode() {
  const m = core.mode();
  const folder = m.kind === 'folder';
  $('dir').textContent = folder ? `Folder: ${m.name}` : 'This tab';
  $('mode').replaceChildren(el('span', {
    class: `chip ${folder ? 'ok' : 'warn'}`,
    text: folder ? 'Saved in your folder as you go' : 'Not saved: kept in this tab only',
    title: folder
      ? 'Changes are written to .papermatrix.json in the folder you chose, and exports to papermatrix-export/. The papermatrix CLI and agents see the same work.'
      : 'Closing this tab loses the work. Use Save progress to download it, and Open saved work to carry on later.',
  }));
  $('extra').replaceChildren(
    el('button', { text: 'Add PDFs…', title: 'Add PDFs (they stay in this browser)', onclick: () => pdfInput.click() }),
    ...(folder ? [] : [
      el('button', { text: 'Save progress', title: 'Download your work as .papermatrix.json', onclick: saveProgress }),
      el('button', { text: 'Open saved work…', onclick: () => savedInput.click() }),
    ]));
}

async function started() {
  if (!core.mode()) return;
  $('start').hidden = true;
  document.body.classList.remove('starting');
  showMode();
  await ui.refresh();
}

function startScreen() {
  const folderOk = core.canUseFolder();
  const drop = el('div', { class: 'dropzone', text: 'Or drop PDFs anywhere on this page.' });
  $('start').replaceChildren(el('div', { class: 'startbox' },
    el('h1', { text: 'Sort paperwork into a grid of people × document types' }),
    el('p', { class: 'lede', text: 'Drop in PDFs, put each page under the right person and document, then download ordered PDFs. Your files never leave this computer.' }),
    el('div', { class: 'choices' },
      el('div', { class: 'choice' },
        el('h2', { text: 'Work in a folder' }),
        el('p', { text: folderOk
          ? 'Pick a folder of PDFs. Your work and exports are saved there as you go, and the papermatrix CLI and agents see the same work.'
          : 'Needs Chrome or Edge. In this browser, add PDFs instead and use Save progress.' }),
        el('button', { class: 'primary', text: 'Choose a folder…', disabled: !folderOk, onclick: chooseFolder })),
      el('div', { class: 'choice' },
        el('h2', { text: 'Work in this tab' }),
        el('p', { text: 'Add PDFs. Nothing is saved until you use Save progress, which downloads a file you can open here later.' }),
        el('button', { class: folderOk ? '' : 'primary', text: 'Add PDFs…', onclick: () => pdfInput.click() }),
        el('button', { text: 'Open saved work…', onclick: () => savedInput.click() })),
      el('div', { class: 'choice' },
        el('h2', { text: 'Just looking?' }),
        el('p', { text: 'A made-up rental application: a licence, a lease and a mixed bundle of pay stubs and bank statements.' }),
        el('button', { text: 'Try a sample', onclick: trySample }))),
    drop,
    el('ul', { class: 'privacy hint' },
      el('li', { text: 'Files are read in this browser. This site has no server to upload them to, and its security policy blocks connections to anywhere but itself.' }),
      el('li', { text: 'Scanned pages are read on this computer by Tesseract, running in this page.' }),
      el('li', {}, 'PaperMatrix is open source (MIT). ', el('code', { text: 'npx papermatrix ui' }), ' runs the same page from a folder on your computer.'))));
  $('start').hidden = false;
  document.body.classList.add('starting');
}

// Drop PDFs anywhere: on the start screen, or later to add more.
addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
addEventListener('drop', e => {
  const files = [...(e.dataTransfer?.files ?? [])];
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
});

/** Keep the site offline (sw.js), so it can be installed as an app. A new version downloads in the background and
 * waits; this offers to switch to it (in an open tab, the old version keeps running until then). */
async function keepOffline() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    const offer = w => {
      if (!navigator.serviceWorker.controller) return; // the first install: nothing older is running
      const b = el('button', { class: 'primary update-app', text: 'Reload to update',
        title: 'A new version of PaperMatrix is ready. Save your work first if it is kept in this tab only.', onclick: () => w.postMessage('update') });
      b.id = 'updateApp';
      $('updateApp')?.remove();
      document.body.append(b);
    };
    const watch = w => w.addEventListener('statechange', () => { if (w.state === 'installed') offer(w); });
    if (reg.waiting) offer(reg.waiting);
    if (reg.installing) watch(reg.installing);
    reg.addEventListener('updatefound', () => watch(reg.installing));
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (navigator.serviceWorker.controller && $('updateApp') && !reloading) { reloading = true; location.reload(); }
    });
  } catch (e) {
    console.warn('Offline copy unavailable:', e.message);
  }
}

export async function boot(u) {
  ui = u;
  keepOffline();
  await core.init();
  startScreen();
}
export const state = v => (core.mode() ? core.state(v) : Promise.resolve({ same: true }));
export const op = (name, args) => core.op(name, args);
export const open = () => core.open();
export const png = (page, dpi) => core.png(page, dpi);
export const notOpen = () => 'Nothing here yet. ';
export const exportNote = () => core.mode()?.kind === 'folder'
  ? 'Writes ordered PDFs to papermatrix-export/ in your folder.'
  : 'Makes ordered PDFs for you to download.';
export async function exported(r) {
  if (core.mode()?.kind === 'folder' || !r.files.length) return [];
  return (await core.downloads(r.files)).map(d => el('a', { href: d.url, download: d.name, text: `Download ${d.name}` }));
}
export function polled() {}
