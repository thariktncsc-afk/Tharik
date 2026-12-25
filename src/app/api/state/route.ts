/**
 * Loads and saves the engine's stores.
 *
 * GET  → every store row, plus its version.
 * POST → upserts only the stores whose contents changed, each guarded by the
 *        version the client read. A stale version is rejected with 409 rather
 *        than overwriting whatever landed in between.
 *
 * The payload shape is the engine's own backup format (see BACKUP_STORES in
 * src/legacy/18-backup-init.js), so nothing about the in-memory model changes.
 */
import { gzipJson } from '@/lib/gzipJson';
import { NextResponse, after } from 'next/server';
import { supabaseAdmin, supabaseConfigured } from '@/lib/supabaseAdmin';
import { SESSION_COOKIE, decodeSession } from '@/lib/session';
import { cookies } from 'next/headers';
import { describe, inspectWrite, isProtectedStore, STORE_LABEL } from '@/lib/clearGuard';
import { describeStock, inspectStockWrite } from '@/lib/stockGuard';
import { describeRice, inspectRiceWrite } from '@/lib/engine/crs29Rice';
import { describeScope, inspectScopeWrite, masterForShop, type ScopedRow } from '@/lib/engine/commodityScope';
import { logEvent } from '@/lib/clearServer';
import { CLEAR_STORE_KEY } from '@/lib/clearStore';
import { diffStateWrite, readHints, refusedDraft } from '@/lib/activityLog/core';
import { receiptDateMoves } from '@/lib/engine/receiptDate';
import { savedReceiptEdits } from '@/lib/engine/receiptEdit';
import { applyStorePatch, isStorePatch, type StorePatch } from '@/lib/statePatch';
import { recordActivity } from '@/lib/activityLog/server';
import { STOCK_INIT_KEY, shopsTouchedBy } from '@/lib/engine/stockInit';
import { reconcileShops } from '@/lib/stockInitServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// A save normally answers in under a second. The time is for the bad moment:
// a write that failed is tried again (WRITE_RETRY_MS), and a function stopped
// half way through its writes is exactly the partial save that retry prevents.
export const maxDuration = 60;

/** Waits before a store write that FAILED (an error, not a conflict) is tried again. */
const WRITE_RETRY_MS = [400, 1500];

/** Everything in BACKUP_STORES, plus the three pseudo-stores for counters/config. */
const ALLOWED_KEYS = new Set([
  'entryStore',
  'inspectionStore',
  'monthlyStore',
  'meManualStore',
  'meSourceStore',
  'meRemitStore',
  'meGunnyStore',
  'meCardStore',
  'salesCloseStore',
  'receiptStore',
  // Monthly Entry's card/allotment block (22-allotment.js, 24-coll.js). The
  // legacy client has always tried to save these through the backup registry;
  // accepting them here means the month's allotment finally survives a reload
  // for both apps.
  'meAllotStore',
  'meCardConfirmed',
  // The month's Allotment, marked saved the same way its card counts are:
  // a month-close asks whether the person SAVED each section for this month,
  // not whether figures happen to sit in the boxes (monthly-entry/lib.ts).
  'meAllotConfirmed',
  'meAdvanceStore',
  // userStore is deliberately absent — users live in their own table with hashed
  // passwords (0002_users.sql) and are served by /api/users. Accepting it here
  // would let a client write a second, competing copy of the roster.
  '__counters',
  '__config',
  '__accounts',
  // Masters — seeded once from the engine's literals, then owned by the database.
  '__shops',
  '__commodities',
  '__crsMaster',
  '__holidays',
  // Full commodity records (id/names/unit/rate/section) for the converted
  // screens — the legacy '__commodities' row is a bare id list and cannot
  // carry rates, so it stays untouched for the classic app.
  '__commodityMaster',
  // PV officer groups and visit dates. A master, not shop data — it is not in
  // PROTECTED_STORES, so the clear-approval guard leaves it alone.
  '__pvOfficers',
]);

async function requireSession() {
  const jar = await cookies();
  return decodeSession(jar.get(SESSION_COOKIE)?.value);
}

export async function GET(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: 'Supabase is not configured on the server.' }, { status: 503 });
  }
  const session = await requireSession();
  if (!session) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });

  // Live sync asks for just the stores somebody else wrote since this client
  // read them (/api/sync tells it which); the first load asks for everything.
  const keys = (new URL(req.url).searchParams.get('keys') ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
    .slice(0, 50);
  let query = supabaseAdmin().from('crs_state').select('store_key, data, version').eq('scope', 'global');
  if (keys.length) query = query.in('store_key', keys);
  const { data, error } = await query;

  if (error) {
    console.error('[api/state] read failed:', error.code, error.message);
    const missing = error.code === 'PGRST205';
    return NextResponse.json(
      {
        error: missing
          ? 'The crs_state table does not exist — run supabase/migrations/0001_init.sql.'
          : 'Could not read state.',
      },
      { status: missing ? 503 : 500 },
    );
  }

  const stores: Record<string, unknown> = {};
  const versions: Record<string, number> = {};
  for (const row of data ?? []) {
    // The approval record is not shop state. It carries other shops' reasons,
    // requester names and snapshots, and handing it to every signed-in client
    // would leak all three; /api/clear-requests serves it, scoped to the
    // caller. It is absent from ALLOWED_KEYS below for the matching reason —
    // an approval a client could write would not be an approval.
    if (row.store_key === CLEAR_STORE_KEY) continue;
    stores[row.store_key] = row.data;
    versions[row.store_key] = row.version;
  }
  // A commodity assigned to one shop is that shop's (engine/commodityScope.ts):
  // shop staff are sent the global rows and their own shop's, never another
  // shop's. Administrators see the whole master.
  if (session.role !== 'ADMIN' && Array.isArray(stores.__commodityMaster)) {
    stores.__commodityMaster = masterForShop(stores.__commodityMaster as ScopedRow[], typeof session.crsId === 'number' ? session.crsId : null);
  }

  return gzipJson(req, { stores, versions });
}

export async function POST(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: 'Supabase is not configured on the server.' }, { status: 503 });
  }
  const session = await requireSession();
  if (!session) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });

  let body: { stores?: Record<string, unknown>; patches?: Record<string, unknown>; versions?: Record<string, number> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Malformed request.' }, { status: 400 });
  }

  const stores = body.stores ?? {};
  const versions = body.versions ?? {};
  const db = supabaseAdmin();

  // ── Patches: only the records that changed (lib/statePatch.ts) ───────────
  // A large record store arrives as the records to set and the keys to drop.
  // It is laid over the row AS STORED AT THE VERSION THE BROWSER READ; any
  // other version is a conflict, answered as every conflict is (409 → the data
  // layer rebases and sends again). After this, `stores` holds the full store
  // and everything below — every guard, the write, the activity log — works
  // exactly as it did when the browser sent the whole store.
  const preloaded: Record<string, { data: unknown; version: number }> = {};
  const patches = Object.entries(body.patches ?? {}).filter(([k]) => ALLOWED_KEYS.has(k));
  if (patches.length) {
    if (patches.some(([k, p]) => !isStorePatch(p) || k in stores)) return NextResponse.json({ error: 'Malformed request.' }, { status: 400 });
    const { data: rows, error } = await db.from('crs_state').select('store_key, data, version').eq('scope', 'global').in('store_key', patches.map(([k]) => k));
    if (error) return NextResponse.json({ error: 'Could not read state.' }, { status: 500 });
    const byKey = new Map((rows ?? []).map((r) => [r.store_key as string, r]));
    const stalePatches = patches.filter(([k]) => Number(byKey.get(k)?.version ?? 0) !== Number(versions[k] ?? 0) || !byKey.has(k)).map(([k]) => k);
    if (stalePatches.length) {
      return NextResponse.json({ error: 'Someone else saved these first.', conflicts: stalePatches, versions: {} }, { status: 409 });
    }
    for (const [k, p] of patches) {
      const row = byKey.get(k)!;
      preloaded[k] = { data: row.data, version: Number(row.version) };
      stores[k] = applyStorePatch(row.data, p as StorePatch);
    }
  }
  const savedVersions: Record<string, number> = {};
  const conflicts: string[] = [];

  // ── Clear/delete guard ────────────────────────────────────────────────────
  // Destroying saved figures needs an administrator's approval, and a shop may
  // only touch its own records. Both are decided here, on the difference
  // between what is stored and what is being written, because this endpoint is
  // where the data actually changes — a dialog in the browser is only manners.
  // Admins bypass: the point is a reviewed trail for shop staff.
  const isAdmin = session.role === 'ADMIN';
  /** What the database held for the stores read below — the guards judge against it, and the activity log records the difference. */
  let stored: Record<string, unknown> = {};
  const refuse = (module: string, crsId: number | null, reason: string) => recordActivity(session, [refusedDraft(module, crsId, reason)]);

  // The Commodity Master decides which commodities every shop's screens carry
  // and which shop a commodity belongs to — an administrator's to change.
  // (Shop staff are also sent a filtered copy, so one written back from their
  // browser would drop every other shop's commodities.)
  if (!isAdmin && '__commodityMaster' in stores) {
    await refuse('Commodities', typeof session.crsId === 'number' ? session.crsId : null, 'Refused: only an administrator may change the Commodity Master');
    return NextResponse.json({ error: 'Only an administrator may change the Commodity Master.' }, { status: 403 });
  }

  const touched = Object.keys(stores).filter(isProtectedStore);
  if (touched.length) {
    // The stock guard judges a keyed Receipt against the Receipt Register, and
    // a save that changes only the day sheet does not carry the register with
    // it — the client posts just the stores that changed. So it is read here
    // whether or not it is being written.
    const needsRegister = 'entryStore' in stores || 'meManualStore' in stores;
    // A day sheet's Opening may move to its carried balance (engine/rechain.ts),
    // and the carry counts inspection on sheet-less days — so that is read too.
    // Whether a shop has used its one-time Initial Opening decides what its
    // staff may save as an Opening (engine/stockInit.ts) — never sent by a
    // client, always read here.
    const alsoRead = [
      ...(needsRegister ? ['receiptStore', STOCK_INIT_KEY] : []),
      // Which shop each commodity belongs to (inspectScopeWrite, below).
      ...(needsRegister || 'receiptStore' in stores ? ['__commodityMaster'] : []),
      ...('entryStore' in stores ? ['inspectionStore'] : []),
    ];
    // A patched store was read a moment ago at the browser's version — not read twice.
    const read = [...new Set([...touched, ...alsoRead])].filter((k) => !(k in preloaded));

    const { data: fetched } = read.length
      ? await db.from('crs_state').select('store_key, data, version').eq('scope', 'global').in('store_key', read)
      : { data: [] as { store_key: string; data: unknown; version: number }[] };
    const current = [...(fetched ?? []), ...Object.entries(preloaded).map(([store_key, r]) => ({ store_key, data: r.data, version: r.version }))];

    stored = {};
    const stale: string[] = [];
    for (const row of current ?? []) {
      const key = row.store_key as string;
      stored[key] = row.data;
      // Only what is actually being written can be stale. receiptStore is
      // often read here without being sent, and carries no version to compare.
      if (key in stores && Number(versions[key] ?? 0) !== Number(row.version)) stale.push(key);
    }

    if (!isAdmin) {
      // ── Clear/delete guard ────────────────────────────────────────────────
      // Destroying saved figures needs an administrator's approval, and a shop
      // may only touch its own records. Both are decided on the difference
      // between what is stored and what is being written, because this
      // endpoint is where the data actually changes — a dialog in the browser
      // is only manners. Admins bypass: the point is a reviewed trail for shop
      // staff.
      //
      // Version first, guard second. A client that has not seen someone else's
      // save is holding an old copy of every shop's data, and diffing against
      // it would read those untouched records as changes this user is making —
      // reported as another shop's, when the real answer is "reload". The 409
      // is also what the data layer already knows how to recover from.
      if (stale.length) {
        return NextResponse.json(
          { error: 'Someone else saved these first. Reload before saving again.', conflicts: stale, versions: {} },
          { status: 409 },
        );
      }

      const ownCrsId = typeof session.crsId === 'number' ? session.crsId : null;
      const verdict = inspectWrite(stored, stores, ownCrsId);

      if (verdict.foreign.length) {
        const shops = [...new Set(verdict.foreign.map((f) => f.crsId))].join(', ');
        await logEvent(null, 'blocked', session, `Attempted to change CRS ${shops} while signed in to CRS ${ownCrsId}`);
        await refuse(STORE_LABEL[verdict.foreign[0].store] ?? 'Data', ownCrsId, `Attempted to change CRS ${shops} while signed in to CRS ${ownCrsId}`);
        return NextResponse.json(
          { error: `This account may only change CRS ${ownCrsId} records — the save also altered CRS ${shops}.` },
          { status: 403 },
        );
      }

      // Shop staff never destroy saved figures — not even with an approval in
      // hand, because approving now does the deleting itself (clearExecute.ts).
      // So there is nothing to check against here: destructive is refused.
      if (verdict.destructive.length) {
        await logEvent(null, 'blocked', session, `Clear refused: ${describe(verdict.destructive)}`);
        await refuse(verdict.destructive[0].label, verdict.destructive[0].crsId, `Clear refused — needs admin approval: ${describe(verdict.destructive)}`);
        return NextResponse.json(
          {
            error: 'This entry already contains saved data. Admin approval is required to clear or reset this entry.',
            needsApproval: true,
            records: verdict.destructive,
          },
          { status: 403 },
        );
      }

      // A SAVED receipt is an administrator's to change — its date (Edit
      // Date; engine/receiptDate.ts) and, since 2026-11-29, its shop, Receipt
      // No., type and every commodity line (Edit; engine/receiptEdit.ts). Each
      // moves stock between days, months or shops, so shop staff are refused
      // here, not merely shown no button. Adding a new receipt is unchanged.
      if ('receiptStore' in stores) {
        const moved = receiptDateMoves(stored.receiptStore, stores.receiptStore);
        const edited = savedReceiptEdits(stored.receiptStore, stores.receiptStore);
        if (moved.length && edited.every((e) => e.fields.length === 1 && e.fields[0] === 'date')) {
          const m = moved[0];
          await logEvent(null, 'blocked', session, `Receipt date change refused: ${m.receiptNo} ${m.from} → ${m.to}`);
          await refuse('Receipt', m.crsId, `Refused: only an administrator may change a saved receipt's date (${m.receiptNo})`);
          return NextResponse.json({ error: 'Only an administrator may change a saved receipt’s date.' }, { status: 403 });
        }
        if (edited.length) {
          const e = edited[0];
          await logEvent(null, 'blocked', session, `Receipt edit refused: ${e.receiptNo} (${e.fields.join(', ')})`);
          await refuse('Receipt', e.crsId, `Refused: only an administrator may change a saved receipt (${e.receiptNo}: ${e.fields.join(', ')})`);
          return NextResponse.json({ error: 'Only an administrator may change a saved receipt.' }, { status: 403 });
        }
      }
    }

    // ── Stock field guard ───────────────────────────────────────────────────
    // Opening locks once saved and Receipt belongs to the Receipt Register —
    // both for shop staff only. Total and Closing are arithmetic, and that
    // binds administrators too: a statutory statement whose columns do not add
    // up is wrong no matter who keyed it. See src/lib/stockGuard.ts.
    const broken = inspectStockWrite(stored, stores, isAdmin);
    if (broken.length) {
      await logEvent(null, 'blocked', session, `Stock field guard refused: ${describeStock(broken)}`);
      const brokenIn = broken[0].store === 'entryStore' ? 'Daily Sales' : broken[0].store === 'meGunnyStore' ? 'Gunny Stock' : 'Monthly Entry';
      await refuse(brokenIn, broken[0].crsId, `Refused: ${describeStock(broken.slice(0, 3))}`);
      return NextResponse.json(
        { error: describeStock(broken.slice(0, 3)) + (broken.length > 3 ? ` (+${broken.length - 3} more)` : ''), stockViolations: broken },
        { status: 403 },
      );
    }

    // ── CRS 29 rice guard ───────────────────────────────────────────────────
    // A CRS 29 day is not complete without its Free Rice and Cost Rice, whoever
    // saves it — they print on the camp's C RICE statement. Every other shop
    // passes straight through. See src/lib/engine/crs29Rice.ts.
    const riceBroken = inspectRiceWrite(stored, stores);
    if (riceBroken.length) {
      await logEvent(null, 'blocked', session, `CRS 29 rice guard refused: ${describeRice(riceBroken)}`);
      await refuse('Daily Sales', 29, `Refused: ${describeRice(riceBroken.slice(0, 3))}`);
      return NextResponse.json(
        { error: describeRice(riceBroken.slice(0, 3)) + (riceBroken.length > 3 ? ` (+${riceBroken.length - 3} more)` : ''), riceViolations: riceBroken },
        { status: 403 },
      );
    }

    // ── Commodity scope guard ───────────────────────────────────────────────
    // A commodity assigned to one shop is not on any other shop's screens, so
    // a figure keyed into it for another shop would print nowhere — refused
    // for everyone. See src/lib/engine/commodityScope.ts.
    const master = (Array.isArray(stores.__commodityMaster) ? stores.__commodityMaster : stored.__commodityMaster) as ScopedRow[] | undefined;
    const scopeBroken = inspectScopeWrite(stored, stores, master);
    if (scopeBroken.length) {
      await logEvent(null, 'blocked', session, `Commodity scope guard refused: ${describeScope(scopeBroken)}`);
      await refuse('Commodities', scopeBroken[0].crsId, `Refused: ${describeScope(scopeBroken)}`);
      return NextResponse.json({ error: describeScope(scopeBroken), scopeViolations: scopeBroken }, { status: 403 });
    }
  }

  // The activity log compares what was stored with what is written. Protected
  // stores were read for the guards above; a master being written is read now,
  // before it is overwritten.
  for (const [k, r] of Object.entries(preloaded)) if (!(k in stored)) stored = { ...stored, [k]: r.data };
  const unread = Object.keys(stores).filter((k) => ALLOWED_KEYS.has(k) && !(k in stored) && k !== '__counters');
  if (unread.length) {
    const { data: prior } = await db.from('crs_state').select('store_key, data').eq('scope', 'global').in('store_key', unread);
    stored = { ...stored };
    for (const row of prior ?? []) stored[row.store_key as string] = row.data;
  }

  // Each store is its own row with its own version check, so they are written
  // side by side rather than one round trip after another — a Daily save
  // sends three or four. Every row still lands only at the version the client
  // read, and one that does not is a conflict exactly as before; running them
  // together changes how long the save takes, not what it writes.
  const writeOne = async (key: string, value: unknown): Promise<void> => {
    const expected = Number(versions[key] ?? 0);

    // New row: insert. A unique-violation means someone else created it first,
    // which is a conflict, not an error to swallow.
    if (!expected) {
      const { data, error } = await db
        .from('crs_state')
        .insert({ scope: 'global', store_key: key, data: value, version: 1, updated_by: session.username })
        .select('version')
        .maybeSingle();

      if (error) conflicts.push(key);
      else if (data) savedVersions[key] = data.version;
      return;
    }

    // Existing row: the update only matches while the version is untouched.
    const attempt = () =>
      db
        .from('crs_state')
        .update({
          data: value,
          version: expected + 1,
          updated_at: new Date().toISOString(),
          updated_by: session.username,
        })
        .eq('scope', 'global')
        .eq('store_key', key)
        .eq('version', expected)
        .select('version')
        .maybeSingle();

    let { data, error } = await attempt();
    // An ERROR is not a conflict: the database (or the way to it) failed this
    // one write while the stores beside it landed. The day sheets are the
    // largest row by far and so the likeliest to fail, which left a receipt
    // saved and its day sheet not (CRS 25, 23-12-2026). So it is tried again,
    // twice at most. The version check makes that safe: if the first attempt
    // did land after all, the row has moved on, nothing matches, and it is
    // answered as a conflict — which the data layer settles by reading the
    // row back.
    for (const wait of WRITE_RETRY_MS) {
      if (!error) break;
      console.error('[api/state] write failed, trying again:', key, error.code, error.message);
      await new Promise((r) => setTimeout(r, wait));
      ({ data, error } = await attempt());
    }
    if (error) console.error('[api/state] write failed:', key, error.code, error.message);

    if (error || !data) conflicts.push(key);
    else savedVersions[key] = data.version;
  };
  await Promise.all(Object.entries(stores).filter(([key]) => ALLOWED_KEYS.has(key)).map(([key, value]) => writeOne(key, value)));

  // The activity log: only the stores that actually landed. A refused or
  // conflicting store logs nothing here — its re-send will, once it lands.
  // Recorded AFTER the response is sent (next/server `after`): the log never
  // decides whether a save succeeds and already swallows its own failures, so
  // the person saving no longer waits for it. It is still written, from the
  // same `stored` / `landed` captured here.
  const landed = Object.fromEntries(Object.entries(stores).filter(([k]) => k in savedVersions));
  if (Object.keys(landed).length) {
    const rows = diffStateWrite(stored, landed, readHints((body as { activity?: unknown }).activity));
    after(() => recordActivity(session, rows));
  }

  // Every shop whose day sheets this save changed has its "started" record
  // brought into line with the stock data it now holds (engine/stockInit.ts):
  // a first Initial Opening starts it, an earlier one moves its first day, and
  // an administrator removing its only stock makes it a new shop again. After
  // the write, so a refused or conflicting save never changes it.
  if ('entryStore' in landed) {
    const shops = shopsTouchedBy(stored.entryStore, landed.entryStore);
    // Handed the day sheets just written, so it does not read 2.7 MB again.
    if (shops.length) await reconcileShops(shops, session.username, landed.entryStore);
  }

  if (conflicts.length) {
    return NextResponse.json(
      {
        error: 'Someone else saved these first. Reload before saving again.',
        conflicts,
        versions: savedVersions,
      },
      { status: 409 },
    );
  }

  return NextResponse.json({ ok: true, versions: savedVersions });
}
