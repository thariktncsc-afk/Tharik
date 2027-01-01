'use client';

/**
 * Monthly Sales Entry — React port of the legacy screen and its layers:
 *   05-monthly-entry.js   sections A/B grid, daily-derived locking, save,
 *                         statement preview
 *   40-cs-column.js       conditional C.S (cumulative shortage) Bags+Kgs
 *   15-monthly-extras.js  remittance / gunny / card tables (own components)
 *   22-allotment.js       card carry-forward + allotment panel
 *   27-crs29-entry.js     the camp's list, no police section, no kero gunny
 *
 * Grid arithmetic: Total = Opening + Receipt + Excess − Shortage − Transfer;
 * Closing = Total − Sales − C.S. Commodities accumulated from Daily Entry
 * are read-only here (edit the day sheets); the rest save into meManualStore
 * and the month republishes through the shared rollup. Bag counts prefer the
 * record's own figures (imported workbooks) over the kgs-derived ones.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { yearChoices } from '@/lib/dateFormat';
import { useAuth } from '@/lib/authClient';
import { crsData, useDataStatus, useStore } from '@/lib/dataStore';
import { bagsOf, isCrs29, type Commodity, type DayEntry } from '@/lib/engine/commodities';
import { useCommodityLists, useShops } from '@/lib/masters';
import { rebuildMonthlyFromDaily, type DailyBags, type DailyBagField, type ManualMonth, type MonthlyBlock, type MonthlyRec, type SourceBlock } from '@/lib/engine/monthlyRollup';
import {
  applyProjectedAdjustments,
  buildProjectedSheet,
  dropProjectedAdjustments,
  dropProjectedSheet,
  isProjectedSheet,
  lastDayOfMonth,
  projectionKey,
  realSheetDates,
  type ProjectedMonth,
} from '@/lib/engine/monthProjection';
import { type ReceiptRow } from '@/lib/engine/receiptRollup';
import { dropMonthlyReceipt, monthlyReceiptNo, planMonthlyReceipt } from '@/lib/engine/monthlyReceipt';
import { appAlert, appConfirm } from '@/components/dialog';
import { buildChainIndex, openingFor } from '@/lib/engine/stockChain';
import { firstStockDates, isInitialized, readStockInit } from '@/lib/engine/stockInit';
import ClearRequestDialog from '@/components/ClearRequestDialog';
import { saveSuccess } from '@/components/SaveSuccess';
import { monthlySaved } from '@/lib/saveSuccess';
import { hasData } from '@/lib/clearGuard';
import { openingLocked } from '@/lib/stockGuard';
import { columnKeyDown } from '@/lib/gridNav';
import { confirmMonthlySalesClose } from '@/lib/monthCloseConfirm';
import { rechainAndRepublish } from '@/lib/engine/rechain';
import { bagRowFor, carriedBagsFor } from '@/lib/engine/bagChain';
import {
  RICE_INVALID,
  RICE_MONTHLY_REQUIRED,
  checkRiceBoxes,
  hasRiceFields,
  riceBox,
  riceForMonth,
  riceOf,
  withRice,
  type Rice,
  type RiceBoxError,
} from '@/lib/engine/crs29Rice';
import type { ClearScope } from '@/lib/clearClient';
import InspectionModal from '../daily-entry/InspectionModal';
import CardAllot from './CardAllot';
import { CARD_DETAILS_ID, cardDetailsJumpWanted, clearCardDetailsJump } from './jump';
import GunnyTable from './GunnyTable';
import { packTypesFor } from '@/lib/engine/gunnyPack';
import { refreshGunnyFor } from '@/lib/gunnyRefresh';
import { printArea, PRINT_AREA_CLASS } from '@/lib/printArea';
import RemitTable from './RemitTable';
import { ME_MONTH_NAMES, NO_GUNNY, SALES_ONLY, gunnyMonthRecords, mePrevKey, monthCloseBlock, sectionSaved, type CardRec, type GunnyRec, type RemitMonth, type SalesClose } from './lib';

type ShopRec = { name: string };
type InspDay = { a?: Record<string, { excess?: number; shortage?: number; transfer?: number }>; b?: Record<string, { excess?: number; shortage?: number; transfer?: number }> };

const pad2 = (n: number) => String(n).padStart(2, '0');
const inr = (n: number) => '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDay = (ds: string) => new Date(ds + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

type GridEdit = { open?: string; receipt?: string; sales?: string; close?: string; g?: Partial<Record<'open' | 'receipt' | 'total' | 'sales' | 'close', string>> };

export default function MonthlyEntryPage() {
  const { user } = useAuth();
  const now = new Date();
  const shops: ShopRec[] = useShops();
  const entryStore = useStore<Record<string, DayEntry>>('entryStore') ?? {};
  const inspectionStore = useStore<Record<string, InspDay>>('inspectionStore') ?? {};
  const meManualStore = useStore<Record<string, Partial<MonthlyBlock>>>('meManualStore') ?? {};
  const meGunnyStore = useStore<Record<string, Record<string, GunnyRec>>>('meGunnyStore') ?? {};
  const meRemitStore = useStore<Record<string, RemitMonth>>('meRemitStore') ?? {};
  const meCardStore = useStore<Record<string, Record<string, CardRec>>>('meCardStore') ?? {};
  const meAllotStore = useStore<Record<string, Record<string, number>>>('meAllotStore') ?? {};
  const meAdvanceStore = useStore<Record<string, Record<string, number>>>('meAdvanceStore') ?? {};
  const meCardConfirmed = useStore<Record<string, boolean>>('meCardConfirmed') ?? {};
  const meAllotConfirmed = useStore<Record<string, boolean>>('meAllotConfirmed') ?? {};
  const salesCloseStore = useStore<Record<string, SalesClose>>('salesCloseStore') ?? {};
  const receiptStore = useStore<ReceiptRow[]>('receiptStore') ?? [];

  const isCrsUser = !!user?.crsId && user.role !== 'ADMIN';
  const shopIds = isCrsUser ? [user!.crsId as number] : shops.map((_, i) => i + 1);
  // Field permissions follow the ROLE, not whether a shop is attached: the
  // server decides on `session.role === 'ADMIN'` and the two must agree, or a
  // box looks editable and the save comes back 403.
  const isAdmin = user?.role === 'ADMIN';

  const [crsVal, setCrsVal] = useState(isCrsUser ? String(user!.crsId) : '');
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());
  const [edits, setEdits] = useState<Record<string, GridEdit>>({});
  const [saved, setSaved] = useState(false);
  const [closeNote, setCloseNote] = useState('');
  const [stmtOpen, setStmtOpen] = useState(false);
  const [inspOpen, setInspOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);

  const crsId = crsVal ? Number(crsVal) : null;
  const key = crsVal ? `${crsVal}_${month}_${year}` : '';
  const ctx = crsId ? { crsId, month, year, key } : null;

  // Sent here for Card Details & Allotment (Dashboard → Quick Actions; jump.ts):
  // scroll to that section once the month has loaded and it is on the page.
  // An administrator has no shop yet, so the shop box is focused with a line
  // saying why; choosing a shop then opens the section.
  const { status: dataStatus } = useDataStatus();
  const [cardJump, setCardJump] = useState(false);
  const [cardFlash, setCardFlash] = useState(false);
  const shopSelectRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (cardDetailsJumpWanted()) setCardJump(true);
  }, []);
  useEffect(() => {
    if (!cardJump) return;
    if (!ctx) {
      shopSelectRef.current?.focus();
      return;
    }
    if (dataStatus !== 'ready') return;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const go = () => {
      const el = document.getElementById(CARD_DETAILS_ID);
      if (!el) return false;
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      el.focus({ preventScroll: true });
      return true;
    };
    const raf = requestAnimationFrame(() => {
      if (!go()) return;
      setCardFlash(true);
      // The tables above can still be growing as the month's figures render:
      // settle on the section once more, then forget the request.
      settle = setTimeout(() => {
        go();
        clearCardDetailsJump();
        setCardJump(false);
      }, 450);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (settle) clearTimeout(settle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardJump, ctx?.key, dataStatus]);
  useEffect(() => {
    if (!cardFlash) return;
    const t = setTimeout(() => setCardFlash(false), 1800);
    return () => clearTimeout(t);
  }, [cardFlash]);
  const lists = useCommodityLists(crsId);

  // The one-time Initial Opening Balance, as on Daily Entry (engine/stockInit.ts):
  // shop staff type a month's Opening only before the shop has started; after
  // that it is the balance the chain carries into the 1st — the previous
  // month's Closing — or the figure already stored.
  const stockInitRaw = useStore<unknown>('__stockInit');
  const [justStarted, setJustStarted] = useState<number[]>([]);
  const shopStarted =
    !!crsId &&
    (justStarted.includes(crsId) ||
      (stockInitRaw !== undefined
        ? isInitialized(readStockInit(stockInitRaw), crsId)
        : firstStockDates(entryStore, [crsId]).has(crsId) || Object.keys(meManualStore).some((k) => Number(k.split('_')[0]) === crsId)));
  const chain = useMemo(
    () => (crsId ? buildChainIndex(entryStore, inspectionStore, receiptStore, crsId) : null),
    [entryStore, inspectionStore, receiptStore, crsId],
  );

  /** Month-close, with the Initial Opening confirmation the first time a shop user saves stock. */
  const closeMonth = async () => {
    // Card Details and Allotment must have been SAVED for this month — not
    // merely showing figures, which card counts do on their own by carrying
    // forward. Asked before the month-close confirmation, so the confirmation
    // never appears for a month that cannot close.
    const block = ctx ? monthCloseBlock(sectionSaved(meCardConfirmed, ctx.key), sectionSaved(meAllotConfirmed, ctx.key)) : null;
    if (block) {
      // An administrator is warned, not stopped: months keyed before this rule
      // existed carry no saved marker, and a correction to one of those must
      // not be walled off.
      if (!isAdmin) {
        await appAlert({ title: block.title, tone: 'warning', icon: '⚠️', message: block.message });
        return;
      }
      const go = await appConfirm({
        title: block.title,
        tone: 'warning',
        icon: '⚠️',
        confirmLabel: 'Close anyway',
        cancelLabel: 'Go back',
        defaultCancel: true,
        message: `${block.message}\n\nYou are an administrator, so you may close the month as it stands.`,
      });
      if (!go) return;
    }
    if (!(await confirmMonthlySalesClose())) return;
    const initial = !isAdmin && !shopStarted && !!crsId;
    if (initial) {
      const ok = await appConfirm({
        title: 'Confirm Initial Opening Balance',
        tone: 'warning',
        icon: '🔐',
        message:
          'Once confirmed, you cannot manually edit the Opening Balance again. Future OB values will be automatically calculated from the previous Closing Balance.',
        cancelLabel: 'Cancel',
        confirmLabel: 'Confirm & Save',
        defaultCancel: true,
      });
      if (!ok) return;
    }
    await save();
    // Saved when the month-close wrote its sheet for this shop.
    if (initial && Object.keys(crsData.get<Record<string, unknown>>('entryStore') ?? {}).some((k) => Number(k.split('_')[0]) === crsId)) {
      setJustStarted((s) => [...s, crsId!]);
    }
  };

  useEffect(() => {
    setEdits({});
    setSaved(false);
    setCloseNote('');
    setStmtOpen(false);
    setInspOpen(false);
    setClearOpen(false);
  }, [key]);

  // Which way this month is keyed. Day sheets present → they accumulate here
  // and lock their rows (Mode A). None → the month is keyed on this page and
  // the month-close writes it out as the last day's sheet (Mode B). See
  // src/lib/engine/monthProjection.ts.
  const lastDay = crsId ? lastDayOfMonth(month, year) : '';
  const dayDates = useMemo(() => (crsId ? realSheetDates(entryStore, crsId, month, year) : []), [entryStore, crsId, month, year]);
  const projection = crsId ? entryStore[projectionKey(crsId, month, year)] : undefined;
  const projectedAt = isProjectedSheet(projection) ? projection.__projection.at : '';

  // CRS 29 only — the month's Free Rice and Cost Rice (engine/crs29Rice.ts).
  // Keyed by month, they are typed here and ride on the projected last-day
  // sheet with the rest of the month; keyed by day, they are the day sheets'
  // own, totalled read-only.
  const riceShop = hasRiceFields(crsId);
  const [riceFree, setRiceFree] = useState('');
  const [riceCost, setRiceCost] = useState('');
  const [riceErr, setRiceErr] = useState<{ free?: RiceBoxError; cost?: RiceBoxError }>({});
  const riceFreeRef = useRef<HTMLInputElement>(null);
  const riceCostRef = useRef<HTMLInputElement>(null);
  const projRice = riceShop && isProjectedSheet(projection) ? riceOf(projection) : null;
  const projRiceStamp = `${key}|${projRice ? `${projRice.freeRice}|${projRice.costRice}` : ''}`;
  const riceFilled = useRef({ key: '', free: '', cost: '' });
  useEffect(() => {
    // Refilled when the month changes, or when its saved figures change and
    // the boxes still hold what was last filled. Figures typed and not yet
    // saved stay put when another screen's month-close arrives (live sync).
    const free = riceBox(projRice?.freeRice);
    const cost = riceBox(projRice?.costRice);
    const last = riceFilled.current;
    if (last.key !== key || (riceFree === last.free && riceCost === last.cost)) {
      setRiceFree(free);
      setRiceCost(cost);
      setRiceErr({});
    }
    riceFilled.current = { key, free, cost };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projRiceStamp]);
  const dayRice = useMemo(
    () => (riceShop && crsId && dayDates.length ? riceForMonth(entryStore, crsId, month, year) : null),
    [riceShop, crsId, dayDates.length, entryStore, month, year],
  );

  // Merge the daily roll-up with the saved manual values (rule: daily wins).
  const { merged, source } = useMemo(() => {
    if (!crsId) return { merged: { a: {}, b: {} } as MonthlyBlock, source: { a: {}, b: {} } as SourceBlock };
    return rebuildMonthlyFromDaily(crsId, month, year, entryStore, inspectionStore, meManualStore[key], lists, receiptStore);
  }, [crsId, month, year, entryStore, inspectionStore, meManualStore, key, lists, receiptStore]);

  // Last month as published — where the stock chain has nothing to carry (a
  // month keyed by month and not yet closed), its Closing is this month's
  // Opening (office, 2026-10-01).
  const prevMerged = useMemo(() => {
    if (!crsId) return null;
    const pm = month === 1 ? 12 : month - 1, py = month === 1 ? year - 1 : year;
    return rebuildMonthlyFromDaily(crsId, pm, py, entryStore, inspectionStore, meManualStore[`${crsId}_${pm}_${py}`], lists, receiptStore).merged;
  }, [crsId, month, year, entryStore, inspectionStore, meManualStore, lists, receiptStore]);

  // Last month's Closing BAG counts — this month's Opening bags (office,
  // 2026-10-01; engine/bagChain.ts). null in the shop's first month.
  const carriedBags = useMemo(() => {
    if (!crsId) return null;
    return carriedBagsFor({ entryStore, inspectionStore, meManualStore, receiptStore: receiptStore as unknown[] }, crsId, month, year, lists);
  }, [crsId, month, year, entryStore, inspectionStore, meManualStore, lists, receiptStore]);

  // Which pack each commodity's sales empty into this month — the Receipt
  // page's saved Gunny / Poly switch (engine/gunnyPack.ts, office 2026-09-30).
  const packTypes = useMemo(() => packTypesFor(receiptStore, crsId ?? 0, month, year), [receiptStore, crsId, month, year]);

  // Inspection adjustments summed over the month, per section+commodity.
  const inspMonth = useMemo(() => {
    const out: Record<string, { excess: number; shortage: number; transfer: number }> = {};
    if (!crsId) return out;
    const days = new Date(year, month, 0).getDate();
    for (let d = 1; d <= days; d++) {
      const rec = inspectionStore[`${crsId}_${year}-${pad2(month)}-${pad2(d)}`];
      if (!rec) continue;
      for (const sec of ['a', 'b'] as const) {
        for (const [id, r] of Object.entries(rec[sec] ?? {})) {
          const t = (out[`${sec}:${id}`] ??= { excess: 0, shortage: 0, transfer: 0 });
          t.excess += Number(r.excess) || 0;
          t.shortage += Number(r.shortage) || 0;
          t.transfer += Number(r.transfer) || 0;
        }
      }
    }
    return out;
  }, [crsId, month, year, inspectionStore]);

  type Row = {
    c: Commodity;
    sec: 'a' | 'b';
    derived: boolean;
    /** Receipt came from the Receipt Register — that one cell is read-only. */
    rcpLocked: boolean;
    /** Receipt is the register's to state, not this shop's to key. */
    rcpHeld: boolean;
    /** Opening was saved once already and is no longer this shop's to change. */
    openHeld: boolean;
    open: number;
    receipt: number;
    sales: number;
    total: number;
    close: number;
    amount: number;
    adj: { excess: number; shortage: number; transfer: number };
    cs: number;
    gCs: number;
    g: Record<'open' | 'receipt' | 'total' | 'sales' | 'close', number>;
    /** What the Opening bags are when nothing is typed: last month's Closing bags (else kgs ÷ pack). */
    gOpenDefault: number;
  };

  const rowFor = (sec: 'a' | 'b', c: Commodity): Row => {
    const rec = merged[sec][c.id] as MonthlyRec | undefined;
    const src = source[sec][c.id];
    const derived = src === 'daily';
    // Shop staff never key a Receipt: it comes from the Receipt Register, here
    // as much as on Daily Entry. An administrator may key one even on a
    // 'receipt' row — the save pushes it back INTO the register rather than
    // around it (engine/monthlyReceipt.ts), so locking the cell the moment the
    // register answers would mean a month could be keyed once and never
    // corrected.
    const rcpHeld = !isAdmin && !derived;
    const rcpLocked = derived || rcpHeld || (!isAdmin && src === 'receipt');
    // Opening is the previous month's closing carried forward; re-keying it
    // after the fact breaks that chain. Shop staff type it once — the shop's
    // Initial Opening — and an administrator may correct it.
    // src/lib/stockGuard.ts, server-side.
    const openHeld = !derived && openingLocked(isAdmin, shopStarted);
    const e = edits[`${sec}:${c.id}`] ?? {};
    const num = (edit: string | undefined, stored: number | undefined) => (edit !== undefined ? Number(edit) || 0 : Number(stored) || 0);
    const carried = openHeld && chain ? openingFor(chain, `${year}-${pad2(month)}-01`, c.id, sec).value : null;
    // Previous month's Closing → this month's Opening, for everyone (office,
    // 2026-10-01). An administrator's Opening box used to show only a typed or
    // saved figure, so a month nobody had saved yet opened at 0.000 — and a
    // month-close then saved those zeros. Where this month holds no saved row
    // for the commodity, the box starts at the carried balance: the stock
    // chain's on the 1st, else last month's published Closing (a month keyed
    // by month and not yet closed has no sheet for the chain). A saved or
    // typed Opening still wins; the bag-only rows keep their own rule.
    const savedRow = (meManualStore[key] as Partial<MonthlyBlock> | undefined)?.[sec]?.[c.id];
    const carryIn = (): number | null => {
      if (SALES_ONLY.has(c.id) || !crsId) return null;
      const viaChain = chain ? openingFor(chain, `${year}-${pad2(month)}-01`, c.id, sec).value : null;
      if (viaChain !== null) return viaChain;
      const prev = prevMerged?.[sec]?.[c.id];
      return prev && prev.close !== undefined ? Number(prev.close) || 0 : null;
    };
    const open = derived
      ? Number(rec?.open) || 0
      : openHeld
        ? (carried ?? (Number(rec?.open) || 0))
        : e.open !== undefined || savedRow
          ? num(e.open, rec?.open)
          : (carryIn() ?? (Number(rec?.open) || 0));
    const receipt = rcpLocked ? Number(rec?.receipt) || 0 : num(e.receipt, rec?.receipt);
    const sales = derived ? Number(rec?.sales) || 0 : num(e.sales, rec?.sales);
    let adj = inspMonth[`${sec}:${c.id}`] ?? { excess: 0, shortage: 0, transfer: 0 };
    if (!adj.excess && !adj.shortage && !adj.transfer && rec) {
      adj = { excess: Number(rec.excess) || 0, shortage: Number(rec.shortage) || 0, transfer: Number(rec.transfer) || 0 };
    }
    const cs = Number(rec?.cs) || 0;
    const gCs = Number(rec?.g_cs) || 0;
    const total = open + receipt + adj.excess - adj.shortage - adj.transfer;
    const close = total - sales - cs;
    const amount = c.free ? 0 : sales * c.rate;

    const kgs = { open, receipt, total, sales, close };
    const g = {} as Row['g'];
    // The row's bag counts (engine/bagChain.ts): Opening = last month's
    // Closing bags unless one is typed for this month (the shop's first month
    // keeps the typed / imported figure, else kgs ÷ pack); Receipt and Sales
    // typed, else the office's stored count, else kgs ÷ pack. A box typed on
    // screen wins until saved.
    const base = bagRowFor(sec, c.id, rec, src, meManualStore[key] as ManualMonth | undefined, { open, receipt, sales }, carriedBags ? carriedBags[sec][c.id] ?? 0 : null);
    for (const f of ['open', 'receipt', 'sales'] as const) {
      const edited = e.g?.[f];
      g[f] = edited !== undefined ? Number(edited) || 0 : base[f];
    }
    // The bag columns are their own arithmetic (office, 2026-09-30):
    //   Total bags   = Opening bags + Receipt bags
    //   Closing bags = Total bags − Sales bags (− C.S bags)
    // worked out from the boxes as they stand this moment — typed or not — so
    // a +1 in Opening, Receipt or Sales moves Total and Closing at once. They
    // used to be the kgs Total / Closing ÷ pack size, which ignored the bag
    // boxes altogether (CRS 29 Sept: Opening typed 2 → 3, Total stayed 27) and
    // lost part-bags (23571 − 23522 = 49 kg gave Closing 0, not 471 − 470 = 1).
    // Both are read-only, so nothing typed is replaced.
    g.total = g.open + g.receipt;
    g.close = g.total - g.sales - gCs;
    return { c, sec, derived, rcpLocked, rcpHeld, openHeld, open, receipt, sales, total, close, amount, adj, cs, gCs, g, gOpenDefault: base.openDefault };
  };

  const rows = useMemo(() => {
    const a = lists.a.map((c) => rowFor('a', c));
    const b = lists.b.map((c) => rowFor('b', c));
    return { a, b };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lists, merged, source, inspMonth, edits, shopStarted, chain, meManualStore, key, prevMerged, carriedBags]);

  const showAdj = {
    excess: [...rows.a, ...rows.b].some((r) => r.adj.excess !== 0),
    shortage: [...rows.a, ...rows.b].some((r) => r.adj.shortage !== 0),
    transfer: [...rows.a, ...rows.b].some((r) => r.adj.transfer !== 0),
    cs: [...rows.a, ...rows.b].some((r) => r.cs !== 0 || r.gCs !== 0),
  };

  const sums = (list: Row[]) => {
    const s = { open: 0, rec: 0, ex: 0, sh: 0, tr: 0, cs: 0, gcs: 0, total: 0, sales: 0, close: 0, amt: 0, gopen: 0, grec: 0, gtotal: 0, gsales: 0, gclose: 0 };
    for (const r of list) {
      s.open += r.open;
      s.rec += r.receipt;
      s.ex += r.adj.excess;
      s.sh += r.adj.shortage;
      s.tr += r.adj.transfer;
      s.cs += r.cs;
      s.gcs += r.gCs;
      s.total += r.total;
      s.sales += r.sales;
      s.close += r.close;
      s.amt += r.amount;
      s.gopen += r.g.open;
      s.grec += r.g.receipt;
      s.gtotal += r.g.total;
      s.gsales += r.g.sales;
      s.gclose += r.g.close;
    }
    return s;
  };
  const sumA = sums(rows.a);
  const sumB = sums(rows.b);
  const grand = sumA.amt + sumB.amt;

  const gridGunnySales = useMemo(() => {
    const out: Record<string, number> = {};
    for (const r of [...rows.a, ...rows.b]) out[r.c.id] = r.g.sales;
    return out;
  }, [rows]);

  /**
   * The month's sales per commodity, in the commodity's own unit — the Gunny
   * table reads Empty Polythene Bag and Empty Card+Box out of it for POLY and
   * C.BOX Issues (office, 2026-09-26). It is the grid's live figure, so a
   * sale typed a moment ago is already in the gunny row.
   */
  const gridSales = useMemo(() => {
    const out: Record<string, number> = {};
    for (const r of [...rows.a, ...rows.b]) out[r.c.id] = r.sales;
    return out;
  }, [rows]);

  const setEdit = (sec: 'a' | 'b', id: string, patch: Partial<GridEdit>) =>
    setEdits((prev) => ({ ...prev, [`${sec}:${id}`]: { ...prev[`${sec}:${id}`], ...patch } }));
  const setGunnyEdit = (sec: 'a' | 'b', id: string, f: string, val: string) =>
    setEdits((prev) => ({ ...prev, [`${sec}:${id}`]: { ...prev[`${sec}:${id}`], g: { ...prev[`${sec}:${id}`]?.g, [f]: val } } }));

  /**
   * Clear drops the unsaved edits only — it never wrote to the database. But
   * on a month that already holds saved figures, emptying the boxes is the
   * first half of erasing them (the second is Save), so it asks for approval
   * instead. The month's own stores are all keyed `<crs>_<m>_<y>`, so one
   * request covers Monthly Entry, Remittance, Gunny, Card Details and
   * Allotment together — they are cleared together too.
   *
   * /api/state refuses the write regardless of what this does.
   */
  // A month clear also removes every Daily Sales sheet dated in the month
  // (clearExecute.ts), so a month keyed by day is saved data too.
  const monthDaysPrefix = ctx ? `${ctx.crsId}_${ctx.year}-${pad2(ctx.month)}-` : '';
  const monthSaved = ctx
    ? hasData(meManualStore[ctx.key]) ||
      hasData(meRemitStore[ctx.key]) ||
      hasData(meGunnyStore[ctx.key]) ||
      hasData(meCardStore[ctx.key]) ||
      hasData(meAllotStore[ctx.key]) ||
      dayDates.length > 0 ||
      isProjectedSheet(projection) ||
      Object.entries(inspectionStore).some(([k, v]) => k.startsWith(monthDaysPrefix) && hasData(v))
    : false;
  const clearScope: ClearScope | null = ctx
    ? {
        crsId: ctx.crsId,
        shopName: shops[ctx.crsId - 1]?.name ?? '',
        storeKeys: [ctx.key],
        scopeKind: 'month',
        scopeLabel: `${ME_MONTH_NAMES[month]} ${year}`,
      }
    : null;

  const clearMonth = () => {
    // As on Daily Entry: saved figures go through a clear request, approved at
    // once for an administrator.
    if (monthSaved && clearScope) {
      setClearOpen(true);
      return;
    }
    setEdits({});
  };

  const save = async () => {
    if (!ctx) return;
    // CRS 29 keyed by month: the month-close writes the last-day sheet, and a
    // CRS 29 day sheet is not complete without its rice. Keyed by day, the day
    // sheets carry their own. The store decides which, as it does below.
    let rice: Rice | null = null;
    if (hasRiceFields(ctx.crsId) && realSheetDates(crsData.get<Record<string, DayEntry>>('entryStore') ?? {}, ctx.crsId, ctx.month, ctx.year).length === 0) {
      const chk = checkRiceBoxes(riceFree, riceCost);
      setRiceErr({ free: chk.free, cost: chk.cost });
      if (!chk.rice) {
        const box = chk.free ? riceFreeRef.current : riceCostRef.current;
        void appAlert({ title: 'Rice sales details required', tone: 'warning', icon: '🌾', message: chk.invalid ? RICE_INVALID : RICE_MONTHLY_REQUIRED }).then(() => box?.focus());
        return;
      }
      rice = chk.rice;
    }
    const manual: ManualMonth = { a: {}, b: {} };
    const dailyBags: DailyBags = {};
    const whole: ProjectedMonth = { a: {}, b: {} };
    for (const [sec, list] of [['a', rows.a], ['b', rows.b]] as const) {
      for (const r of list) {
        whole[sec][r.c.id] = {
          open: r.open, receipt: r.receipt, total: r.total, sales: r.sales, close: r.close, amount: r.amount,
          excess: r.adj.excess, shortage: r.adj.shortage, transfer: r.adj.transfer,
        };
        if (r.derived) {
          // The kgs are the day sheets'; the bag counts are keyable here and
          // are saved as typed (they used to be skipped with the row, and the
          // roll-up re-derived them — CRS 1 Sept BRA 30 → back to 29). Only a
          // count that differs from kgs ÷ pack size is kept; one typed back
          // to that figure follows the kgs again.
          if (NO_GUNNY.has(r.c.id)) continue;
          const typed: Partial<Record<DailyBagField, number>> = {};
          // The Opening against what it falls back to — last month's Closing
          // bags (engine/bagChain.ts) — Receipt and Sales against kgs ÷ pack.
          if (r.g.open !== r.gOpenDefault) typed.g_open = r.g.open;
          for (const [f, kg] of [['receipt', r.receipt], ['sales', r.sales]] as const) {
            if (r.g[f] !== bagsOf(kg, r.c.id)) typed[`g_${f}`] = r.g[f];
          }
          if (Object.keys(typed).length) (dailyBags[sec] ??= {})[r.c.id] = typed;
          continue;
        }
        const rec: MonthlyRec = {
          open: r.open, receipt: r.receipt, total: r.total, sales: r.sales, close: r.close, amount: r.amount,
          excess: r.adj.excess, shortage: r.adj.shortage, transfer: r.adj.transfer,
          cs: r.cs, g_cs: r.gCs,
          g_open: r.g.open, g_receipt: r.g.receipt, g_total: r.g.total, g_sales: r.g.sales, g_close: r.g.close,
        };
        // An Opening bag count typed over last month's Closing bags is kept as
        // typed (engine/bagChain.ts); one left at the carry follows it.
        if (carriedBags && !NO_GUNNY.has(r.c.id) && r.g.open !== r.gOpenDefault) (rec as MonthlyRec & { g_openFixed?: boolean }).g_openFixed = true;
        const empty = !rec.open && !rec.receipt && !rec.sales && !rec.close && !rec.amount && !rec.cs;
        if (!empty) manual[sec]![r.c.id] = rec;
      }
    }
    // The month-close, as the activity log names it (activityLog/core.ts).
    crsData.markEdited('meManualStore', ctx.key, 'closed');
    if (dailyBags.a || dailyBags.b) manual.dailyBags = dailyBags;
    crsData.update<Record<string, Partial<MonthlyBlock>>>('meManualStore', (d) => {
      d[ctx.key] = manual;
    });

    /**
     * Push the month's keyed Receipt into the Receipt Register, dated the
     * month's last day, and let it come back through the ordinary
     * Register → Daily → Monthly path. Monthly Entry states the month's
     * receipt; it does not get to BE the record of it, or the register and the
     * month become two answers to one question.
     *
     * Administrators only: Receipt is not keyable here by shop staff, so there
     * is nothing of theirs to push. What is written is the residual over the
     * receipts already keyed for the month — see engine/monthlyReceipt.ts.
     */
    const receiptToRegister = (): string => {
      if (!isAdmin || !ctx) return '';
      const wanted: Record<string, number> = {};
      for (const r of [...rows.a, ...rows.b]) if (!r.derived && r.receipt > 0) wanted[r.c.id] = r.receipt;

      const store = crsData.get<ReceiptRow[]>('receiptStore') ?? [];
      const counters = crsData.get<Record<string, number>>('__counters') ?? {};
      const nextId = Number(counters.rpNextId) || store.reduce((m, r) => Math.max(m, Number((r as { id?: unknown }).id) || 0), 0) + 1;
      const plan = planMonthlyReceipt(store, ctx.crsId, ctx.month, ctx.year, wanted, nextId);

      if (plan.action !== 'unchanged') {
        crsData.set('receiptStore', plan.rows);
        if (plan.nextId !== nextId) {
          crsData.update<Record<string, number>>('__counters', (d) => {
            d.rpNextId = plan.nextId;
          });
        }
      }

      const no = monthlyReceiptNo(ctx.crsId, ctx.month, ctx.year);
      const said =
        plan.action === 'created'
          ? ` Receipt ${no} added to the Receipt Register on ${fmtDay(lastDay)}.`
          : plan.action === 'updated'
            ? ` Receipt ${no} updated in the Receipt Register.`
            : plan.action === 'removed'
              ? ` Receipt ${no} removed from the Receipt Register — the month no longer states one.`
              : '';
      // Not an error: the register is the record, so it wins. The month simply
      // cannot claim less arrived than the receipts already say did.
      const over = plan.over.length
        ? ` ⚠ ${plan.over.map((o) => `${o.id} — the register already holds ${o.keyed.toFixed(3)}, more than the ${o.wanted.toFixed(3)} keyed here`).join('; ')}.`
        : '';
      return said + over;
    };

    // A month is keyed by day OR by month, never both — and the store, not
    // the screen, decides which: a day sheet saved since this page loaded is
    // the truth. With none, the month-close writes the month out as its last
    // day (with the adjustments the grid took from the manual rows) so the
    // DSS and the date-wise statements have a sheet to print; with any, it
    // makes sure no projection lingers from before the first day was keyed.
    const byDay = realSheetDates(crsData.get<Record<string, DayEntry>>('entryStore') ?? {}, ctx.crsId, ctx.month, ctx.year);
    let note: string;
    if (byDay.length === 0) {
      const at = new Date().toISOString();
      crsData.update<Record<string, DayEntry>>('entryStore', (d) => {
        // CRS 29's Free Rice / Cost Rice ride on this sheet, the one day the
        // C RICE statement has for a month keyed by month.
        d[projectionKey(ctx.crsId, ctx.month, ctx.year)] = withRice(buildProjectedSheet(whole, at), rice);
      });
      let carried = 0;
      crsData.update<Record<string, InspDay>>('inspectionStore', (d) => {
        carried = applyProjectedAdjustments(d, ctx.crsId, ctx.month, ctx.year, whole);
      });
      note =
        `Recorded as the ${fmtDay(lastDay)} day sheet, so the DSS and the date-wise statements print the month there` +
        (carried ? ` (${carried} adjustment${carried === 1 ? '' : 's'} carried across)` : '') +
        '.';
      note += receiptToRegister();
    } else {
      let gone = false;
      crsData.update<Record<string, DayEntry>>('entryStore', (d) => {
        gone = dropProjectedSheet(d, ctx.crsId, ctx.month, ctx.year);
      });
      crsData.update<Record<string, InspDay>>('inspectionStore', (d) => {
        dropProjectedAdjustments(d, ctx.crsId, ctx.month, ctx.year);
      });
      // The month follows its day sheets now, and those carry their own
      // receipts — so the row standing in for the whole month goes with the
      // projection it was written beside, or the stock counts twice.
      const drop = dropMonthlyReceipt(crsData.get<ReceiptRow[]>('receiptStore') ?? [], ctx.crsId, ctx.month, ctx.year);
      if (drop.dropped) crsData.set('receiptStore', drop.rows);
      note =
        `Figures accumulate from ${byDay.length} day ${byDay.length === 1 ? 'sheet' : 'sheets'}.` +
        (gone ? ' An earlier month-close projection was removed.' : '') +
        (drop.dropped ? ` Its ${monthlyReceiptNo(ctx.crsId, ctx.month, ctx.year)} register row went with it.` : '');
    }

    // Re-read after the writes above: the adjustments just carried across are
    // part of the month the roll-up publishes.
    const next = rebuildMonthlyFromDaily(
      ctx.crsId,
      ctx.month,
      ctx.year,
      crsData.get<Record<string, DayEntry>>('entryStore') ?? {},
      crsData.get<Record<string, InspDay>>('inspectionStore') ?? {},
      manual,
      lists,
      crsData.get<ReceiptRow[]>('receiptStore') ?? [],
    );
    // As they stood before this save: Gunny Issues follow only what it moved.
    const monthsBefore = { ...crsData.get<Record<string, MonthlyBlock>>('monthlyStore') };
    crsData.update<Record<string, MonthlyBlock>>('monthlyStore', (d) => {
      d[ctx.key] = next.merged;
    });
    crsData.update<Record<string, SourceBlock>>('meSourceStore', (d) => {
      d[ctx.key] = next.source;
    });
    // The month's Closing is what the next day sheet after it opens with, so
    // the chain is rebuilt in date order from the month's first day, and every
    // month it moved republishes (engine/rechain.ts).
    const chained = rechainAndRepublish(
      {
        entryStore: crsData.get<Record<string, DayEntry>>('entryStore') ?? {},
        inspectionStore: crsData.get<Record<string, unknown>>('inspectionStore') ?? {},
        meManualStore: crsData.get<Record<string, Partial<MonthlyBlock>>>('meManualStore') ?? {},
        meSourceStore: crsData.get<Record<string, SourceBlock>>('meSourceStore') ?? {},
        monthlyStore: crsData.get<Record<string, MonthlyBlock>>('monthlyStore') ?? {},
        receiptStore: crsData.get<ReceiptRow[]>('receiptStore') ?? [],
      },
      ctx.crsId,
      `${ctx.year}-${pad2(ctx.month)}-01`,
      lists,
    );
    for (const [store, value] of Object.entries(chained.patch)) crsData.set(store as never, value as never);

    /**
     * The month's Gunny rows, written out with the month (office,
     * 2026-09-26). POLY and C.BOX take their Issues from the sales now, so a
     * shop can key a whole month without ever touching that table — and the
     * NEXT month's Opening is the Closing stored here. Without this, October
     * would carry nothing from September.
     *
     * The derived Issues are deliberately NOT stored: a stored figure reads
     * as the office's own and would stop following the sales. Opening,
     * Receipt, Total and Closing are the derived copies the table has always
     * kept — and exactly what stockGuard rule 5 expects from a shop user.
     */
    // The same rule Gunny Stock Management's own Save uses (lib.ts), from the
    // month just published — and the months after it re-carry its Closing.
    refreshGunnyFor(ctx.crsId, [`${ctx.year}-${pad2(ctx.month)}-01`], monthsBefore);
    // The tick waits for the write to land — a refused or conflicting save
    // shows nothing. Nothing above this line changed.
    if (await crsData.saveConfirmed()) {
      saveSuccess(monthlySaved(ctx.crsId, ctx.month, ctx.year));
    }
    setCloseNote(note);
    setSaved(true);
    setTimeout(() => setSaved(false), 6000);
  };

  const subtitle = ctx ? `CRS ${ctx.crsId} — ${shops[ctx.crsId - 1]?.name ?? ''} — ${ME_MONTH_NAMES[month]} ${year}` : '';

  /**
   * `colSpan` is an attribute, not a style. It is accepted here alongside the
   * CSS so the call sites can stay one-liners, but it has to be pulled back out
   * before the rest is spread into `style` — a colSpan left in there silently
   * does nothing, and every grouped header (Opening, Receipt, Total, Sales,
   * C.S, Closing) covers two body columns, so the row ends up six cells short
   * and every label sits over the wrong column.
   */
  const th = (
    label: React.ReactNode,
    extra?: React.CSSProperties & { colSpan?: number },
    cls?: string
  ) => {
    const { colSpan, ...style } = extra ?? {};
    return (
      <th
        className={cls}
        colSpan={colSpan}
        style={{ padding: '8px 6px', textAlign: 'center', fontSize: 9, fontWeight: 700, color: 'var(--muted)', borderBottom: '1px solid var(--border)', ...style }}
      >
        {label}
      </th>
    );
  };

  const gridSection = (sec: 'a' | 'b', list: Row[]) => {
    if (!list.length) return null;
    const secA = sec === 'a';
    const col = secA ? '#0369A1' : '#C2410C';
    const bdr = secA ? '1px solid #EFF6FF' : '1px solid #FFF7ED';
    const footBd = secA ? '2px solid #BAE6FD' : '2px solid #FED7AA';
    const s = sec === 'a' ? sumA : sumB;
    const kgsInput = (r: Row, field: 'open' | 'receipt' | 'sales', style?: React.CSSProperties) => {
      const fromRegister = field === 'receipt' && r.rcpLocked && !r.derived && !r.rcpHeld;
      // Held: the figure is this shop's, but keying it here is not theirs to
      // do. Slate, so it reads differently from "accumulated from Daily" and
      // from "the register said so".
      const held = (field === 'receipt' && r.rcpHeld) || (field === 'open' && r.openHeld);
      const locked = held || (field === 'receipt' ? r.rcpLocked : r.derived);
      const e = edits[`${sec}:${r.c.id}`] ?? {};
      const stored = merged[sec][r.c.id]?.[field];
      // A held Opening shows what will be saved: the carried balance where there is one.
      const lockedVal = field === 'open' && r.openHeld ? r.open : Number(stored) || 0;
      // An Opening nobody typed shows what will be saved — the carried
      // balance on a month not yet saved (rowFor).
      const shownStored = field === 'open' ? r.open : stored;
      const val = locked
        ? lockedVal ? lockedVal.toFixed(3) : ''
        : e[field] !== undefined
          ? e[field]
          : shownStored !== undefined && Number(shownStored) !== 0
            ? Number(shownStored).toFixed(3)
            : '';
      return (
        <input
          type="number"
          min={0}
          step={0.001}
          readOnly={locked}
          placeholder="0.000"
          value={val}
          // Only a cell this viewer may type in joins the column, so the
          // permission rules above decide the route (src/lib/gridNav.ts).
          data-col={locked ? undefined : field}
          onKeyDown={(e) => columnKeyDown(e, gridRef.current)}
          title={
            fromRegister
              ? 'Total of this month’s godown receipts — change them on the Receipt page'
              : held
                ? field === 'open'
                  ? 'The Opening Balance is entered only once, when the shop starts — it is carried from the previous Closing and locked. An administrator can correct it.'
                  : 'Receipts are entered on the Receipt page — this column fills in from the register.'
                : locked
                  ? 'Accumulated from Daily Entry — edit the day sheet to change this'
                  : undefined
          }
          onChange={(e2) => setEdit(sec, r.c.id, { [field]: e2.target.value } as Partial<GridEdit>)}
          style={{ width: '100%', border: '1px solid #E2E8F0', borderRadius: 5, padding: '4px 5px', fontSize: 11, textAlign: 'right', ...(fromRegister ? { background: '#DBEAFE', color: '#1E40AF', fontWeight: 700 } : held ? { background: '#F1F5F9', color: '#475569', fontWeight: 700 } : locked ? { background: '#F0F9FF', color: '#0369A1', fontWeight: 700 } : {}), ...style }}
        />
      );
    };
    /**
     * C.Box and Poly are keyed as Sales only (office, 2026-09-27): their
     * Opening, Receipt, Total and Closing live in Gunny Stock Management,
     * which is the one place those bags are stocked. Nothing is stored
     * differently — these four cells simply have nothing to show.
     */
    const naKgs = (bg?: string) => (
      <span title="Stocked in Gunny Stock Management — Opening, Receipt, Total and Closing are kept there" style={{ display: 'block', textAlign: 'center', fontSize: 10, color: '#D1D5DB', background: bg }}>—</span>
    );
    const roKgs = (val: number, style?: React.CSSProperties) => (
      <input readOnly value={val ? val.toFixed(3) : ''} placeholder="0.000" style={{ width: '100%', border: '1px solid #E2E8F0', borderRadius: 5, padding: '4px 5px', fontSize: 11, textAlign: 'right', background: '#F8FAFC', color: 'var(--muted)', ...style }} />
    );
    const gunnyCell = (r: Row, f: 'open' | 'receipt' | 'total' | 'sales' | 'close', isTot = false) => {
      if (NO_GUNNY.has(r.c.id)) {
        return <td key={f + 'g'} style={{ padding: '3px 4px', textAlign: 'center', fontSize: 10, color: '#D1D5DB', borderBottom: bdr, borderRight: '1px solid #E2E8F0', background: '#FAFAFA' }}>—</td>;
      }
      const v = r.g[f];
      // Total and Closing bag counts are results, not entries — the same two
      // fields the Gunny Stock table below has always shown read-only. They
      // follow their kgs figure, which follows Opening + Receipt − Sales, so
      // typing over one only made the row disagree with itself. Rendered the
      // way GunnyTable renders them: plain text, no spinner, and out of the
      // tab order as well, since there is nothing to land on.
      const calculated = f === 'total' || f === 'close';
      if (calculated) {
        return (
          <td key={f + 'g'} style={{ padding: '2px 3px', borderBottom: bdr, borderRight: '1px solid #E2E8F0', background: isTot ? '#DBEAFE' : '#FFFBEB' }}>
            <input
              type="text"
              readOnly
              tabIndex={-1}
              value={v || ''}
              title={f === 'total' ? 'Opening + Receipt — calculated' : 'Total − Sales — calculated'}
              style={{ width: 42, border: `1px solid ${isTot ? '#BAE6FD' : '#FDE047'}`, borderRadius: 4, padding: '3px 4px', fontSize: 11, fontWeight: 800, textAlign: 'center', color: isTot ? '#0369A1' : '#92400E', background: isTot ? '#EFF6FF' : '#FEFCE8', cursor: 'default' }}
            />
          </td>
        );
      }
      return (
        <td key={f + 'g'} style={{ padding: '2px 3px', borderBottom: bdr, borderRight: '1px solid #E2E8F0', background: isTot ? '#DBEAFE' : '#FFFBEB' }}>
          <input
            type="number"
            min={0}
            step={1}
            value={v || ''}
            placeholder=""
            // Bag counts are a column of their own — one per figure — so Enter
            // runs down the bags being counted rather than crossing into kgs.
            // Only the three keyable ones are columns; the calculated pair
            // above carries no `data-col`, so Enter skips straight past them.
            data-col={`g_${f}`}
            onKeyDown={(e2) => columnKeyDown(e2, gridRef.current)}
            onChange={(e2) => setGunnyEdit(sec, r.c.id, f, e2.target.value)}
            style={{ width: 42, border: `1px solid ${isTot ? '#BAE6FD' : '#FDE047'}`, borderRadius: 4, padding: '3px 4px', fontSize: 11, fontWeight: 800, textAlign: 'center', color: isTot ? '#0369A1' : '#92400E', background: '#fff' }}
          />
        </td>
      );
    };
    const adjBadge = (val: number, kind: 'excess' | 'shortage' | 'transfer') => {
      const theme = { excess: { bg: '#DCFCE7', fg: '#166534', bd: '#86EFAC', sign: '+' }, shortage: { bg: '#FEE2E2', fg: '#B91C1C', bd: '#FCA5A5', sign: '−' }, transfer: { bg: '#FEF3C7', fg: '#92400E', bd: '#FDE047', sign: '→' } }[kind];
      return val ? (
        <span style={{ display: 'inline-block', background: theme.bg, border: `1px solid ${theme.bd}`, color: theme.fg, fontSize: 11, fontWeight: 800, padding: '3px 7px', borderRadius: 5, minWidth: 38 }}>{theme.sign}{+val.toFixed(3)}</span>
      ) : (
        <span style={{ color: '#CBD5E1', fontSize: 11 }}>—</span>
      );
    };

    return (
      <div className="card" style={{ borderRadius: 0, borderTop: 'none', borderBottom: 'none', marginTop: secA ? undefined : 2 }}>
        <div style={{ background: secA ? '#F0F9FF' : '#FFF7ED', padding: '9px 16px', borderBottom: `1px solid ${secA ? '#BAE6FD' : '#FED7AA'}`, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ background: col, color: '#fff', fontSize: 10, fontWeight: 800, padding: '2px 8px', borderRadius: 4 }}>SECTION {sec.toUpperCase()}</span>
          <span style={{ fontWeight: 700, fontSize: 12, color: col }}>{secA ? 'நியாய வகுப்பு / Main Ration — Monthly' : 'காவலர் அட்டை / Police Ration — Monthly'}</span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="frz-table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: 780 }}>
            <thead>
              <tr style={{ background: secA ? '#F8FAFC' : '#FFFBF5' }}>
                {th('#', { width: 30 })}
                {th('பொருட்கள் / Commodity', { textAlign: 'left', minWidth: 130, padding: '8px 10px' }, 'frz-comm')}
                {th('Unit', { width: 38 })}
                {th('Opening', { colSpan: 2 })}
                {th('Receipt', { colSpan: 2 })}
                {showAdj.excess ? th('Excess', { color: '#166534', background: '#F0FDF4', width: 52 }) : null}
                {showAdj.shortage ? th(<>Short<br />age</>, { color: '#B91C1C', background: '#FEF2F2', width: 52 }) : null}
                {showAdj.transfer ? th(<>Trans<br />fer</>, { color: '#92400E', background: '#FFFBEB', width: 52 }) : null}
                {th('Total', { colSpan: 2, color: '#0284C7', background: '#EFF6FF' })}
                {th('Sales', { colSpan: 2 })}
                {showAdj.cs ? th('C.S / Cum.Short', { colSpan: 2, color: '#7C3AED', background: '#F3E8FF' }) : null}
                {th('Closing', { colSpan: 2 })}
                {th('Rate (₹)', { width: 52, background: '#FFFBEB', color: '#D97706' })}
                {th('Amount (₹)', { minWidth: 80, background: secA ? '#EFF6FF' : '#FFF3E8', color: col })}
              </tr>
            </thead>
            <tbody>
              {list.map((r, i) => (
                <tr key={r.c.id} style={{ background: i % 2 === 0 ? '#fff' : '#FAFCFF' }}>
                  <td style={{ padding: '7px 6px', textAlign: 'center', fontSize: 11, color: 'var(--muted)', borderBottom: bdr }}>{i + 1}</td>
                  <td className="frz-comm" style={{ padding: '7px 10px', borderBottom: bdr }}>
                    <div style={{ fontWeight: 600, fontSize: 12 }}>{r.c.ta}</div>
                    <div style={{ fontSize: 10, color: 'var(--muted)' }}>{r.c.en}</div>
                    {r.derived ? (
                      <div style={{ display: 'inline-block', marginTop: 3, background: '#DBEAFE', color: '#1D4ED8', border: '1px solid #BFDBFE', fontSize: 9, fontWeight: 700, padding: '1px 6px', borderRadius: 4 }}>↑ from Daily</div>
                    ) : null}
                  </td>
                  <td style={{ padding: '7px 5px', textAlign: 'center', fontSize: 11, color: 'var(--muted)', borderBottom: bdr }}>{r.c.unit}</td>
                  {gunnyCell(r, 'open')}
                  <td style={{ padding: '3px 4px', borderBottom: bdr, ...(SALES_ONLY.has(r.c.id) ? { background: '#FAFAFA' } : {}) }}>{SALES_ONLY.has(r.c.id) ? naKgs() : kgsInput(r, 'open')}</td>
                  {gunnyCell(r, 'receipt')}
                  <td style={{ padding: '3px 4px', borderBottom: bdr, ...(SALES_ONLY.has(r.c.id) ? { background: '#FAFAFA' } : {}) }}>{SALES_ONLY.has(r.c.id) ? naKgs() : kgsInput(r, 'receipt', { fontWeight: 600 })}</td>
                  {showAdj.excess ? <td style={{ padding: '4px 3px', textAlign: 'center', borderBottom: bdr }}>{adjBadge(r.adj.excess, 'excess')}</td> : null}
                  {showAdj.shortage ? <td style={{ padding: '4px 3px', textAlign: 'center', borderBottom: bdr }}>{adjBadge(r.adj.shortage, 'shortage')}</td> : null}
                  {showAdj.transfer ? <td style={{ padding: '4px 3px', textAlign: 'center', borderBottom: bdr }}>{adjBadge(r.adj.transfer, 'transfer')}</td> : null}
                  {gunnyCell(r, 'total', true)}
                  <td style={{ padding: '3px 4px', borderBottom: bdr, background: SALES_ONLY.has(r.c.id) ? '#FAFAFA' : '#EFF6FF' }}>{SALES_ONLY.has(r.c.id) ? naKgs() : roKgs(r.total, { background: '#EFF6FF', color: '#0284C7', fontWeight: 700 })}</td>
                  {gunnyCell(r, 'sales')}
                  <td style={{ padding: '3px 4px', borderBottom: bdr }}>{kgsInput(r, 'sales', { fontWeight: 700 })}</td>
                  {showAdj.cs ? (
                    <>
                      <td style={{ padding: '4px 3px', textAlign: 'center', borderBottom: bdr, background: '#F3E8FF' }}>
                        {r.gCs ? <span style={{ color: '#7C3AED', fontWeight: 800, fontSize: 11 }}>{r.gCs}</span> : <span style={{ color: '#CBD5E1', fontSize: 11 }}>—</span>}
                      </td>
                      <td style={{ padding: '4px 3px', textAlign: 'center', borderBottom: bdr }}>
                        {r.cs ? (
                          <span style={{ display: 'inline-block', background: '#F3E8FF', border: '1px solid #D8B4FE', color: '#7C3AED', fontSize: 11, fontWeight: 800, padding: '3px 7px', borderRadius: 5, minWidth: 38 }}>−{+r.cs.toFixed(3)}</span>
                        ) : (
                          <span style={{ color: '#CBD5E1', fontSize: 11 }}>—</span>
                        )}
                      </td>
                    </>
                  ) : null}
                  {gunnyCell(r, 'close')}
                  <td style={{ padding: '3px 4px', borderBottom: bdr, ...(SALES_ONLY.has(r.c.id) ? { background: '#FAFAFA' } : {}) }}>
                    {SALES_ONLY.has(r.c.id) ? naKgs() : roKgs(r.close, r.close < 0 ? { color: '#DC2626', background: '#FEF2F2', fontWeight: 800 } : undefined)}
                  </td>
                  <td style={{ padding: '5px 4px', textAlign: 'center', borderBottom: bdr, background: '#FFFBEB' }}>
                    {r.c.free ? <span style={{ color: '#16A34A', fontWeight: 600, fontSize: 10 }}>Free</span> : <span style={{ fontWeight: 700, fontSize: 11, color: '#D97706' }}>₹{r.c.rate.toFixed(2)}</span>}
                  </td>
                  <td style={{ padding: '3px 4px', borderBottom: bdr }}>
                    {r.c.free ? (
                      <div style={{ textAlign: 'center', padding: 5, fontSize: 11, color: '#16A34A', fontStyle: 'italic' }}>விலையில்லா</div>
                    ) : (
                      <input readOnly value={r.amount ? r.amount.toFixed(2) : ''} placeholder="0.00" style={{ width: '100%', border: '1px solid #E2E8F0', borderRadius: 5, padding: '4px 5px', fontSize: 11, textAlign: 'right', background: secA ? '#EFF6FF' : '#FFF3E8', color: col, fontWeight: 700 }} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr style={{ background: secA ? '#EFF6FF' : '#FFF7ED', fontWeight: 800 }}>
                <td colSpan={3} className="frz-comm" style={{ padding: '10px 12px', fontSize: 12, color: col, borderTop: footBd }}>Section {sec.toUpperCase()} Total</td>
                <td style={{ padding: '9px 3px', textAlign: 'center', fontSize: 10, fontWeight: 800, color: '#92400E', background: '#FFFBEB', borderTop: footBd }}>{Math.round(s.gopen)}</td>
                <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: col, borderTop: footBd }}>{s.open.toFixed(3)}</td>
                <td style={{ padding: '9px 3px', textAlign: 'center', fontSize: 10, fontWeight: 800, color: '#92400E', background: '#FFFBEB', borderTop: footBd }}>{Math.round(s.grec)}</td>
                <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: col, borderTop: footBd }}>{s.rec.toFixed(3)}</td>
                {showAdj.excess ? <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: '#166534', background: '#F0FDF4', borderTop: footBd }}>{s.ex.toFixed(3)}</td> : null}
                {showAdj.shortage ? <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: '#B91C1C', background: '#FEF2F2', borderTop: footBd }}>{s.sh.toFixed(3)}</td> : null}
                {showAdj.transfer ? <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: '#92400E', background: '#FFFBEB', borderTop: footBd }}>{s.tr.toFixed(3)}</td> : null}
                <td style={{ padding: '9px 3px', textAlign: 'center', fontSize: 10, fontWeight: 800, color: '#0369A1', background: '#DBEAFE', borderTop: footBd }}>{Math.round(s.gtotal)}</td>
                <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: '#0284C7', background: '#EFF6FF', borderTop: footBd }}>{s.total.toFixed(3)}</td>
                <td style={{ padding: '9px 3px', textAlign: 'center', fontSize: 10, fontWeight: 800, color: '#92400E', background: '#FFFBEB', borderTop: footBd }}>{Math.round(s.gsales)}</td>
                <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: col, borderTop: footBd }}>{s.sales.toFixed(3)}</td>
                {showAdj.cs ? (
                  <>
                    <td style={{ padding: '9px 3px', textAlign: 'center', fontSize: 10, fontWeight: 800, color: '#7C3AED', background: '#F3E8FF', borderTop: footBd }}>{Math.round(s.gcs)}</td>
                    <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: '#7C3AED', background: '#FAF5FF', borderTop: footBd }}>{s.cs.toFixed(3)}</td>
                  </>
                ) : null}
                <td style={{ padding: '9px 3px', textAlign: 'center', fontSize: 10, fontWeight: 800, color: '#92400E', background: '#FFFBEB', borderTop: footBd }}>{Math.round(s.gclose)}</td>
                <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: col, borderTop: footBd }}>{s.close.toFixed(3)}</td>
                <td style={{ borderTop: footBd, background: '#FFFBEB' }} />
                <td style={{ padding: '9px 4px', textAlign: 'right', fontSize: 11, color: col, borderTop: footBd }}>{inr(s.amt)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    );
  };

  const stmtTable = (comms: Commodity[], data: Record<string, MonthlyRec>, title: string, color: string) => (
    <div style={{ marginBottom: 14 }} key={title}>
      <div style={{ background: color, color: '#fff', padding: '8px 14px', fontWeight: 800, fontSize: 12, borderRadius: '6px 6px 0 0' }}>{title}</div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 680 }}>
          <thead>
            <tr style={{ background: '#F8FAFC' }}>
              {['#', 'Commodity', 'Unit', 'Opening', 'Receipt', 'Total', 'Sales', 'Closing', 'Amount (₹)'].map((h, i) => (
                <th key={h} style={{ padding: i === 1 ? '8px 12px' : 8, fontSize: 10, color: '#888', borderBottom: '1px solid #ddd', textAlign: i === 1 ? 'left' : 'center', ...(h === 'Total' ? { color: '#0284C7', background: '#EFF6FF' } : {}) }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {comms.map((c, i) => {
              const sv = data[c.id] ?? ({} as MonthlyRec);
              const fq = (n: number | undefined) => (n ? Number(n).toFixed(3) : '—');
              return (
                <tr key={c.id} style={{ background: i % 2 ? '#FAFCFF' : '#fff' }}>
                  <td style={{ padding: '7px 8px', textAlign: 'center', fontSize: 11, color: '#888', borderBottom: '1px solid #F1F5F9' }}>{i + 1}</td>
                  <td style={{ padding: '7px 12px', borderBottom: '1px solid #F1F5F9' }}>
                    <div style={{ fontWeight: 600, fontSize: 12 }}>{c.ta}</div>
                    <div style={{ fontSize: 10, color: '#888' }}>{c.en}</div>
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'center', fontSize: 11, borderBottom: '1px solid #F1F5F9' }}>{c.unit}</td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontSize: 11, borderBottom: '1px solid #F1F5F9' }}>{fq(sv.open)}</td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontWeight: 600, borderBottom: '1px solid #F1F5F9' }}>{fq(sv.receipt)}</td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontWeight: 700, background: '#EFF6FF', color: '#0284C7', borderBottom: '1px solid #F1F5F9' }}>{fq(sv.total)}</td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontWeight: 700, borderBottom: '1px solid #F1F5F9' }}>{fq(sv.sales)}</td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', borderBottom: '1px solid #F1F5F9' }}>{fq(sv.close)}</td>
                  {c.free ? (
                    <td style={{ textAlign: 'center', color: '#16A34A', fontStyle: 'italic', fontSize: 11 }}>விலையில்லா</td>
                  ) : (
                    <td style={{ textAlign: 'right', fontWeight: 700, color }}>{sv.amount ? inr(Number(sv.amount)) : '—'}</td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <div className="page active" id="page-monthly">
      <div className="page-header">
        <div className="page-title">Monthly Sales Entry</div>
        <div className="page-sub">மாதாந்திர விற்பனை அறிக்கை — Enter full month receipt &amp; sales, then generate statement</div>
      </div>

      <div className="card mb-4">
        <div className="card-body">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr auto', gap: 14, alignItems: 'end' }}>
            <div>
              <label className="form-label">CRS Shop</label>
              <select ref={shopSelectRef} value={crsVal} onChange={(e) => setCrsVal(e.target.value)}>
                <option value="">Select CRS Shop...</option>
                {shopIds.map((id) => (
                  <option key={id} value={String(id)}>
                    CRS {id} — {shops[id - 1]?.name ?? ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="form-label">Month</label>
              <select value={String(month)} onChange={(e) => setMonth(Number(e.target.value))}>
                {ME_MONTH_NAMES.slice(1).map((m, i) => (
                  <option key={m} value={String(i + 1)}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="form-label">Year</label>
              <select value={String(year)} onChange={(e) => setYear(Number(e.target.value))}>
                {yearChoices().map((y) => (
                  <option key={y} value={String(y)}>
                    {y}
                  </option>
                ))}
              </select>
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button
                onClick={() => {
                  if (!ctx) {
                    void appAlert('Please select a CRS shop and month first.');
                    return;
                  }
                  setInspOpen(true);
                }}
                title={ctx ? `Record a shortage, excess or transfer for ${ME_MONTH_NAMES[month]} ${year} — written against ${fmtDay(lastDay)}` : undefined}
                style={{ background: 'linear-gradient(135deg,#7C3AED,#9333EA)', color: '#fff', border: 'none', padding: '10px 18px', borderRadius: 9, fontWeight: 700, fontSize: 13, cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 2px 10px rgba(124,58,237,.3)' }}
              >
                🔍 Inspection
              </button>
              <button
                onClick={() => setStmtOpen(true)}
                style={{ background: 'linear-gradient(135deg,#0284C7,#0EA5E9)', color: '#fff', border: 'none', padding: '10px 18px', borderRadius: 9, fontWeight: 700, fontSize: 13, cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 2px 10px rgba(14,165,233,.3)' }}
              >
                📄 Generate Statement
              </button>
            </div>
          </div>
        </div>
      </div>

      {!ctx ? (
        <div style={{ textAlign: 'center', padding: '64px 24px', color: 'var(--muted)' }}>
          <div style={{ fontSize: 52, marginBottom: 14 }}>{cardJump ? '🪪' : '📅'}</div>
          <div style={{ fontWeight: 700, fontSize: 16, color: 'var(--text)', marginBottom: 6 }}>
            {cardJump ? 'Choose a CRS shop for Card Details & Allotment' : 'Select a CRS shop and month'}
          </div>
          <div style={{ fontSize: 13 }}>
            {cardJump ? 'Its Card Details & Allotment for the selected month opens as soon as you choose it' : 'The monthly commodity entry table will appear'}
          </div>
        </div>
      ) : (
        <div>
          {saved ? (
            <div style={{ background: '#DCFCE7', border: '1px solid #86EFAC', borderRadius: 10, padding: '12px 16px', marginBottom: 14, color: '#15803D', fontSize: 13, fontWeight: 600 }}>
              ✅ மாத விற்பனை நிறைவு — this month&apos;s entry, remittance, gunny stock and card details are saved.
              {closeNote ? <div style={{ marginTop: 4, fontWeight: 500 }}>{closeNote}</div> : null}
            </div>
          ) : null}

          <div style={{ background: 'linear-gradient(135deg,#0369A1,#0EA5E9)', borderRadius: '12px 12px 0 0', padding: '14px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ color: '#fff', fontWeight: 800, fontSize: 15 }}>CRS {ctx.crsId} — {shops[ctx.crsId - 1]?.name ?? ''}</div>
              <div style={{ color: 'rgba(255,255,255,.65)', fontSize: 11, marginTop: 2 }}>{ME_MONTH_NAMES[month]} {year} — Monthly Sales Entry</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ color: 'rgba(255,255,255,.6)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '.08em' }}>Total Amount</div>
              <div style={{ color: '#fff', fontWeight: 900, fontSize: 22 }}>{inr(grand)}</div>
            </div>
          </div>

          {dayDates.length ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', borderRight: '1px solid #BFDBFE', borderBottom: '1px solid #BFDBFE', borderLeft: '1px solid #BFDBFE', background: '#EFF6FF', color: '#1E40AF', fontSize: 12 }}>
              <span style={{ fontSize: 16 }}>📋</span>
              <div>
                <strong>Keyed by day.</strong> {dayDates.length} day {dayDates.length === 1 ? 'sheet' : 'sheets'} this month ({dayDates.map((d) => Number(d.slice(8))).join(', ')})
                accumulate here; their commodities are read-only — correct them on the Daily Entry page.
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', borderRight: '1px solid #FDE68A', borderBottom: '1px solid #FDE68A', borderLeft: '1px solid #FDE68A', background: '#FFFBEB', color: '#92400E', fontSize: 12 }}>
              <span style={{ fontSize: 16 }}>📅</span>
              <div>
                <strong>Keyed by month.</strong> No day sheets this month. Saving records the whole month as the <strong>{fmtDay(lastDay)}</strong> day sheet, so the DSS and
                the date-wise statements print it there.
                {projectedAt ? ` Last recorded ${new Date(projectedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}.` : ''}
              </div>
            </div>
          )}

          {/* Both sections under one ref, so a column keyed with Enter runs
              from Section A's first commodity through to Section B's last. */}
          <div ref={gridRef}>
            {gridSection('a', rows.a)}
            {gridSection('b', rows.b)}
          </div>

          <div className="card" style={{ borderRadius: '0 0 12px 12px', borderTop: 'none' }}>
            <div style={{ padding: '14px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
                {[['Section A', sumA.amt, '#0369A1'], ['Section B', sumB.amt, '#C2410C'], ['Grand Total', grand, '#16A34A']].map(([label, val, col2], i) => (
                  <div key={label as string} style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
                    {i > 0 ? <div style={{ width: 1, height: 32, background: 'var(--border)' }} /> : null}
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.05em' }}>{label as string}</div>
                      <div style={{ fontWeight: i === 2 ? 900 : 800, fontSize: i === 2 ? 18 : 16, color: col2 as string }}>{inr(val as number)}</div>
                    </div>
                  </div>
                ))}
              </div>

              {/* CRS 29 only — the month's Free Rice / Cost Rice. Keyed by
                  month they are typed here and required for the month-close;
                  keyed by day they are the day sheets' own, shown totalled. */}
              {riceShop && !dayDates.length ? (
                <div style={{ width: '100%', borderTop: '1px solid var(--border)', marginTop: 14, paddingTop: 14 }}>
                  <div style={{ fontSize: 10, fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 10 }}>
                    🌾 Rice Sales Details – CRS 29 Only <span style={{ color: '#DC2626' }}>*</span>
                    <span style={{ fontWeight: 400, fontSize: 9, color: 'var(--muted)', marginLeft: 6 }}>
                      (required — the month&apos;s rice in kilos, recorded on the {fmtDay(lastDay)} day sheet; enter 0 if none)
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 14 }}>
                    {(
                      [
                        ['free', 'FREE RICE', 'Free Rice', riceFree, setRiceFree, riceFreeRef, riceCostRef],
                        ['cost', 'COST RICE', 'Cost Rice', riceCost, setRiceCost, riceCostRef, null],
                      ] as const
                    ).map(([f, label, name, val, set, ref, next]) => (
                      <div key={f}>
                        <label htmlFor={`me-rice-${f}`} style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'var(--text)', marginBottom: 5 }}>
                          {label} <span style={{ color: '#DC2626' }}>*</span>
                        </label>
                        <div style={{ position: 'relative' }}>
                          <input
                            id={`me-rice-${f}`}
                            ref={ref}
                            type="number"
                            min={0}
                            step={0.001}
                            inputMode="decimal"
                            enterKeyHint={next ? 'next' : 'done'}
                            placeholder="0.000"
                            value={val}
                            onChange={(e) => {
                              set(e.target.value);
                              setRiceErr((p) => ({ ...p, [f]: undefined }));
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                if (next) next.current?.focus();
                                else e.currentTarget.blur();
                              }
                            }}
                            style={{ width: '100%', border: `2px solid ${riceErr[f] ? '#DC2626' : '#86EFAC'}`, borderRadius: 8, padding: '9px 42px 9px 12px', fontSize: 14, fontWeight: 700, color: '#15803D', background: '#F0FDF4', outline: 'none' }}
                          />
                          <span style={{ position: 'absolute', right: 12, top: 19, transform: 'translateY(-50%)', fontSize: 11, fontWeight: 800, color: '#15803D', pointerEvents: 'none' }}>KG</span>
                        </div>
                        {riceErr[f] ? (
                          <div style={{ fontSize: 10, marginTop: 3, color: '#DC2626', fontWeight: 600 }}>
                            {riceErr[f] === 'invalid' ? `${name} must be 0 or more.` : `Please enter ${name}.`}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {riceShop && dayRice ? (
                <div style={{ width: '100%', borderTop: '1px solid var(--border)', marginTop: 14, paddingTop: 14 }}>
                  <div style={{ fontSize: 10, fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 10 }}>
                    🌾 Rice Sales Details – CRS 29 Only
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 14 }}>
                    {(
                      [
                        ['FREE RICE', dayRice.freeRice],
                        ['COST RICE', dayRice.costRice],
                      ] as const
                    ).map(([label, kg]) => (
                      <div key={label} style={{ border: '1px solid #E2E8F0', background: '#F1F5F9', borderRadius: 8, padding: '8px 12px' }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--muted)' }}>{label}</div>
                        <div style={{ fontSize: 15, fontWeight: 800, color: '#334155' }}>{kg.toFixed(3)} kg</div>
                      </div>
                    ))}
                  </div>
                  <div style={{ fontSize: 10, marginTop: 6, color: 'var(--muted)' }}>
                    Totalled from {dayRice.sheets} day {dayRice.sheets === 1 ? 'sheet' : 'sheets'} — correct them on the Daily Entry page.
                    {dayRice.missing.length ? (
                      <span style={{ color: '#B45309' }}>
                        {' '}
                        {dayRice.missing.length} saved before these fields existed {dayRice.missing.length === 1 ? 'carries' : 'carry'} none ({dayRice.missing.map((d) => Number(d.slice(8))).join(', ')}).
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14, width: '100%' }}>
                <button className="btn btn-outline btn-sm" onClick={clearMonth}>🗑 Clear</button>
                <button
                  // Asks first (monthCloseConfirm.ts); only a yes runs the save.
                  onClick={() => void closeMonth()}
                  title="மாத விற்பனை நிறைவு — store this month's entry, remittance, gunny stock and card details"
                  style={{ marginLeft: 'auto', background: 'linear-gradient(135deg,#0284C7,#0EA5E9)', color: '#fff', border: 'none', padding: '10px 22px', borderRadius: 9, fontWeight: 700, fontSize: 13, cursor: 'pointer', boxShadow: '0 2px 10px rgba(14,165,233,.3)' }}
                >
                  💾 மாத விற்பனை நிறைவு
                </button>
              </div>

              <RemitTable ctx={ctx} remit={meRemitStore} entryStore={entryStore} subtitle={subtitle} sales={gridSales} salesUnsaved={Object.keys(edits).length > 0} />
              <GunnyTable ctx={ctx} gunny={meGunnyStore} salesClose={salesCloseStore[ctx.key]} gridGunnySales={gridGunnySales} packSales={gridSales} lists={lists} packTypes={packTypes} isAdmin={isAdmin} subtitle={subtitle} />
              {/* The Dashboard's "Card Details & Allotment" lands here (jump.ts). */}
              <div id={CARD_DETAILS_ID} tabIndex={-1} className={cardFlash ? 'jump-target flash' : 'jump-target'}>
                <CardAllot ctx={ctx} cards={meCardStore} allot={meAllotStore} advance={meAdvanceStore} confirmed={meCardConfirmed} allotConfirmed={meAllotConfirmed} subtitle={subtitle} />
              </div>
            </div>
          </div>

          {clearOpen && clearScope ? (
            <ClearRequestDialog scope={clearScope} onClose={() => setClearOpen(false)} onApprovedClear={() => setEdits({})} admin={isAdmin} onEmptyForm={() => setEdits({})} />
          ) : null}

          {inspOpen ? (
            <InspectionModal
              crsId={ctx.crsId}
              date={lastDay}
              context={{
                label: `${ME_MONTH_NAMES[month]} ${year} — recorded against ${fmtDay(lastDay)}`,
                stock: (sec, id) => {
                  const r = rows[sec].find((x) => x.c.id === id);
                  return r ? r.open + r.receipt : 0;
                },
              }}
              onClose={() => setInspOpen(false)}
            />
          ) : null}

          {stmtOpen ? (
            <div style={{ marginTop: 20 }}>
              <div className="card">
                <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div className="card-title">Monthly Statement Preview</div>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>CRS {ctx.crsId} — {shops[ctx.crsId - 1]?.name ?? ''} · {ME_MONTH_NAMES[month]} {year}</div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {/* The statement alone, on the paper — printing the screen
                        put the navy sidebar down every sheet and cut the
                        statement off at whatever was scrolled into view
                        (office, 2026-09-27; src/app/print.css). */}
                    <button className="btn btn-outline btn-sm" onClick={printArea}>🖨️ Print</button>
                    <button className="btn btn-outline btn-sm" onClick={() => setStmtOpen(false)}>✕ Close</button>
                  </div>
                </div>
                <div className={`card-body ${PRINT_AREA_CLASS}`}>
                  <div style={{ textAlign: 'center', marginBottom: 14, padding: 14, background: 'linear-gradient(135deg,#0369A1,#0EA5E9)', borderRadius: 10 }}>
                    <div style={{ color: '#fff', fontSize: 15, fontWeight: 800 }}>Tamil Nadu Civil Supplies Corporation</div>
                    <div style={{ color: 'rgba(255,255,255,.8)', fontSize: 12, marginTop: 2 }}>Monthly Statement — Civil Ration Shop</div>
                    <div style={{ color: '#fff', fontWeight: 700, fontSize: 13, marginTop: 5 }}>CRS {ctx.crsId} — {shops[ctx.crsId - 1]?.name ?? ''} | {ME_MONTH_NAMES[month]} {year}</div>
                  </div>
                  {stmtTable(lists.a, merged.a, 'SECTION A — நியாய வகுப்பு / Main Ration', '#0369A1')}
                  {lists.b.length ? stmtTable(lists.b, merged.b, 'SECTION B — காவலர் அட்டை / Police Ration', '#C2410C') : null}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
