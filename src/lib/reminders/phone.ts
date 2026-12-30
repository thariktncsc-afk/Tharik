'use client';

/**
 * Turning this phone's reminders on and off (Web Push), for the signed-in
 * person. The browser asks permission only from a tap, so `turnOn` must be
 * called straight from a click.
 */
export type PhoneState =
  | 'checking'
  /** This browser cannot do it at all. */
  | 'unsupported'
  /** An iPhone allows it only once the app is on the Home Screen. */
  | 'iphone-install'
  /** The person, or the browser, has blocked notifications for this site. */
  | 'blocked'
  | 'off'
  | 'on';

const call = async (path: string, method: string, body?: unknown) => {
  const r = await fetch(path, { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b?.error || `Server returned ${r.status}`);
  return b;
};

const bytes = (b64url: string) => Uint8Array.from(atob(b64url.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => !!a && a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);

const isIphone = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function registration(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
  return navigator.serviceWorker.ready;
}

async function subscribe(): Promise<void> {
  const { publicKey } = (await call('/api/reminders/device', 'GET')) as { publicKey: string };
  const key = bytes(publicKey);
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  // Made with an older key: the server could no longer send to it.
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await call('/api/reminders/device', 'POST', { subscription: sub.toJSON() });
}

/**
 * Where this phone stands. One already turned on is registered again to the
 * person now signed in: an address can change, and a shared phone's reminders
 * should be those of whoever used it last.
 */
export async function phoneState(): Promise<PhoneState> {
  if (!supported()) return isIphone() ? 'iphone-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const reg = await navigator.serviceWorker.getRegistration('/');
  if (Notification.permission !== 'granted' || !(await reg?.pushManager.getSubscription())) return 'off';
  await subscribe();
  return 'on';
}

export async function turnOn(): Promise<PhoneState> {
  const p = await Notification.requestPermission();
  if (p === 'denied') return 'blocked';
  // Closed without choosing: the browser will ask again on the next tap.
  if (p !== 'granted') throw new Error('Notifications were not allowed. Tap the button again and choose Allow.');
  await subscribe();
  return 'on';
}

export async function turnOff(): Promise<PhoneState> {
  const sub = await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription();
  if (sub) {
    await call('/api/reminders/device', 'DELETE', { endpoint: sub.endpoint });
    await sub.unsubscribe();
  }
  return 'off';
}

/** How long a test alert is waited for. A phone's first one can be slow. */
const TEST_WAIT_MS = 25_000;

/**
 * Send one test alert to this phone and wait until the phone has SHOWN it.
 * 'sent': the push service took it, but it was not seen to arrive in time.
 */
export async function testPhone(): Promise<'shown' | 'sent'> {
  if (Notification.permission !== 'granted') throw new Error('Notifications are not allowed for this site, so the test cannot be shown.');
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = await reg?.pushManager.getSubscription();
  if (!reg || !sub) throw new Error('Turn on reminders on this phone first.');
  const testId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  let stop = () => undefined as void;
  const shown = new Promise<'shown' | 'sent'>((resolve) => {
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'crs-test-shown' && e.data.testId === testId) resolve('shown');
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    // Also looked for among the alerts on the screen, in case the message is missed.
    const look = setInterval(() => {
      reg.getNotifications({ tag: 'crs-test' })
        .then((all) => all.some((n) => n.data?.testId === testId) && resolve('shown'))
        .catch(() => undefined);
    }, 700);
    const late = setTimeout(() => resolve('sent'), TEST_WAIT_MS);
    stop = () => {
      navigator.serviceWorker.removeEventListener('message', onMessage);
      clearInterval(look);
      clearTimeout(late);
    };
  });
  try {
    await call('/api/reminders/device/test', 'POST', { subscription: sub.toJSON(), testId });
    return await shown;
  } finally {
    stop();
  }
}
