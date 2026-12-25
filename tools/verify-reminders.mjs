/**
 * The entry reminder agent (office, 2026-12-25).
 *
 *   node tools/verify-reminders.mjs
 *
 * src/lib/reminders/core.ts (what is pending, when, in which words) and
 * server.ts (who is told, once) run against memory: no database, no network.
 */
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcUrl = pathToFileURL(join(root, 'src') + '/').href;
register(
  `data:text/javascript,${encodeURIComponent(
    `export async function resolve(s,c,n){` +
      `if(s.startsWith('@/'))return n(${JSON.stringify(srcUrl)}+s.slice(2)+'.ts',c);` +
      `if(s.startsWith('.')&&!/\\.[a-z]+$/.test(s)&&c.parentURL&&c.parentURL.endsWith('.ts'))return n(s+'.ts',c);` +
      `return n(s,c);}`,
  )}`,
  import.meta.url,
);
process.env.APP_SESSION_SECRET = 'verify-only-secret';
delete process.env.CRON_SECRET;
const imp = (p) => import(pathToFileURL(join(root, p)).href);
const C = await imp('src/lib/reminders/core.ts');
const V = await imp('src/lib/reminders/server.ts');
const P = await imp('src/lib/reminders/push.ts');
const read = (p) => readFileSync(join(root, p), 'utf8');

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) return console.log(`  ok    ${label}`);
  failures++;
  console.log(`  FAIL  ${label}${detail !== '' ? `\n        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const mute = async (fn) => {
  const e = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = e; }
};

// 9:00 AM in India is 03:30 UTC.
const ist = (date, hhmm) => new Date(`${date}T${hhmm}:00+05:30`);
const sheet = { a: { BRA: { open: 10, sales: 1 } } };
const HOLIDAYS = { 2026: [{ d: '2026-12-25', name: 'Christmas' }] };
const D = C.DEFAULTS;
/** A shop started on 1 September, with day sheets for the given December days. */
const world = (days, extra = {}) => ({
  entryStore: { '7_2026-11-30': sheet, ...Object.fromEntries(days.map((d) => [`7_2026-12-${String(d).padStart(2, '0')}`, sheet])) },
  receiptStore: [{ crsId: 7, date: '2026-12-03', type: 'regular' }],
  meCardConfirmed: { '7_11_2026': true },
  meAllotConfirmed: { '7_11_2026': true },
  __holidays: HOLIDAYS,
  __stockInit: { 7: { date: '2026-09-01' } },
  ...extra,
});
const secs = (c) => c.pending.map((p) => p.section).join(',');
const upTo = (n) => Array.from({ length: n }, (_, i) => i + 1);

console.log('\n1. India time, whatever the server zone');
{
  check('03:30 UTC is 9:00 AM', C.istNow(new Date('2026-12-22T03:30:00Z')).minutes === 540);
  check('20:00 UTC is already the next day', C.istNow(new Date('2026-12-22T20:00:00Z')).date === '2026-12-23');
  const at = (t) => C.dueSlot(D, C.istNow(ist('2026-12-22', t)));
  check('8:55 nothing, 9:00 morning', at('08:55') === null && at('09:00') === 'morning');
  check('14:30 afternoon, 18:00 evening', at('14:30') === 'afternoon' && at('18:00') === 'evening');
  check('a late scheduler still sends within two hours, not after', at('10:55') === 'morning' && at('11:00') === null && at('23:00') === null);
  const near = { ...D, slots: { ...D.slots, afternoon: { ...D.slots.afternoon, time: '10:00' } } };
  check('the next slot takes over from a late one', C.dueSlot(near, C.istNow(ist('2026-12-22', '10:05'))) === 'afternoon');
}

console.log('\n2. what is pending');
{
  const t = '2026-12-22'; // a Tuesday
  check('all saved → nothing', secs(C.checkShop(world(upTo(22)), D, 7, t)) === '');
  const c = C.checkShop(world(upTo(21)), D, 7, t);
  check('today not saved → Daily Sales, naming today', secs(c) === 'daily' && c.pending[0].text === 'today (22-12-2026)', c);
  const m = C.checkShop(world([...upTo(16), 18, 21, 22]), D, 7, t);
  check('missed working days are named; the 3rd Sunday (20th) is not missed', m.pending[0]?.text === '19-12-2026, 17-12-2026', m);
  check('look-back 0 asks for today only', secs(C.checkShop(world([...upTo(16), 22]), { ...D, dailyBackDays: 0 }, 7, t)) === '');
  const many = C.checkShop(world([]), D, 7, t);
  check('a long list is shortened', / and \d+ more$/.test(many.pending[0].text), many);
  check('an emptied sheet is not an entry', secs(C.checkShop({ ...world(upTo(21)), entryStore: { ...world(upTo(21)).entryStore, '7_2026-12-22': { a: { BRA: { open: 0 } } } } }, D, 7, t)) === 'daily');
  check('CRS 7 never reads CRS 17’s sheets', secs(C.checkShop({ ...world(upTo(21)), entryStore: { ...world(upTo(21)).entryStore, '17_2026-12-22': sheet } }, D, 7, t)) === 'daily');
  check('days before the shop started are not owed', C.checkShop({ ...world([22]), __stockInit: { 7: { date: '2026-12-22' } } }, D, 7, t).pending.length === 0);
  check('receipt: a month with none from day 15', secs(C.checkShop(world(upTo(22), { receiptStore: [] }), D, 7, t)) === 'receipt');
  check('...not before day 15', secs(C.checkShop(world(upTo(10), { receiptStore: [] }), D, 7, '2026-12-10')) === '');
  check('...an advance taken last month counts', secs(C.checkShop(world(upTo(22), { receiptStore: [{ crsId: 7, date: '2026-11-28', type: 'advance' }] }), D, 7, t)) === '');
  check('month end: Card Details and Allotment from day 25', secs(C.checkShop(world(upTo(28)), D, 7, '2026-12-28')) === 'cards,allotment');
  check('last month’s Allotment is asked for until saved', C.checkShop(world(upTo(22), { meAllotConfirmed: {} }), D, 7, t).pending[0]?.text === 'November 2026');
  check('a section switched off is not asked for', secs(C.checkShop(world(upTo(21)), { ...D, sections: { ...D.sections, daily: false } }, 7, t)) === '');
  const monthly = { ...world([]), entryStore: { '7_2026-11-30': { __projection: { source: 'monthly' }, a: {} } } };
  check('a shop keyed by month is not asked for day sheets', secs(C.checkShop(monthly, D, 7, t)) === '', C.checkShop(monthly, D, 7, t));
  check('...but for its month at month end', secs(C.checkShop(monthly, D, 7, '2026-12-28')) === 'monthly,cards,allotment');
  const open = { ...monthly, entryStore: {}, meManualStore: { '7_11_2026': { a: { BRA: {} } } } };
  check('...and for last month until it is closed', C.checkShop(open, D, 7, t).pending[0]?.text === 'November 2026');
  check('Gunny’s own Empty Bag rows do not make a shop monthly', C.keyingMode({ ...world([]), entryStore: {}, meManualStore: { '7_12_2026': { a: { EMPTY_BAG: {} } } } }, 7, { y: 2026, m: 12 }) === 'day');
}

console.log('\n3. holidays');
{
  const h = '2026-12-25';
  const late = C.checkShop(world([...upTo(23)], { meCardConfirmed: { '7_11_2026': 1, '7_12_2026': 1 }, meAllotConfirmed: { '7_11_2026': 1, '7_12_2026': 1 } }), D, 7, h);
  check('a holiday does not ask for today, but does for yesterday', late.holiday === 'Christmas' && late.pending[0]?.text === '24-12-2026', late);
  const txt = C.reminderText(D, 'morning', late);
  check('the holiday words are used, with what is pending', txt.message.startsWith(D.holidayMessage) && txt.message.includes('24-12-2026') && txt.title.includes('Holiday'));
  const clean = { ...late, pending: [] };
  check('nothing pending on a holiday → the completed message', C.reminderText(D, 'morning', clean).kind === 'done');
  check('nothing pending on a working day → silence', C.reminderText(D, 'evening', { ...clean, holiday: null }) === null);
  check('holiday reminders OFF → silence', C.reminderText({ ...D, holidayEnabled: false }, 'morning', late) === null);
  for (const [d, name] of [['2026-12-04', '1st Friday Holiday'], ['2026-12-20', '3rd Sunday Holiday']]) check(`${d} is the ${name}`, C.checkShop(world([]), D, 7, d).holiday === name);
}

console.log('\n4. the words');
{
  const c = C.checkShop(world(upTo(21), { receiptStore: [] }), D, 7, '2026-12-22');
  for (const s of C.SLOTS) {
    const t = C.reminderText(D, s, c);
    check(`${s}: the office’s message, then each pending section`, t.message.startsWith(D.slots[s].message) && t.message.includes('Daily Sales: ') && t.message.includes('Receipt: '), t);
  }
}

// ── A memory world for the agent ─────────────────────────────────────────────
const STAFF = [
  { id: 1, fullName: 'Seven BC', role: 'BC', crsId: 7 },
  { id: 2, fullName: 'Seven Packer', role: 'Packer', crsId: 7 },
  { id: 3, fullName: 'Eight BC', role: 'BC', crsId: 8 },
];
function mem(over = {}) {
  const m = { at: ist('2026-12-22', '09:00'), settings: {}, stores: world(upTo(21)), runs: new Map(), notes: [], pushes: [], forgotten: [], devices: [{ key: 'a', userId: 1, sub: 'A' }, { key: 'c', userId: 3, sub: 'C' }], pushAnswer: () => 'sent', createFails: 0, ...over };
  m.deps = {
    now: () => m.at,
    settings: async () => m.settings,
    stores: async () => m.stores,
    staff: async () => STAFF,
    devices: async () => m.devices,
    forgetDevice: async (k) => void m.forgotten.push(k),
    claimRun: async (k, fresh, takeOver) => {
      const next = m.runs.has(k) ? takeOver(structuredClone(m.runs.get(k))) : fresh;
      if (next) m.runs.set(k, structuredClone(next));
      return next;
    },
    saveRun: async (k, r) => void m.runs.set(k, structuredClone(r)),
    existing: async (date) => m.notes.filter((n) => n.requestId.startsWith(date + ':')).map((n) => ({ notificationId: n.id, requestId: n.requestId, userIds: n.people.map((p) => p.id), push: { ...n.push } })),
    create: async (n) => {
      if (m.createFails-- > 0) throw new Error('database down');
      m.notes.push({ id: m.notes.length + 1, ...n, push: {} });
      return m.notes.length;
    },
    savePush: async (id, push) => void (m.notes[id - 1].push = push),
    push: async (sub, payload, o) => {
      m.pushes.push({ sub, payload, o });
      return m.pushAnswer(sub, m.pushes.length);
    },
    token: P.receiptToken,
  };
  return m;
}

console.log('\n5. once per person per time');
{
  const m = mem();
  const r = await V.tick(m.deps);
  check('9:00 AM reminds both shops', r.ran && r.run.state === 'done' && m.notes.length === 2 && r.run.people === 3, r);
  check('each notification goes to its own shop’s staff', m.notes.every((n) => n.people.every((p) => p.crsId === n.crsId)));
  check('the phone alert goes to that person’s phone', m.pushes.length === 2 && m.pushes.find((p) => p.sub === 'A').payload.userId === 1);
  check('no phone turned on is recorded as that', m.notes.find((n) => n.crsId === 7).push[2] === 'no-device');
  await V.tick(m.deps);
  m.at = ist('2026-12-22', '09:05');
  await V.tick(m.deps);
  check('calling again sends nothing', m.notes.length === 2 && m.pushes.length === 2);
  m.at = ist('2026-12-22', '14:30');
  await V.tick(m.deps);
  m.at = ist('2026-12-22', '18:00');
  await V.tick(m.deps);
  check('three times in the day, three reminders each', m.notes.length === 6 && m.pushes.length === 6);
  check('a phone that is off keeps it until midnight only', m.pushes.at(-1).o.ttl === 6 * 3600);
  const both = mem();
  const two = await Promise.all([V.tick(both.deps), V.tick(both.deps)]);
  check('two schedulers at the same moment send once', both.notes.length === 2 && two.filter((x) => x.ran).length === 1);
}
{
  const m = mem({ stores: world(upTo(21)) });
  await V.tick(m.deps);
  m.stores = { ...world(upTo(22)), entryStore: { ...world(upTo(22)).entryStore, ...Object.fromEntries(upTo(22).map((d) => [`8_2026-12-${String(d).padStart(2, '0')}`, sheet])) } };
  m.at = ist('2026-12-22', '14:30');
  const r = await V.tick(m.deps);
  check('entries saved since the morning → no afternoon reminder', m.notes.filter((n) => n.crsId === 7).length === 1, r);
}
{
  const m = mem({ at: ist('2026-12-25', '09:00') });
  const all = Object.fromEntries([7, 8].flatMap((c) => upTo(24).map((d) => [`${c}_2026-12-${String(d).padStart(2, '0')}`, sheet])));
  const marks = { '7_11_2026': 1, '7_12_2026': 1, '8_11_2026': 1, '8_12_2026': 1 };
  m.stores = { ...world([]), entryStore: all, meCardConfirmed: marks, meAllotConfirmed: marks, receiptStore: [7, 8].map((crsId) => ({ crsId, date: '2026-12-02' })) };
  for (const t of ['09:00', '14:30', '18:00']) { m.at = ist('2026-12-25', t); await V.tick(m.deps); }
  check('a completed holiday is said once, not three times', m.notes.length === 2 && m.pushes.length === 2 && m.notes[0].text.kind === 'done', m.notes.map((n) => n.requestId));
}

console.log('\n6. failures');
await mute(async () => {
  const m = mem({ createFails: 1 });
  const r = await V.tick(m.deps);
  check('one shop failing leaves the run open and the other reminded', r.run.state === 'retry' && m.notes.length === 1);
  m.at = ist('2026-12-22', '09:05');
  const r2 = await V.tick(m.deps);
  check('the next call finishes only what is left', r2.run.state === 'done' && m.notes.length === 2 && new Set(m.notes.map((n) => n.crsId)).size === 2 && m.pushes.length === 2);

  const f = mem({ pushAnswer: (s, n) => (s === 'A' && n < 3 ? 'failed' : 'sent') });
  await V.tick(f.deps);
  f.at = ist('2026-12-22', '09:05');
  await V.tick(f.deps);
  check('a failed phone alert is tried again, the sent one is not', f.pushes.map((p) => p.sub).sort().join('') === 'AAC' && f.notes.length === 2 && f.notes.find((n) => n.crsId === 7).push[1] === 'sent');

  const g = mem({ pushAnswer: (s) => (s === 'A' ? 'gone' : 'sent') });
  await V.tick(g.deps);
  check('a phone that took the permission back is forgotten', g.forgotten.join() === 'a' && g.notes.find((n) => n.crsId === 7).push[1] === 'no-device');

  const s = mem({ stores: null });
  s.deps.stores = async () => { throw new Error('unreadable'); };
  const rs = await V.tick(s.deps);
  check('unreadable day sheets send nothing and are tried again', rs.run.state === 'retry' && !s.notes.length);

  const k = mem();
  k.runs.set('run:2026-12-22:morning', { state: 'running', date: '2026-12-22', kind: 'morning', startedAt: ist('2026-12-22', '08:59').toISOString(), attempts: 1 });
  check('a run in progress is left alone', (await V.tick(k.deps)).why === 'taken');
  k.at = ist('2026-12-22', '09:05');
  check('a run cut off by a restart is picked up', (await V.tick(k.deps)).ran && k.notes.length === 2);

  const x = mem({ pushAnswer: () => 'failed' });
  for (let i = 0; i < 12; i++) { x.at = ist('2026-12-22', `09:${String(i * 5).padStart(2, '0')}`); await V.tick(x.deps); }
  check('it gives up after a few tries', x.runs.get('run:2026-12-22:morning').state === 'failed' && x.pushes.length === 12, x.pushes.length);
});

console.log('\n7. the administrator’s switches');
{
  const off = mem({ settings: { enabled: false } });
  check('agent OFF sends nothing', (await V.tick(off.deps)).why === 'off' && !off.notes.length);
  const shop = mem({ settings: { shopsOff: [7] } });
  await V.tick(shop.deps);
  check('a shop switched off is not reminded', shop.notes.map((n) => n.crsId).join() === '8');
  const time = mem({ settings: { slots: { morning: { time: '10:00', message: 'Custom words' } } } });
  check('a changed time moves the reminder', (await V.tick(time.deps)).why === 'not-due');
  time.at = ist('2026-12-22', '10:00');
  await V.tick(time.deps);
  check('...and changed words are the ones sent', time.notes[0].text.message.startsWith('Custom words'));
  const ok = structuredClone(D);
  check('the defaults can be saved', C.settingsProblems(ok).length === 0, C.settingsProblems(ok));
  const bad = (f) => { const s = structuredClone(D); f(s); return C.settingsProblems(s).length > 0; };
  check('refused: a bad time, 9:03, times out of order, an empty or long message, a bad day', bad((s) => (s.slots.morning.time = '25:00')) && bad((s) => (s.slots.morning.time = '09:03')) && bad((s) => (s.slots.evening.time = '08:00')) && bad((s) => (s.holidayMessage = ' ')) && bad((s) => (s.doneMessage = 'x'.repeat(401))) && bad((s) => (s.monthFromDay = 0)) && bad((s) => (s.dailyBackDays = NaN)));
}

console.log('\n8. a reminder by hand');
{
  const m = mem({ at: ist('2026-12-22', '11:47') });
  m.stores.entryStore = { ...m.stores.entryStore, '7_2026-12-22': sheet };
  const input = { id: 'abcdefgh-1', crsIds: [7, 8], message: 'Please finish.', pendingOnly: true };
  const r = await V.sendManual(m.deps, input);
  check('only shops with something pending', r.run.shops === 1 && r.skipped === 1 && m.notes[0].crsId === 8);
  await V.sendManual(m.deps, input);
  check('a double press is one reminder', m.notes.length === 1);
  await V.sendManual(m.deps, { ...input, id: 'abcdefgh-2', pendingOnly: false });
  check('a second reminder is a second one, to every chosen shop', m.notes.length === 3 && C.kindOfKey(m.notes[2].requestId) === 'manual');
}

console.log('\n9. delivered is not read');
{
  const l = (push, deliveredAt = null) => C.deliveryLabel({ push, deliveredAt }).text;
  check('accepted by the push service is only "sent"', l('sent') === 'Sent, not yet received' && l('sent', 'x') === 'Delivered' && l('no-device') === 'No phone turned on' && l('failed') === 'Phone alert failed');
  const s = read('src/lib/reminders/store.ts');
  check('only an opened reminder sets the read time', /if \(event === 'opened'\) \{[^}]*opened_at[^}]*\}[^}]*read_at/s.test(s) && (s.match(/is_read: true/g) ?? []).length === 1);
}

console.log('\n10. keys and addresses');
{
  const k = P.vapidKeys();
  check('the push keys are a real pair, the same every time', Buffer.from(k.publicKey, 'base64url').length === 65 && Buffer.from(k.privateKey, 'base64url').length === 32 && P.vapidKeys().publicKey === k.publicKey);
  const t = P.receiptToken(5, 7);
  check('a receipt token is good for its own notification and person only', P.receiptValid(t, 5, 7) && !P.receiptValid(t, 5, 8) && !P.receiptValid(t, 6, 7) && !P.receiptValid(undefined, 5, 7));
  check('the scheduler needs its key', P.scheduleAuthorised(`Bearer ${P.scheduleKey()}`) && !P.scheduleAuthorised(null) && !P.scheduleAuthorised('Bearer x') && !P.scheduleAuthorised('Bearer '));
  const keys = { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) };
  const sub = (endpoint) => P.parseSubscription({ endpoint, keys });
  check('only the browsers’ own push services are accepted', !!sub('https://fcm.googleapis.com/fcm/send/x') && !!sub('https://web.push.apple.com/x') && !sub('http://fcm.googleapis.com/x') && !sub('https://fcm.googleapis.com.evil.test/x') && !sub('https://localhost/x') && !sub('https://169.254.169.254/x'));
}

console.log('\n11. wiring');
{
  const r = (p) => read(`src/app/api/reminders/${p}`);
  check('settings, history and send are administrators only', ['route.ts', 'history/route.ts', 'send/route.ts'].every((p) => { const s = r(p); return (s.match(/export async function/g) ?? []).length === (s.match(/guard\(true\)/g) ?? []).length; }));
  check('a phone is registered to the session’s person, never to a posted one', /saveDevice\(g\.s\.userId/.test(r('device/route.ts')) && !/body.*userId/.test(r('device/route.ts')));
  check('the tick checks its key before anything else', r('tick/route.ts').indexOf('scheduleAuthorised(') < r('tick/route.ts').indexOf('tick(liveDeps'));
  const sw = read('public/sw.js');
  check('the service worker leaves the app’s own loading alone', !/addEventListener\('fetch'/.test(sw));
  check('...sounds, unless the phone is silent', /silent: false/.test(sw) && /renotify: true/.test(sw));
  check('only active staff are read', /u\.active !== false/.test(read('src/lib/reminders/store.ts')));
  check('the page is in the middleware and the admin menu', (read('src/middleware.ts').match(/\/reminders/g) ?? []).length === 2 && /ADMIN_ONLY.*'Reminder Agent'/.test(read('src/app/(app)/layout.tsx')));
  check('its records are never in the scope /api/state serves', !/SCOPE = 'global'/.test(read('src/lib/reminders/store.ts')));
}

console.log(failures ? `\n${failures} FAILED\n` : '\nall reminder checks passed\n');
process.exit(failures ? 1 : 0);
