// ============================================================================
//  JARVIS phone alerts (v25). Runs in the background on the phone, even with
//  JARVIS closed. It only shows notifications and the number badge on the home
//  screen icon. It does NOT cache the app, so updates still show up right away.
// ============================================================================
const BADGE_CACHE = 'jarvis-badge', BADGE_URL = './__badge';

async function getCount() {
  try { const r = await (await caches.open(BADGE_CACHE)).match(BADGE_URL); return r ? (parseInt(await r.text(), 10) || 0) : 0; } catch { return 0; }
}
async function setCount(n) {
  try { await (await caches.open(BADGE_CACHE)).put(BADGE_URL, new Response(String(n))); } catch {}
  try { if (n > 0) await self.navigator.setAppBadge(n); else await self.navigator.clearAppBadge(); } catch {}
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    const n = (await getCount()) + 1;
    await setCount(n);
    // iPhone requires every push to show a notification. Turn off Sounds and Banners for
    // JARVIS in iPhone Settings → Notifications to keep only the badge.
    await self.registration.showNotification(d.title || 'JARVIS', {
      body: d.body || '',
      tag: d.tag || undefined,
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      data: { url: './' },
    });
  })());
});

// v25.2: always fetch the newest page (skip the phone's 10-minute cache), so an update shows up
// on the next open and old and new files never get mixed. Everything else loads normally.
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).catch(() => fetch(e.request)));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (all.length) return all[0].focus();
    return self.clients.openWindow('./');
  })());
});

// the app tells us when you've looked, so the count starts again from zero
self.addEventListener('message', (e) => { if (e.data === 'clear-badge') e.waitUntil(setCount(0)); });
