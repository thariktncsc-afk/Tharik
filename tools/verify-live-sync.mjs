/**
 * Live sync, as executable cases.
 *
 *   node tools/verify-live-sync.mjs
 *
 * Two things are under test.
 *
 * src/lib/storeMerge.ts decides what survives when two people write the same
 * crs_state row — which, with every shop's day sheets in one row, is ordinary.
 *
 * src/lib/dataStore.ts is then driven for real, against an in-memory stand-in
 * for /api/state and /api/sync that enforces versions the way the route does:
 * another shop saving between this client's read and its save, a store written
 * elsewhere arriving while this client has unsaved typing, an approved clear
 * removing a day, a clear request being decided. The stand-in writes the other
 * side's changes straight into its rows, exactly as another browser would.
 *
 * Runs the TypeScript source directly (Node >= 23.6 strips types).
 */
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcUrl = pathToFileURL(join(root, 'src') + '/').href;
register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('@/')) return next(${JSON.stringify(srcUrl)} + spec.slice(2) + '.ts', ctx);
  return next(spec, ctx);
}`)}`,
  import.meta.url,
);

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok    ${label}`);
  else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`);
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = (v) => JSON.parse(JSON.stringify(v));
const J = JSON.stringify;

const { rebaseStore } = await import(pathToFileURL(join(root, 'src/lib/storeMerge.ts')).href);
const { applyStorePatch } = await import(pathToFileURL(join(root, 'src/lib/statePatch.ts')).href);

console.log('\nWhat survives a conflict (storeMerge.ts)');
{
  const remote = { '5_2026-09-17': { s: 5 } };
  check('with nothing unsaved, the server’s copy is taken as it is', rebaseStore('entryStore', {}, {}, remote) === remote);

  const base = { '1_2026-09-16': { s: 1 } };
  const local = { '1_2026-09-16': { s: 1 }, '1_2026-09-17': { s: 17 } };
  const theirs = { '1_2026-09-16': { s: 1 }, '5_2026-09-17': { s: 5 } };
  check('two shops saving at once both keep their day', same(rebaseStore('entryStore', base, local, theirs), { '1_2026-09-16': { s: 1 }, '5_2026-09-17': { s: 5 }, '1_2026-09-17': { s: 17 } }));

  check('the same record changed on both sides keeps this client’s copy',
    same(rebaseStore('entryStore', { k: { v: 1 } }, { k: { v: 2 } }, { k: { v: 3 } }), { k: { v: 2 } }));
  check('a record this client removed stays removed',
    same(rebaseStore('entryStore', { k: { v: 1 }, j: { v: 1 } }, { j: { v: 1 } }, { k: { v: 1 }, j: { v: 1 }, x: { v: 9 } }), { j: { v: 1 }, x: { v: 9 } }));
  check('a record removed elsewhere (an approved clear) is not brought back by an untouched client',
    same(rebaseStore('entryStore', { k: { v: 1 }, j: { v: 1 } }, { k: { v: 1 }, j: { v: 2 } }, { j: { v: 1 } }), { j: { v: 2 } }));

  const rb = [{ id: 1, q: 1 }, { id: 5, q: 5 }, { id: 7, q: 7 }];
  const rl = [{ id: 1, q: 1 }, { id: 7, q: 7 }, { id: 11, q: 11 }];
  const rr = [{ id: 1, q: 1 }, { id: 5, q: 5 }, { id: 7, q: 70 }, { id: 12, q: 12 }];
  check('receipts merge by id: both new rows kept, the deleted one gone, the other side’s edit kept',
    same(rebaseStore('receiptStore', rb, rl, rr), [{ id: 1, q: 1 }, { id: 7, q: 70 }, { id: 12, q: 12 }, { id: 11, q: 11 }]), JSON.stringify(rebaseStore('receiptStore', rb, rl, rr)));
  check('counters never go backwards', rebaseStore('__counters', { rpNextId: 10 }, { rpNextId: 11 }, { rpNextId: 12 }).rpNextId === 12 &&
    rebaseStore('__counters', { rpNextId: 10 }, { rpNextId: 13 }, { rpNextId: 12 }).rpNextId === 13);
  check('an id-less row the other side removed is not resurrected', same(rebaseStore('x', [{ a: 1 }], [{ a: 1 }, { b: 2 }], []), [{ b: 2 }]));
}

{
  const { liveBeatDue } = await import(pathToFileURL(join(root, 'src/lib/dataStore.ts')).href);
  const asked = (used, ms) => { let last = 0, n = 0; for (let t = 4000; t <= ms; t += 4000) if (liveBeatDue(t, last, used(t))) { n++; last = t; } return n; };
  check('a screen in use asks every 4 s', asked((t) => t - 1000, 120_000) === 30);
  check('a screen nobody touches asks every 20 s after its first minute', asked(() => 0, 660_000) === 14 + 30, String(asked(() => 0, 660_000)));
}

// ── The data layer, driven against a stand-in server ────────────────────────
const server = {
  rows: {
    entryStore: { data: { '1_2026-09-16': { a: { BRA: { sales: 1 } } } }, version: 4 },
    receiptStore: { data: [{ id: 1 }], version: 2 },
    __counters: { data: { rpNextId: 2 }, version: 1 },
    __clearRequests: { data: { requests: [] }, version: 9 },
  },
  calls: [],
  /** What another browser does: write straight into the rows. */
  otherSaves(key, mutate) {
    const row = this.rows[key];
    row.data = mutate(clone(row.data));
    row.version++;
  },
};
const CLEAR_KEY = '__clearRequests';
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url, 'http://local');
  server.calls.push(`${init.method ?? 'GET'} ${u.pathname}${u.search}`);
  if (u.pathname === '/api/users') return json(200, { users: [] });
  if (u.pathname === '/api/sync') {
    const versions = {};
    for (const [k, r] of Object.entries(server.rows)) if (k !== CLEAR_KEY) versions[k] = r.version;
    const body = { versions, clears: server.rows[CLEAR_KEY].version };
    if ((u.searchParams.get('topics') ?? '').includes('payments')) body.payments = 'p1';
    return json(200, body);
  }
  if (u.pathname === '/api/state' && (init.method ?? 'GET') === 'GET') {
    const keys = (u.searchParams.get('keys') ?? '').split(',').filter(Boolean);
    const stores = {};
    const versions = {};
    for (const [k, r] of Object.entries(server.rows)) {
      if (k === CLEAR_KEY || (keys.length && !keys.includes(k))) continue;
      stores[k] = clone(r.data);
      versions[k] = r.version;
    }
    return json(200, { stores, versions });
  }
  if (u.pathname === '/api/state' && init.method === 'POST') {
    const body = JSON.parse(init.body);
    server.lastBody = JSON.parse(init.body); // what was SENT, before the stand-in rebuilds the store
    const saved = {};
    const conflicts = [];
    // As /api/state: a patch is laid over the row at the version the browser
    // read (lib/statePatch.ts); another version is a conflict.
    const stalePatch = Object.keys(body.patches ?? {}).filter((k) => (server.rows[k]?.version ?? 0) !== Number(body.versions[k] ?? 0));
    if (stalePatch.length) return json(409, { error: 'conflict', conflicts: stalePatch, versions: {} });
    for (const [k, p] of Object.entries(body.patches ?? {})) body.stores[k] = applyStorePatch(server.rows[k].data, p);
    for (const [k, value] of Object.entries(body.stores)) {
      const row = server.rows[k];
      const expected = Number(body.versions[k] ?? 0);
      if ((row?.version ?? 0) !== expected) {
        conflicts.push(k);
        continue;
      }
      server.rows[k] = { data: clone(value), version: expected + 1 };
      saved[k] = expected + 1;
    }
    return conflicts.length ? json(409, { error: 'conflict', conflicts, versions: saved }) : json(200, { ok: true, versions: saved });
  }
  return json(404, {});
};

const { crsData } = await import(pathToFileURL(join(root, 'src/lib/dataStore.ts')).href);
let emits = 0;
crsData.subscribe(() => emits++);

console.log('\nThe data layer');
{
  check('loads', (await crsData.load()) === true && same(crsData.get('entryStore'), server.rows.entryStore.data));

  // Another shop saves its day between this client's read and its save.
  crsData.update('entryStore', (d) => {
    d['1_2026-09-17'] = { a: { BRA: { sales: 17 } } };
  });
  server.otherSaves('entryStore', (d) => ({ ...d, '5_2026-09-17': { a: { BRA: { sales: 5 } } } }));
  server.calls.length = 0;
  const ok = await crsData.save();
  check('a save that meets another shop’s save still succeeds', ok === true, server.calls.join(' → '));
  check('...after a 409, a fetch of just that store, and a second POST',
    same(server.calls, ['POST /api/state', 'GET /api/state?keys=entryStore', 'POST /api/state']), server.calls.join(' → '));
  check('...and the database holds BOTH days — nothing was reloaded away',
    '1_2026-09-17' in server.rows.entryStore.data && '5_2026-09-17' in server.rows.entryStore.data);
  check('...and so does this screen', '1_2026-09-17' in crsData.get('entryStore') && '5_2026-09-17' in crsData.get('entryStore'));
  check('a second save finds nothing left to send', (await crsData.save()) === false);

  // A receipt saved elsewhere arrives on the next beat.
  server.otherSaves('receiptStore', (d) => [...d, { id: 2 }]);
  server.calls.length = 0;
  const before = emits;
  await crsData.poll();
  check('a beat notices the other store and fetches only it', same(server.calls, ['GET /api/sync', 'GET /api/state?keys=receiptStore']), server.calls.join(' → '));
  check('...and the screen now shows it', same(crsData.get('receiptStore'), [{ id: 1 }, { id: 2 }]));
  check('...waking the components that read the stores', emits > before);

  // A quiet beat changes nothing and fetches nothing.
  server.calls.length = 0;
  const quiet = emits;
  await crsData.poll();
  check('a quiet beat asks /api/sync and nothing else', same(server.calls, ['GET /api/sync']));
  check('...and re-renders nothing', emits === quiet);

  // Unsaved typing here while an approved clear removes another day elsewhere.
  crsData.update('entryStore', (d) => {
    d['1_2026-09-18'] = { a: { BRA: { sales: 18 } } };
  });
  server.otherSaves('entryStore', (d) => {
    const n = { ...d };
    delete n['5_2026-09-17'];
    return n;
  });
  await crsData.poll();
  const mine = crsData.get('entryStore');
  check('a change arriving mid-typing keeps the unsaved day on screen', '1_2026-09-18' in mine);
  check('...and applies the other side’s removal', !('5_2026-09-17' in mine));
  check('...and the next save sends the unsaved day without a conflict', (await crsData.save()) === true && '1_2026-09-18' in server.rows.entryStore.data && !('5_2026-09-17' in server.rows.entryStore.data));

  // A clear request decided elsewhere.
  const rev = crsData.getRevision('clears');
  server.otherSaves(CLEAR_KEY, (d) => d);
  await crsData.poll();
  check('a clear request decided elsewhere moves the clears revision', crsData.getRevision('clears') !== rev);
  check('...without the request record ever being fetched into this browser', crsData.get(CLEAR_KEY) === undefined);

  // Payments only while a screen showing orders is open.
  server.calls.length = 0;
  await crsData.poll();
  check('orders are not asked about when no screen shows them', !server.calls.some((c) => c.includes('topics=payments')));
  const unwatch = crsData.watch('payments');
  await new Promise((r) => setTimeout(r, 0));
  await crsData.poll();
  check('...and are while one does', server.calls.some((c) => c.includes('topics=payments')) && crsData.getRevision('payments') === 'p1');
  unwatch();
}

console.log('\nA dropped connection, a large flush, a stale error (office, 2026-11-28, CRS 26 "Failed to fetch")');
{
  const realFetch = globalThis.fetch;
  const posts = [];
  // Wrap the stand-in: drop the next N POSTs (a TypeError, as Chrome throws),
  // or let a POST land and then lose its answer.
  let dropNext = 0, loseAnswer = false;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST') {
      posts.push({ keepalive: !!init.keepalive, size: init.body.length });
      if (init.keepalive && init.body.length > 65536) throw new TypeError('Failed to fetch'); // Chrome's 64 KB rule
      if (dropNext > 0) { dropNext--; throw new TypeError('Failed to fetch'); }
      if (loseAnswer) { loseAnswer = false; await realFetch(url, init); throw new TypeError('Failed to fetch'); }
    }
    return realFetch(url, init);
  };

  // 1. A connection that drops once is tried again and the save lands.
  crsData.update('entryStore', (d) => { d['1_2026-11-27'] = { a: { BRA: { sales: 27 } } }; });
  dropNext = 1; posts.length = 0;
  check('a save whose connection drops once is sent again and lands', (await crsData.save()) === true && '1_2026-11-27' in server.rows.entryStore.data, JSON.stringify(posts));
  check('...after two POSTs, with no error left', posts.length === 2 && !crsData.lastError, crsData.lastError);

  // 2. Three drops in a row: a plain message, not "Failed to fetch", and the figures stay.
  crsData.update('entryStore', (d) => { d['1_2026-11-28'] = { a: { BRA: { sales: 28 } } }; });
  dropNext = 3;
  check('a save that never reaches the server fails…', (await crsData.save()) === false);
  check('…saying so in words, not "Failed to fetch"', /Could not reach the server/.test(crsData.lastError) && !/Failed to fetch/.test(crsData.lastError), crsData.lastError);
  check('…and the figures are still on this screen to send', '1_2026-11-28' in crsData.get('entryStore') && !('1_2026-11-28' in server.rows.entryStore.data));
  check('the next save carries them and clears the message', (await crsData.save()) === true && '1_2026-11-28' in server.rows.entryStore.data && !crsData.lastError);

  // 3. A large flush when the tab is hidden goes as an ordinary request.
  crsData.update('entryStore', (d) => { d['1_2026-11-29'] = { a: { BRA: { sales: 29, note: 'x'.repeat(80000) } } }; });
  posts.length = 0;
  check('a flush over 64 KB is sent without keepalive, and lands', (await crsData.save({ keepalive: true })) === true && posts[0]?.keepalive === false && posts[0].size > 65536, JSON.stringify(posts));
  crsData.update('receiptStore', (d) => { d.push({ id: 3 }); });
  posts.length = 0;
  await crsData.save({ keepalive: true });
  check('…a small one keeps keepalive', posts[0]?.keepalive === true, JSON.stringify(posts));

  // 4. The write lands but its answer is lost; the retry meets a 409, finds it
  //    stored, and must not leave the old error behind for the Save button.
  crsData.update('entryStore', (d) => { d['1_2026-11-30'] = { a: { BRA: { sales: 30 } } }; });
  loseAnswer = true; dropNext = 2;
  const first = await crsData.save();
  check('a write that landed but lost its answer…', first === false && '1_2026-11-30' in server.rows.entryStore.data, crsData.lastError);
  check('…is found stored by the next save (a 409, then nothing to send)', (await crsData.saveConfirmed()) === true, crsData.lastError);
  check('…and the Save button is told it is saved: no stale "Failed to fetch"', !crsData.lastError, crsData.lastError);
  globalThis.fetch = realFetch;
}

console.log('\nOnly the records that changed (lib/statePatch.ts; office, 2026-11-29 "saving takes too long")');
{
  // A day-sheet store the size of every shop's month (≈ 300 sheets, well over the patch threshold).
  const big = {};
  for (let s = 1; s <= 30; s++) for (let d = 1; d <= 10; d++) big[`${s}_2026-10-${String(d).padStart(2, '0')}`] = { a: { BRA: { open: 100 * s, sales: d, note: 'x'.repeat(40) } } };
  server.otherSaves('entryStore', (d) => ({ ...d, ...big }));
  await crsData.poll();
  const fullSize = JSON.stringify(crsData.get('entryStore')).length;

  // One shop keys one day: only that record travels.
  crsData.update('entryStore', (d) => { d['7_2026-10-11'] = { a: { BRA: { sales: 11 } } }; });
  const ok1 = await crsData.save();
  check('a day keyed is saved', ok1 === true && J(server.rows.entryStore.data['7_2026-10-11']) === J({ a: { BRA: { sales: 11 } } }));
  const sent = JSON.stringify(server.lastBody).length;
  check(`…sending only that record: ${sent} characters for a ${fullSize}-character store`, server.lastBody.patches?.entryStore && !('entryStore' in server.lastBody.stores) && sent < 1000, J(server.lastBody).slice(0, 200));
  check('…and the database holds the whole store, every other shop\'s day untouched', Object.keys(big).every((k) => J(server.rows.entryStore.data[k]) === J(big[k])) && J(server.rows.entryStore.data) === J(crsData.get('entryStore')));

  // A change to an existing record and a removal travel the same way.
  crsData.update('entryStore', (d) => { d['3_2026-10-05'].a.BRA.sales = 99; delete d['4_2026-10-06']; });
  check('an edited record and a removed one travel as set + del, and land', (await crsData.save()) === true && J(server.lastBody.patches.entryStore.del) === J(['4_2026-10-06']) && Object.keys(server.lastBody.patches.entryStore.set).join() === '3_2026-10-05' && server.rows.entryStore.data['3_2026-10-05'].a.BRA.sales === 99 && !('4_2026-10-06' in server.rows.entryStore.data));

  // Someone else saves another shop's day in between: the patch is refused at
  // the old version, rebased, and sent again — nobody's day is lost.
  crsData.update('entryStore', (d) => { d['8_2026-10-12'] = { a: { BRA: { sales: 12 } } }; });
  server.otherSaves('entryStore', (d) => ({ ...d, '9_2026-10-12': { a: { BRA: { sales: 9 } } } }));
  server.calls.length = 0;
  check('a patch that meets another shop\'s save is rebased and lands', (await crsData.save()) === true, server.calls.join(' → '));
  check('…both days are in the database, and on this screen', '8_2026-10-12' in server.rows.entryStore.data && '9_2026-10-12' in server.rows.entryStore.data && '9_2026-10-12' in crsData.get('entryStore'));

  // Arrays and small stores still go whole.
  crsData.update('receiptStore', (d) => { d.push({ id: 99 }); });
  check('the Receipt Register (an array) still goes whole', (await crsData.save()) === true && Array.isArray(server.lastBody.stores.receiptStore) && !server.lastBody.patches);
}

console.log('\nA partial save whose read-back fails keeps what is unsaved (CRS 25, 23-12-2026)');
{
  // A receipt saved after its day sheet changes the register AND that sheet in
  // one save. Each store is its own row: the database takes the receipt and
  // fails the day-sheet row, and then the read-back of that row fails too.
  const realFetch = globalThis.fetch;
  let failEntryWrite = 1;
  let failReads = 1;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://local');
    if (u.pathname === '/api/state' && init.method === 'POST' && failEntryWrite > 0) {
      const body = JSON.parse(init.body);
      if (body.patches?.entryStore || body.stores?.entryStore) {
        failEntryWrite--;
        const rest = { ...body, stores: { ...body.stores }, patches: { ...(body.patches ?? {}) } };
        delete rest.stores.entryStore;
        delete rest.patches.entryStore;
        const b = await (await realFetch(url, { ...init, body: JSON.stringify(rest) })).json();
        return json(409, { error: 'conflict', conflicts: ['entryStore', ...(b.conflicts ?? [])], versions: b.versions ?? {} });
      }
    }
    if (u.pathname === '/api/state' && (init.method ?? 'GET') === 'GET' && u.searchParams.get('keys') && failReads > 0) {
      failReads--;
      return json(500, { error: 'Could not read state.' });
    }
    return realFetch(url, init);
  };

  const dayKey = '7_2026-10-11';
  crsData.update('receiptStore', (d) => { d.push({ id: 288 }); });
  crsData.update('entryStore', (d) => { d[dayKey] = { a: { BRA: { sales: 11, receipt: 340 } } }; });
  server.calls.length = 0;
  const first = await crsData.save();
  check('the save answers that it is not finished', first === false);
  check('…the receipt landed', server.rows.receiptStore.data.some((r) => r.id === 288));
  check('…the day sheet did not, and is STILL on this screen to be sent (it used to be reloaded away)',
    server.rows.entryStore.data[dayKey].a.BRA.receipt !== 340 && crsData.get('entryStore')[dayKey]?.a.BRA.receipt === 340, J(crsData.get('entryStore')[dayKey]));
  check('…with a plain message, and no reload of everything', /Could not reach the server/.test(crsData.lastError) && !server.calls.includes('GET /api/state'), `${crsData.lastError} · ${server.calls.join(' → ')}`);
  check('the next save carries the day sheet and clears the message',
    (await crsData.saveConfirmed()) === true && server.rows.entryStore.data[dayKey].a.BRA.receipt === 340 && !crsData.lastError, crsData.lastError);
  check('…and the receipt is stored once, not twice', server.rows.receiptStore.data.filter((r) => r.id === 288).length === 1);
  globalThis.fetch = realFetch;
}

console.log('\nThe first read fails (office, 2026-12-25: Monthly Entry drawn as an empty shop)');
{
  // A fresh browser: its own copy of the data layer.
  const { crsData: fresh } = await import(pathToFileURL(join(root, 'src/lib/dataStore.ts')).href + '?fresh');
  const realFetch = globalThis.fetch;
  let bad = 1;
  let status = 500;
  let reads = 0;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === '/api/state' && (init.method ?? 'GET') === 'GET') {
      reads++;
      if (bad-- > 0) {
        if (status === 0) throw new TypeError('Failed to fetch');
        return json(status, { error: 'x' });
      }
    }
    return realFetch(url, init);
  };
  // The waits between tries are not what is under test.
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, Math.min(ms, 5), ...a);

  bad = 99;
  check('while it fails: tried three times, then said', (await fresh.load()) === false && reads === 3 && fresh.status === 'error' && !!fresh.lastError);
  check('…and the screens are told there are no records to draw', fresh.loaded === false);
  fresh.update('entryStore', (d) => { d['9_2026-11-30'] = { a: {} }; });
  server.calls.length = 0;
  check('…and nothing typed there can be saved over the real records', (await fresh.save()) === false && !server.calls.some((c) => c.startsWith('POST')));
  bad = 0;
  await fresh.poll();
  check('the next beat reads them, with no reload of the page', fresh.status === 'ready' && fresh.loaded && !fresh.lastError);
  check('…the real records, not what was drawn meanwhile', !fresh.get('entryStore')['9_2026-11-30'] && same(fresh.get('entryStore'), server.rows.entryStore.data));

  const again = (await import(pathToFileURL(join(root, 'src/lib/dataStore.ts')).href + '?again')).crsData;
  bad = 1; status = 0; reads = 0;
  check('one dropped connection is not even noticed', (await again.load()) === true && reads === 2 && again.loaded);
  const out = (await import(pathToFileURL(join(root, 'src/lib/dataStore.ts')).href + '?out')).crsData;
  bad = 99; status = 401; reads = 0;
  check('an ended sign-in is said at once, not retried', (await out.load()) === false && reads === 1 && /sign in again/.test(out.lastError));
  globalThis.setTimeout = realTimeout;
  globalThis.fetch = realFetch;

  const { gzipJson } = await import(pathToFileURL(join(root, 'src/lib/gzipJson.ts')).href);
  const { gunzipSync } = await import('node:zlib');
  const big = { stores: { entryStore: Object.fromEntries(Array.from({ length: 30000 }, (_, i) => [`${i}_அரிசி`, { a: { BRA: { open: i, sales: 1, close: i - 1 } } }])) } };
  const packed = await gzipJson(new Request('http://x', { headers: { 'accept-encoding': 'gzip, br' } }), big);
  const buf = Buffer.from(await packed.arrayBuffer());
  check('the answer leaves the server compressed, and unpacks to exactly the same records', packed.headers.get('content-encoding') === 'gzip' && buf.length < J(big).length / 4 && gunzipSync(buf).toString() === J(big));
  check('a client that cannot unpack gets it plain', same(await (await gzipJson(new Request('http://x'), big)).json(), big));
}

{
  console.log('\nA statement whose connection drops');
  const P = await import(pathToFileURL(join(root, 'src/lib/payments/client.ts')).href);
  const realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  let asked = 0, plan = [];
  globalThis.fetch = async () => {
    const how = plan[asked++] ?? 'ok';
    if (how === 'drop') throw new TypeError('Failed to fetch');
    if (how === 'cut') return { ok: true, status: 200, blob: async () => { throw new TypeError('network error'); } };
    if (how === 402) return { ok: false, status: 402, json: async () => ({ error: 'Not paid', unpaid: ['gunny'] }) };
    return { ok: true, status: 200, blob: async () => 'PDF', json: async () => ({ sections: [] }) };
  };
  const run = async (p, fn = 'statementsPdf') => { asked = 0; plan = p; try { return { got: await P[fn]({}) }; } catch (e) { return { err: e }; } };
  let r = await run(['drop']);
  check('dropped before the answer: asked again, and the PDF arrives', r.got === 'PDF' && asked === 2);
  r = await run(['cut', 'cut']);
  check('cut half way through the PDF: asked again too', r.got === 'PDF' && asked === 3);
  r = await run(['drop'], 'renderStatements');
  check('Preview and Excel the same', !!r.got && asked === 2);
  r = await run(['drop', 'drop', 'drop', 'drop']);
  check('never reachable: three tries, then said in words', asked === 3 && r.err?.message === P.DOCUMENT_LOST && !/Failed to fetch/.test(r.err.message));
  r = await run([402]);
  check('a refusal is an answer: never asked again, the unpaid sheets kept', asked === 1 && r.err?.status === 402 && r.err.unpaid[0] === 'gunny');
  globalThis.setTimeout = realTimeout;
  globalThis.fetch = realFetch;
}

console.log(`\n${failures ? `${failures} FAILED` : 'LIVE SYNC OK'}`);
process.exitCode = failures ? 1 : 0;
