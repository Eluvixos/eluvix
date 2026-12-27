self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : { title: 'Eluvix Alert', body: 'New update' };
  event.waitUntil(self.registration.showNotification(data.title || 'Eluvix', { body: data.body || '' }));
});
