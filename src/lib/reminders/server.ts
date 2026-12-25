/**
 * The reminder agent's work: is a reminder due, who owes what, tell them once.
 *
 * It runs with no browser open. A scheduler calls /api/reminders/tick every
 * five minutes; nearly every call finds nothing due and stops after one read.
 *
 * ONCE PER PERSON PER SLOT, three ways:
 *   1. The slot's run record (`run:<date>:<slot>`) is claimed under the
 *      table's primary key, so two calls at once cannot both send.
 *   2. Each shop's notification carries `<date>:<slot>:<crs>`; a run picked up
 *      again after a crash or a failure skips every shop already told.
 *   3. On the phone, a reminder replaces the one before it.
 * What failed for a passing reason (the network, the database) leaves the run
 * open, and the next call finishes only that part.
 *
 * The database and the push service come in as `Deps`, so
 * tools/verify-reminders.mjs runs this file against memory.
 */
import {
  checkShop,
  dueSlot,
  istNow,
  manualText,
  readSettings,
  reminderText,
  requestKey,
  type HistoryRow,
  type Kind,
  type PushResult,
  type ReminderSettings,
  type ReminderStores,
  type ReminderText,
} from './core';
import type { PushPayload, PushSub, SendResult } from './push';

export type Person = { id: number; fullName: string; role: string; crsId: number };
export type Device = { key: string; userId: number; sub: PushSub };

/** A shop's reminder already in the database, for a run being picked up again. */
export type Existing = { notificationId: number; requestId: string; userIds: number[]; push: Record<string, PushResult> };

export type RunRecord = {
  state: 'running' | 'retry' | 'done' | 'failed';
  date: string;
  kind: Kind;
  startedAt: string;
  finishedAt?: string;
  attempts: number;
  /** Shops reminded, people addressed, phones reached, shops with nothing pending. */
  shops: number;
  people: number;
  sent: number;
  failed: number;
  complete: number;
  note?: string;
};

export type Deps = {
  now: () => Date;
  settings: () => Promise<unknown>;
  stores: () => Promise<ReminderStores>;
  /** Active Bill Clerks and Packers with a shop. */
  staff: () => Promise<Person[]>;
  devices: () => Promise<Device[]>;
  forgetDevice: (key: string) => Promise<void>;
  /** Take the run, or null when someone else has it or it is finished. */
  claimRun: (key: string, fresh: RunRecord, takeOver: (cur: RunRecord) => RunRecord | null) => Promise<RunRecord | null>;
  saveRun: (key: string, run: RunRecord) => Promise<void>;
  existing: (date: string) => Promise<Existing[]>;
  create: (n: { requestId: string; crsId: number; text: ReminderText; people: Person[] }) => Promise<number>;
  savePush: (notificationId: number, push: Record<string, PushResult>) => Promise<void>;
  push: (sub: PushSub, payload: PushPayload, opts: { ttl: number; topic: string }) => Promise<SendResult>;
  token: (notificationId: number, userId: number) => string;
};

/** Longer than the route may run (60 s): a run this old was cut off, not slow. */
const STALE_MS = 3 * 60_000;
const MAX_ATTEMPTS = 6;

/** Run `fn` over `items`, a few at a time. */
async function pool<T>(items: T[], size: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

type Job = { crsId: number; text: ReminderText; requestId: string; people: Person[] };

async function deliver(d: Deps, jobs: Job[], date: string, run: RunRecord): Promise<boolean> {
  const [devices, already] = await Promise.all([d.devices(), d.existing(date)]);
  const done = new Map(already.map((e) => [e.requestId, e]));
  const byUser = new Map<number, Device[]>();
  for (const x of devices) byUser.set(x.userId, [...(byUser.get(x.userId) ?? []), x]);
  // Kept for a phone that is off until the end of the day in India, and no longer.
  const ttl = Math.max(600, (24 * 60 - istNow(d.now()).minutes) * 60);

  let clean = true;
  await pool(jobs, 5, async (job) => {
    try {
      const had = done.get(job.requestId);
      // Said once on a holiday: a later slot finds it already told.
      if (had && job.text.kind === 'done' && Object.keys(had.push).length && !Object.values(had.push).includes('failed')) return;
      const id = had?.notificationId ?? (await d.create({ requestId: job.requestId, crsId: job.crsId, text: job.text, people: job.people }));
      const addressed = had ? job.people.filter((p) => had.userIds.includes(p.id)) : job.people;
      const push: Record<string, PushResult> = { ...had?.push };
      let moved = false;
      for (const p of addressed) {
        if (push[p.id] === 'sent' || push[p.id] === 'no-device') continue;
        const results: SendResult[] = [];
        for (const dev of byUser.get(p.id) ?? []) {
          const r = await d.push(
            dev.sub,
            { title: job.text.title, body: job.text.message, url: job.text.link, tag: 'crs-reminder', notificationId: id, userId: p.id, token: d.token(id, p.id) },
            { ttl, topic: job.text.kind === 'manual' ? 'crs-manual' : 'crs-reminder' },
          );
          if (r === 'gone') await d.forgetDevice(dev.key).catch(() => undefined);
          results.push(r);
        }
        push[p.id] = results.includes('sent') ? 'sent' : results.includes('failed') ? 'failed' : 'no-device';
        if (push[p.id] === 'failed') clean = false;
        moved = true;
      }
      if (moved) await d.savePush(id, push);
      run.shops++;
      run.people += addressed.length;
      run.sent += addressed.filter((p) => push[p.id] === 'sent').length;
      run.failed += addressed.filter((p) => push[p.id] === 'failed').length;
    } catch (e) {
      clean = false;
      run.note = 'Some shops could not be reminded.';
      console.error(`[reminders] CRS ${job.crsId} not reminded:`, e instanceof Error ? e.message : ((e as { message?: string })?.message ?? e));
    }
  });
  return clean;
}

const freshRun = (date: string, kind: Kind, at: string): RunRecord => ({ state: 'running', date, kind, startedAt: at, attempts: 1, shops: 0, people: 0, sent: 0, failed: 0, complete: 0 });

/** Another call's run: take it over when it was cut off or left something unfinished. */
const takeOver = (nowMs: number) => (cur: RunRecord): RunRecord | null => {
  if (cur.state === 'done' || cur.state === 'failed') return null;
  if (cur.state === 'running' && nowMs - Date.parse(cur.startedAt) < STALE_MS) return null;
  if (cur.attempts >= MAX_ATTEMPTS) return null;
  return { ...freshRun(cur.date, cur.kind, new Date(nowMs).toISOString()), attempts: cur.attempts + 1 };
};

async function finish(d: Deps, key: string, run: RunRecord, clean: boolean): Promise<RunRecord> {
  run.state = clean ? 'done' : run.attempts >= MAX_ATTEMPTS ? 'failed' : 'retry';
  run.finishedAt = d.now().toISOString();
  await d.saveRun(key, run);
  return run;
}

/** Shops with someone to tell, in the administrator's list. */
function shopsOf(staff: Person[], settings: ReminderSettings): Map<number, Person[]> {
  const off = new Set(settings.shopsOff);
  const by = new Map<number, Person[]>();
  for (const p of staff) if (!off.has(p.crsId)) by.set(p.crsId, [...(by.get(p.crsId) ?? []), p]);
  return by;
}

export type TickResult = { ran: false; why: 'off' | 'not-due' | 'taken' } | { ran: true; run: RunRecord };

/** One wake-up of the scheduler. */
export async function tick(d: Deps): Promise<TickResult> {
  const settings = readSettings(await d.settings());
  if (!settings.enabled) return { ran: false, why: 'off' };
  const at = d.now();
  const now = istNow(at);
  const slot = dueSlot(settings, now);
  if (!slot) return { ran: false, why: 'not-due' };

  const key = `run:${now.date}:${slot}`;
  const run = await d.claimRun(key, freshRun(now.date, slot, at.toISOString()), takeOver(at.getTime()));
  if (!run) return { ran: false, why: 'taken' };

  try {
    const [stores, staff] = await Promise.all([d.stores(), d.staff()]);
    const jobs: Job[] = [];
    for (const [crsId, people] of shopsOf(staff, settings)) {
      const text = reminderText(settings, slot, checkShop(stores, settings, crsId, now.date));
      if (text?.kind !== slot) run.complete++;
      // `done` has the day's key, not the slot's: said once on a holiday, not three times.
      if (text) jobs.push({ crsId, text, requestId: requestKey(now.date, text.kind, crsId), people });
    }
    // Finished since the first attempt? Shops already told stay told; nothing new is sent to them.
    return { ran: true, run: await finish(d, key, run, await deliver(d, jobs, now.date, run)) };
  } catch (e) {
    run.note = 'The check could not be completed.';
    console.error('[reminders] run failed:', e instanceof Error ? e.message : ((e as { message?: string })?.message ?? e));
    return { ran: true, run: await finish(d, key, run, false) };
  }
}

export type ManualInput = { id: string; crsIds: number[]; message: string; pendingOnly: boolean };

/** An administrator's extra reminder. `id` is the form's own, so a double press or a resend is one reminder. */
export async function sendManual(d: Deps, input: ManualInput): Promise<{ run: RunRecord | null; skipped: number }> {
  const at = d.now();
  const { date } = istNow(at);
  const settings = readSettings(await d.settings());
  const [stores, staff] = await Promise.all([d.stores(), d.staff()]);
  const want = new Set(input.crsIds);
  const jobs: Job[] = [];
  let skipped = 0;
  for (const crsId of want) {
    const people = staff.filter((p) => p.crsId === crsId);
    const c = checkShop(stores, settings, crsId, date);
    if (!people.length || (input.pendingOnly && !c.pending.length)) {
      skipped++;
      continue;
    }
    jobs.push({ crsId, text: manualText(input.message, c), requestId: requestKey(date, 'manual', crsId, input.id), people });
  }
  if (!jobs.length) return { run: null, skipped };
  const key = `run:${date}:manual-${input.id}`;
  const run = await d.claimRun(key, freshRun(date, 'manual', at.toISOString()), takeOver(at.getTime()));
  if (!run) return { run: null, skipped: 0 };
  const clean = await deliver(d, jobs, date, run);
  await finish(d, key, run, clean);
  // Nothing calls a manual run again: say what happened rather than "will retry".
  return { run, skipped };
}

export type { HistoryRow };
