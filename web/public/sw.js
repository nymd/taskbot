self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let item = null;
    try {
      const res = await fetch('/api/inbox?status=open&limit=20', { credentials: 'include' });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error('bad body');
      item = data.items.find((i) => i && i.priority === 'urgent') ?? null;
    } catch {
      item = null;
    }
    if (!item || typeof item.title !== 'string') {
      return self.registration.showNotification('Taskbot needs you', {
        body: 'Open the inbox to see what needs your attention.',
        tag: 'taskbot-inbox-generic',
      });
    }
    const text = (typeof item.recommendation === 'string' && item.recommendation) || (typeof item.body === 'string' ? item.body : '');
    return self.registration.showNotification(item.title, {
      body: String(text).slice(0, 200),
      tag: String(item.id ?? 'taskbot-inbox'),
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        client.postMessage({ type: 'taskbot-open-inbox' });
        return client.focus();
      }
    }
    return self.clients.openWindow('/?view=inbox');
  })());
});
