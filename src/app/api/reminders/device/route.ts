/**
 * This person's phone, for reminders. The person is always the session's.
 *
 * GET                    → the public key to register with
 * POST { subscription }  → turn on
 * DELETE { endpoint }    → turn off
 */
import { guard, failure, reply } from '@/lib/reminders/routeKit';
import { parseSubscription, vapidKeys } from '@/lib/reminders/push';
import { removeMyDevice, saveDevice } from '@/lib/reminders/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const g = await guard(false);
  if (g.no) return g.no;
  try {
    return reply({ publicKey: vapidKeys().publicKey });
  } catch (e) {
    return failure('read the reminder key', e);
  }
}

export async function POST(req: Request) {
  const g = await guard(false);
  if (g.no) return g.no;
  const sub = parseSubscription(((await req.json().catch(() => null)) as { subscription?: unknown } | null)?.subscription);
  if (!sub) return reply({ error: 'This browser gave an address reminders cannot be sent to.' }, 400);
  try {
    await saveDevice(g.s.userId, sub, g.s.username);
    return reply({ ok: true });
  } catch (e) {
    return failure('turn on reminders for this phone', e);
  }
}

export async function DELETE(req: Request) {
  const g = await guard(false);
  if (g.no) return g.no;
  const endpoint = String(((await req.json().catch(() => null)) as { endpoint?: unknown } | null)?.endpoint ?? '');
  try {
    if (endpoint) await removeMyDevice(endpoint, g.s.userId);
    return reply({ ok: true });
  } catch (e) {
    return failure('turn off reminders for this phone', e);
  }
}
