/**
 * Reading and writing the stores in crs_state quickly (office, 2026-12-30:
 * "the tick is delayed"). Server only.
 *
 * Every shop's day sheets are ONE row, 4 MB in December 2026. Reading it takes
 * about half a second and writing it whole took 3.8 s typically on the live
 * database, 20 s at worst.
 *
 * READING asks for versions first and fetches only the stores whose version
 * this server has not already read. A (store, version) pair never changes:
 * every write bumps the version, so a copy held under it is the row.
 *
 * WRITING lays only the changed records over the row, inside the database
 * (migration 0009, save_store_patch), under the same version check. Until 0009
 * is run the whole row is written, exactly as before.
 */
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { CLEAR_STORE_KEY } from '@/lib/clearStore';
import type { StorePatch } from '@/lib/statePatch';

export type StoreRow = { data: unknown; version: number };
type DbError = { code?: string; message: string };

const held = new Map<string, StoreRow>();

/**
 * The stores as they stand in the database now: these, or (no keys) every one
 * but the clear-request record, which is not shop state. Never change what is
 * returned: the next request may be handed the same objects.
 */
export async function readStores(keys?: string[]): Promise<{ rows: Record<string, StoreRow>; error: DbError | null }> {
  const db = supabaseAdmin();
  const rows: Record<string, StoreRow> = {};
  if (keys && !keys.length) return { rows, error: null };
  let q = db.from('crs_state').select('store_key, version').eq('scope', 'global');
  if (keys) q = q.in('store_key', keys);
  const { data: heads, error } = await q;
  if (error) return { rows, error };

  const need: string[] = [];
  for (const h of heads ?? []) {
    const key = h.store_key as string;
    if (key === CLEAR_STORE_KEY) continue;
    const have = held.get(key);
    if (have && have.version === Number(h.version)) rows[key] = have;
    else need.push(key);
  }
  if (need.length) {
    const { data, error: e } = await db.from('crs_state').select('store_key, data, version').eq('scope', 'global').in('store_key', need);
    if (e) return { rows: {}, error: e };
    for (const r of data ?? []) {
      const row = { data: r.data as unknown, version: Number(r.version) || 0 };
      rows[r.store_key as string] = row;
      held.set(r.store_key as string, row);
    }
  }
  return { rows, error: null };
}

/** 0009 not run: do not ask for the function again for a while. */
let noPatchUntil = 0;

/**
 * Write one EXISTING store at the version it was read. Returns the new
 * version, or null when somebody else wrote first. `patch` is `value` as the
 * difference from the row at `expected`; without it the row is written whole.
 */
export async function writeStore(key: string, value: unknown, expected: number, by: string, patch?: StorePatch | null): Promise<{ version: number | null; error: DbError | null }> {
  const db = supabaseAdmin();
  const done = (version: number | null) => {
    if (version) held.set(key, { data: value, version });
    return { version, error: null };
  };
  if (patch && Date.now() >= noPatchUntil) {
    const { data, error } = await db.rpc('save_store_patch', { p_key: key, p_expected: expected, p_set: patch.set, p_del: patch.del, p_by: by });
    if (!error) return done(data == null ? null : Number(data));
    if (error.code !== 'PGRST202' && error.code !== '42883') return { version: null, error };
    noPatchUntil = Date.now() + 5 * 60_000;
    console.warn('[state] saves are slower than they need to be: run supabase/migrations/0009_fast_saves.sql');
  }
  const { data, error } = await db
    .from('crs_state')
    .update({ data: value, version: expected + 1, updated_at: new Date().toISOString(), updated_by: by })
    .eq('scope', 'global')
    .eq('store_key', key)
    .eq('version', expected)
    .select('version')
    .maybeSingle();
  return error ? { version: null, error } : done(data ? Number(data.version) : null);
}
