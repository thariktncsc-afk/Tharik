/**
 * The daily entry reminder agent — its rules, with no database and no network.
 *
 * Three times a day (IST) every shop is checked against what the database
 * actually holds, and only a shop with something pending is reminded. The
 * schedule, wording and sections are the administrator's (`ReminderSettings`).
 *
 * WHAT COUNTS AS PENDING is worked out per shop, from how that shop works:
 *   - A shop keys its month BY DAY or BY MONTH (monthProjection.ts), never
 *     both. A shop keyed by month is never told a day sheet is missing; it is
 *     told when a month has not been closed.
 *   - A holiday (engine/holidays.ts, the one holiday engine) is not a missed
 *     day, so today's sheet is not asked for on one. Earlier working days are.
 *   - Card Details, Allotment and the month-close are done at the month's end,
 *     so they are asked for from `monthFromDay`, and for last month until done.
 *   - A receipt exists only when the godown delivers, so nothing can say one
 *     is missing on a given day: it is asked for only when a whole month has
 *     none by `receiptFromDay`.
 */
import { holidayOn, type GovtHolidayMap } from '@/lib/engine/holidays';
import { isDailyEntry } from '@/lib/engine/entryDates';
import { lastDayOfMonth, projectionKey } from '@/lib/engine/monthProjection';

export const SLOTS = ['morning', 'afternoon', 'evening'] as const;
export type Slot = (typeof SLOTS)[number];
export const SLOT_LABEL: Record<Slot, string> = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' };

export const SECTIONS = ['daily', 'receipt', 'monthly', 'cards', 'allotment', 'gunny'] as const;
export type Section = (typeof SECTIONS)[number];
export const SECTION_LABEL: Record<Section, string> = {
  daily: 'Daily Sales',
  receipt: 'Receipt',
  monthly: 'Monthly Sales',
  cards: 'Card Details',
  allotment: 'Allotment',
  gunny: 'Gunny Stock',
};
const SECTION_LINK: Record<Section, string> = {
  daily: '/daily-entry',
  receipt: '/receipt',
  monthly: '/monthly-entry',
  cards: '/monthly-entry',
  allotment: '/monthly-entry',
  gunny: '/monthly-entry',
};

export type ReminderSettings = {
  enabled: boolean;
  slots: Record<Slot, { time: string; message: string }>;
  holidayEnabled: boolean;
  holidayMessage: string;
  doneMessage: string;
  sections: Record<Section, boolean>;
  /** How many days before today a missing day sheet is still asked for. */
  dailyBackDays: number;
  receiptFromDay: number;
  monthFromDay: number;
  /** Shops the administrator switched off. */
  shopsOff: number[];
};

export const DEFAULTS: ReminderSettings = {
  enabled: true,
  slots: {
    morning: {
      time: '09:00',
      message: "Good Morning! Please complete today's Daily Sales and other required entries for your CRS shop. Make sure all entries are saved on time.",
    },
    afternoon: {
      time: '14:30',
      message: 'Reminder! Your CRS shop may have pending entries for today. Please check and complete all required entries.',
    },
    evening: {
      time: '18:00',
      message: 'Final Reminder! Please complete and save all pending entries for today. Ensure your CRS records are updated before the end of the day.',
    },
  },
  holidayEnabled: true,
  holidayMessage:
    'Today is a holiday for your CRS shop. However, some entries are still pending. If any entries need to be completed, please log in and update them.',
  doneMessage: 'Today is a holiday for your CRS shop. All required entries are completed. Thank you.',
  sections: { daily: true, receipt: true, monthly: true, cards: true, allotment: true, gunny: false },
  dailyBackDays: 7,
  receiptFromDay: 15,
  monthFromDay: 25,
  shopsOff: [],
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Stored settings over the defaults: anything missing or unusable falls back. */
export function readSettings(raw: unknown): ReminderSettings {
  const r = isObj(raw) ? raw : {};
  const text = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d);
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const int = (v: unknown, lo: number, hi: number, d: number) => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : d);
  const slots = isObj(r.slots) ? r.slots : {};
  const sections = isObj(r.sections) ? r.sections : {};
  return {
    enabled: bool(r.enabled, DEFAULTS.enabled),
    slots: Object.fromEntries(
      SLOTS.map((s) => {
        const v = isObj(slots[s]) ? slots[s] : {};
        return [s, { time: TIME.test(String(v.time)) ? String(v.time) : DEFAULTS.slots[s].time, message: text(v.message, DEFAULTS.slots[s].message) }];
      }),
    ) as ReminderSettings['slots'],
    holidayEnabled: bool(r.holidayEnabled, DEFAULTS.holidayEnabled),
    holidayMessage: text(r.holidayMessage, DEFAULTS.holidayMessage),
    doneMessage: text(r.doneMessage, DEFAULTS.doneMessage),
    sections: Object.fromEntries(SECTIONS.map((s) => [s, bool(sections[s], DEFAULTS.sections[s])])) as ReminderSettings['sections'],
    dailyBackDays: int(r.dailyBackDays, 0, 31, DEFAULTS.dailyBackDays),
    receiptFromDay: int(r.receiptFromDay, 1, 31, DEFAULTS.receiptFromDay),
    monthFromDay: int(r.monthFromDay, 1, 31, DEFAULTS.monthFromDay),
    shopsOff: [...new Set((Array.isArray(r.shopsOff) ? r.shopsOff : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b),
  };
}

const MAX_MESSAGE = 400;

/** What is wrong with settings an administrator posted, in words; [] when they can be saved. */
export function settingsProblems(raw: unknown): string[] {
  if (!isObj(raw)) return ['Nothing to save.'];
  const out: string[] = [];
  const slots = isObj(raw.slots) ? raw.slots : {};
  for (const s of SLOTS) {
    const v = isObj(slots[s]) ? slots[s] : {};
    const t = String(v.time ?? '');
    if (!TIME.test(t)) out.push(`${SLOT_LABEL[s]}: choose a time.`);
    // The scheduler wakes every five minutes; 9:03 would really mean 9:05.
    else if (minutesOf(t) % 5) out.push(`${SLOT_LABEL[s]}: choose a time in steps of 5 minutes.`);
  }
  if (!out.length) {
    const [a, b, c] = SLOTS.map((s) => minutesOf(String((slots[s] as { time: string }).time)));
    if (!(a < b && b < c)) out.push('The times must run Morning, then Afternoon, then Evening.');
  }
  const texts: [string, unknown][] = [
    ...SLOTS.map((s) => [`${SLOT_LABEL[s]} message`, (slots[s] as { message?: unknown } | undefined)?.message] as [string, unknown]),
    ['Holiday message', raw.holidayMessage],
    ['Completed message', raw.doneMessage],
  ];
  for (const [label, v] of texts) {
    if (typeof v !== 'string' || !v.trim()) out.push(`${label}: cannot be empty.`);
    else if (v.trim().length > MAX_MESSAGE) out.push(`${label}: at most ${MAX_MESSAGE} characters.`);
  }
  const days: [string, unknown, number][] = [
    ['Missed days to look back', raw.dailyBackDays, 0],
    ['Receipt from day', raw.receiptFromDay, 1],
    ['Month-end sections from day', raw.monthFromDay, 1],
  ];
  for (const [label, v, lo] of days) if (!Number.isInteger(v) || (v as number) < lo || (v as number) > 31) out.push(`${label}: a whole number from ${lo} to 31.`);
  return out;
}

// ── India's clock ───────────────────────────────────────────────────────────

export type IstNow = { date: string; minutes: number };

/** The date and minute of day in India, whatever zone the server runs in. India has no daylight saving. */
export function istNow(at: Date): IstNow {
  const t = new Date(at.getTime() + 330 * 60_000);
  return { date: t.toISOString().slice(0, 10), minutes: t.getUTCHours() * 60 + t.getUTCMinutes() };
}

/** A calendar date as the holiday engine reads it (local getters), in any server zone. */
const localDate = (iso: string) => new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));

export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** A reminder is still sent this long after its time — a restart or a late scheduler — and not after. */
export const CATCH_UP_MINUTES = 120;

/** The slot whose time has come: at or after its time, before the next one, within the catch-up. */
export function dueSlot(settings: ReminderSettings, now: IstNow): Slot | null {
  let due: Slot | null = null;
  for (const s of SLOTS) if (now.minutes >= minutesOf(settings.slots[s].time)) due = s;
  return due && now.minutes < minutesOf(settings.slots[due].time) + CATCH_UP_MINUTES ? due : null;
}

// ── What is pending ─────────────────────────────────────────────────────────

/** The stores the check reads, as crs_state holds them. */
export type ReminderStores = {
  entryStore?: Record<string, unknown>;
  receiptStore?: { crsId?: unknown; date?: unknown; type?: unknown }[];
  meManualStore?: Record<string, { a?: Record<string, unknown> }>;
  meCardConfirmed?: Record<string, unknown>;
  meAllotConfirmed?: Record<string, unknown>;
  meGunnyStore?: Record<string, unknown>;
  __holidays?: GovtHolidayMap;
  __stockInit?: Record<string, { date?: string }>;
};
export const STORE_KEYS = [
  'entryStore', 'receiptStore', 'meManualStore', 'meCardConfirmed', 'meAllotConfirmed', 'meGunnyStore', '__holidays', '__stockInit',
] as const;

export type Pending = { section: Section; text: string };

const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
type Ym = { y: number; m: number };
const ymOf = (iso: string): Ym => ({ y: Number(iso.slice(0, 4)), m: Number(iso.slice(5, 7)) });
const prevYm = ({ y, m }: Ym): Ym => (m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 });
const monthKey = (crs: number, { y, m }: Ym) => `${crs}_${m}_${y}`;
const isoMonth = ({ y, m }: Ym) => `${y}-${String(m).padStart(2, '0')}`;
const monthName = ({ y, m }: Ym) => `${MONTHS[m]} ${y}`;
const dmy = (iso: string) => iso.split('-').reverse().join('-');

function hasDailyEntryIn(st: ReminderStores, crs: number, ym: Ym): boolean {
  const last = Number(lastDayOfMonth(ym.m, ym.y).slice(8));
  for (let d = 1; d <= last; d++) if (isDailyEntry(st.entryStore?.[`${crs}_${isoMonth(ym)}-${String(d).padStart(2, '0')}`])) return true;
  return false;
}
const isClosed = (st: ReminderStores, crs: number, { y, m }: Ym) => !!(st.entryStore?.[projectionKey(crs, m, y)] as { __projection?: unknown } | undefined)?.__projection;

/** Month rows keyed by hand. Empty Card+Box / Polythene Bag alone come from Gunny's Save, not from keying a month. */
const hasManualMonth = (st: ReminderStores, crs: number, ym: Ym) =>
  Object.keys(st.meManualStore?.[monthKey(crs, ym)]?.a ?? {}).some((id) => id !== 'EMPTY_BAG' && id !== 'EMPTY_BOX');

/**
 * Does this shop key by day or by month? Its own latest month says: any real
 * day sheet → by day; a closed or hand-keyed month → by month. A shop with
 * nothing in the last four months is taken as keyed by day.
 */
export function keyingMode(st: ReminderStores, crs: number, ym: Ym): 'day' | 'month' {
  let at = ym;
  for (let i = 0; i < 4; i++) {
    if (hasDailyEntryIn(st, crs, at)) return 'day';
    if (isClosed(st, crs, at) || hasManualMonth(st, crs, at)) return 'month';
    at = prevYm(at);
  }
  return 'day';
}

export type ShopCheck = { crsId: number; holiday: string | null; pending: Pending[] };

/** Everything this shop still has to do as of `today`, by the sections switched on. */
export function checkShop(st: ReminderStores, settings: ReminderSettings, crs: number, today: string): ShopCheck {
  const on = settings.sections;
  const pending: Pending[] = [];
  const cur = ymOf(today);
  const prev = prevYm(cur);
  const day = Number(today.slice(8));
  const holiday = holidayOn(localDate(today), st.__holidays);
  const started = st.__stockInit?.[String(crs)]?.date ?? null;
  // Last month is only owed by a shop that was already running in it.
  const prevOwed = !!started && started <= lastDayOfMonth(prev.m, prev.y);
  const mode = keyingMode(st, crs, cur);

  if (on.daily && mode === 'day') {
    const missing: string[] = [];
    for (let back = settings.dailyBackDays; back >= 0; back--) {
      const d = addDays(today, -back);
      if (back > 0 && (!started || d < started)) continue; // before the shop's first day nothing was due
      if (holidayOn(localDate(d), st.__holidays)) continue;
      if (!isDailyEntry(st.entryStore?.[`${crs}_${d}`])) missing.push(d);
    }
    if (missing.length) {
      const shown = missing.slice(-4).reverse().map((d) => (d === today ? `today (${dmy(d)})` : dmy(d)));
      const more = missing.length - shown.length;
      pending.push({ section: 'daily', text: `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}` });
    }
  }

  if (on.receipt && started && day >= settings.receiptFromDay) {
    // An advance taken last month is this month's stock.
    const got = (st.receiptStore ?? []).some(
      (r) =>
        Number(r?.crsId) === crs &&
        (String(r.date ?? '').startsWith(isoMonth(cur)) || (r.type === 'advance' && String(r.date ?? '').startsWith(isoMonth(prev)))),
    );
    if (!got) pending.push({ section: 'receipt', text: `none entered for ${monthName(cur)}` });
  }

  const monthly = (section: Section, done: (ym: Ym) => boolean, applies: (ym: Ym) => boolean = () => true) => {
    if (!on[section]) return;
    const owed = [...(prevOwed && applies(prev) && !done(prev) ? [prev] : []), ...(day >= settings.monthFromDay && applies(cur) && !done(cur) ? [cur] : [])];
    if (owed.length) pending.push({ section, text: owed.map(monthName).join(', ') });
  };
  monthly('monthly', (ym) => isClosed(st, crs, ym), (ym) => keyingMode(st, crs, ym) === 'month');
  monthly('cards', (ym) => !!st.meCardConfirmed?.[monthKey(crs, ym)]);
  monthly('allotment', (ym) => !!st.meAllotConfirmed?.[monthKey(crs, ym)]);
  monthly('gunny', (ym) => !!st.meGunnyStore?.[monthKey(crs, ym)]);

  return { crsId: crs, holiday: holiday?.name ?? null, pending };
}

// ── What is said ────────────────────────────────────────────────────────────

export type Kind = Slot | 'done' | 'manual';
export const KIND_LABEL: Record<Kind, string> = { ...SLOT_LABEL, done: 'Holiday – all completed', manual: 'Manual' };

export type ReminderText = { kind: Kind; title: string; message: string; details: { label: string; value: string }[]; link: string };

const pendingLine = (p: Pending[]) => p.map((x) => `${SECTION_LABEL[x.section]}: ${x.text}`).join('; ');

/** The words for one shop at one slot, or null when nothing should be sent. */
export function reminderText(settings: ReminderSettings, slot: Slot, c: ShopCheck): ReminderText | null {
  if (c.holiday && !settings.holidayEnabled) return null;
  if (!c.pending.length) {
    // Complete on a working day: silence. On a holiday: once that day (the caller's one-per-day key).
    if (!c.holiday) return null;
    return { kind: 'done', title: `CRS ${c.crsId} – All Entries Completed`, message: settings.doneMessage, details: [{ label: 'Holiday', value: c.holiday }], link: '/dashboard' };
  }
  return {
    kind: slot,
    title: c.holiday ? `CRS ${c.crsId} – Holiday Reminder` : `CRS ${c.crsId} – ${slot === 'evening' ? 'Final' : SLOT_LABEL[slot]} Reminder`,
    message: `${c.holiday ? settings.holidayMessage : settings.slots[slot].message}\nPending: ${pendingLine(c.pending)}.`,
    details: [...(c.holiday ? [{ label: 'Holiday', value: c.holiday }] : []), ...c.pending.map((p) => ({ label: SECTION_LABEL[p.section], value: p.text }))],
    link: SECTION_LINK[c.pending[0].section],
  };
}

/** An administrator's extra reminder: their own words, with what the shop still owes. */
export function manualText(message: string, c: ShopCheck): ReminderText {
  return {
    kind: 'manual',
    title: `CRS ${c.crsId} – Reminder from Admin`,
    message: c.pending.length ? `${message}\nPending: ${pendingLine(c.pending)}.` : message,
    details: c.pending.map((p) => ({ label: SECTION_LABEL[p.section], value: p.text })),
    link: c.pending.length ? SECTION_LINK[c.pending[0].section] : '/dashboard',
  };
}

// ── History ─────────────────────────────────────────────────────────────────

/** `<date>:<kind>:<crs>`; a manual one carries its own id so two presses are one, two reminders two. */
export const requestKey = (date: string, kind: Kind, crs: number, manualId = '') => (kind === 'manual' ? `${date}:manual:${manualId}:${crs}` : `${date}:${kind}:${crs}`);
export const kindOfKey = (key: string): Kind => (key.split(':')[1] as Kind) ?? 'manual';

/** What became of the push to one person's phones. */
export type PushResult = 'sent' | 'no-device' | 'failed';

export type HistoryRow = {
  id: number;
  crsId: number | null;
  userId: number;
  name: string;
  role: string;
  at: string;
  kind: Kind;
  title: string;
  message: string;
  pending: { label: string; value: string }[];
  push: PushResult | null;
  deliveredAt: string | null;
  readAt: string | null;
};

/**
 * Delivery in words. "Delivered" only when a phone or an open screen said it
 * arrived; the push service accepting it is "sent", which a switched-off phone
 * can leave standing for hours.
 */
export function deliveryLabel(r: Pick<HistoryRow, 'push' | 'deliveredAt'>): { text: string; tone: 'ok' | 'wait' | 'bad' } {
  if (r.deliveredAt) return { text: 'Delivered', tone: 'ok' };
  if (r.push === 'sent') return { text: 'Sent, not yet received', tone: 'wait' };
  if (r.push === 'failed') return { text: 'Phone alert failed', tone: 'bad' };
  if (r.push === 'no-device') return { text: 'No phone turned on', tone: 'bad' };
  return { text: 'Waiting', tone: 'wait' };
}
