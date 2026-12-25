/** What the /api/reminders routes share: who is asking, and how a failure is answered. */
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { supabaseConfigured } from '@/lib/supabaseAdmin';
import { SESSION_COOKIE, decodeSession, type Session } from '@/lib/session';
import { MIGRATION_HINT, tablesMissing } from '@/lib/notify/server';

export const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** The signed-in person, or the answer to give instead. `admin`: administrators only. */
export async function guard(admin: boolean): Promise<{ s: Session; no?: undefined } | { s?: undefined; no: NextResponse }> {
  if (!supabaseConfigured()) return { no: reply({ error: 'Supabase is not configured on the server.' }, 503) };
  const s = decodeSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!s || !Number.isInteger(s.userId)) return { no: reply({ error: 'Not signed in.' }, 401) };
  if (admin && s.role !== 'ADMIN') return { no: reply({ error: 'The Reminder Agent is for administrators only.' }, 403) };
  return { s };
}

/** The detail goes to the server log; the person gets a plain sentence. */
export function failure(what: string, e: unknown): NextResponse {
  const err = e as { code?: string; message?: string };
  if (tablesMissing(err)) return reply({ error: MIGRATION_HINT }, 503);
  console.error(`[api/reminders] ${what} failed:`, err?.code ?? '', err?.message ?? e);
  return reply({ error: `Unable to ${what}. Please try again.` }, 500);
}
