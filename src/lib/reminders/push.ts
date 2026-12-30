/**
 * Push to a phone whose browser is closed (Web Push). Server only.
 *
 * On Android, Chrome's push service IS Firebase Cloud Messaging: Google Play
 * services wakes the phone, Chrome's own notification channel makes the sound,
 * and Silent Mode and Do Not Disturb are the phone's to apply — nothing here
 * can or tries to override them.
 *
 * NO KEYS TO SET UP. The VAPID key pair, the receipt tokens and the
 * scheduler's key are all derived from APP_SESSION_SECRET, each under its own
 * label. Changing that secret therefore changes them: phones re-register the
 * next time the app is opened, and the schedule must be installed again.
 */
import { createECDH, createHmac, timingSafeEqual } from 'node:crypto';
import * as webpush from 'web-push';

function derive(label: string): Buffer {
  const s = process.env.APP_SESSION_SECRET;
  if (!s || s === 'CHANGE_ME_TO_A_LONG_RANDOM_STRING') throw new Error('APP_SESSION_SECRET is not set. See .env.local.example.');
  return createHmac('sha256', s).update(`reminders:${label}`).digest();
}

let keys: { publicKey: string; privateKey: string } | null = null;
export function vapidKeys() {
  if (keys) return keys;
  for (let i = 0; ; i++) {
    const priv = derive(`vapid:${i}`);
    const ecdh = createECDH('prime256v1');
    try {
      ecdh.setPrivateKey(priv); // refused only for a value outside the curve's range (about 1 in 4 billion)
    } catch {
      continue;
    }
    keys = { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: priv.toString('base64url') };
    return keys;
  }
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The key the scheduler sends. CRON_SECRET (Vercel's own cron) is accepted too when it is set. */
export const scheduleKey = () => derive('schedule').toString('hex');
export function scheduleAuthorised(header: string | null): boolean {
  const given = /^Bearer (.+)$/.exec(header ?? '')?.[1];
  if (!given) return false;
  const cron = process.env.CRON_SECRET?.trim();
  return same(given, scheduleKey()) || (!!cron && same(given, cron));
}

/**
 * Lets a phone say "it arrived" / "it was opened" with nobody signed in (a
 * session lasts 12 hours, the 9 AM reminder comes before anyone signs in).
 * Good for that one person's copy of that one notification and nothing else.
 */
export const receiptToken = (notificationId: number, userId: number) => derive(`receipt:${notificationId}:${userId}`).toString('base64url');
export const receiptValid = (token: unknown, notificationId: number, userId: number) => typeof token === 'string' && same(token, receiptToken(notificationId, userId));

export type PushSub = { endpoint: string; keys: { p256dh: string; auth: string } };

/** The browsers' own push services. The server posts to this address, so no other host is accepted. */
const HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /\.push\.apple\.com$/];

export function parseSubscription(raw: unknown): PushSub | null {
  const r = raw as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const endpoint = String(r?.endpoint ?? '');
  const p256dh = String(r?.keys?.p256dh ?? '');
  const auth = String(r?.keys?.auth ?? '');
  if (endpoint.length > 1000 || !/^[\w-]{80,100}=*$/.test(p256dh) || !/^[\w-]{20,30}=*$/.test(auth)) return null;
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:' || u.port || u.username || !HOSTS.some((h) => h.test(u.hostname))) return null;
  } catch {
    return null;
  }
  return { endpoint, keys: { p256dh, auth } };
}

export type PushPayload = {
  title: string;
  body: string;
  url: string;
  /** Replaces an earlier reminder still on the screen; the phone sounds again. */
  tag: string;
  notificationId?: number;
  userId?: number;
  token?: string;
  /** A test alert's own number, so the page that asked knows THIS one arrived. */
  testId?: string;
};

/** Push services ask who is sending. A generic address: nothing about the office leaves the app this way. */
const VAPID_SUBJECT = 'mailto:webpush@example.com';

export type SendResult = 'sent' | 'gone' | 'failed';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One phone. A dropped connection, 429 or 5xx is tried twice more; 404 / 410
 * means the phone took the permission back, and the caller forgets it.
 * `ttl`: how long the push service keeps it for a phone that is off. `topic`:
 * a phone off all day gets the latest reminder, not all three.
 */
export async function sendPush(sub: PushSub, payload: PushPayload, opts: { ttl: number; topic: string }): Promise<SendResult> {
  const { publicKey, privateKey } = vapidKeys();
  for (let attempt = 0; ; attempt++) {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), {
        vapidDetails: { subject: VAPID_SUBJECT, publicKey, privateKey },
        TTL: opts.ttl,
        urgency: 'high',
        topic: opts.topic,
        timeout: 8000,
      });
      return 'sent';
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) return 'gone';
      const retry = !code || code === 429 || code >= 500;
      if (!retry || attempt >= 2) {
        console.error('[reminders] push failed:', code ?? '', e instanceof Error ? e.message : e);
        return 'failed';
      }
      await wait(attempt ? 1500 : 400);
    }
  }
}
