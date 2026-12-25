/** POST { id, crsIds, message, pendingOnly } → an extra reminder now (administrators only). */
import { guard, failure, reply } from '@/lib/reminders/routeKit';
import { SHOP_IDS } from '@/lib/engine/shops';
import { sendManual } from '@/lib/reminders/server';
import { liveDeps } from '@/lib/reminders/store';
import { recordActivity } from '@/lib/activityLog/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request) {
  const g = await guard(true);
  if (g.no) return g.no;
  const b = (await req.json().catch(() => ({}))) as { id?: unknown; crsIds?: unknown; message?: unknown; pendingOnly?: unknown };
  const id = String(b.id ?? '');
  const message = String(b.message ?? '').trim();
  const crsIds = [...new Set((Array.isArray(b.crsIds) ? b.crsIds : []).map(Number))].filter((n) => SHOP_IDS.includes(n));
  if (!/^[a-z0-9-]{8,40}$/i.test(id)) return reply({ error: 'Please reload the page and try again.' }, 400);
  if (!crsIds.length) return reply({ error: 'Choose at least one CRS shop.' }, 400);
  if (!message || message.length > 400) return reply({ error: 'Type a message of up to 400 characters.' }, 400);
  try {
    const { run, skipped } = await sendManual(liveDeps(), { id, crsIds, message, pendingOnly: b.pendingOnly === true });
    if (run?.shops) {
      await recordActivity(g.s, [{ crsId: crsIds.length === 1 ? crsIds[0] : null, module: 'Reminder Agent', action: 'sent', source: 'user', recordKey: `manual:${id}`, summary: `Manual reminder sent to ${run.shops} shop${run.shops === 1 ? '' : 's'}, ${run.people} people`, changes: [{ label: 'Message', before: '', after: message }] }]);
    }
    return reply({ shops: run?.shops ?? 0, people: run?.people ?? 0, sent: run?.sent ?? 0, failed: run?.failed ?? 0, skipped, note: run?.note ?? null });
  } catch (e) {
    return failure('send the reminder', e);
  }
}
