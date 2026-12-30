/** POST { subscription } → one test alert to the phone that asked, to hear the sound. Nothing is recorded. `testId` comes back on the alert, so the page can tell it arrived. */
import { guard, failure, reply } from '@/lib/reminders/routeKit';
import { parseSubscription, sendPush } from '@/lib/reminders/push';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const g = await guard(false);
  if (g.no) return g.no;
  const body = (await req.json().catch(() => null)) as { subscription?: unknown; testId?: unknown } | null;
  const sub = parseSubscription(body?.subscription);
  const testId = /^[\w-]{1,40}$/.test(String(body?.testId ?? '')) ? String(body?.testId) : undefined;
  if (!sub) return reply({ error: 'Turn on reminders on this phone first.' }, 400);
  try {
    const r = await sendPush(
      sub,
      { title: 'TNCSC CRS – Test Reminder', body: 'Reminders are working on this phone. If you heard no sound, check that the phone is not in Silent Mode.', url: '/dashboard', tag: 'crs-test', testId },
      { ttl: 300, topic: 'crs-test' },
    );
    return r === 'sent' ? reply({ ok: true }) : reply({ error: 'The test alert could not be sent. Turn reminders off and on again, then retry.' }, 502);
  } catch (e) {
    return failure('send the test alert', e);
  }
}
