/**
 * Saving and clearing, through the REAL route handlers.
 *
 *   node tools/verify-admin-clear.mjs
 *
 * /api/state and /api/clear-requests run here against an in-memory stand-in
 * for the database (it answers the few PostgREST calls they make), so what is
 * checked is what the server does, not what a screen asks for:
 *
 *  - an administrator's clear is carried out at once and asks nobody;
 *  - shop staff still need an approval, whatever their request claims;
 *  - only the chosen shop and date go;
 *  - a save sends the database only the changed records, and still works
 *    where migration 0009 has not been run;
 *  - a write that fails is never answered as saved.
 */
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcUrl = pathToFileURL(join(root, 'src') + '/').href;
register(
  `data:text/javascript,${encodeURIComponent(`
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const SRC = ${JSON.stringify(srcUrl)};
export async function resolve(spec, ctx, next) {
  if (spec === 'next/headers') return { url: 'data:text/javascript,export const cookies = async () => ({ get: () => ({ value: globalThis.__cookie }) });', shortCircuit: true };
  if (spec === 'next/server') return { url: 'data:text/javascript,' + encodeURIComponent('export const NextResponse = Response; export const after = (f) => { (globalThis.__after ??= []).push(f()); };'), shortCircuit: true };
  let s = spec.startsWith('@/') ? SRC + spec.slice(2) : spec;
  if ((s.startsWith('file:') || s.startsWith('.')) && !/\\.(m?js|ts|tsx|json)$/.test(s)) {
    const base = s.startsWith('.') ? new URL(s, ctx.parentURL).href : s;
    for (const ext of ['.ts', '.tsx', '/index.ts', '.js']) if (existsSync(fileURLToPath(base + ext))) return next(base + ext, ctx);
  }
  return next(s, ctx);
}`)}`,
  import.meta.url,
);

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) return console.log(`  ok    ${label}`);
  failures++;
  console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`);
};
const J = JSON.stringify;

// ── The stand-in database ───────────────────────────────────────────────────
const T = { crs_state: [], users: [], activity_log: [], notifications: [], notification_recipients: [] };
let hasPatch = true;
let failWrites = null; // a store whose writes fail
let nid = 1;
const calls = [];
const un = (v) => v.replace(/^"|"$/g, '');
const match = (r, k, f) => {
  const m = /^(not\.)?(eq|neq|in|is)\.(.*)$/s.exec(f);
  if (!m) return true;
  const v = r[k];
  const x = m[2] === 'eq' ? String(v) === un(m[3]) : m[2] === 'neq' ? String(v) !== un(m[3]) : m[2] === 'in' ? m[3].slice(1, -1).split(',').map(un).includes(String(v)) : m[3] === 'null' ? v == null : String(v) === m[3];
  return m[1] ? !x : x;
};
const server = http.createServer((q, s) => {
  const u = new URL(q.url, 'http://x');
  const t = u.pathname.split('/').pop();
  let raw = '';
  q.setEncoding('utf8');
  q.on('data', (c) => (raw += c)).on('end', () => {
    const send = (c, o) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(J(o)); };
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ m: q.method, t, size: raw.length, key: u.searchParams.get('store_key'), select: u.searchParams.get('select') });
    if (u.pathname.includes('/rpc/')) {
      if (t !== 'save_store_patch' || !hasPatch) return send(404, { code: 'PGRST202', message: 'no such function' });
      if (failWrites === body.p_key) return send(500, { code: '57014', message: 'canceling statement due to statement timeout' });
      const row = T.crs_state.find((r) => r.scope === 'global' && r.store_key === body.p_key && r.version === body.p_expected);
      if (!row) return send(200, null);
      const data = { ...row.data };
      for (const k of body.p_del) delete data[k];
      Object.assign(row, { data: { ...data, ...body.p_set }, version: row.version + 1, updated_by: body.p_by });
      return send(200, row.version);
    }
    if (!T[t]) return send(404, { code: 'PGRST205', message: `no table ${t}` });
    let rows = T[t].filter((r) => [...u.searchParams].every(([k, v]) => ['select', 'order', 'limit', 'columns', 'on_conflict'].includes(k) || match(r, k, v)));
    if (q.method === 'PATCH') {
      if (t === 'crs_state' && failWrites && rows.some((r) => r.store_key === failWrites)) return send(500, { code: '57014', message: 'canceling statement due to statement timeout' });
      rows.forEach((r) => Object.assign(r, body));
    } else if (q.method === 'POST') {
      rows = [].concat(body).map((r) => ({ id: nid++, ...r }));
      T[t].push(...rows);
    }
    const one = /pgrst\.object/.test(q.headers.accept ?? '');
    if (one && rows.length !== 1) return send(406, { code: 'PGRST116', message: 'not one row', details: `The result contains ${rows.length} rows` });
    const cols = (u.searchParams.get('select') ?? '*').replaceAll(' ', '').split(',');
    const pick = (r) => (cols.includes('*') || cols.some((c) => /[(:]/.test(c)) ? r : Object.fromEntries(cols.map((c) => [c, r[c]])));
    send(q.method === 'POST' ? 201 : 200, one ? pick(rows[0]) : rows.map(pick));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'standin';
process.env.APP_SESSION_SECRET = 'verify-only';

const as = (s) => {
  const p = Buffer.from(J({ iat: Math.floor(Date.now() / 1000), ...s })).toString('base64url');
  globalThis.__cookie = `${p}.${createHmac('sha256', 'verify-only').update(p).digest('base64url')}`;
};
const ADMIN = { userId: 1, username: 'admin', role: 'ADMIN', crsId: null };
const BC7 = { userId: 7, username: 'crs7', role: 'BC', crsId: 7 };
T.users.push({ id: 1, username: 'admin', full_name: 'Administrator', role: 'ADMIN', crs_id: null, active: true }, { id: 7, username: 'crs7', full_name: 'Clerk', role: 'BC', crs_id: 7, active: true });

const row = (open, receipt, sales) => ({ open, receipt, excess: 0, shortage: 0, transfer: 0, total: open + receipt, sales, close: open + receipt - sales, amount: 0 });
const day = (open, sales) => ({ a: { BRA: row(open, 0, sales) }, b: {}, remits: [], remitAmount: 0 });
const fresh = () => ({
  entryStore: { '7_2026-12-01': day(100, 10), '7_2026-12-02': day(90, 5), '7_2026-12-03': day(85, 5), '8_2026-12-02': day(50, 1), ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`9_2026-10-${i}`, { note: 'x'.repeat(400) }])) },
  inspectionStore: {}, receiptStore: [], monthlyStore: {}, meSourceStore: {}, meManualStore: {}, meGunnyStore: {}, salesCloseStore: {}, __counters: {}, __shops: [],
  __stockInit: { 7: { date: '2026-12-01', at: '', by: 'x', source: 'seed' }, 8: { date: '2026-12-02', at: '', by: 'x', source: 'seed' } },
});
let ver = 1;
const reset = () => {
  // Versions only ever rise, as in the database: the server may hold a copy of any it has read.
  ver += 100;
  T.crs_state = Object.entries(fresh()).map(([store_key, data]) => ({ scope: 'global', store_key, data, version: ver }));
  T.activity_log = []; T.notifications = []; T.notification_recipients = []; calls.length = 0; failWrites = null; hasPatch = true;
};
const store = (k) => T.crs_state.find((r) => r.store_key === k);
const imp = (p) => import(pathToFileURL(join(root, 'src', p)).href);
const state = await imp('app/api/state/route.ts');
const clears = await imp('app/api/clear-requests/route.ts');
const decide = await imp('app/api/clear-requests/[id]/route.ts');
const post = async (h, body, ctx) => { const r = await h(new Request('http://x/', { method: 'POST', body: J(body) }), ctx); await Promise.all(globalThis.__after ?? []); globalThis.__after = []; return { status: r.status, body: await r.json() }; };
const quiet = async (fn) => { const e = console.error, w = console.warn; console.error = console.warn = () => {}; try { return await fn(); } finally { console.error = e; console.warn = w; } };
const scope = { crsId: 7, shopName: 'Shop', storeKeys: ['7_2026-12-02'], scopeKind: 'day', scopeLabel: '2 Dec 2026' };
const requests = () => store('__clearRequests')?.data.requests ?? [];

console.log('\nAn administrator clears');
{
  reset(); as(ADMIN);
  const r = await post(clears.POST, scope);
  const e = store('entryStore').data;
  check('one call does it, with no reason asked for', r.status === 200 && r.body.request?.status === 'cleared', J(r).slice(0, 300));
  check('the chosen day is gone from the database', !('7_2026-12-02' in e));
  check('…and nothing else: the shop’s other days, other shops', '7_2026-12-01' in e && '7_2026-12-03' in e && J(e['8_2026-12-02']) === J(day(50, 1)) && Object.keys(e).length === 63);
  check('the next day opens at the closing before it (90)', e['7_2026-12-03'].a.BRA.open === 90 && e['7_2026-12-03'].a.BRA.close === 85, J(e['7_2026-12-03']));
  check('nobody is sent a request to approve', T.notifications.length === 0 && T.notification_recipients.length === 0, J(T.notifications));
  check('it was never waiting for approval', requests().length === 1 && requests()[0].status === 'cleared' && !store('__clearRequests').data.events.some((x) => x.event === 'requested'));
  check('what was removed is kept on the record', !!requests()[0].snapshot.entryStore['7_2026-12-02']);
  check('the Activity Log says the administrator cleared it', T.activity_log.some((x) => x.action === 'cleared' && x.actor_username === 'admin' && /Admin clear/.test(x.summary)) && T.activity_log.some((x) => x.module === 'Daily Sales' && x.action === 'cleared' && x.entry_date === '2026-12-02') && !T.activity_log.some((x) => x.action === 'requested'));
}
{
  reset(); as(ADMIN); failWrites = 'entryStore';
  const r = await quiet(() => post(clears.POST, scope));
  check('a clear that fails says so', r.status === 500 && /nothing was removed/.test(r.body.error), J(r.body));
  check('…removes nothing, and leaves nothing waiting for approval', '7_2026-12-02' in store('entryStore').data && !requests().some((x) => ['pending', 'clearing'].includes(x.status)));
}

console.log('\nShop staff');
{
  reset(); as(BC7);
  check('a reason is still required', (await post(clears.POST, scope)).status === 400);
  const r = await post(clears.POST, { ...scope, reason: 'Wrong figures', role: 'ADMIN', admin: true });
  check('their clear waits for the administrator, whatever the request claims', r.status === 200 && r.body.request.status === 'pending' && '7_2026-12-02' in store('entryStore').data);
  check('…who is told', T.notifications.length === 1 && T.notification_recipients.some((x) => x.recipient_user_id === 1));
  check('another shop’s day is refused', (await post(clears.POST, { ...scope, crsId: 8, storeKeys: ['8_2026-12-02'], reason: 'Wrong figures' })).status === 403);
  const id = r.body.request.id;
  check('they cannot approve it themselves', (await post(decide.PATCH, { action: 'approve' }, { params: Promise.resolve({ id: String(id) }) })).status === 403);
  const cut = await post(state.POST, { stores: {}, patches: { entryStore: { set: {}, del: ['7_2026-12-02'] } }, versions: { entryStore: ver } });
  check('nor remove it by saving over it', cut.status === 403 && '7_2026-12-02' in store('entryStore').data, J(cut.body));
  as(ADMIN);
  const done = await post(decide.PATCH, { action: 'approve' }, { params: Promise.resolve({ id: String(id) }) });
  check('approved, it is cleared and they are told', done.status === 200 && !('7_2026-12-02' in store('entryStore').data) && T.notification_recipients.some((x) => x.recipient_user_id === 7));
}
{
  reset(); as(BC7);
  await post(clears.POST, { ...scope, reason: 'Wrong figures' });
  as(ADMIN);
  const r = await post(clears.POST, scope);
  check('the administrator clearing an entry the shop had asked about answers that request', r.status === 200 && requests().length === 1 && requests()[0].status === 'cleared' && T.notification_recipients.some((x) => x.recipient_user_id === 7), J(requests().map((x) => x.status)));
}

console.log('\nSaving');
const change = () => ({ set: { '7_2026-12-04': day(80, 4) }, del: [] });
{
  reset(); as(ADMIN);
  const r = await post(state.POST, { stores: {}, patches: { entryStore: change() }, versions: { entryStore: ver } });
  const w = calls.filter((c) => c.t === 'save_store_patch');
  check('a day is saved', r.status === 200 && r.body.versions.entryStore === ver + 1 && store('entryStore').data['7_2026-12-04'].a.BRA.sales === 4, J(r.body));
  check('only the changed day goes to the database', w.length === 1 && w[0].size < 700 && !calls.some((c) => c.m === 'PATCH' && c.key === 'eq.entryStore'), J(w));
  check('every other day is untouched', Object.keys(store('entryStore').data).length === 65);
  calls.length = 0;
  const again = await post(state.POST, { stores: {}, patches: { entryStore: { set: { '7_2026-12-05': day(76, 1) }, del: [] } }, versions: { entryStore: ver + 1 } });
  check('the next save does not read the day sheets again', again.status === 200 && !calls.some((c) => c.m === 'GET' && c.t === 'crs_state' && /data/.test(c.select ?? '') && /entryStore/.test(c.key ?? '')), J(calls));
  check('…and both days are there', ['7_2026-12-04', '7_2026-12-05'].every((k) => k in store('entryStore').data));
  store('entryStore').data = { ...store('entryStore').data, '8_2026-12-05': day(1, 1) };
  store('entryStore').version++;
  const late = await post(state.POST, { stores: {}, patches: { entryStore: change() }, versions: { entryStore: ver + 2 } });
  check('somebody else having saved is still a conflict', late.status === 409 && late.body.conflicts.includes('entryStore'));
  const got = await (await state.GET(new Request('http://x/api/state?keys=entryStore'))).json();
  check('…and the reader is given their save, not a held copy', '8_2026-12-05' in got.stores.entryStore && got.versions.entryStore === ver + 3);
}
{
  reset(); as(ADMIN); failWrites = 'entryStore';
  const r = await quiet(() => post(state.POST, { stores: {}, patches: { entryStore: change() }, versions: { entryStore: ver } }));
  check('a write that fails is never answered as saved', r.status !== 200 && !r.body.ok && !('7_2026-12-04' in store('entryStore').data), J(r.body));
}
{
  reset(); as(ADMIN); hasPatch = false;
  const r = await quiet(() => post(state.POST, { stores: {}, patches: { entryStore: change() }, versions: { entryStore: ver } }));
  check('without migration 0009 the save still lands, the whole row as before', r.status === 200 && '7_2026-12-04' in store('entryStore').data && calls.some((c) => c.m === 'PATCH' && c.key === 'eq.entryStore'), J(r.body));
}

console.log('\nThe notification test');
{
  const src = (p) => readFileSync(join(root, p), 'utf8');
  const phone = src('src/lib/reminders/phone.ts'), card = src('src/components/PhoneReminders.tsx'), sw = src('public/sw.js');
  check('the worker tells the page which test alert was shown', /type: 'crs-test-shown', testId: d\.testId/.test(sw) && /e\.data\.testId === testId/.test(phone));
  check('only an alert that was shown takes the person back', /=== 'sent'\) \{[\s\S]*?return;\s*\}[\s\S]*router\.replace\(previousScreen\(\)\)/.test(card));
  check('a refusal is never followed by a move', /if \(s === 'on'\) await test\(\)/.test(card));
  const L = await imp('lib/lastScreen.ts');
  check('with no earlier screen, the Dashboard', L.previousScreen() === '/dashboard');
  L.noteScreen('/daily-entry'); L.noteScreen('/notifications'); L.noteScreen('/notifications?id=3');
  check('the screen before, not the same screen with another filter', L.previousScreen() === '/daily-entry');
}

server.close();
console.log(`\n${failures ? `${failures} FAILED` : 'ADMIN CLEAR AND SAVES OK'}`);
process.exitCode = failures ? 1 : 0;
