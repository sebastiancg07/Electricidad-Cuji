const CACHE_NAME = 'powerwatch-v3.0';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(keys.map((key) => caches.delete(key)));
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.url.includes('/api/')) {
    event.respondWith(fetch(event.request));
    return;
  }

  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});

// Recibir notificaciones Push nativas (cortes y retorno de energía)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'Electricidad Cují',
    body: 'Actualización del servicio eléctrico.',
    tag: 'powerwatch-alert',
    url: '/'
  };

  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text();
    }
  }

  const iconSvg = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='20' fill='%230f172a'/><path d='M55 15 L25 55 L45 55 L35 85 L75 45 L55 45 Z' fill='%2310b981'/></svg>";

  const options = {
    body: payload.body,
    tag: payload.tag || 'powerwatch-alert',
    renotify: true,
    icon: iconSvg,
    badge: iconSvg,
    vibrate: payload.status === 'DOWN' ? [300, 150, 300, 150, 300] : [200, 100, 200],
    data: { url: payload.url || '/' }
  };

  event.waitUntil(
    self.registration.showNotification(payload.title, options)
  );
});

// Al tocar la notificación, abrir o enfocar el dashboard
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
