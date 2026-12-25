/** GET ?date=YYYY-MM-DD → every reminder of that day, one row per person, and the day's runs (administrators only). */
import { guard, failure, reply } from '@/lib/reminders/routeKit';
import { istNow } from '@/lib/reminders/core';
import { history, runsOn } from '@/lib/reminders/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const g = await guard(true);
  if (g.no) return g.no;
  const date = new URL(req.url).searchParams.get('date') || istNow(new Date()).date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply({ error: 'Choose a date.' }, 400);
  try {
    const [rows, runs] = await Promise.all([history(date), runsOn(date)]);
    return reply({ date, rows, runs });
  } catch (e) {
    return failure('read the reminder history', e);
  }
}
