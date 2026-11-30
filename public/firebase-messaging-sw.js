/* Green Mile Construction RD — Firebase Cloud Messaging Service Worker (Segundo Plano / Pantalla Bloqueada) */
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSyDkN8yM76pK0kbFsbbsJrFcqcZ8tcfTmbE',
  authDomain: 'studio-8139121026-17b90.firebaseapp.com',
  projectId: 'studio-8139121026-17b90',
  storageBucket: 'studio-8139121026-17b90.firebasestorage.app',
  messagingSenderId: '960400955140',
  appId: '1:960400955140:web:ff1f9d356e8d27393fe251'
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const notif = (payload && payload.notification) || {};
  const data = (payload && payload.data) || {};

  const title = notif.title || data.title || 'Green Mile Construction RD';
  const body = notif.body || data.body || 'Tienes una actualización importante.';
  const targetUrl = data.url || data.absoluteUrl || '/index.html?tab=profile';

  const options = {
    body,
    icon: notif.icon || '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    vibrate: [200, 100, 200],
    requireInteraction: true,
    renotify: true,
    tag: data.tag || data.type || 'green-mile-alert',
    data: {
      url: targetUrl,
      bookingId: data.bookingId || '',
      type: data.type || 'general'
    }
  };

  return self.registration.showNotification(title, options);
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const rawUrl = data.url || '/index.html?tab=profile';
  const targetUrl = new URL(rawUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url && client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) {
            return client.navigate(targetUrl).then((c) => (c ? c.focus() : client.focus())).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return null;
    })
  );
});
