/**
 * The month's reconciliation from what is ON SCREEN, worked out in the browser
 * on every keystroke (office, 2026-12-31: the Excess on Monthly Remittance
 * followed only a save, and then a server answer).
 *
 * The same rule, line for line, as the statement engine's `stmtReconcile` /
 * `stmtRemitTotal` (src/legacy/44-remit-total.js), which the statements print.
 * tools/verify-reconcile.mjs runs both over the same months and holds them
 * equal. Change one and the other must follow.
 */
import { DSS_A, DSS_B } from '@/lib/engine/commodities';
import type { Reconcile, ReconcileItem } from './reconcile';

type Rates = { id?: unknown; rate?: unknown }[];
type Sheet = { a?: Record<string, { amount?: unknown }>; b?: Record<string, { amount?: unknown }>; remitAmount?: unknown; __projection?: unknown };
type RemitRec = Record<string, unknown>;

const TEA_SALT: Record<string, string> = { OOTY: 'OOTY (tea)', TAN: 'TAN (tea)', SALT_CIS: 'Salt (CIS)', SALT_RFFS: 'Salt (RFFS)' };
/** CRS Page 2's rows, in its order. */
const PAGE2_IDS = ['BRA', 'AAY', 'RRA', 'SUGAR', 'AAY_SUGAR', 'WHEAT', 'TOOR', 'PALM', 'OOTY', 'TAN', 'SALT_CIS', 'SALT_RFFS', 'OAP', 'APS', 'PHH_BRA', 'PHH_FRK', 'AAY_FRK', 'NPHH_FRK', 'NPHH_RRA'];
const num = (v: unknown) => parseFloat(String(v ?? '')) || 0;
const r2 = (x: number) => Math.round(x * 100) / 100;
const pad2 = (n: number) => String(n).padStart(2, '0');

export function liveReconcile(p: {
  crsId: number;
  month: number;
  year: number;
  /** The month's sales per commodity, as the Monthly Sales grid shows them now. */
  sales: Record<string, number>;
  /** Commodity Master: the saved rates. */
  master: Rates;
  /** The month's hand-keyed remittance rows (meRemitStore), as typed. */
  remit: Record<string, unknown> | undefined;
  entryStore: Record<string, unknown>;
}): Reconcile | null {
  const { crsId, month, year } = p;
  if (crsId === 29) return null; // the camp has its own sheets

  const saved = new Map<string, number>();
  for (const m of p.master) {
    const v = parseFloat(String(m?.rate ?? ''));
    if (m?.id && Number.isFinite(v)) saved.set(String(m.id), v);
  }
  const all = [...DSS_A, ...DSS_B];
  const priced = (id: string) => {
    const c = all.find((x) => x.id === id);
    return !c || c.free ? 0 : num(p.sales[id]) * (saved.get(id) ?? c.rate ?? 0);
  };

  let pos = 0;
  let manual = 0;
  const posItems: ReconcileItem[] = [];
  const manualItems: ReconcileItem[] = [];
  for (const id of PAGE2_IDS) {
    const a = priced(id);
    if (!a) continue;
    if (TEA_SALT[id]) {
      manual += a;
      manualItems.push({ id, label: TEA_SALT[id], amount: r2(a) });
    } else {
      pos += a;
      posItems.push({ id, label: DSS_A.find((x) => x.id === id)?.en || id, amount: r2(a) });
    }
  }
  const police = DSS_B.reduce((s, c) => s + priced(c.id), 0);

  const hand = p.remit ?? {};
  const extra = (hand.extra ?? {}) as RemitRec;
  const packGrid = priced('EMPTY_BOX') + priced('EMPTY_BAG');
  const packRemit = num(extra.e1nc) + num(extra.e1ce);
  const pack = packGrid > 0 ? packGrid : packRemit;

  // Each sales date: its hand-keyed row, else the deposits on its day sheet.
  let remit = 0;
  const days: Reconcile['days'] = [];
  for (let day = 1; day <= new Date(year, month, 0).getDate(); day++) {
    const date = `${year}-${pad2(month)}-${pad2(day)}`;
    const rec = (hand[day] ?? {}) as RemitRec;
    const sheet = p.entryStore[`${crsId}_${date}`] as Sheet | undefined;
    const banked = num(rec.nonCereal) + num(rec.cereal) || num(sheet?.remitAmount);
    remit += banked;
    if (!sheet || sheet.__projection) continue;
    let sold = 0;
    for (const sec of [sheet.a, sheet.b]) for (const r of Object.values(sec ?? {})) sold += Number(r?.amount) || 0;
    days.push({ date, sales: r2(sold), remit: r2(banked) });
  }
  for (const e of ['e1', 'e2', 'e3']) remit += num(extra[`${e}nc`]) + num(extra[`${e}ce`]);

  const expected = pos + manual + police + pack;
  return {
    crsId, month, year,
    pos: r2(pos), manual: r2(manual), police: r2(police), pack: r2(pack),
    packSource: packGrid > 0 ? 'grid' : packRemit > 0 ? 'remittance' : 'none',
    packGrid: r2(packGrid), packRemit: r2(packRemit),
    posItems, manualItems,
    expected: r2(expected), remit: r2(remit), excess: r2(remit - expected),
    days,
  };
}
