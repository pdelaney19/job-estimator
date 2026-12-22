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

// Push notifications: a customer or sub signed, a payment came in, a website request arrived (sent by the "push" function)
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Delkos Portal', {
    body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png', tag: d.tag || undefined,
    data: { est: d.est || '', view: d.view || '' }
  }));
});
// tapping it opens the app on that job (or brings the open app forward and switches to it)
self.addEventListener('notificationclick', e => {
  e.notification.close();
  // the title and text say what it was about (a change order, work order, payment...), so the app can open that item
  const d = e.notification.data || {}, t = ((e.notification.title || '') + ' ' + (e.notification.body || '')).slice(0, 300),
    q = d.est ? '?est=' + encodeURIComponent(d.est) + '&t=' + encodeURIComponent(t) : d.view ? '?view=' + encodeURIComponent(d.view) : '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const c = list.find(w => new URL(w.url).origin === location.origin);
    if (c) { c.postMessage({ type: 'open', est: d.est || '', view: d.view || '', t }); return c.focus(); }
    return self.clients.openWindow('./' + q);
  }));
});
