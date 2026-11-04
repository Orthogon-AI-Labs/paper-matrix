// The review page's backend for the local UI (papermatrix ui): calls the server on this computer, sending the run's
// code. The code is in the address after "#", which the browser never sends to a server.
import { el } from './dom.js';

const TOKEN = location.hash.slice(1);
addEventListener('hashchange', () => location.reload());

async function api(path, body) {
  const r = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-papermatrix-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) stop('wrong');
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message ?? r.statusText);
  return j;
}

export async function boot() {
  if (!TOKEN) stop('missing');
}
export const state = v => api(`/api/state?v=${v}`);
export const op = (name, args) => api('/api/op', { op: name, args });
export const open = () => api('/api/open', {});
export async function png(page, dpi) {
  const r = await fetch(`/api/page.png?page=${encodeURIComponent(page)}&dpi=${dpi}`, { headers: { 'x-papermatrix-token': TOKEN } });
  if (r.status === 401) stop('wrong');
  if (!r.ok) throw new Error((await r.json()).error?.message);
  return URL.createObjectURL(await r.blob());
}
export const notOpen = () => 'This folder is not open yet. ';
export const exportNote = () => 'Writes ordered PDFs to papermatrix-export/ in this folder.';
export const exported = async () => [];

let failures = 0;
/** After each poll: fetch() rejects with a TypeError when the server is not there at all. */
export function polled(e) {
  if (!e) failures = 0;
  else if (e instanceof TypeError && ++failures >= 3) stop('gone');
}

/** Replace the page with a plain explanation when it cannot work: no code, a wrong or old code, or no server. */
function stop(why) {
  const lead = {
    missing: 'This link is missing its secret code.',
    wrong: 'This link’s secret code is wrong or out of date. PaperMatrix makes a new code each time it starts.',
    gone: 'PaperMatrix has stopped, so this page can’t reach your files.',
  }[why];
  document.body.replaceChildren(el('main', { class: 'notice' }, el('div', {},
    el('h1', { text: 'Open PaperMatrix from your folder' }),
    el('p', { text: lead }),
    el('p', {}, 'In the folder you want to sort, run ', el('code', { text: 'papermatrix ui --open' }), '. It opens the right address for you.'),
    el('p', { class: 'hint', text: 'The code keeps other websites and other people on this computer away from your documents.' }))));
  throw new Error(why);
}
