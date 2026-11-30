/* Green Mile RD — Service Worker (PWA Shell + Network-First Freshness) */
const CACHE_NAME = 'green-mile-rd-v12';
const CORE_ASSETS = [
  './',
  './index.html',
  './contrato.html',
  './producto.html',
  './tracking.html',
  './css/tracking.css?v=20261122-11',
  './css/equipo.css?v=20261122-11',
  './js/catalog-data.js?v=20261122-11',
  './js/firebase-config.js?v=20261122-11',
  './js/import-engine.js?v=20261122-11',
  './js/geo-map.js?v=20261122-11',
  './js/native-bridge.js?v=20261122-11',
  './js/push-notifications.js?v=20261130-1',
  './js/contrato-page.js?v=20261122-11',
  './js/producto-page.js?v=20261122-11',
  './js/tracking-page.js?v=20261122-11',
  './logo.png?v=20261122-11',
  './manifest.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept API endpoints, Firebase internals, OSRM, Nominatim, or map tiles — always go straight to network
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/__/') ||
    url.pathname.startsWith('/api/')
  ) {
    return;
  }

  // Network-first so app updates deploy cleanly, falling back to cache offline
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (_) {
    payload = { notification: { title: 'Green Mile RD', body: event.data ? event.data.text() : '' } };
  }
  const notif = payload.notification || {};
  const data = payload.data || {};
  const title = notif.title || data.title || 'Green Mile Construction RD';
  const body = notif.body || data.body || 'Tienes una nueva notificación.';
  const url = data.url || data.absoluteUrl || '/index.html?tab=profile';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: notif.icon || '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      vibrate: [200, 100, 200],
      requireInteraction: true,
      renotify: true,
      tag: data.tag || data.type || 'green-mile-alert',
      data: { url }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification && event.notification.data && event.notification.data.url) || '/index.html?tab=profile';
  const targetUrl = new URL(rawUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url && client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) {
            return client.navigate(targetUrl).then((c) => (c ? c.focus() : client.focus())).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      return self.clients.openWindow ? self.clients.openWindow(targetUrl) : null;
    })
  );
});
