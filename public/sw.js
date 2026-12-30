/**
 * The reminders' service worker: the only part of the app that runs when the
 * app is closed. The phone wakes it for a push, it shows the notification and
 * tells the server the reminder arrived.
 *
 * It has NO fetch handler on purpose: it caches nothing and never stands
 * between the app and the server, so every screen loads exactly as before.
 *
 * The sound is the phone's own for this site. A web page cannot choose the
 * sound file, and Silent Mode / Do Not Disturb keep it quiet, as they should.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function tell(d, event) {
  if (!d || !d.token) return Promise.resolve();
  return fetch('/api/reminders/receipt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ n: d.notificationId, u: d.userId, token: d.token, event }),
    keepalive: true,
  }).catch(() => undefined);
}

/** The page waiting for its test alert is told it was shown (src/lib/reminders/phone.ts). */
function testShown(d) {
  if (!d || !d.testId) return Promise.resolve();
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => all.forEach((c) => c.postMessage({ type: 'crs-test-shown', testId: d.testId })));
}

self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    /* shown with the general wording below */
  }
  e.waitUntil(
    self.registration
      .showNotification(d.title || 'TNCSC CRS', {
        body: d.body || 'Please check your pending entries.',
        icon: '/img/favicons/icon-192.png',
        badge: '/img/favicons/badge-96.png',
        tag: d.tag || 'crs-reminder',
        renotify: true, // sounds again although it replaces the earlier one
        silent: false,
        vibrate: [300, 150, 300],
        data: d,
      })
      .then(() => Promise.all([tell(d, 'delivered'), testShown(d)])),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  // Only ever a page of this app.
  const url = typeof d.url === 'string' && /^\/(?!\/)/.test(d.url) ? d.url : '/dashboard';
  e.waitUntil(
    Promise.all([
      tell(d, 'opened'),
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => {
        // An open app is only brought forward: moving it could lose figures being typed.
        const open = all[0];
        return open ? open.focus() : self.clients.openWindow(url);
      }),
    ]),
  );
});
