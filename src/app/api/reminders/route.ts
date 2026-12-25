/**
 * Reminder Agent settings (administrators only).
 *
 * GET → the settings, the shops with their staff and whether each person's
 *       phone is turned on, the scheduler's last call, and the SQL that installs it.
 * PUT { settings, version } → save over exactly the version that was shown.
 */
import { guard, failure, reply } from '@/lib/reminders/routeKit';
import { SECTIONS, SECTION_LABEL, SLOTS, SLOT_LABEL, readSettings, settingsProblems, type ReminderSettings } from '@/lib/reminders/core';
import { allDevices, lastBeat, loadSettings, saveSettings, shopStaff } from '@/lib/reminders/store';
import { scheduleKey } from '@/lib/reminders/push';
import { recordActivity } from '@/lib/activityLog/server';
import type { Change } from '@/lib/activityLog/core';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Supabase's own scheduler calls the live site every five minutes. Running it again replaces the old one. */
const setupSql = (origin: string) => `create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('tncsc-entry-reminders', '*/5 * * * *', $$
  select net.http_get(
    url := '${origin}/api/reminders/tick?src=supabase',
    headers := jsonb_build_object('Authorization', 'Bearer ${scheduleKey()}'),
    timeout_milliseconds := 55000
  );
$$);`;

export async function GET(req: Request) {
  const g = await guard(true);
  if (g.no) return g.no;
  try {
    const [{ settings, version }, staff, devices, beat] = await Promise.all([loadSettings(), shopStaff(), allDevices(), lastBeat()]);
    const phones = new Map<number, number>();
    for (const d of devices) phones.set(d.userId, (phones.get(d.userId) ?? 0) + 1);
    const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? '';
    const local = /^(localhost|127\.|\[::1\])/.test(host);
    return reply({
      settings,
      version,
      staff: staff.map((p) => ({ ...p, phones: phones.get(p.id) ?? 0 })),
      beat,
      // The address must be the live site's: Supabase cannot reach a computer's localhost.
      setupSql: local || !/^[\w.-]+(:\d+)?$/.test(host) ? null : setupSql(`https://${host}`),
    });
  } catch (e) {
    return failure('read the reminder settings', e);
  }
}

const onOff = (b: boolean) => (b ? 'ON' : 'OFF');
function changesOf(a: ReminderSettings, b: ReminderSettings): Change[] {
  const out: Change[] = [];
  const add = (label: string, before: string, after: string) => before !== after && out.push({ label, before, after });
  add('Reminder agent', onOff(a.enabled), onOff(b.enabled));
  for (const s of SLOTS) {
    add(`${SLOT_LABEL[s]} time`, a.slots[s].time, b.slots[s].time);
    add(`${SLOT_LABEL[s]} message`, a.slots[s].message, b.slots[s].message);
  }
  add('Holiday reminders', onOff(a.holidayEnabled), onOff(b.holidayEnabled));
  add('Holiday message', a.holidayMessage, b.holidayMessage);
  add('Completed message', a.doneMessage, b.doneMessage);
  for (const s of SECTIONS) add(`${SECTION_LABEL[s]} checked`, onOff(a.sections[s]), onOff(b.sections[s]));
  add('Missed days to look back', String(a.dailyBackDays), String(b.dailyBackDays));
  add('Receipt from day', String(a.receiptFromDay), String(b.receiptFromDay));
  add('Month-end sections from day', String(a.monthFromDay), String(b.monthFromDay));
  const shops = (l: number[]) => l.map((n) => `CRS ${n}`).join(', ') || 'none';
  add('Shops switched off', shops(a.shopsOff), shops(b.shopsOff));
  return out;
}

export async function PUT(req: Request) {
  const g = await guard(true);
  if (g.no) return g.no;
  const body = (await req.json().catch(() => null)) as { settings?: unknown; version?: unknown } | null;
  const problems = settingsProblems(body?.settings);
  if (problems.length) return reply({ error: problems.join(' ') }, 400);
  const next = readSettings(body!.settings);
  try {
    const cur = await loadSettings();
    const stale = reply({ error: 'Another administrator changed these settings. They have been read again — please check and save once more.' }, 409);
    if (Number(body!.version) !== cur.version) return stale;
    const changes = changesOf(cur.settings, next);
    if (!changes.length) return reply({ settings: cur.settings, version: cur.version });
    if (!(await saveSettings(next, cur.version, g.s.username))) return stale;
    await recordActivity(g.s, [{ crsId: null, module: 'Reminder Agent', action: 'updated', source: 'user', recordKey: 'settings', summary: `Reminder settings changed — ${changes.map((c) => c.label).join(', ')}`, changes }]);
    return reply({ settings: next, version: cur.version + 1 });
  } catch (e) {
    return failure('save the reminder settings', e);
  }
}
