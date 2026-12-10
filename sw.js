// Lets the app open quickly, install to the home screen, and open with no signal.
// The app's own files are fetched fresh when online (with a short wait on a weak signal); the saved copy is used offline.
// Libraries from the CDN are pinned to exact versions, so a saved copy of them never goes stale.
const CACHE = 'estimator-v3';
const LIBS = 'estimator-libs-v1';
const SHELL = ['./', './index.html', './config.js', './manifest.webmanifest', './icon.svg', './icon-192.png'];
const CDN = ['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== LIBS).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
function timeout(ms) { return new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms)); }
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  // pinned libraries (sign-in system, maps, PDF tools): saved copy first
  if (CDN.includes(url.hostname) && /@\d/.test(url.pathname)) {
    e.respondWith(caches.open(LIBS).then(c => c.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      if (res.ok || res.type === 'opaque') c.put(e.request, res.clone());
      return res;
    }))));
    return;
  }
  // only this site's own files; never cache database, login or photo requests
  if (url.origin !== location.origin) return;
  // ask the server every time (no-cache revalidates, so an unchanged file is not downloaded again): a refresh always gets the newest version
  const net = fetch(e.request.mode === 'navigate' ? new Request(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }) : new Request(e.request, { cache: 'no-cache' })).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return res;
  });
  e.respondWith(
    Promise.race([net, timeout(e.request.mode === 'navigate' ? 5000 : 8000)])
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || net.catch(() => caches.match('./index.html'))))
  );
});
