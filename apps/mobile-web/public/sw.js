/* Service Worker for iOS Safari PWA Web Push (GitHub Pages subpath-safe) */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'English Words',
    body: '新しい英単語5組が届きました',
    batchId: null,
    count: 5,
  };

  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const iconUrl = new URL('./icons/icon-192.png', self.registration.scope).href;

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: iconUrl,
        badge: iconUrl,
        tag: 'english-words-hourly',
        renotify: true,
        data: {
          batchId: payload.batchId || null,
        },
      });

      if (self.navigator && typeof self.navigator.setAppBadge === 'function' && payload.count) {
        try {
          await self.navigator.setAppBadge(payload.count);
        } catch {
          // Ignore if unsupported
        }
      }
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const batchId = event.notification.data?.batchId;
  const targetUrl = new URL(
    batchId ? `./?batch=${encodeURIComponent(batchId)}` : './',
    self.registration.scope,
  ).href;

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
          client.postMessage({ type: 'OPEN_BATCH', batchId });
          return client.focus();
        }
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })(),
  );
});
