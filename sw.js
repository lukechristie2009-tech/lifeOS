/* LifeOS service worker.
   1. Push notifications: shows them and opens the app when one is tapped.
   2. Offline: keeps a copy of the app on the device so it opens with no signal.
      - The app page: tries the network first (so updates still show up), but
        if there is no answer within a few seconds, or no signal at all, it
        opens the saved copy. Every good load refreshes the saved copy.
      - Icons, manifest and fonts: served from the saved copy, refreshed in
        the background.
      - Supabase (your data) is never touched here. The app already keeps your
        changes on the device and uploads them when you are back online. */
const CACHE = 'lifeos-app-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icon-180.png'];
const NET_TIMEOUT_MS = 4000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => {}))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lifeos-app-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function isAppPage(req, url) {
  if (req.mode === 'navigate') return true;
  return url.origin === self.location.origin && (url.pathname === '/' || url.pathname === '/index.html');
}

async function appPage(event) {
  const cache = await caches.open(CACHE);
  const net = fetch(event.request, { cache: 'no-store' }).then((res) => {
    if (res && res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
      cache.put('/', res.clone()).catch(() => {});
    }
    return res;
  });
  event.waitUntil(net.catch(() => {}));
  const saved = await cache.match('/');
  if (!saved) return net; // first ever load: needs the network
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NET_TIMEOUT_MS));
  try {
    const res = await Promise.race([net, timeout]);
    if (res && res.ok) return res;
    return saved;
  } catch (_) {
    return saved;
  }
}

async function staticFile(event) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(event.request, { ignoreSearch: event.request.url.startsWith(self.location.origin) });
  const net = fetch(event.request).then((res) => {
    if (res && (res.ok || res.type === 'opaque')) cache.put(event.request, res.clone()).catch(() => {});
    return res;
  });
  event.waitUntil(net.catch(() => {}));
  if (saved) return saved;
  return net;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (isAppPage(req, url) && url.origin === self.location.origin) { event.respondWith(appPage(event)); return; }
  if (url.origin === self.location.origin && /\.(png|webmanifest|json|svg|ico)$/.test(url.pathname) && url.pathname !== '/sw.js') {
    event.respondWith(staticFile(event)); return;
  }
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') { event.respondWith(staticFile(event)); return; }
  // everything else (Supabase, edge functions, other sites): straight to the network as before
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  // an empty title is allowed on purpose (the daily quote has no heading)
  e.waitUntil(self.registration.showNotification(typeof d.title === 'string' ? d.title : 'LifeOS', {
    body: d.body || '',
    tag: d.tag || undefined,
    icon: '/icon-180.png',
    badge: '/icon-180.png',
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  let go = '';
  try { go = new URL(url, self.location.origin).searchParams.get('go') || ''; } catch (_) {}
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    // app already open: bring it forward and tell it where to go
    for (const c of list) {
      if ('focus' in c) { c.postMessage({ go }); return c.focus(); }
    }
    // app closed: open it straight on that page
    return self.clients.openWindow(url);
  }));
});
