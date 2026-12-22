const CACHE = 'workforce-v28';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/fonts.css', '/fonts/be-vietnam-pro-400.woff2', '/fonts/be-vietnam-pro-500.woff2', '/fonts/be-vietnam-pro-600.woff2', '/fonts/be-vietnam-pro-700.woff2', '/fonts/jetbrains-mono-400.woff2', '/fonts/jetbrains-mono-500.woff2'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.pathname.startsWith('/api/') || u.pathname === '/healthz') return; // always live
  e.respondWith(fetch(e.request).then((r) => {
    const copy = r.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
    return r;
  }).catch(() => caches.match(e.request)));
});
