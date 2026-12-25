/**
 * The scheduler's wake-up: Supabase's pg_cron every five minutes, with
 * Vercel's daily crons (vercel.json) half an hour after each default time in
 * case that one is not running. Whoever comes first sends; the other finds it done.
 *
 * Needs the schedule key. Nobody is signed in, and it takes nothing from the
 * caller: what is due, and to whom, is decided here.
 */
import { failure, reply } from '@/lib/reminders/routeKit';
import { supabaseConfigured } from '@/lib/supabaseAdmin';
import { scheduleAuthorised } from '@/lib/reminders/push';
import { tick } from '@/lib/reminders/server';
import { liveDeps, noteBeat } from '@/lib/reminders/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: Request) {
  if (!supabaseConfigured()) return reply({ error: 'Supabase is not configured on the server.' }, 503);
  if (!scheduleAuthorised(req.headers.get('authorization'))) return reply({ error: 'Not authorised.' }, 401);
  try {
    const source = new URL(req.url).searchParams.get('src') === 'vercel' ? 'vercel' : 'supabase';
    await noteBeat(source).catch((e) => console.error('[reminders] beat not noted:', e?.message ?? e));
    const r = await tick(liveDeps());
    return reply(r.ran ? { ran: true, kind: r.run.kind, state: r.run.state, shops: r.run.shops, sent: r.run.sent } : r);
  } catch (e) {
    return failure('run the reminders', e);
  }
}
