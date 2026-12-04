// THE SYSTEM'S PUSH WORKER.
//
// It does three things and nothing else: shows a notification when one arrives,
// opens the right page when it is tapped, and tells an open app when the browser
// has thrown the subscription away so the app can register the device again.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {
    data = { title: 'The System', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'The System';
  const options = {
    body: data.body || '',
    icon: 'https://media.base44.com/images/public/6a74f2003f7b0b8c2e11b5c5/b0abf31ab_logo.png',
    badge: 'https://media.base44.com/images/public/6a74f2003f7b0b8c2e11b5c5/b0abf31ab_logo.png',
    tag: data.tag || 'thesystem',
    renotify: false,
    requireInteraction: false,
    data: { url: data.url || '/dashboard' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/dashboard', self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if (client.url.startsWith(self.location.origin)) {
          try {
            await client.focus();
            if ('navigate' in client) await client.navigate(target);
          } catch (_) {
            /* a window that will not navigate still got focused */
          }
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});

// The browser rotated or dropped this device's subscription. An open app
// re-registers it on the next line; nothing is sent to the dead endpoint.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      windows.forEach((client) => client.postMessage({ type: 'push:resubscribe' }));
    })(),
  );
});
