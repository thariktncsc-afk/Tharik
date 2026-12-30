/**
 * Carrying out a clear that has been claimed (status `clearing`), for both
 * ways one starts: an administrator approving a shop's request, and an
 * administrator clearing an entry themselves (`own`).
 *
 * The records go first and the request is marked cleared only afterwards; if
 * the deletion fails nothing is removed (executeClear puts back what it wrote).
 */
import { NextResponse } from 'next/server';
import type { Session } from '@/lib/session';
import { mutateClearDb, type StoredRequest } from '@/lib/clearStore';
import { executeClear } from '@/lib/clearExecute';
import { reconcileShops } from '@/lib/stockInitServer';
import { onClearDecided } from '@/lib/notify/approvals';
import { adminClearDraft, clearRequestDraft, clearedDrafts } from '@/lib/activityLog/core';
import { recordActivity } from '@/lib/activityLog/server';

export async function runClaimed(claimed: StoredRequest, s: Session, note: string, own = false): Promise<NextResponse> {
  let gone = false;
  try {
    const { cleared, recalculated } = await executeClear(claimed, s.username);
    gone = true;
    // The shop's "started" record follows what is left (engine/stockInit.ts):
    // clearing its only stock data — a wrong Initial Opening — makes it a new
    // shop again; clearing its first day moves the first day to the next one.
    await reconcileShops([claimed.crsId], s.username);
    const doneAt = new Date().toISOString();
    const final = await mutateClearDb(s.username, (db) => {
      const r = db.requests.find((x) => x.id === claimed.id)!;
      r.status = 'cleared';
      r.clearedAt = doneAt;
      r.clearedRecords = cleared;
      r.recalculatedKeys = recalculated;
      const removed = cleared.length
        ? `Removed ${cleared.length} record(s): ${cleared.map((c) => `${c.module} ${c.key}`).join(', ')}.`
        : 'Nothing left to remove — the records were already gone.';
      const carried = recalculated.length ? ` Opening re-carried on ${recalculated.length} later day sheet(s): ${recalculated.join(', ')}.` : '';
      db.events.push({
        requestId: r.id,
        event: 'cleared',
        actor: s.username,
        actorRole: s.role,
        at: doneAt,
        detail: (removed + carried).slice(0, 2000),
      });
      return { ...r };
    });
    // Told only now that the records are actually gone — never on approval
    // alone, which can still fail and put the request back to pending.
    // An administrator's own clear was never anybody's to approve: no notice.
    if (!own) await onClearDecided(final, s, 'cleared', note);
    // The approval, then each record it removed and each later day it
    // re-carried — all attributed to the administrator who approved.
    await recordActivity(s, [own ? adminClearDraft(final) : clearRequestDraft(final, 'approved', note), ...clearedDrafts(final, cleared, recalculated, own)]);
    return NextResponse.json({ request: final, cleared, recalculated });
  } catch (e) {
    // The data is untouched (executeClear rolls its own writes back), so the
    // request must not be left looking decided.
    const reason = e instanceof Error ? e.message : String(e);
    // Except when only the paperwork after the deletion failed: the records ARE
    // gone, and an administrator must not be told to clear them again.
    if (gone && own) {
      console.error(`[clear] #${claimed.id} was carried out but could not be marked cleared:`, reason);
      return NextResponse.json({ request: { ...claimed, status: 'cleared' } });
    }
    try {
      await mutateClearDb(s.username, (db) => {
        const r = db.requests.find((x) => x.id === claimed.id);
        if (!r) return;
        // A shop's request goes back to waiting. An administrator's own clear
        // is simply not done: it must never sit in the approvals.
        r.status = own ? 'cancelled' : 'pending';
        if (!own) {
          r.decidedBy = null;
          r.decidedAt = null;
        }
        r.lastError = reason.slice(0, 500);
        db.events.push({
          requestId: r.id,
          event: 'clear-failed',
          actor: s.username,
          actorRole: s.role,
          at: new Date().toISOString(),
          detail: reason.slice(0, 2000),
        });
      });
    } catch {
      /* the failure is reported to the admin either way */
    }
    await recordActivity(s, [clearRequestDraft(claimed, 'failed', reason.slice(0, 300))]);
    return NextResponse.json({ error: `The clear failed, so nothing was removed${own ? '. Please try again.' : ' and the request is still pending.'} ${reason}` }, { status: 500 });
  }
}
