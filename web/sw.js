// The website's service worker: keeps a copy of the whole site (and nothing else) so the installed app opens and works
// offline. Files come only from this site: it answers same-origin GET requests from its cache and leaves every other
// request alone (the page's security policy blocks other origins anyway). scripts/build-site.ts fills in VERSION, a
// hash of every file, and FILES, so any change to the site is a new service worker.
//
// Updates: the browser checks this file whenever the app is opened (updateViaCache 'none': never from the HTTP cache).
// A new version downloads in full into its own cache while the old one keeps serving, then waits; the page offers
// "Reload to update" and posts 'update', or the new version takes over once every window of the old one is closed.
'use strict';
const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `papermatrix-${VERSION}`;

addEventListener('install', e => {
  // cache: 'reload' skips the HTTP cache, so a new version never mixes in old files.
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
});

addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('papermatrix-') && k !== CACHE) await caches.delete(k);
    await clients.claim();
  })());
});

addEventListener('message', e => {
  if (e.data === 'update') skipWaiting();
});

addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    // The app's address with or without index.html, and with ?query settings (?ocr=off): the same page.
    const hit = await c.match(url.pathname.endsWith('/') ? new URL('index.html', url) : e.request, { ignoreSearch: true });
    return hit ?? fetch(e.request);
  })());
});
