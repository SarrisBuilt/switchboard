// Present so browsers offer "Install app", and to show alerts while the app is closed.
// It caches nothing: every request goes to the daemon.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Is this window showing that very session to the owner right now? The page itself answers
// (its address is no guide: the app changes session without loading a new page).
// No answer, or a window that just went away, counts as not watching: the alert is shown.
const watching = (win, id) => new Promise((done) => {
  try {
    const ch = new MessageChannel();
    ch.port1.onmessage = (ev) => done(ev.data === true);
    setTimeout(() => done(false), 400);
    win.postMessage({ watching: id }, [ch.port2]);
  } catch { done(false); }
});

// An alert from the daemon: { id?, title, body }. Browsers expect every push to be shown; the
// one exception they allow is a window in front of the user, used here only when it shows
// that very session.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { /* shown as a bare alert */ }
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => []);
    if (d.id && (await Promise.all(wins.map((w) => watching(w, d.id)))).some(Boolean)) return;
    await self.registration.showNotification(d.title || 'Switchboard', {
      body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', data: { id: d.id || null },
      // One alert per session on screen; a newer one replaces it and buzzes again.
      tag: d.id ? `sb-${d.id}` : 'sb', renotify: true,
    });
  })());
});

// Tapping an alert opens its session: in a window that is already there, or a new one.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const id = e.notification.data && e.notification.data.id;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!wins.length) return self.clients.openWindow(id ? `/#/s/${id}` : '/');
    await wins[0].focus();
    if (id) wins[0].postMessage({ open: id });
  })());
});
