self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then((v) => (v.length ? v[0].focus() : clients.openWindow('/'))));
});
