/**
 * Brings the stored Gunny Stock copies up to the rule after a save that moved
 * the sales (office, 2026-09-30): Daily Entry, a receipt (its Gunny / Poly
 * switch), a Monthly Entry month-close, a Gunny Save's following months.
 * Receipt, Total and Closing are re-worked from the month's saved sales, and
 * every following month whose Opening is a carried copy re-carries — so
 * September's Closing is always October's Opening. Writes through the data
 * layer; the save that follows sends it with the rest, and /api/state's rule 5
 * judges it by the same function.
 *
 * `before` is monthlyStore as it stood before the save (Daily Entry and the
 * month-close pass it): where the save moved the Empty Polythene Bag / Empty
 * Card+Box sales, POLY / C.BOX Issues typed earlier give way to them
 * (issuesFollowSales, lib.ts; office, 2027-01-01).
 */
import { crsData } from '@/lib/dataStore';
import { packTypesFor } from '@/lib/engine/gunnyPack';
import type { ReceiptRow } from '@/lib/engine/receiptRollup';
import type { MonthlyBlock } from '@/lib/engine/monthlyRollup';
import type { DayEntry } from '@/lib/engine/commodities';
import { lastDayOfMonth } from '@/lib/engine/monthProjection';
import { issuesFollowSales, refreshGunnyMonths, type GunnyRec } from '@/app/(app)/monthly-entry/lib';

/** Every month the given dates fall in, earliest first. */
export function refreshGunnyFor(crsId: number, dates: string[], before?: Record<string, MonthlyBlock>): boolean {
  let changed = false;
  for (const ym of [...new Set(dates.map((d) => d.slice(0, 7)))].sort()) {
    const [y, m] = ym.split('-').map(Number);
    if (!y || !m) continue;
    const receipts = crsData.get<ReceiptRow[]>('receiptStore') ?? [];
    let gunny = crsData.get<Record<string, Record<string, GunnyRec>>>('meGunnyStore') ?? {};
    if (before) {
      const key = `${crsId}_${m}_${y}`;
      const lastDay = !!crsData.get<Record<string, DayEntry>>('entryStore')?.[`${crsId}_${lastDayOfMonth(m, y)}`];
      const followed = issuesFollowSales(gunny[key], before[key], crsData.get<Record<string, MonthlyBlock>>('monthlyStore')?.[key], lastDay);
      if (followed) gunny = { ...gunny, [key]: followed };
    }
    const next = refreshGunnyMonths(
      gunny,
      crsId,
      m,
      y,
      crsData.get<Record<string, MonthlyBlock>>('monthlyStore') ?? {},
      (mo, yr) => packTypesFor(receipts, crsId, mo, yr),
    );
    if (next) {
      crsData.set('meGunnyStore', next);
      changed = true;
    }
  }
  return changed;
}
