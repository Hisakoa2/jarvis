// ============================================================================
//  JARVIS phone alerts (v25): turns on notifications + the home screen badge.
//  The phone gets a private "push address". The cloud trader needs it to reach
//  the phone, so JARVIS shows it as an ALERT CODE you save on the PC once
//  (Set up phone alerts.bat). The code only works with JARVIS's own push key.
// ============================================================================
const Alerts = (() => {
  const KEY = () => window.JARVIS_PUSH_KEY || '';
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  let reg = null;
  async function register() {
    if (!('serviceWorker' in navigator)) return null;
    try { reg = await navigator.serviceWorker.register('sw.js', { scope: './' }); return reg; } catch { return null; }
  }
  const ready = register();

  const b64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(r, (c) => c.charCodeAt(0)); };
  const toCode = (sub) => btoa(JSON.stringify(sub)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function subscription() {
    const r = await ready; if (!r) return null;
    try { return await r.pushManager.getSubscription(); } catch { return null; }
  }

  // why alerts can't be turned on here, or '' if they can
  function blocker() {
    if (isIOS && !standalone) return 'Open JARVIS from its home screen icon first (Share → Add to Home Screen). iPhone only allows alerts there.';
    if (!supported) return 'This browser can’t do notifications. On iPhone you need iOS 16.4 or newer.';
    if (!KEY()) return 'Push key missing from this version.';
    return '';
  }

  // must be called from a tap
  async function enable() {
    const why = blocker(); if (why) throw new Error(why);
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error(perm === 'denied' ? 'Notifications are blocked. Turn them on in iPhone Settings → Notifications → JARVIS.' : 'You didn’t allow notifications.');
    const r = await ready; if (!r) throw new Error('Couldn’t start the background helper.');
    await navigator.serviceWorker.ready;
    let sub = await r.pushManager.getSubscription();
    if (!sub) sub = await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(KEY()) });
    return toCode(sub.toJSON());
  }

  async function status() {
    if (blocker()) return { on: false, why: blocker() };
    const sub = await subscription();
    return { on: !!sub && Notification.permission === 'granted', perm: Notification.permission, code: sub ? toCode(sub.toJSON()) : '' };
  }

  // a test notification straight from the phone (no cloud needed)
  async function test() {
    const r = await ready; if (!r || Notification.permission !== 'granted') throw new Error('Turn alerts on first.');
    await r.showNotification('JARVIS', { body: 'Test alert. This is how trade alerts will look, sir.', icon: 'icons/icon-192.png', tag: 'jarvis-test' });
  }

  // you're looking at JARVIS now: clear the number on the icon
  async function clearBadge() {
    try { navigator.clearAppBadge && navigator.clearAppBadge(); } catch {}
    try { const r = await ready; const sw = r && (r.active || r.waiting || r.installing); sw && sw.postMessage('clear-badge'); } catch {}
  }

  return { enable, status, test, clearBadge, blocker };
})();
