/**
 * Clear/delete approval requests.
 *
 * GET  — an admin sees every request; a shop user sees only its own.
 * POST — a shop user asks for permission to clear an entry. AN ADMINISTRATOR'S
 *        POST CLEARS IT (office, 2026-12-30): there is nobody to ask, so no
 *        approval is raised and nobody is notified. The snapshot of
 *        what is about to be destroyed is taken HERE, from the database, not
 *        from the request body: the whole point is a record of what was there,
 *        and a client that wants the data gone is not the right witness.
 */
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { supabaseConfigured } from '@/lib/supabaseAdmin';
import { SESSION_COOKIE, decodeSession } from '@/lib/session';
import { crsOfKey, isProtectedStore, periodOfKey, STORE_LABEL } from '@/lib/clearGuard';
import { mutateClearDb, readClearDb, type StoredRequest } from '@/lib/clearStore';
import { onClearRequested } from '@/lib/notify/approvals';
import { monthDayKeys } from '@/lib/clearExecute';
import { runClaimed } from '@/lib/clearRun';
import { readStores } from '@/lib/stateStore';
import { clearRequestDraft } from '@/lib/activityLog/core';
import { recordActivity } from '@/lib/activityLog/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** A clear still `clearing` after this long was cut off; an administrator may run it again. */
const CUT_OFF_MS = 90_000;

async function session() {
  const jar = await cookies();
  return decodeSession(jar.get(SESSION_COOKIE)?.value);
}

export async function GET(req: Request) {
  if (!supabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on the server.' }, { status: 503 });
  const s = await session();
  if (!s) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });

  const status = new URL(req.url).searchParams.get('status');

  let requests: StoredRequest[];
  try {
    requests = (await readClearDb()).requests;
  } catch {
    return NextResponse.json({ error: 'Could not read clear requests.' }, { status: 500 });
  }

  // A shop sees only its own — the reasons and snapshots are not public.
  if (s.role !== 'ADMIN') requests = requests.filter((r) => r.crsId === s.crsId);
  if (status && status !== 'all') requests = requests.filter((r) => r.status === status);
  requests = [...requests].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 200);

  return NextResponse.json({ requests });
}

export async function POST(req: Request) {
  if (!supabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on the server.' }, { status: 503 });
  const s = await session();
  if (!s) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as {
    crsId?: number;
    shopName?: string;
    storeKeys?: string[];
    scopeKind?: string;
    scopeLabel?: string;
    reason?: string;
  };

  const crsId = Number(body.crsId);
  if (!Number.isInteger(crsId) || crsId <= 0) return NextResponse.json({ error: 'A CRS shop is required.' }, { status: 400 });
  if (s.role !== 'ADMIN' && s.crsId !== crsId) {
    return NextResponse.json({ error: 'You may only request a clear for your own shop.' }, { status: 403 });
  }

  // Decided from the session, never from the request.
  const isAdmin = s.role === 'ADMIN';
  const reason = String(body.reason ?? '').trim() || (isAdmin ? 'Cleared by the administrator' : '');
  if (!isAdmin && reason.length < 5) return NextResponse.json({ error: 'Please give a reason for clearing this entry.' }, { status: 400 });

  const storeKeys = [...new Set((body.storeKeys ?? []).map(String).filter(Boolean))];
  if (!storeKeys.length) return NextResponse.json({ error: 'Nothing was selected to clear.' }, { status: 400 });
  if (storeKeys.some((k) => crsOfKey(k) !== crsId)) {
    return NextResponse.json({ error: 'The selected records do not all belong to this shop.' }, { status: 400 });
  }

  // Snapshot what is actually stored for those keys, and note which modules
  // they belong to, so the admin sees the real figures rather than a claim.
  const { rows: stored, error: readErr } = await readStores();
  if (readErr) return NextResponse.json({ error: 'Could not read the current data.' }, { status: 500 });
  const rows = Object.entries(stored).map(([store_key, r]) => ({ store_key, data: r.data }));

  // A month clear takes the month's Daily Sales sheets and their inspection
  // with it (clearExecute.ts), so the snapshot — the administrator's record of
  // what is about to go — holds those days too.
  const dataOf = (store: string) => rows.find((r) => r.store_key === store)?.data;
  const alsoGoing: Record<string, string[]> = { entryStore: [], inspectionStore: [] };
  for (const k of storeKeys) {
    const mo = /^(\d+)_(\d{1,2})_(\d{4})$/.exec(k);
    if (!mo) continue;
    const days = monthDayKeys({ entryStore: dataOf('entryStore'), inspectionStore: dataOf('inspectionStore') }, Number(mo[1]), Number(mo[2]), Number(mo[3]));
    alsoGoing.entryStore.push(...days.entryStore);
    alsoGoing.inspectionStore.push(...days.inspectionStore);
  }

  const snapshot: Record<string, unknown> = {};
  const modules = new Set<string>();
  for (const row of rows) {
    const store = row.store_key;
    if (!isProtectedStore(store)) continue;
    const data = row.data;
    if (store === 'receiptStore') {
      const hit = (Array.isArray(data) ? data : []).filter((r) => r && storeKeys.includes(String((r as { id?: unknown }).id ?? '')));
      if (hit.length) {
        snapshot[store] = hit;
        modules.add(STORE_LABEL[store]);
      }
      continue;
    }
    if (!data || typeof data !== 'object') continue;
    const picked: Record<string, unknown> = {};
    for (const k of [...storeKeys, ...(alsoGoing[store] ?? [])]) {
      const rec = (data as Record<string, unknown>)[k];
      if (rec !== undefined) picked[k] = rec;
    }
    if (Object.keys(picked).length) {
      snapshot[store] = picked;
      modules.add(STORE_LABEL[store] ?? store);
    }
  }

  if (!Object.keys(snapshot).length) {
    return NextResponse.json({ error: 'There is no saved data for this entry — the form can simply be cleared.' }, { status: 400 });
  }

  const scopeLabel = String(body.scopeLabel ?? periodOfKey(storeKeys[0] ?? ''));
  const want = [...storeKeys].sort().join('|');

  try {
    const created = await mutateClearDb(s.username, (db) => {
      // One open request per shop + key set, so the admin queue cannot fill
      // with duplicates of the same day.
      const open = db.requests.find(
        (r) => r.crsId === crsId && (r.status === 'pending' || r.status === 'clearing') && [...r.storeKeys].sort().join('|') === want,
      );
      const at = new Date().toISOString();
      if (open && isAdmin && !(open.status === 'clearing' && Date.now() - Date.parse(open.decidedAt ?? open.createdAt) < CUT_OFF_MS)) {
        // The shop had asked for this same clear: the administrator clearing
        // it answers that request, so it does not stay waiting.
        const own = open.requestedRole === 'ADMIN';
        Object.assign(open, { status: 'clearing', decidedBy: s.username, decidedAt: at, decisionNote: reason, lastError: null });
        db.events.push({ requestId: open.id, event: 'approved', actor: s.username, actorRole: s.role, at, detail: `Cleared directly by ${s.username}` });
        return { duplicate: false as const, own, request: { ...open } };
      }
      if (open) return { duplicate: true as const, request: open };

      const rec: StoredRequest = {
        id: ++db.seq,
        crsId,
        shopName: String(body.shopName ?? '').slice(0, 200),
        storeKeys,
        modules: [...modules],
        scopeKind: String(body.scopeKind ?? 'day'),
        scopeLabel,
        requestedBy: s.username,
        requestedById: s.userId ?? null,
        requestedRole: s.role,
        reason: reason.slice(0, 2000),
        snapshot,
        status: isAdmin ? 'clearing' : 'pending',
        createdAt: at,
        decidedBy: isAdmin ? s.username : null,
        decidedAt: isAdmin ? at : null,
        decisionNote: null,
        clearedAt: null,
        clearedRecords: [],
        lastError: null,
      };
      db.requests.push(rec);
      db.events.push({
        requestId: rec.id,
        event: isAdmin ? 'admin-clear' : 'requested',
        actor: s.username,
        actorRole: s.role,
        at: rec.createdAt,
        detail: `${[...modules].join(', ')} — ${scopeLabel}: ${reason}`.slice(0, 2000),
      });
      return { duplicate: false as const, own: isAdmin, request: rec };
    });

    if (created.duplicate) {
      return NextResponse.json({ error: isAdmin ? 'This entry is already being cleared. Please wait a moment.' : 'A request for this entry is already waiting for the administrator.', request: created.request }, { status: 409 });
    }
    if (isAdmin) return await runClaimed(created.request, s, reason, created.own);
    // A duplicate returned above never reaches here, so the administrators are
    // told once per request, not once per click.
    await onClearRequested(created.request, s);
    await recordActivity(s, [clearRequestDraft(created.request, 'requested')]);
    return NextResponse.json({ request: created.request });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not create the request.' }, { status: 500 });
  }
}
