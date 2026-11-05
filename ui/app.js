// The review page: the grid of people x document types, shared by the local UI (papermatrix ui) and the website.
// backend.js is the only difference: the local server's (fetch, with the run's code) or the website's (the core,
// running in this tab).
import * as backend from './backend.js';
import { $, el, toast } from './dom.js';

let state = null, version = '', selected = null;
const thumbs = new Map();

async function op(name, args = {}, quiet = false) {
  try {
    const r = await backend.op(name, args);
    await refresh();
    if (!quiet) toast(done(name, r));
    return r;
  } catch (e) {
    toast(e.message, true);
  }
}
const done = (name, r) => ({
  label: 'Moved.', confirm: `Confirmed ${r.confirmed?.length ?? 0} label(s).`, split: 'Split.', join: 'Joined.',
  move: 'Page moved.', reorder: 'Reordered.', exclude: 'Left out.', restore: 'Restored.', undo: 'Undone.',
  order_by_page_number: 'Pages ordered by their printed numbers.', suggest_labels: 'Suggestions added. Check them, then confirm.',
}[name] ?? 'Done.');

// ---------- data helpers ----------
const docOf = id => state.ws.documents.find(d => d.id === id);
const pageOf = id => state.ws.pages.find(p => p.id === id);
const person = id => state.ws.people.find(p => p.id === id);
const typeOf = id => state.ws.docTypes.find(t => t.id === id);
const ordered = () => state.ws.order.map(docOf).filter(Boolean);
const inCell = (owner, type) => ordered().filter(d => (d.status === 'confirmed' || d.status === 'suggested') && d.owner?.value === owner && d.type?.value === type);
function why(d) {
  const ls = [d.owner, d.type].filter(Boolean);
  if (!ls.length) return 'no labels yet';
  if (ls.every(l => l.confirmed)) return ls.every(l => l.source === 'person') ? 'set by you' : 'confirmed';
  const s = ls.find(l => !l.confirmed);
  return `suggested by ${s.source === 'rule' ? 'local rules' : 'agent'}${s.confidence < 1 ? ` (${Math.round(s.confidence * 100)}%)` : ''}`;
}

// ---------- thumbnails ----------
let inflight = 0;
const queue = [];
function thumb(page, dpi, img) {
  const key = `${page}@${dpi}`;
  const set = url => (img.tagName === 'IMG' ? (img.src = url) : (img.style.backgroundImage = `url(${url})`));
  if (thumbs.has(key)) return thumbs.get(key).then(set);
  const p = new Promise(ok => queue.push(ok)).then(async () => {
    try {
      return await backend.png(page, dpi);
    } finally { inflight--; pump(); }
  });
  thumbs.set(key, p);
  pump();
  return p.then(set, () => thumbs.delete(key));
}
function pump() { while (inflight < 3 && queue.length) { inflight++; queue.shift()(); } }

// ---------- drag and drop ----------
let dragging = null;
function draggable(node, what) {
  node.draggable = true;
  node.addEventListener('dragstart', e => { dragging = what; e.dataTransfer.effectAllowed = 'move'; e.stopPropagation(); });
  node.addEventListener('dragend', () => { dragging = null; unmark(); });
}
const unmark = () => document.querySelectorAll('.ins-before,.ins-after').forEach(n => n.classList.remove('ins-before', 'ins-after'));
/** Mark where a drop would land: before or after `node`, by which half the pointer is over. Returns true for after. */
function mark(node, e, vertical) {
  const r = node.getBoundingClientRect();
  const after = vertical ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2;
  if (!node.classList.contains(after ? 'ins-after' : 'ins-before')) { unmark(); node.classList.add(after ? 'ins-after' : 'ins-before'); }
  return after;
}
function dropzone(node, onDrop, accepts = () => true) {
  node.addEventListener('dragover', e => { if (dragging && accepts(dragging)) { e.preventDefault(); e.stopPropagation(); node.classList.add('drop-on'); } });
  node.addEventListener('dragleave', () => node.classList.remove('drop-on'));
  node.addEventListener('drop', e => {
    e.preventDefault(); e.stopPropagation(); node.classList.remove('drop-on');
    const d = dragging; dragging = null;
    if (d && accepts(d)) onDrop(d);
  });
}
function dropOnCell(owner, type) {
  return d => d.page
    ? op('label', { pages: [d.page], owner, type })
    : op('label', { docs: [d.doc], owner, type });
}

// ---------- rendering ----------
function card(d) {
  const st = d.status === 'confirmed' ? ['ok', 'confirmed'] : d.status === 'suggested' ? ['warn', 'check me'] : d.status === 'excluded' ? ['', 'left out'] : ['bad', 'unsorted'];
  // In a grid cell a click opens the whole box (the cell handles it); in the tray it opens this document.
  const open = e => { if (!e.currentTarget.closest('td.cell')) select(d.id); };
  const c = el('div', { class: `card${selected === d.id ? ' selected' : ''}`, onclick: open, title: 'Click to open; drag to a cell',
    role: 'button', tabindex: '0', 'aria-label': `Document ${d.id}, ${d.pages.length} page${d.pages.length === 1 ? '' : 's'}, ${why(d)}`,
    onkeydown: e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.currentTarget.click(); } } },
    el('div', { class: 'top' },
      el('span', {}, el('b', { text: d.id }), ` · ${d.pages.length} page${d.pages.length === 1 ? '' : 's'}`),
      d.status === 'suggested'
        ? el('button', { class: 'confirm', text: '✓ Confirm', title: 'These labels are right', onclick: e => { e.stopPropagation(); op('confirm', { docs: [d.id] }); } })
        : el('span', { class: `chip ${st[0]}`, text: st[1] })),
    el('div', { class: 'thumbs' }, d.pages.slice(0, 6).map(pid => {
      const p = pageOf(pid);
      const t = el('div', { class: `thumb${p.excluded ? ' excluded' : ''}`, title: `${pid}${p.printedNumber ? ` (printed page ${p.printedNumber})` : ''} — click to see it large; drag to move this page alone` },
        el('span', { class: 'n', text: pid.split('#')[1] }));
      thumb(pid, 36, t);
      t.addEventListener('click', e => { e.stopPropagation(); view(d.pages, d.pages.indexOf(pid)); });
      draggable(t, { page: pid });
      return t;
    }), d.pages.length > 6 ? el('span', { class: 'why', text: `+${d.pages.length - 6}` }) : null),
    el('div', { class: 'why', text: d.status === 'unsorted' && (d.owner || d.type)
      ? `${d.owner ? person(d.owner.value)?.name : '?'} · ${d.type ? typeOf(d.type.value)?.name : '?'} — ${why(d)}`
      : why(d) }));
  draggable(c, { doc: d.id });
  dropzone(c, x => op('move', { pages: [x.page], to: d.id }), x => x.page && !d.pages.includes(x.page));
  return c;
}

function render() {
  const { ws } = state;
  const check = { issues: state.check.issues ?? [] };
  $('dir').textContent = state.dir; $('dir').title = state.dir;
  const docs = ordered();
  const n = s => docs.filter(d => d.status === s).length;
  $('stats').replaceChildren(
    el('span', { class: 'chip ok', text: `${n('confirmed')} confirmed` }),
    el('span', { class: 'chip warn', text: `${n('suggested')} to check` }),
    el('span', { class: 'chip bad', text: `${n('unsorted')} unsorted` }),
    el('span', { class: 'chip', text: `${n('excluded')} left out` }));
  $('undo').disabled = !ws.canUndo;

  const tray = $('tray');
  const unsorted = docs.filter(d => d.status === 'unsorted');
  tray.replaceChildren(...(unsorted.length ? unsorted.map(card) : [el('div', { class: 'empty', text: 'Nothing unsorted.' })]));
  const out = docs.filter(d => d.status === 'excluded');
  $('leftOut').replaceChildren(...(out.length ? out.map(card) : [el('div', { class: 'empty', text: 'Nothing left out.' })]));
  $('leftOutBox').querySelector('summary').textContent = `Left out (${out.length})`;
  $('issues').replaceChildren(...(check.issues.length ? check.issues.map(i => el('li', { text: i.message })) : [el('li', { text: 'No issues: ready to export.' })]));

  if (!ws.people.length || !ws.docTypes.length) {
    $('grid').replaceChildren(el('p', { class: 'empty' }, 'Say who the paperwork is for and which documents you expect: ',
      el('button', { class: 'primary', text: 'People and document types…', onclick: setup }), ' (or ask your agent to set them).'));
  } else {
    const table = el('table', {},
      el('thead', {}, el('tr', {}, el('th', { text: '' }), ws.docTypes.map(t => el('th', { text: t.name })))),
      el('tbody', {}, ws.people.map(p => el('tr', {},
        el('th', {}, p.name, el('span', { class: 'role', text: p.role })),
        ws.docTypes.map(t => {
          const here = inCell(p.id, t.id);
          const td = el('td', { class: `cell${t.requiredFor?.includes(p.role) ? ' needed' : ''}${here.length ? ' has' : ''}`,
            title: here.length ? `${p.name} · ${t.name}: click to open it large and put the pages in order` : `${p.name} · ${t.name}` }, here.map(card));
          if (here.length) td.addEventListener('click', e => { if (!e.target.closest('button, select, .thumb')) openBox(p.id, t.id); });
          dropzone(td, dropOnCell(p.id, t.id));
          return td;
        })))));
    $('grid').replaceChildren(table);
  }
  renderDrawer();
  renderBox();
}

function renderDrawer() {
  const drawer = $('drawer');
  const d = selected && docOf(selected);
  $('layout').classList.toggle('with-drawer', !!d);
  drawer.hidden = !d;
  if (!d) return;
  const { ws } = state;
  const sel = (field, list, cur) => el('select', { 'aria-label': field === 'owner' ? 'Whose document' : 'Document type', onchange: e => op('label', { docs: [d.id], [field]: e.target.value || null }) },
    el('option', { value: '', text: '— none —' }),
    list.map(x => el('option', { value: x.id, text: field === 'owner' ? `${x.name} (${x.role})` : x.name, selected: cur?.value === x.id })));
  const others = ordered().filter(x => x.id !== d.id && x.status !== 'excluded');
  drawer.replaceChildren(
    el('div', { class: 'dtop' },
      el('h2', { text: `Document ${d.id}` }),
      el('button', { text: '✕', title: 'Close', onclick: () => select(null) })),
    el('p', { class: 'hint', text: why(d) }),
    el('div', { class: 'row' }, el('label', { text: 'Whose' }), sel('owner', ws.people, d.owner)),
    el('div', { class: 'row' }, el('label', { text: 'What' }), sel('type', ws.docTypes, d.type)),
    el('div', { class: 'btns' },
      el('button', { class: 'primary', text: '✓ Confirm', disabled: d.status !== 'suggested', onclick: () => op('confirm', { docs: [d.id] }) }),
      el('button', { text: 'Unsort', disabled: !d.owner && !d.type, onclick: () => op('label', { docs: [d.id], owner: null, type: null }) }),
      d.status === 'excluded'
        ? el('button', { text: 'Restore', onclick: () => op('restore', { docs: [d.id] }) })
        : el('button', { text: 'Leave out', title: 'Not part of anyone’s paperwork. Nothing is deleted.', onclick: () => op('exclude', { docs: [d.id], reason: 'left out in UI' }) }),
      others.length ? el('select', { 'aria-label': 'Join with another document', onchange: e => e.target.value && op('join', { docs: [d.id, e.target.value] }) },
        el('option', { value: '', text: 'Join with…' }), others.map(x => el('option', { value: x.id, text: `${x.id} (${x.pages.length} p)` }))) : null),
    ...d.pages.map((pid, i) => {
      const p = pageOf(pid);
      const img = el('img', { alt: pid, loading: 'lazy' });
      thumb(pid, 80, img);
      const text = el('pre', { class: 'text', hidden: true });
      const move = k => { const pages = [...d.pages]; [pages[i], pages[i + k]] = [pages[i + k], pages[i]]; op('reorder', { doc: d.id, pages }, true); };
      const v = el('div', { class: 'pageview' },
        el('div', { class: 'bar' },
          el('b', { text: `${pid}${p.printedNumber ? ` · printed p. ${p.printedNumber}` : ''}${p.excluded ? ' · left out' : ''}` }),
          el('button', { text: '↑', title: 'Move up', disabled: i === 0, onclick: () => move(-1) }),
          el('button', { text: '↓', title: 'Move down', disabled: i === d.pages.length - 1, onclick: () => move(1) }),
          el('button', { text: 'Split here', title: 'Start a new document at this page', disabled: i === 0, onclick: () => op('split', { doc: d.id, at: pid }) }),
          p.excluded
            ? el('button', { text: 'Restore', onclick: () => op('restore', { pages: [pid] }) })
            : el('button', { text: 'Leave out', onclick: () => op('exclude', { pages: [pid], reason: 'left out in UI' }) }),
          el('button', { text: '⟳', title: 'Turn the picture (view only)', onclick: () => {
            img.dataset.turn = (Number(img.dataset.turn ?? 0) + 90) % 360;
            img.style.transform = `rotate(${img.dataset.turn}deg)`;
            img.style.margin = img.dataset.turn % 180 ? '15% 0' : '';
          } }),
          el('button', { text: 'Text', title: 'Show the page text (OCR for scans)', onclick: async () => {
            if (text.hidden && !text.textContent) {
              text.textContent = 'Reading…'; text.hidden = false;
              try { text.textContent = (await backend.op('text', { pages: [pid] })).pages[0].text || '(no text)'; }
              catch (e) { text.textContent = e.message; }
            }
            else text.hidden = !text.hidden;
          } })),
        img, text);
      img.addEventListener('click', () => view(d.pages, i));
      draggable(img, { page: pid });
      return v;
    }));
}

function select(id) { selected = id; render(); }

// ---------- one box, opened large: drag pages and documents into order ----------
let box = null; // { owner, type }
function openBox(owner, type) { box = { owner, type }; selected = null; render(); $('boxClose').focus(); }
function closeBox() { box = null; $('box').hidden = true; }
function renderBox() {
  const p = box && person(box.owner), t = box && typeOf(box.type);
  if (!p || !t) return closeBox();
  const docs = inCell(box.owner, box.type);
  const n = docs.reduce((k, d) => k + d.pages.length, 0);
  $('box').hidden = false;
  $('boxTitle').textContent = `${p.name} · ${t.name}`;
  $('boxCount').textContent = `${docs.length} document${docs.length === 1 ? '' : 's'}, ${n} page${n === 1 ? '' : 's'}`;
  $('boxBody').replaceChildren(...(docs.length ? docs.map((d, k) => boxDoc(d, k, docs))
    : [el('p', { class: 'empty', text: 'Nothing in this box now. Close it and drag documents onto it.' })]));
}
function boxDoc(d, k, docs) {
  const moveDoc = to => { const ids = docs.map(x => x.id); ids.splice(k, 1); ids.splice(to, 0, d.id); op('reorder', { docs: ids }, true); };
  const head = el('div', { class: 'bhead', title: 'Drag to move this document up or down' },
    el('span', { class: 'grip', text: '⠿', 'aria-hidden': 'true' }),
    el('span', { class: 'bname' }, el('b', { text: d.id }), ` · ${d.pages.length} page${d.pages.length === 1 ? '' : 's'} · ${why(d)}`),
    d.status === 'suggested' ? el('button', { class: 'primary', text: '✓ Confirm', onclick: () => op('confirm', { docs: [d.id] }) }) : null,
    el('button', { text: '↑', title: 'Move this document up', 'aria-label': `Move ${d.id} up`, disabled: k === 0, onclick: () => moveDoc(k - 1) }),
    el('button', { text: '↓', title: 'Move this document down', 'aria-label': `Move ${d.id} down`, disabled: k === docs.length - 1, onclick: () => moveDoc(k + 1) }),
    el('button', { text: 'Details', title: 'Split, join, leave out, read the text', onclick: () => { closeBox(); select(d.id); } }));
  draggable(head, { doc: d.id });
  const sec = el('section', { class: 'bdoc' }, head, el('div', { class: 'bpages' }, d.pages.map((pid, i) => boxPage(d, pid, i))));
  // A document dropped here goes before or after this one; a page dropped outside the tiles goes last.
  sec.addEventListener('dragover', e => {
    if (dragging?.page) { e.preventDefault(); unmark(); sec.classList.add('ins-after'); }
    else if (dragging?.doc && dragging.doc !== d.id && docs.some(x => x.id === dragging.doc)) { e.preventDefault(); mark(sec, e, true); }
  });
  sec.addEventListener('dragleave', e => { if (!sec.contains(e.relatedTarget)) unmark(); });
  sec.addEventListener('drop', e => {
    e.preventDefault();
    const x = dragging; dragging = null;
    if (x?.page) { unmark(); return dropPage(d, x.page, d.pages.length); }
    if (!x?.doc || x.doc === d.id) return unmark();
    const after = sec.classList.contains('ins-after'); unmark();
    const ids = docs.map(y => y.id).filter(id => id !== x.doc);
    ids.splice(ids.indexOf(d.id) + (after ? 1 : 0), 0, x.doc);
    op('reorder', { docs: ids }, true);
  });
  return sec;
}
/** Put page `pid` at position `at` of document `d` (positions counted with the page still where it was). */
function dropPage(d, pid, at) {
  const from = state.ws.documents.find(x => x.pages.includes(pid));
  if (!from) return;
  if (from.id !== d.id) return op('move', { pages: [pid], to: d.id, at });
  const pages = d.pages.filter(x => x !== pid);
  pages.splice(at > d.pages.indexOf(pid) ? at - 1 : at, 0, pid);
  if (pages.join() !== d.pages.join()) op('reorder', { doc: d.id, pages }, true);
}
function boxPage(d, pid, i) {
  const p = pageOf(pid);
  const img = el('img', { alt: `Page ${pid}`, draggable: 'false' });
  thumb(pid, 80, img);
  const shift = k => dropPage(d, pid, i + (k > 0 ? 2 : -1));
  const tile = el('figure', { class: `btile${p.excluded ? ' excluded' : ''}`, title: `${pid} — drag to change the order; click to see it large` },
    img,
    el('figcaption', {},
      el('button', { text: '←', title: 'Earlier', 'aria-label': `Move page ${pid} earlier`, disabled: i === 0, onclick: () => shift(-1) }),
      el('span', { text: `${i + 1}${p.printedNumber ? ` · p. ${p.printedNumber}` : ''}${p.excluded ? ' · left out' : ''}` }),
      el('button', { text: '→', title: 'Later', 'aria-label': `Move page ${pid} later`, disabled: i === d.pages.length - 1, onclick: () => shift(1) })));
  img.addEventListener('click', () => view(d.pages, i));
  draggable(tile, { page: pid });
  tile.addEventListener('dragover', e => { if (dragging?.page) { e.preventDefault(); e.stopPropagation(); mark(tile, e, false); } });
  tile.addEventListener('drop', e => {
    if (!dragging?.page) return;
    e.preventDefault(); e.stopPropagation();
    const after = tile.classList.contains('ins-after'), x = dragging.page; dragging = null; unmark();
    if (x !== pid) dropPage(d, x, i + (after ? 1 : 0));
  });
  return tile;
}
$('boxClose').onclick = closeBox;

// ---------- large page viewer ----------
let viewing = null;
function view(pages, i) {
  viewing = { pages, i, turn: 0 };
  $('viewer').hidden = false; $('viewer').classList.remove('zoom');
  showPage();
}
function showPage() {
  const { pages, i, turn } = viewing, pid = pages[i], p = pageOf(pid);
  $('vTitle').textContent = `${pid}${p?.printedNumber ? ` · printed p. ${p.printedNumber}` : ''} — page ${i + 1} of ${pages.length}`;
  $('vPrev').disabled = i === 0; $('vNext').disabled = i === pages.length - 1;
  const img = $('vImg');
  img.style.transform = turn ? `rotate(${turn}deg)` : '';
  img.removeAttribute('src');
  thumb(pid, 150, img);
}
const step = k => { if (viewing && viewing.pages[viewing.i + k]) { viewing.i += k; viewing.turn = 0; showPage(); } };
const closeViewer = () => { viewing = null; $('viewer').hidden = true; };
$('vPrev').onclick = () => step(-1);
$('vNext').onclick = () => step(1);
$('vTurn').onclick = () => { viewing.turn = (viewing.turn + 90) % 360; showPage(); };
$('vZoom').onclick = $('vImg').onclick = () => $('viewer').classList.toggle('zoom');
$('vClose').onclick = closeViewer;
$('vStage').addEventListener('click', e => { if (e.target === e.currentTarget) closeViewer(); });

async function refresh() {
  const s = await backend.state(version);
  if (s.same) return;
  if (!s.open) {
    $('grid').replaceChildren(el('p', { class: 'empty' }, backend.notOpen(), el('button', { text: 'Open it', onclick: async () => { await backend.open(); refresh(); } })));
    return;
  }
  state = s; version = s.version;
  if (selected && !docOf(selected)) selected = null;
  render();
}

// ---------- wiring ----------
dropzone($('tray'), d => d.page ? op('move', { pages: [d.page], to: 'new' }) : op('label', { docs: [d.doc], owner: null, type: null }));
$('suggest').onclick = () => op('suggest_labels');
$('order').onclick = () => op('order_by_page_number');
$('undo').onclick = () => op('undo');
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); op('undo'); }
  if (viewing) {
    if (e.key === 'Escape') closeViewer();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    return;
  }
  if (e.key === 'Escape' && box) closeBox();
  else if (e.key === 'Escape' && selected) select(null);
});
$('exportBtn').onclick = () => {
  const toCheck = ordered().filter(d => d.status === 'suggested').length;
  $('exportNote').textContent = toCheck
    ? `${toCheck} document(s) still have suggested labels. Confirm them first, or tick the box to include them.`
    : `${backend.exportNote()} Unsorted documents and left-out pages are not included.`;
  $('exportOut').hidden = true;
  $('exportLinks').replaceChildren();
  $('exportDlg').showModal();
};
$('exportCancel').onclick = () => $('exportDlg').close();
$('exportGo').onclick = async () => {
  try {
    const r = await backend.op('export', { perPerson: $('perPerson').checked, allowSuggested: $('allowSuggested').checked });
    $('exportOut').textContent = r.files.map(f => `${f.file} (${f.pages.length} pages)`).join('\n') || 'Nothing to export yet.';
    $('exportLinks').replaceChildren(...await backend.exported(r));
  } catch (e) {
    $('exportOut').textContent = e.message;
  }
  $('exportOut').hidden = false;
};

// ---------- people and document types ----------
const parsePeople = text => text.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
  const k = l.lastIndexOf(':');
  if (k < 1 || !l.slice(k + 1).trim()) throw new Error(`Give each person a role after a colon, e.g. "Ana Ruiz: tenant" (line: ${l}).`);
  const name = l.slice(0, k).trim(), role = l.slice(k + 1).trim();
  const was = state.ws.people.find(p => p.name.toLowerCase() === name.toLowerCase());
  return { ...(was && { id: was.id, ...(was.aliases && { aliases: was.aliases }) }), name, role };
});
const asInput = t => ({ id: t.id, name: t.name, ...(t.rule?.keywords && { keywords: t.rule.keywords }), ...(t.requiredFor && { requiredFor: t.requiredFor }) });
let starterTypes = [];
function setup() {
  const { ws } = state;
  $('peopleIn').value = ws.people.map(p => `${p.name}: ${p.role}`).join('\n');
  $('typesIn').value = ws.docTypes.map(t => t.name).join('\n');
  starterTypes = [];
  $('starterIn').replaceChildren(el('option', { value: '', text: 'Fill from a starter list…' }),
    ...(state.starters ?? []).map(s => el('option', { value: s.name, text: `${s.name}: ${s.description}` })));
  $('setupDlg').showModal();
}
$('setup').onclick = setup;
$('setupCancel').onclick = () => $('setupDlg').close();
$('starterIn').onchange = e => {
  const s = (state.starters ?? []).find(x => x.name === e.target.value);
  if (!s) return;
  starterTypes = s.docTypes;
  $('typesIn').value = s.docTypes.map(t => t.name).join('\n');
};
$('setupGo').onclick = async () => {
  const { ws } = state;
  try {
    const people = parsePeople($('peopleIn').value);
    const names = $('typesIn').value.split('\n').map(l => l.trim()).filter(Boolean);
    const known = [...starterTypes, ...ws.docTypes];
    const types = names.map(n => { const t = known.find(x => x.name.toLowerCase() === n.toLowerCase()); return t ? asInput(t) : { name: n }; });
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!same(people, ws.people.map(p => ({ id: p.id, ...(p.aliases && { aliases: p.aliases }), name: p.name, role: p.role })))) await backend.op('set_people', { people });
    if (!same(types, ws.docTypes.map(asInput))) await backend.op('set_doc_types', { types });
    $('setupDlg').close();
    await refresh();
    toast('Saved.');
  } catch (e) {
    toast(e.message, true);
  }
};

const tick = () => refresh().then(() => backend.polled(), e => backend.polled(e));
await backend.boot({ refresh: () => { version = ''; return refresh(); }, toast });
tick();
// An agent may be sorting the same folder: show its changes as they land.
setInterval(() => { if (!dragging) tick(); }, 2000);
