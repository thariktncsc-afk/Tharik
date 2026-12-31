'use client';

/**
 * Typed client data layer for the converted (React) routes.
 *
 * Same wire contract and semantics as the legacy persistence layer
 * (src/legacy/36-persistence.js), so both apps can run against the same
 * database during the conversion:
 *
 *   load     GET  /api/state  → all stores + versions; GET /api/users → roster
 *   save     POST /api/state  → only stores whose JSON changed, each with the
 *            version it was read at; 409 means someone else saved first —
 *            this client's changes are laid over theirs and sent again
 *   autosave dirty check every 5 s; flush with keepalive on hide/pagehide
 *   live     GET  /api/sync every 4 s while visible → which stores changed;
 *            GET /api/state?keys=… for just those (see "Live sync" below)
 *
 * Store keys and JSON shapes are exactly the engine's (BACKUP_STORES), so the
 * database needs no migration and the Excel import tool keeps working.
 *
 * React reads go through useStore()/useDataStatus() (useSyncExternalStore).
 * Writes go through set()/update(), which replace the top-level reference —
 * that reference change is what wakes subscribed components.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { EngineUser } from '@/lib/authClient';
import { rebaseStore } from '@/lib/storeMerge';
import { diffStore, PATCH_MIN_CHARS, type StorePatch } from '@/lib/statePatch';

export type StoreKey =
  | 'entryStore'
  | 'inspectionStore'
  | 'monthlyStore'
  | 'meManualStore'
  | 'meSourceStore'
  | 'meRemitStore'
  | 'meGunnyStore'
  | 'meCardStore'
  | 'salesCloseStore'
  | 'receiptStore'
  | 'meAllotStore'
  | 'meCardConfirmed'
  | 'meAllotConfirmed'
  | 'meAdvanceStore'
  | '__counters'
  | '__config'
  | '__accounts'
  | '__shops'
  | '__commodities'
  | '__crsMaster'
  | '__holidays'
  | '__commodityMaster'
  | '__pvOfficers'
  /** Read-only here: which shops have used their one-time Initial Opening (engine/stockInit.ts). Only the server writes it. */
  | '__stockInit'
  /** Read-only here: Payment Access Control switches (payments/gate.ts). Only /api/payments/gate writes it. */
  | '__paymentGate';

export type DataStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * Things a screen can wait on that are not stores: the clear-request record
 * (served scoped by /api/clear-requests), payment orders, the activity log,
 * the signed-in person's notifications (their own tables) and Payment
 * Management's obligations (`paymgmt`: every shop's for an administrator, the
 * shop's own otherwise). Each is a revision that changes when the thing does.
 */
export type LiveTopic = 'clears' | 'payments' | 'activity' | 'inbox' | 'paymgmt';
type WatchedTopic = Exclude<LiveTopic, 'clears'>;

const POLL_MS = 5000;
const LIVE_MS = 4000;
/**
 * A screen left open with nobody at it asks less often: Supabase bills what it
 * sends, and most of that was these questions (office, 2026-12-31). The first
 * tap, key or scroll asks at once, then it is every LIVE_MS again.
 */
const IDLE_AFTER_MS = 60_000;
const IDLE_LIVE_MS = 20_000;
const USE_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

/** Is a live beat due? Exported for tools/verify-live-sync.mjs. */
export function liveBeatDue(now: number, lastAsked: number, lastUsed: number): boolean {
  return now - lastUsed < IDLE_AFTER_MS || now - lastAsked >= IDLE_LIVE_MS - LIVE_MS / 2;
}
/**
 * saveConfirmed(): how many saves it will follow one after another before
 * giving up — the one already in flight, then its own. It WAITS on each save
 * rather than polling, so the tick shows the moment the database answers
 * (it used to check every 120 ms, which could hold the tick back that long).
 */
const FLUSH_TRIES = 4;

/** A save that keeps meeting fresh conflicts gives up after this many rounds. */
const REBASE_ROUNDS = 3;

/** A keepalive request may carry 64 KB; a little under it, for the headers. */
const KEEPALIVE_MAX = 60_000;

/** Waits before trying a save again whose connection dropped (see `post`). */
const RETRY_DELAYS_MS = [1000, 3000];

/** Waits before asking again when the records could not be read (see `load`). */
const LOAD_RETRY_MS = [1000, 3000];

/** What a save that never reached the server says, in place of "Failed to fetch". */
export const NO_CONNECTION =
  'Could not reach the server — the internet connection dropped. Your figures are still on this screen and are sent again automatically; press Save once the connection is back.';

type Fetched = { stores: Record<string, unknown>; versions: Record<string, number> };
type Changed = { stores: Record<string, unknown>; versions: Record<string, number>; jsons: Record<string, string> };
type EditHints = Record<string, Record<string, 'edited' | 'closed'>>;

class CrsDataStore {
  private stores: Partial<Record<StoreKey, unknown>> = {};
  private versions: Partial<Record<StoreKey, number>> = {};
  /** JSON last confirmed to be on the server — the dirty check compares against this. */
  private serverJson: Partial<Record<StoreKey, string>> = {};
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private saving = false;
  /** The save now in flight, so saveConfirmed() can wait on it instead of polling. */
  private inFlight: Promise<boolean> | null = null;
  private loading = false;
  private polling = false;
  private lastAsked = 0;
  private lastUsed = 0;
  private revisions: Record<LiveTopic, number | string> = { clears: 0, payments: '', activity: '', inbox: '', paymgmt: '' };
  private watchers: Record<WatchedTopic, number> = { payments: 0, activity: 0, inbox: 0, paymgmt: 0 };
  /** Records the person edited since the last save — sent so the activity log can tell their edit from a recalculation. */
  private edits: EditHints = {};

  status: DataStatus = 'idle';
  /**
   * The records have been read at least once. Until then a screen must not
   * draw figures: empty stores look exactly like a shop with no data.
   */
  loaded = false;
  lastError = '';
  users: EngineUser[] = [];

  // ── React wiring ──────────────────────────────────────────────────────────
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private emit() {
    this.listeners.forEach((fn) => fn());
  }

  get<T = unknown>(key: StoreKey): T | undefined {
    return this.stores[key] as T | undefined;
  }

  /** Parsed once per saved JSON, so a subscriber gets one stable object until the database copy changes. */
  private savedCache: Partial<Record<StoreKey, { json: string; value: unknown }>> = {};

  /**
   * A store as last CONFIRMED to be in the database — never a change still
   * being sent, nor one the server refused. For figures that must describe
   * what is saved (Daily Entry's "Last Entry Date"), not what is typed.
   */
  getSaved<T = unknown>(key: StoreKey): T | undefined {
    const json = this.serverJson[key];
    if (json === undefined) return undefined;
    const hit = this.savedCache[key];
    if (hit && hit.json === json) return hit.value as T;
    const value = JSON.parse(json) as unknown;
    this.savedCache[key] = { json, value };
    return value as T;
  }

  /** Replace a store's value outright. */
  set(key: StoreKey, value: unknown) {
    this.stores[key] = value;
    this.emit();
  }

  /** Shallow-clone-and-mutate helper: update('meCardStore', d => { d[k] = v; }) */
  update<T extends object>(key: StoreKey, mutate: (draft: T) => void) {
    const cur = (this.stores[key] ?? {}) as T;
    const draft = (Array.isArray(cur) ? [...(cur as unknown[])] : { ...cur }) as T;
    mutate(draft);
    this.stores[key] = draft;
    this.emit();
  }

  /**
   * Say which record the person is saving by hand — the day sheet on Daily
   * Entry, the month on Monthly Entry. Only a label for the activity log: the
   * server still logs exactly what changed, and uses this to tell the edited
   * record from the later days a save recalculates (activityLog/core.ts).
   */
  markEdited(store: StoreKey, key: string, kind: 'edited' | 'closed' = 'edited') {
    (this.edits[store] ??= {})[key] = kind;
  }

  // ── Load ──────────────────────────────────────────────────────────────────
  /**
   * Read everything. A read that fails is tried twice more, then the status is
   * 'error' and the live beat keeps asking (`poll`) until it succeeds. It used
   * to be asked once: one failed read left Daily and Monthly Entry drawn as an
   * empty shop, all zeros, until the page was reloaded (office, 2026-12-25).
   */
  async load(): Promise<boolean> {
    if (this.loading) return false;
    this.loading = true;
    if (this.status === 'idle') this.status = 'loading';
    this.emit();
    try {
      let stateRes!: Response;
      let usersRes!: Response;
      let payload: { stores?: unknown; versions?: unknown } | null = null;
      for (let attempt = 0; ; attempt++) {
        try {
          [stateRes, usersRes] = await Promise.all([
            fetch('/api/state', { cache: 'no-store', headers: { Accept: 'application/json' } }),
            fetch('/api/users', { cache: 'no-store', headers: { Accept: 'application/json' } }),
          ]);
          if (stateRes.status === 401) throw Object.assign(new Error('Your sign-in has ended. Please sign out and sign in again.'), { final: true });
          if (!stateRes.ok) throw new Error(`The server could not read the records (${stateRes.status}).`);
          payload = await stateRes.json();
          if (!payload?.stores || typeof payload.stores !== 'object') throw new Error('The server sent an incomplete answer.');
          break;
        } catch (err) {
          if ((err as { final?: boolean }).final || attempt >= LOAD_RETRY_MS.length) throw err;
          await new Promise((r) => setTimeout(r, LOAD_RETRY_MS[attempt]));
        }
      }
      const stores = payload.stores as Record<string, unknown>;
      const versions = (payload?.versions ?? {}) as Record<string, number>;

      for (const [key, value] of Object.entries(stores)) {
        this.stores[key as StoreKey] = value;
        this.versions[key as StoreKey] = versions[key];
        this.serverJson[key as StoreKey] = JSON.stringify(value);
      }

      if (usersRes.ok) {
        const ub = await usersRes.json().catch(() => ({}));
        this.users = ub?.users ?? [];
      }

      this.status = 'ready';
      this.loaded = true;
      this.lastError = '';
      return true;
    } catch (err) {
      this.status = 'error';
      this.lastError = err instanceof TypeError ? 'The server could not be reached. Please check the internet connection.' : err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      this.loading = false;
      this.emit();
    }
  }

  /** Re-read just the users roster (after a CRUD call on /api/users). */
  async reloadUsers(): Promise<void> {
    try {
      const r = await fetch('/api/users', { headers: { Accept: 'application/json' } });
      if (!r.ok) return;
      const b = await r.json().catch(() => ({}));
      this.users = b?.users ?? this.users;
      this.emit();
    } catch {
      /* the next full load refreshes it */
    }
  }

  /** Just these stores, as the server holds them now. */
  private async fetchStores(keys: string[]): Promise<Fetched | null> {
    try {
      const r = await fetch(`/api/state?keys=${encodeURIComponent(keys.join(','))}`, { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!r.ok) return null;
      const b = await r.json().catch(() => null);
      return b ? { stores: b.stores ?? {}, versions: b.versions ?? {} } : null;
    } catch {
      return null;
    }
  }

  /**
   * Take the server's copy of one store — keeping whatever this client changed
   * and has not saved yet, laid over it record by record (storeMerge.ts). With
   * nothing unsaved it is simply the server's copy.
   */
  private absorb(key: StoreKey, remote: unknown, version: number) {
    const base = this.serverJson[key];
    const localJson = JSON.stringify(this.stores[key]);
    this.stores[key] =
      localJson === undefined || localJson === base ? remote : rebaseStore(key, base === undefined ? undefined : JSON.parse(base), this.stores[key], remote);
    this.versions[key] = version;
    this.serverJson[key] = JSON.stringify(remote);
  }

  // ── Save ──────────────────────────────────────────────────────────────────
  private collectChanged(): Changed | null {
    const stores: Record<string, unknown> = {};
    const versions: Record<string, number> = {};
    /** What the server will hold once this lands — kept, not worked out a second time (4 MB of day sheets). */
    const jsons: Record<string, string> = {};
    let any = false;
    for (const key of Object.keys(this.stores) as StoreKey[]) {
      const json = JSON.stringify(this.stores[key]);
      if (json === undefined || json === this.serverJson[key]) continue;
      // As it stands now: the request is put together before anything can change it.
      stores[key] = this.stores[key];
      versions[key] = this.versions[key] ?? 0;
      jsons[key] = json;
      any = true;
    }
    return any ? { stores, versions, jsons } : null;
  }

  /**
   * Save, and answer the question a save CONFIRMATION has to ask: is what is
   * on this screen now in the database?
   *
   * `save()` answers false for three different things — a refusal, a save
   * already in flight, and nothing left to send — and only the first is a
   * failure. The autosave beat runs every 5 s, so a clerk pressing save can
   * easily land on one of the other two and be told their day was not saved
   * when it was. So this waits for an in-flight save to finish and then asks
   * again; "nothing left to send" at that point means another round carried
   * these records, which is stored (unless it came back refused, which leaves
   * the reason in lastError).
   *
   * Nothing else changes: the save path itself is untouched.
   */
  async saveConfirmed(): Promise<boolean> {
    for (let i = 0; i < FLUSH_TRIES; i++) {
      if (this.status !== 'ready') return false;
      if (!this.saving) {
        // The save itself looks for changes; nothing sent means nothing was left to send.
        const run = this.save();
        if (!this.saving) return !this.lastError;
        return await run;
      }
      // A save is already carrying (some of) these records: wait for its
      // answer — no fixed delay — then ask again.
      await this.inFlight?.catch(() => false);
    }
    return false;
  }

  /**
   * What actually goes over the wire for a save (lib/statePatch.ts). A large
   * store keyed by record — the day sheets of every shop in one 2.7 MB row —
   * goes as the records that differ from the copy this browser last saw from
   * the server, and the keys it removed; arrays and small stores go whole.
   * The server lays the patch over that same version (any other is a 409,
   * rebased as before), so it ends up writing exactly the store that used to
   * be sent whole. `payload` itself is unchanged: on success it is still what
   * this browser records as the server's copy.
   */
  private wire(payload: Changed, hints: Record<string, unknown>) {
    const stores: Record<string, unknown> = {};
    const patches: Record<string, StorePatch> = {};
    for (const [key, value] of Object.entries(payload.stores)) {
      const base = this.serverJson[key as StoreKey];
      const patch = base && base.length >= PATCH_MIN_CHARS && payload.versions[key] ? diffStore(this.getSaved(key as StoreKey), value) : null;
      if (patch) patches[key] = patch;
      else stores[key] = value;
    }
    return {
      stores,
      versions: payload.versions,
      ...(Object.keys(patches).length ? { patches } : {}),
      ...(Object.keys(hints).length ? { activity: { edited: hints } } : {}),
    };
  }

  /**
   * POST a save, trying again on a dropped connection.
   *
   * A keepalive request (the flush when the tab is hidden) may carry at most
   * 64 KB — Chrome refuses a larger one outright with "Failed to fetch",
   * before sending anything. The day sheets of every shop share one store of
   * ~2.7 MB, so any flush carrying them failed every time and left that error
   * behind (office, 2026-11-28, CRS 26). A larger body goes as an ordinary
   * request. A connection that drops (no answer at all) is tried twice more,
   * 1 s and then 3 s later; any answer the server DID give is returned as it
   * is — a 409 is rebased by the caller, so a write that landed before the
   * connection dropped is never stored twice.
   */
  private async post(body: string, keepalive: boolean): Promise<Response> {
    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: keepalive && body.length < KEEPALIVE_MAX,
    };
    if (keepalive) return fetch('/api/state', init); // the page is going away: no waiting
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetch('/api/state', init);
      } catch (err) {
        if (!(err instanceof TypeError) || attempt >= RETRY_DELAYS_MS.length) throw err;
        await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      }
    }
  }

  save(opts?: { keepalive?: boolean }): Promise<boolean> {
    if (this.status !== 'ready' || this.saving) return Promise.resolve(false);
    const changed = this.collectChanged();
    if (!changed) return Promise.resolve(false);
    // Marked in flight synchronously, so a second press in the same instant
    // waits on this save instead of sending the same records again.
    this.saving = true;
    const run = this.send(changed, opts);
    this.inFlight = run;
    return run;
  }

  private async send(first: Changed, opts?: { keepalive?: boolean }): Promise<boolean> {
    // Taken now so a record marked while this save is in flight rides the next one.
    const hints = this.edits;
    this.edits = {};
    let sent = false;
    try {
      for (let round = 0; round < REBASE_ROUNDS; round++) {
        const payload = round ? this.collectChanged() : first;
        // Nothing left to send after a rebase: somebody saved the same thing.
        // What this screen holds IS stored, so an earlier failure's message
        // no longer applies (it used to survive and be shown by the next Save
        // button press as "Failed to fetch" — office, 2026-11-28, CRS 26).
        if (!payload) {
          sent = round > 0;
          if (sent && this.lastError) {
            this.lastError = '';
            this.emit();
          }
          return sent;
        }

        const body = JSON.stringify(this.wire(payload, hints));
        const r = await this.post(body, !!opts?.keepalive);
        const res = await r.json().catch(() => ({}));

        if (r.status === 409) {
          // Someone else wrote first. Every shop shares these rows, so this is
          // ordinary, not an error: whatever did land is current, and each
          // conflicting store is fetched and this client's changes laid over
          // it (storeMerge.ts) — then sent again. Reloading instead would throw
          // away the sheet the clerk just watched save.
          const landed = (res?.versions ?? {}) as Record<string, number>;
          for (const key of Object.keys(landed) as StoreKey[]) {
            this.versions[key] = landed[key];
            this.serverJson[key] = payload.jsons[key];
          }
          const conflicts = (Array.isArray(res?.conflicts) ? (res.conflicts as string[]) : Object.keys(payload.stores)).filter((k) => !(k in landed));
          if (conflicts.length) {
            const fresh = await this.fetchStores(conflicts);
            if (!fresh) {
              // The conflicting stores could not be read back just now (the
              // connection, or the database, is having a bad moment). What
              // this screen holds is still unsaved, so it is KEPT: the next
              // autosave beat meets the conflict again and rebases then.
              // This used to reload everything, which replaced the unsaved
              // records with the server's copy — and since the stores that
              // did land stay landed, a receipt was saved while the day sheet
              // it changed was silently dropped (CRS 25, 23-12-2026).
              this.lastError = NO_CONNECTION;
              this.emit();
              return false;
            }
            for (const [key, value] of Object.entries(fresh.stores)) this.absorb(key as StoreKey, value, Number(fresh.versions[key]) || 0);
            this.emit();
          }
          continue;
        }
        if (r.status === 403) {
          // A REFUSAL, not a race — a clear needing approval, or a locked field.
          // This write will never be accepted, so holding on to it leaves the
          // screen showing something the database does not have (a receipt that
          // looks deleted but is not) and re-sends it on every autosave, filling
          // the audit trail with the same rejection. Take the server's copy back
          // and keep the reason: load() clears lastError on the way through.
          sent = true; // refused for good — its hints go with it
          const why = res?.error || 'That change was refused.';
          await this.load();
          this.lastError = why;
          this.emit();
          return false;
        }
        if (!r.ok) throw new Error(res?.error || `server returned ${r.status}`);

        const vs = (res?.versions ?? {}) as Record<string, number>;
        for (const key of Object.keys(payload.stores) as StoreKey[]) {
          if (vs[key] !== undefined) this.versions[key] = vs[key];
          this.serverJson[key] = payload.jsons[key];
        }
        this.lastError = '';
        sent = true;
        // The saved copy moved: whatever reads it (useSavedStore) updates now.
        this.emit();
        return true;
      }
      return false;
    } catch (err) {
      // fetch() rejects with a TypeError ("Failed to fetch") only when no
      // answer came back at all — the connection dropped. Say that in words;
      // the figures stay on the screen and the autosave sends them again.
      this.lastError =
        err instanceof TypeError
          ? NO_CONNECTION
          : err instanceof Error
            ? err.message
            : String(err);
      this.emit();
      return false;
    } finally {
      // Not delivered: keep the labels for the save that will carry the edit.
      if (!sent) {
        for (const [store, keys] of Object.entries(hints)) this.edits[store] = { ...keys, ...(this.edits[store] ?? {}) };
      }
      this.saving = false;
      this.inFlight = null;
    }
  }

  // ── Live sync ─────────────────────────────────────────────────────────────
  // A shop saves; an administrator's open screen shows it within a few
  // seconds, and the other way round — an approved clear, a payment decision.
  // /api/sync answers with store VERSIONS only, so a quiet beat costs a few
  // dozen integers; a store someone else wrote is then fetched on its own and
  // taken in, with this client's unsaved changes laid over it. Only the
  // components reading that store re-render. Why this is not Supabase
  // Realtime is explained in api/sync/route.ts.

  getRevision(topic: LiveTopic): number | string {
    return this.revisions[topic];
  }

  /** A screen showing orders or the activity log is open: include it in the beat. */
  watch(topic: LiveTopic): () => void {
    if (topic === 'clears') return () => undefined;
    this.watchers[topic]++;
    void this.poll();
    return () => {
      this.watchers[topic] = Math.max(0, this.watchers[topic] - 1);
    };
  }

  async poll(): Promise<void> {
    // The records could not be read: ask again, rather than leave the screen without them.
    if (this.status === 'error' && !this.loading) {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') await this.load();
      return;
    }
    if (this.status !== 'ready' || this.polling || this.loading) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    this.polling = true;
    this.lastAsked = Date.now();
    try {
      const topics = (Object.keys(this.watchers) as WatchedTopic[]).filter((t) => this.watchers[t] > 0);
      const r = await fetch(`/api/sync${topics.length ? `?topics=${topics.join(',')}` : ''}`, { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!r.ok) return;
      const b = (await r.json().catch(() => null)) as { versions?: Record<string, number>; clears?: number; payments?: string; activity?: string; inbox?: string; paymgmt?: string } | null;
      if (!b) return;

      let changed = false;
      for (const topic of ['clears', 'payments', 'activity', 'inbox', 'paymgmt'] as const) {
        const next = b[topic];
        if ((typeof next === 'number' || typeof next === 'string') && next !== this.revisions[topic]) {
          this.revisions = { ...this.revisions, [topic]: next };
          changed = true;
        }
      }

      const stale = Object.entries(b.versions ?? {})
        .filter(([key, v]) => Number(v) > (this.versions[key as StoreKey] ?? 0))
        .map(([key]) => key);
      if (stale.length && !this.saving) {
        const fresh = await this.fetchStores(stale);
        // A save that began while this was in flight still carries the
        // versions it read; taking the stores in under it now would hide its
        // conflict. It will meet the 409 and rebase — or the next beat will.
        if (fresh && !this.saving && !this.loading) {
          for (const [key, value] of Object.entries(fresh.stores)) {
            const v = Number(fresh.versions[key]) || 0;
            if (v <= (this.versions[key as StoreKey] ?? 0)) continue;
            this.absorb(key as StoreKey, value, v);
            changed = true;
          }
        }
      }
      if (changed) this.emit();
    } catch {
      /* offline for a moment — the next beat tries again */
    } finally {
      this.polling = false;
    }
  }

  // ── Lifecycle (owned by the (app) layout) ─────────────────────────────────
  start() {
    this.stop();
    this.timer = setInterval(() => void this.save(), POLL_MS);
    this.lastUsed = Date.now();
    this.liveTimer = setInterval(() => {
      // Records not read yet are asked for on every beat, used or not.
      if (this.status === 'error' || liveBeatDue(Date.now(), this.lastAsked, this.lastUsed)) void this.poll();
    }, LIVE_MS);
    for (const e of USE_EVENTS) window.addEventListener(e, this.onUse, { passive: true, capture: true });
    window.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('focus', this.onFocus);
    window.addEventListener('pagehide', this.flush);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.liveTimer) {
      clearInterval(this.liveTimer);
      this.liveTimer = null;
    }
    for (const e of USE_EVENTS) window.removeEventListener(e, this.onUse, { capture: true });
    window.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('focus', this.onFocus);
    window.removeEventListener('pagehide', this.flush);
  }

  /** Somebody is at the screen. After a quiet spell, catch up straight away. */
  private onUse = () => {
    const now = Date.now();
    const quiet = now - this.lastUsed >= IDLE_AFTER_MS;
    this.lastUsed = now;
    if (quiet) void this.poll();
  };
  private flush = () => {
    void this.save({ keepalive: true });
  };
  /** Leaving: save what is typed. Coming back: catch up straight away. */
  private onVisibility = () => {
    if (document.visibilityState === 'hidden') void this.save({ keepalive: true });
    else {
      this.lastUsed = Date.now();
      void this.poll();
    }
  };
  private onFocus = () => {
    this.lastUsed = Date.now();
    void this.poll();
  };
}

export const crsData = new CrsDataStore();

/** Subscribe a component to one store. Reference changes on every write. */
export function useStore<T = unknown>(key: StoreKey): T | undefined {
  return useSyncExternalStore(
    crsData.subscribe,
    () => crsData.get<T>(key),
    () => undefined,
  );
}

/** Subscribe to a store as SAVED in the database (see getSaved). */
export function useSavedStore<T = unknown>(key: StoreKey): T | undefined {
  return useSyncExternalStore(
    crsData.subscribe,
    () => crsData.getSaved<T>(key),
    () => undefined,
  );
}

/**
 * A value that changes whenever the topic does — put it in an effect's
 * dependencies to re-fetch when, say, a clear request is decided elsewhere.
 * Starts at 0 / '' and settles on the first beat.
 */
export function useLiveRevision(topic: LiveTopic): number | string {
  useEffect(() => crsData.watch(topic), [topic]);
  return useSyncExternalStore(
    crsData.subscribe,
    () => crsData.getRevision(topic),
    () => (topic === 'clears' ? 0 : ''),
  );
}

/** Have the records been read at least once? */
export function useDataLoaded(): boolean {
  return useSyncExternalStore(
    crsData.subscribe,
    () => crsData.loaded,
    () => false,
  );
}

export function useDataStatus(): { status: DataStatus; lastError: string } {
  const status = useSyncExternalStore(
    crsData.subscribe,
    () => crsData.status,
    () => 'idle' as DataStatus,
  );
  const lastError = useSyncExternalStore(
    crsData.subscribe,
    () => crsData.lastError,
    () => '',
  );
  return { status, lastError };
}

export function useUsers(): EngineUser[] {
  return useSyncExternalStore(
    crsData.subscribe,
    () => crsData.users,
    () => [],
  );
}
