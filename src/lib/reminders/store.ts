/**
 * Where the reminder agent keeps its records — with NO migration to run
 * (migrations are not run on deploy). In the existing crs_state table, under
 * scopes of their own, so /api/state (scope 'global') never serves them:
 *
 *   scope 'reminders'  `settings`                 the administrator's settings
 *                      `run:<date>:<slot>`        one run, claimed by its key
 *                      `beat`                     when the scheduler last called
 *   scope 'push_device' `<hash of the address>`   one phone and whose it is
 *
 * The reminders themselves are ordinary notifications (0005): delivered and
 * read times are the ones every notification has.
 *
 * Route handlers only — it holds the secret key.
 */
import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { REMINDER_MODULE, notifyEntryReminder } from '@/lib/notify/server';
import { STORE_KEYS, kindOfKey, readSettings, type HistoryRow, type PushResult, type ReminderSettings, type ReminderStores } from './core';
import { parseSubscription, receiptToken, sendPush, type PushSub } from './push';
import type { Deps, Device, Existing, Person, RunRecord } from './server';

const SCOPE = 'reminders';
const DEVICES = 'push_device';
const table = () => supabaseAdmin().from('crs_state');

async function row(scope: string, key: string): Promise<{ data: unknown; version: number } | null> {
  const { data, error } = await table().select('data, version').eq('scope', scope).eq('store_key', key).maybeSingle();
  if (error) throw error;
  return data ? { data: data.data, version: Number(data.version) } : null;
}

/** Write over exactly the version that was read; false when somebody else wrote first. */
async function write(scope: string, key: string, data: unknown, version: number | null, by: string): Promise<boolean> {
  if (version === null) {
    const { error } = await table().insert({ scope, store_key: key, data, version: 1, updated_by: by });
    if (error?.code === '23505') return false;
    if (error) throw error;
    return true;
  }
  const { data: upd, error } = await table()
    .update({ data, version: version + 1, updated_at: new Date().toISOString(), updated_by: by })
    .eq('scope', scope)
    .eq('store_key', key)
    .eq('version', version)
    .select('version');
  if (error) throw error;
  return !!upd?.length;
}

const AGENT = 'reminder-agent';

// ── Settings ────────────────────────────────────────────────────────────────

export async function loadSettings(): Promise<{ settings: ReminderSettings; version: number }> {
  const r = await row(SCOPE, 'settings');
  return { settings: readSettings(r?.data), version: r?.version ?? 0 };
}

export const saveSettings = (settings: ReminderSettings, version: number, by: string) => write(SCOPE, 'settings', settings, version || null, by);

// ── The scheduler's sign of life ────────────────────────────────────────────

const BEAT_EVERY_MS = 60 * 60_000;
export type Beat = { at: string; source: string };

/** Noted once an hour at most: every write is also kept in the audit table. */
export async function noteBeat(source: string): Promise<void> {
  const r = await row(SCOPE, 'beat');
  const last = Date.parse((r?.data as Beat | undefined)?.at ?? '');
  if (Number.isFinite(last) && Date.now() - last < BEAT_EVERY_MS) return;
  await write(SCOPE, 'beat', { at: new Date().toISOString(), source }, r?.version ?? null, AGENT);
}
export const lastBeat = async () => ((await row(SCOPE, 'beat'))?.data as Beat | undefined) ?? null;

// ── Phones ──────────────────────────────────────────────────────────────────

const deviceKey = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex').slice(0, 40);

/** This phone's reminders are for this person. Someone else signing in and turning them on takes it over. */
export async function saveDevice(userId: number, sub: PushSub, by: string): Promise<void> {
  const key = deviceKey(sub.endpoint);
  for (let i = 0; i < 3; i++) {
    const r = await row(DEVICES, key);
    const cur = r?.data as { userId?: number; sub?: PushSub } | undefined;
    if (cur?.userId === userId && cur.sub?.keys.auth === sub.keys.auth && cur.sub.keys.p256dh === sub.keys.p256dh) return;
    if (await write(DEVICES, key, { userId, sub, at: new Date().toISOString() }, r?.version ?? null, by)) return;
  }
  throw new Error('push device: still conflicting');
}

async function removeDevice(key: string, userId?: number): Promise<void> {
  let q = table().delete().eq('scope', DEVICES).eq('store_key', key);
  if (userId !== undefined) q = q.contains('data', { userId });
  const { error } = await q;
  if (error) throw error;
}
export const removeMyDevice = (endpoint: string, userId: number) => removeDevice(deviceKey(endpoint), userId);

export async function allDevices(): Promise<Device[]> {
  const { data, error } = await table().select('store_key, data').eq('scope', DEVICES).order('store_key').limit(1000);
  if (error) throw error;
  return (data ?? []).flatMap((r) => {
    const v = r.data as { userId?: unknown; sub?: unknown };
    const sub = parseSubscription(v?.sub);
    return sub && Number.isInteger(v.userId) ? [{ key: String(r.store_key), userId: Number(v.userId), sub }] : [];
  });
}

// ── People ──────────────────────────────────────────────────────────────────

/** Active Bill Clerks and Packers assigned to a shop — a deactivated account is never reminded. */
export async function shopStaff(): Promise<Person[]> {
  const { data, error } = await supabaseAdmin().from('users').select('id, full_name, role, crs_id, active');
  if (error) throw error;
  return (data ?? [])
    .filter((u) => u.active !== false && (u.role === 'BC' || u.role === 'Packer') && u.crs_id != null)
    .map((u) => ({ id: Number(u.id), fullName: String(u.full_name ?? ''), role: String(u.role), crsId: Number(u.crs_id) }))
    .sort((a, b) => a.crsId - b.crsId || a.role.localeCompare(b.role));
}

export async function reminderStores(): Promise<ReminderStores> {
  const { data, error } = await table().select('store_key, data').eq('scope', 'global').in('store_key', [...STORE_KEYS]);
  if (error) throw error;
  const out = Object.fromEntries((data ?? []).map((r) => [r.store_key, r.data])) as ReminderStores;
  // No day sheets at all means the read went wrong, not that every shop owes everything.
  if (!out.entryStore || !out.__holidays) throw new Error('the day sheets or the holiday calendar could not be read');
  return out;
}

// ── Reminders sent ──────────────────────────────────────────────────────────

async function sentOn(date: string) {
  const { data, error } = await supabaseAdmin()
    .from('notifications')
    .select(
      'id, title, message, details, related_request_id, related_crs_id, audience, created_at, ' +
        'r:notification_recipients(recipient_user_id, recipient_crs_id, recipient_name, recipient_role, delivered_at, read_at)',
    )
    .eq('related_module', REMINDER_MODULE)
    .like('related_request_id', `${date}:%`)
    .order('id', { ascending: false })
    .limit(1000);
  if (error) throw error;
  return (data ?? []) as unknown as {
    id: number;
    title: string;
    message: string;
    details: { label: string; value: string }[] | null;
    related_request_id: string;
    related_crs_id: number | null;
    audience: { push?: Record<string, PushResult> } | null;
    created_at: string;
    r: { recipient_user_id: number; recipient_crs_id: number | null; recipient_name: string; recipient_role: string; delivered_at: string | null; read_at: string | null }[];
  }[];
}

export async function history(date: string): Promise<HistoryRow[]> {
  return (await sentOn(date)).flatMap((n) =>
    n.r.map((p) => ({
      id: Number(n.id),
      crsId: p.recipient_crs_id,
      userId: Number(p.recipient_user_id),
      name: p.recipient_name,
      role: p.recipient_role,
      at: n.created_at,
      kind: kindOfKey(n.related_request_id),
      title: n.title,
      message: n.message,
      pending: (n.details ?? []).filter((x) => x.label !== 'Holiday'),
      push: n.audience?.push?.[String(p.recipient_user_id)] ?? null,
      deliveredAt: p.delivered_at,
      readAt: p.read_at,
    })),
  );
}

export async function runsOn(date: string): Promise<RunRecord[]> {
  const { data, error } = await table().select('data').eq('scope', SCOPE).like('store_key', `run:${date}:%`);
  if (error) throw error;
  return (data ?? []).map((r) => r.data as RunRecord).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/**
 * A phone reported a reminder. `delivered` when it was shown, `opened` when the
 * person tapped it — only that counts as read. First time wins, as everywhere.
 */
export async function noteReceipt(notificationId: number, userId: number, event: 'delivered' | 'opened'): Promise<void> {
  const db = supabaseAdmin();
  const now = new Date().toISOString();
  const mine = () => db.from('notification_recipients');
  const first = async (patch: Record<string, unknown>, column: string) => {
    const { error } = await mine().update(patch).eq('notification_id', notificationId).eq('recipient_user_id', userId).is(column, null);
    if (error) throw error;
  };
  await first({ delivered_at: now }, 'delivered_at');
  if (event === 'opened') {
    await first({ opened_at: now }, 'opened_at');
    await first({ read_at: now, is_read: true }, 'read_at');
  }
}

// ── The agent's outside world ───────────────────────────────────────────────

export function liveDeps(): Deps {
  return {
    now: () => new Date(),
    settings: async () => (await loadSettings()).settings,
    stores: reminderStores,
    staff: shopStaff,
    devices: allDevices,
    forgetDevice: (key) => removeDevice(key),
    async claimRun(key, fresh, takeOver) {
      const r = await row(SCOPE, key);
      const next = r ? takeOver(r.data as RunRecord) : fresh;
      if (!next) return null;
      return (await write(SCOPE, key, next, r?.version ?? null, AGENT)) ? next : null;
    },
    async saveRun(key, run) {
      for (let i = 0; i < 3; i++) {
        const r = await row(SCOPE, key);
        if (await write(SCOPE, key, run, r?.version ?? null, AGENT)) return;
      }
      throw new Error('run record: still conflicting');
    },
    existing: async (date): Promise<Existing[]> =>
      (await sentOn(date)).map((n) => ({ notificationId: Number(n.id), requestId: n.related_request_id, userIds: n.r.map((p) => Number(p.recipient_user_id)), push: n.audience?.push ?? {} })),
    create: (n) =>
      notifyEntryReminder({
        requestId: n.requestId,
        crsId: n.crsId,
        title: n.text.title,
        message: n.text.message,
        details: n.text.details,
        link: n.text.link,
        people: n.people.map((p) => ({ ...p, active: true })),
      }),
    async savePush(notificationId, push) {
      const { error } = await supabaseAdmin().from('notifications').update({ audience: { mode: 'reminder', push } }).eq('id', notificationId);
      if (error) throw error;
    },
    push: sendPush,
    token: receiptToken,
  };
}
