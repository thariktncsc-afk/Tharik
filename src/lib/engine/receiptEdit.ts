/**
 * Editing a saved receipt in full (office, 2026-11-29) — an administrator's
 * correction on the Receipt Register: its date, type, Receipt No., CRS shop
 * and every commodity line (added, removed, more or less).
 *
 * - The receipt is changed IN PLACE: the same id, so nothing is duplicated and
 *   nothing reads it twice. What it held before is kept on the row
 *   (`history`, newest last: who, when, the old figures), and the activity
 *   log records the old and new values of every field.
 * - Everything downstream follows exactly as for a save, a delete or an Edit
 *   Date: the Receipt page republishes the month of the OLD shop and date and
 *   of the NEW ones (resyncReceiptMonth → day sheets, a hand-keyed month's
 *   copy, the projection), rebuilds the stock chain from each date, then
 *   Gunny. The DSS, COLL and the statements read the register itself.
 * - Administrators only. /api/state refuses a shop user's write that changes
 *   any of these fields on a saved receipt (`savedReceiptEdits`); the screen
 *   only hides the controls.
 * - Monthly Entry's own month row (`source: 'monthly-entry'`) is changed on
 *   Monthly Entry, never here.
 *
 * The receipt calculation rules are untouched: a line is `{ qty }`, plus
 * `pack` where the Receipt page keeps its Gunny / Poly switch.
 */
import { isIsoDate } from '@/lib/engine/receiptDate';

export type ReceiptLine = { qty: number; pack?: 'GUNNY' | 'POLY' };
export type ReceiptFields = {
  crsId: number;
  date: string;
  receiptNo: string;
  type: 'regular' | 'advance';
  items: Record<string, ReceiptLine>;
};
export type ReceiptHistory = { at: string; by: string; before: ReceiptFields };

type Loose = Record<string, unknown>;
type Row = { id: unknown; crsId?: unknown; date?: unknown; receiptNo?: unknown; type?: unknown; items?: unknown; source?: unknown; history?: unknown };

/** The editable fields of a saved row, in one canonical shape. */
export function fieldsOf(r: Row): ReceiptFields {
  const items: Record<string, ReceiptLine> = {};
  for (const [id, raw] of Object.entries((r.items ?? {}) as Record<string, unknown>)) {
    const it = raw && typeof raw === 'object' ? (raw as Loose) : { qty: raw };
    const line: ReceiptLine = { qty: Number(it.qty) || 0 };
    if (it.pack === 'POLY' || it.pack === 'GUNNY') line.pack = it.pack;
    items[id] = line;
  }
  return {
    crsId: Number(r.crsId) || 0,
    date: String(r.date ?? ''),
    receiptNo: String(r.receiptNo ?? ''),
    type: r.type === 'advance' ? 'advance' : 'regular',
    items,
  };
}

const canon = (f: ReceiptFields) =>
  JSON.stringify({ ...f, receiptNo: f.receiptNo.trim(), items: Object.fromEntries(Object.entries(f.items).sort(([a], [b]) => a.localeCompare(b))) });

const sameNo = (a: string, b: string) => a.trim().toUpperCase() === b.trim().toUpperCase();
const kg = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Why the edit cannot be saved — an empty list when it can. `allowed` is the
 * target shop's Receipt list (commodity ids); `today` is YYYY-MM-DD.
 */
export function receiptEditProblems(register: Row[], id: unknown, draft: ReceiptFields, allowed: Set<string>, today: string): string[] {
  const rec = register.find((r) => String(r.id) === String(id));
  if (!rec) return ['This receipt is no longer in the register — reload and try again.'];
  if (rec.source === 'monthly-entry') return ["This row is Monthly Entry's own month total — change it on Monthly Entry."];
  const out: string[] = [];
  if (!(Number.isInteger(draft.crsId) && draft.crsId >= 1 && draft.crsId <= 30)) out.push('Choose the CRS shop.');
  if (!draft.date || !isIsoDate(draft.date)) out.push('Enter a valid receipt date (DD-MM-YYYY).');
  else if (draft.date > today) out.push('A receipt cannot be dated after today.');
  const no = draft.receiptNo.trim();
  if (!no) out.push('Enter the Receipt No.');
  else {
    const dup = register.find((r) => String(r.id) !== String(id) && Number(r.crsId) === draft.crsId && sameNo(String(r.receiptNo ?? ''), no));
    if (dup) out.push(`CRS ${draft.crsId} already has receipt ${no} (dated ${String(dup.date ?? '')}) — a Receipt No. is used once per shop.`);
  }
  if (draft.type !== 'regular' && draft.type !== 'advance') out.push('Choose Regular or Advance.');
  const lines = Object.entries(draft.items);
  if (!lines.length) out.push('Keep at least one commodity — to remove the whole receipt, use Delete.');
  for (const [cid, it] of lines) {
    if (!(Number.isFinite(it.qty) && it.qty > 0)) out.push(`${cid}: the quantity must be a number above 0.`);
    if (!allowed.has(cid)) out.push(`${cid} is not on CRS ${draft.crsId}'s Receipt list.`);
  }
  if (!out.length && canon(fieldsOf(rec)) === canon({ ...draft, items: Object.fromEntries(lines.map(([k, v]) => [k, { ...v, qty: kg(v.qty) }])) })) {
    out.push('Nothing was changed.');
  }
  return out;
}

/** The register with receipt `id` replaced by `draft` — the same row and id, what it held kept in `history`. */
export function applyReceiptEdit<T extends Row>(register: T[], id: unknown, draft: ReceiptFields, by: string, at: string): T[] {
  return register.map((r) => {
    if (String(r.id) !== String(id)) return r;
    const items: Record<string, ReceiptLine> = {};
    for (const [cid, it] of Object.entries(draft.items)) items[cid] = it.pack ? { qty: kg(it.qty), pack: it.pack } : { qty: kg(it.qty) };
    const history = [...(Array.isArray(r.history) ? (r.history as ReceiptHistory[]) : []), { at, by, before: fieldsOf(r) }];
    return { ...r, crsId: draft.crsId, date: draft.date, receiptNo: draft.receiptNo.trim(), type: draft.type, items, history };
  });
}

export type SavedReceiptEdit = { id: string; crsId: number | null; receiptNo: string; fields: string[] };

/**
 * Saved receipts (matched by id, present on both sides) whose shop, date,
 * Receipt No., type or lines differ — what /api/state refuses from shop staff.
 * Monthly Entry's own month row is left out: a shop's month-close rewrites it.
 * A receipt removed altogether is the clear guard's to judge, not this.
 */
export function savedReceiptEdits(before: unknown, after: unknown): SavedReceiptEdit[] {
  const index = (v: unknown) => {
    const m = new Map<string, Row>();
    if (Array.isArray(v)) for (const r of v) if (r && typeof r === 'object' && (r as Row).id != null) m.set(String((r as Row).id), r as Row);
    return m;
  };
  const b = index(before);
  const out: SavedReceiptEdit[] = [];
  for (const [id, y] of index(after)) {
    const x = b.get(id);
    if (!x || x.source === 'monthly-entry' || y.source === 'monthly-entry') continue;
    const fx = fieldsOf(x);
    const fy = fieldsOf(y);
    const fields: string[] = [];
    if (fx.crsId !== fy.crsId) fields.push('CRS');
    if (fx.date !== fy.date) fields.push('date');
    if (fx.receiptNo.trim() !== fy.receiptNo.trim()) fields.push('Receipt No.');
    if (fx.type !== fy.type) fields.push('type');
    if (canon({ ...fx, crsId: 0, date: '', receiptNo: '', type: 'regular' }) !== canon({ ...fy, crsId: 0, date: '', receiptNo: '', type: 'regular' })) fields.push('commodities');
    if (fields.length) out.push({ id, crsId: Number(y.crsId ?? x.crsId) || null, receiptNo: String(y.receiptNo ?? x.receiptNo ?? id), fields });
  }
  return out;
}

/** Old → new, one line per change, for the confirmation dialog. */
export function describeReceiptEdit(before: ReceiptFields, after: ReceiptFields, name: (id: string) => string, dmy: (iso: string) => string): string[] {
  const out: string[] = [];
  if (before.crsId !== after.crsId) out.push(`CRS: ${before.crsId} → ${after.crsId}`);
  if (before.date !== after.date) out.push(`Date: ${dmy(before.date)} → ${dmy(after.date)}`);
  if (before.receiptNo.trim() !== after.receiptNo.trim()) out.push(`Receipt No.: ${before.receiptNo} → ${after.receiptNo.trim()}`);
  if (before.type !== after.type) out.push(`Type: ${before.type === 'advance' ? 'Advance' : 'Regular'} → ${after.type === 'advance' ? 'Advance' : 'Regular'}`);
  const f = (n: number) => n.toFixed(3);
  for (const cid of new Set([...Object.keys(before.items), ...Object.keys(after.items)])) {
    const x = before.items[cid];
    const y = after.items[cid];
    if (!x && y) out.push(`${name(cid)}: added ${f(y.qty)}`);
    else if (x && !y) out.push(`${name(cid)}: removed (was ${f(x.qty)})`);
    else if (x && y && kg(x.qty) !== kg(y.qty)) out.push(`${name(cid)}: ${f(x.qty)} → ${f(y.qty)}`);
    else if (x && y && (x.pack ?? '') !== (y.pack ?? '')) out.push(`${name(cid)}: ${x.pack ?? 'GUNNY'} → ${y.pack ?? 'GUNNY'}`);
  }
  return out;
}
