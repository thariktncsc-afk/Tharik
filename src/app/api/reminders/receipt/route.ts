/**
 * POST { n, u, token, event } → a phone says a reminder arrived or was tapped.
 * Sent by the service worker, usually with nobody signed in: the token, signed
 * for this one notification and person, is the authority.
 */
import { reply } from '@/lib/reminders/routeKit';
import { supabaseConfigured } from '@/lib/supabaseAdmin';
import { receiptValid } from '@/lib/reminders/push';
import { noteReceipt } from '@/lib/reminders/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!supabaseConfigured()) return reply({ ok: false }, 503);
  const b = (await req.json().catch(() => ({}))) as { n?: unknown; u?: unknown; token?: unknown; event?: unknown };
  const n = Number(b.n);
  const u = Number(b.u);
  if (!Number.isInteger(n) || !Number.isInteger(u) || (b.event !== 'delivered' && b.event !== 'opened') || !receiptValid(b.token, n, u)) return reply({ ok: false }, 403);
  try {
    await noteReceipt(n, u, b.event);
    return reply({ ok: true });
  } catch (e) {
    console.error('[api/reminders/receipt] failed:', (e as { message?: string })?.message ?? e);
    return reply({ ok: false }, 500);
  }
}
