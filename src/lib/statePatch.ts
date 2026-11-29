/**
 * Saving only the records that changed (office, 2026-11-29: "saving takes too
 * long", every module, every user).
 *
 * A store such as `entryStore` holds every shop's day sheets in ONE row —
 * 2.7 MB in November 2026 — and a save used to post the whole of it, then the
 * server wrote it back whole. A day's sheet is a few KB. So a store keyed by
 * record (a plain object: day sheets, months, remittance, gunny, card counts,
 * allotments …) goes as a PATCH: the records whose JSON differs from what this
 * browser last saw from the server, and the keys it removed. The server lays
 * the patch over the row AS STORED AT THE VERSION THE BROWSER READ — any
 * other version is a 409, rebased by the data layer exactly as before — and
 * from there the full store is what it always was: every guard, the write,
 * the activity log and the started-record see the same thing.
 *
 * Arrays (the Receipt Register, masters) and small stores still go whole.
 */
export type StorePatch = { set: Record<string, unknown>; del: string[] };

/** Below this a store goes whole: a patch saves nothing worth the extra step. */
export const PATCH_MIN_CHARS = 16_000;

export const isRecordStore = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The patch from `base` to `next`, or null when either is not a record store
 * (send the store whole instead). `baseJson` per record is compared as JSON,
 * which is exactly how the data layer decides a store changed at all.
 */
export function diffStore(base: unknown, next: unknown): StorePatch | null {
  if (!isRecordStore(base) || !isRecordStore(next)) return null;
  const set: Record<string, unknown> = {};
  const del: string[] = [];
  for (const [k, v] of Object.entries(next)) {
    if (!(k in base) || JSON.stringify(base[k]) !== JSON.stringify(v)) set[k] = v;
  }
  for (const k of Object.keys(base)) if (!(k in next)) del.push(k);
  return { set, del };
}

/** A well-formed patch: an object of records to set and a list of keys to remove. */
export function isStorePatch(p: unknown): p is StorePatch {
  if (!p || typeof p !== 'object') return false;
  const { set, del } = p as { set?: unknown; del?: unknown };
  return isRecordStore(set ?? {}) && Array.isArray(del ?? []) && ((del as unknown[]) ?? []).every((k) => typeof k === 'string');
}

/** `base` with the patch laid over it. Never mutates `base`. */
export function applyStorePatch(base: unknown, patch: StorePatch): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(isRecordStore(base) ? base : {}) };
  for (const k of patch.del ?? []) delete out[k];
  for (const [k, v] of Object.entries(patch.set ?? {})) out[k] = v;
  return out;
}
