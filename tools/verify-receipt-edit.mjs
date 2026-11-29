/**
 * An administrator edits a saved receipt in full on the Receipt Register
 * (office, 2026-11-29; src/lib/engine/receiptEdit.ts).
 *
 *   node tools/verify-receipt-edit.mjs
 *
 *   1. the rule: a real date not after today, a Receipt No. used once per
 *      shop, quantities above 0, commodities on the shop's list, at least
 *      one line, something actually changed, not Monthly Entry's own row;
 *   2. in place: the same id, one row, what it held kept in `history`;
 *   3. through exactly what the Receipt page runs (resyncReceiptMonth +
 *      rechain for the old shop/date and the new, from the register before
 *      the edit): a quantity up / down, a line added / removed, the date
 *      moved across months, the shop changed — every day sheet, the month,
 *      next month's Opening, OB + Receipt = Total and Total − Sales = CB;
 *   4. Regular ↔ Advance: stock unchanged, COLL takes it out / back in;
 *   5. the statements: the Receipt statement prints the new number and lines;
 *   6. the server guard: a shop user's write that changes ANY field of a
 *      saved receipt is caught; a new receipt, Monthly Entry's row and a
 *      history-only difference are not; the stock guard passes the
 *      administrator's edit;
 *   7. the activity log: old and new values, the CRS included;
 *   8. wiring: Edit for administrators only, the ✕ on a line for
 *      administrators only, /api/state refusing shop staff.
 */
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcUrl = pathToFileURL(join(root, 'src') + '/').href;
register(
  `data:text/javascript,${encodeURIComponent(`
const SRC = ${JSON.stringify(srcUrl)};
export async function resolve(spec, ctx, next) {
  let s = spec;
  const rel = (s.startsWith('./') || s.startsWith('../')) && ctx.parentURL && ctx.parentURL.startsWith(SRC);
  if (s.startsWith('@/') || rel) {
    const base = s.startsWith('@/') ? SRC + s.slice(2) : new URL(s, ctx.parentURL).href;
    if (/\\.[a-z]+$/.test(s)) return next(base, ctx);
    for (const ext of ['.ts', '.tsx', '.js']) { try { return await next(base + ext, ctx); } catch {} }
  }
  return next(s, ctx);
}`)}`,
  import.meta.url,
);
const imp = (p) => import(pathToFileURL(join(root, 'src', p)).href);
const E = await imp('lib/engine/receiptEdit.ts');
const { resyncReceiptMonth } = await imp('lib/engine/receiptSync.ts');
const { rechainAndRepublish } = await imp('lib/engine/rechain.ts');
const { rebuildMonthlyFromDaily } = await imp('lib/engine/monthlyRollup.ts');
const { entryListsFor } = await imp('lib/engine/commodities.ts');
const { diffStateWrite } = await imp('lib/activityLog/core.ts');
const { inspectStockWrite } = await imp('lib/stockGuard.ts');
const { createStatementEngine } = await import(pathToFileURL(join(root, 'src/generated/statements-legacy.js')).href);

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok    ${label}`);
  else { failures++; console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`); }
};
const J = JSON.stringify;
const clone = (v) => JSON.parse(J(v));
const row = (o) => ({ open: 0, receipt: 0, total: 0, sales: 0, close: 0, amount: 0, excess: 0, shortage: 0, transfer: 0, ...o });
const RCP = { id: 150, crsId: 23, date: '2026-09-23', receiptNo: 'R/2026/150', type: 'regular', items: { BRA: { qty: 3000 }, SUGAR: { qty: 600 } }, savedAt: '23/9/2026, 10:00:00 am' };
const OTHER = { id: 151, crsId: 23, date: '2026-09-25', receiptNo: 'R/2026/151', type: 'regular', items: { WHEAT: { qty: 400 } }, savedAt: '25/9/2026, 10:00:00 am' };
const ALLOWED = (crs) => new Set([...entryListsFor(crs).a, ...entryListsFor(crs).b].map((c) => c.id).filter((id) => id !== 'EMPTY_BOX' && id !== 'EMPTY_BAG'));
const TODAY = '2026-11-29';

// CRS 23 and CRS 24, each keyed by day: an Initial Opening on 01-09, sales on
// 23-09, 30-09 and 01-10.
function shops() {
  const st = { entryStore: {}, inspectionStore: {}, meManualStore: {}, meSourceStore: {}, monthlyStore: {}, receiptStore: [clone(RCP), clone(OTHER)] };
  for (const crs of [23, 24]) {
    const lists = entryListsFor(crs);
    const day = (d, s) => (st.entryStore[`${crs}_${d}`] = { a: { BRA: row({ sales: s.BRA ?? 0 }), SUGAR: row({ sales: s.SUGAR ?? 0 }), WHEAT: row({ sales: s.WHEAT ?? 0 }), PALM: row() }, b: {}, remits: [] });
    st.entryStore[`${crs}_2026-09-01`] = { a: { BRA: row({ open: 2000, total: 2000, close: 2000, openFixed: true }), SUGAR: row({ open: 500, total: 500, close: 500, openFixed: true }), WHEAT: row({ open: 100, total: 100, close: 100, openFixed: true }), PALM: row() }, b: {}, remits: [] };
    day('2026-09-23', { BRA: 100 });
    day('2026-09-30', { BRA: 300, SUGAR: 50 });
    day('2026-10-01', { BRA: 10 });
    Object.assign(st, rechainAndRepublish(st, crs, '2026-09-01', lists).patch);
  }
  return st;
}
// The Receipt page's republishMonth, step for step.
function republish(st, crs, dateIso, before) {
  const lists = entryListsFor(crs);
  const [y, m] = dateIso.split('-').map(Number);
  Object.assign(st, resyncReceiptMonth(st, crs, m, y, { dateIso, before, lists }));
  Object.assign(st, rechainAndRepublish(st, crs, dateIso, lists).patch);
}
// The Receipt page's saveEdit, step for step.
function edit(st, change) {
  const before = clone(st.receiptStore);
  const old = E.fieldsOf(before.find((r) => r.id === RCP.id));
  const draft = { ...old, ...change, items: change.items ?? old.items };
  const problems = E.receiptEditProblems(before, RCP.id, draft, ALLOWED(draft.crsId), TODAY);
  if (problems.length) throw new Error(problems.join('; '));
  st.receiptStore = E.applyReceiptEdit(before, RCP.id, draft, 'Administrator', '2026-11-29T10:00:00.000Z');
  const touched = new Map([[`${old.crsId}|${old.date}`, [old.crsId, old.date]], [`${draft.crsId}|${draft.date}`, [draft.crsId, draft.date]]]);
  for (const [c, d] of touched.values()) republish(st, c, d, before);
  return { st, before };
}
const sheet = (st, crs, d, id = 'BRA') => st.entryStore[`${crs}_${d}`]?.a?.[id];
const month = (st, crs, m, id = 'BRA') => rebuildMonthlyFromDaily(crs, m, 2026, st.entryStore, st.inspectionStore, st.meManualStore[`${crs}_${m}_2026`], entryListsFor(crs), st.receiptStore).merged.a[id] ?? { receipt: 0, close: 0, open: 0 };
const addsUp = (st) => Object.values(st.entryStore).every((s) => Object.values(s.a).every((r) => Math.abs(r.total - (r.open + r.receipt + r.excess - r.shortage - r.transfer)) < 1e-6 && Math.abs(r.close - (r.total - r.sales - (r.cs || 0))) < 1e-6));

console.log('1. The rule');
{
  const reg = [clone(RCP), clone(OTHER), { id: 9, crsId: 24, date: '2026-09-02', receiptNo: 'R/2026/999', items: { BRA: { qty: 1 } } }];
  const ok = (c) => E.receiptEditProblems(reg, 150, { ...E.fieldsOf(RCP), ...c }, ALLOWED(c.crsId ?? 23), TODAY);
  check('a real date, not after today', ok({ date: '2026-09-31' }).length > 0 && ok({ date: '2026-11-30' }).some((p) => /after today/.test(p)));
  check('a Receipt No. used once per shop — the shop\'s other receipt refused, another shop\'s number allowed',
    ok({ receiptNo: 'r/2026/151 ' }).some((p) => /already has receipt/.test(p)) && ok({ receiptNo: 'R/2026/999' }).length === 0, J(ok({ receiptNo: 'R/2026/999' })));
  check('…and moving to CRS 24 refuses CRS 24\'s own R/2026/999', ok({ crsId: 24, receiptNo: 'R/2026/999' }).some((p) => /CRS 24 already/.test(p)));
  check('a blank Receipt No. is refused', ok({ receiptNo: '  ' }).some((p) => /Receipt No/.test(p)));
  check('a quantity of 0, a negative or text is refused', ok({ items: { BRA: { qty: 0 } } }).length > 0 && ok({ items: { BRA: { qty: -5 } } }).length > 0 && ok({ items: { BRA: { qty: NaN } } }).length > 0);
  check('a commodity not on the shop\'s list is refused', ok({ items: { BRA: { qty: 1 }, NOT_A_THING: { qty: 1 } } }).some((p) => /not on CRS 23/.test(p)));
  check('no lines at all is refused (Delete is for that)', ok({ items: {} }).some((p) => /Delete/.test(p)));
  check('nothing changed is refused', ok({}).some((p) => /Nothing was changed/.test(p)));
  check('Monthly Entry\'s own month row is changed on Monthly Entry', /Monthly Entry/.test(E.receiptEditProblems([{ ...RCP, source: 'monthly-entry' }], 150, { ...E.fieldsOf(RCP), receiptNo: 'X' }, ALLOWED(23), TODAY)[0] ?? ''));
  check('a real change passes', ok({ items: { BRA: { qty: 3100 }, SUGAR: { qty: 600 } } }).length === 0);
}

console.log('\n2. In place: the same receipt, its old figures kept');
{
  const reg = [clone(RCP), clone(OTHER)];
  const draft = { ...E.fieldsOf(RCP), receiptNo: ' R/2026/150A ', type: 'advance', items: { BRA: { qty: 2999.5 } } };
  const after = E.applyReceiptEdit(reg, 150, draft, 'Administrator', '2026-11-29T10:00:00.000Z');
  const r = after.find((x) => x.id === 150);
  check(`one row per receipt (${after.length}), the same id`, after.length === 2 && after.filter((x) => x.id === 150).length === 1);
  check(`the new figures: ${r.receiptNo} · ${r.type} · ${J(r.items)}`, r.receiptNo === 'R/2026/150A' && r.type === 'advance' && J(r.items) === J({ BRA: { qty: 2999.5 } }));
  check('what it held is kept in history, with who and when', r.history?.length === 1 && r.history[0].by === 'Administrator' && J(r.history[0].before.items) === J(RCP.items) && r.history[0].before.receiptNo === 'R/2026/150');
  check('savedAt and the other receipt are untouched', r.savedAt === RCP.savedAt && J(after[1]) === J(OTHER));
  const twice = E.applyReceiptEdit(after, 150, { ...draft, receiptNo: 'R/2026/150B' }, 'Administrator', '2026-11-29T11:00:00.000Z');
  check('a second edit adds a second history entry', twice.find((x) => x.id === 150).history.length === 2);
}

console.log('\n3. The stock follows — every change through the Receipt page\'s republish');
{
  // Quantity up.
  let st = shops();
  const b23 = sheet(st, 23, '2026-09-23'), b30 = sheet(st, 23, '2026-09-30'), sepB = month(st, 23, 9), octB = sheet(st, 23, '2026-10-01');
  edit(st, { items: { BRA: { qty: 3250 }, SUGAR: { qty: 600 } } });
  check(`BRA 3000 → 3250: 23-09 Receipt ${sheet(st, 23, '2026-09-23').receipt}, Closing ${b23.close} → ${sheet(st, 23, '2026-09-23').close}`,
    sheet(st, 23, '2026-09-23').receipt === 3250 && sheet(st, 23, '2026-09-23').close === b23.close + 250);
  check(`…30-09 re-opens +250 (${sheet(st, 23, '2026-09-30').open}), September Receipt ${sepB.receipt} → ${month(st, 23, 9).receipt}, Closing +250`,
    sheet(st, 23, '2026-09-30').open === b30.open + 250 && month(st, 23, 9).receipt === sepB.receipt + 250 && month(st, 23, 9).close === sepB.close + 250);
  check(`…October opens +250 (${sheet(st, 23, '2026-10-01').open})`, sheet(st, 23, '2026-10-01').open === octB.open + 250);
  check('…every sheet adds up', addsUp(st));
  // Quantity down.
  st = shops();
  edit(st, { items: { BRA: { qty: 2800 }, SUGAR: { qty: 600 } } });
  check(`BRA 3000 → 2800: September Receipt ${month(st, 23, 9).receipt}, Closing ${month(st, 23, 9).close} (−200 each)`, month(st, 23, 9).receipt === sepB.receipt - 200 && month(st, 23, 9).close === sepB.close - 200 && addsUp(st));
  // A line added, a line removed.
  st = shops();
  const sugB = month(st, 23, 9, 'SUGAR');
  edit(st, { items: { BRA: { qty: 3000 }, PALM: { qty: 120 } } });
  check(`SUGAR removed: its September Receipt ${sugB.receipt} → ${month(st, 23, 9, 'SUGAR').receipt}, Closing −600`, month(st, 23, 9, 'SUGAR').receipt === sugB.receipt - 600 && month(st, 23, 9, 'SUGAR').close === sugB.close - 600);
  check(`PALM added: 23-09 Receipt ${sheet(st, 23, '2026-09-23', 'PALM').receipt}, September Receipt ${month(st, 23, 9, 'PALM').receipt}`, sheet(st, 23, '2026-09-23', 'PALM').receipt === 120 && month(st, 23, 9, 'PALM').receipt === 120 && addsUp(st));
  check('BRA untouched by that edit', month(st, 23, 9).receipt === sepB.receipt && month(st, 23, 9).close === sepB.close);
  // The date moved across months.
  st = shops();
  edit(st, { date: '2026-10-01' });
  check(`23-09 → 01-10: September Receipt ${sepB.receipt} → ${month(st, 23, 9).receipt}, October Receipt ${month(st, 23, 10).receipt}`, month(st, 23, 9).receipt === sepB.receipt - 3000 && month(st, 23, 10).receipt === 3000);
  check(`…October opens at September's new Closing (${month(st, 23, 10).open} = ${month(st, 23, 9).close})`, Math.abs(month(st, 23, 10).open - month(st, 23, 9).close) < 1e-6 && addsUp(st));
  // The shop changed.
  st = shops();
  const c24 = month(st, 24, 9);
  edit(st, { crsId: 24 });
  check(`CRS 23 → CRS 24: CRS 23 September Receipt ${month(st, 23, 9).receipt} (−3000), CRS 24 ${c24.receipt} → ${month(st, 24, 9).receipt}`, month(st, 23, 9).receipt === sepB.receipt - 3000 && month(st, 24, 9).receipt === c24.receipt + 3000);
  check(`…both shops' sheets follow: CRS 23 23-09 Receipt ${sheet(st, 23, '2026-09-23').receipt}, CRS 24 23-09 Receipt ${sheet(st, 24, '2026-09-23').receipt}`, sheet(st, 23, '2026-09-23').receipt === 0 && sheet(st, 24, '2026-09-23').receipt === 3000 && addsUp(st));
  // A number change moves no stock.
  st = shops();
  const snap = J(st.entryStore);
  edit(st, { receiptNo: 'S184600001' });
  check('a Receipt No. change moves no stock (every day sheet identical)', J(st.entryStore) === snap && st.receiptStore.find((r) => r.id === 150).receiptNo === 'S184600001');
}

console.log('\n4. Regular ↔ Advance');
{
  const st = shops();
  const snap = J(st.entryStore);
  edit(st, { type: 'advance' });
  check('the stock is unchanged (an Advance receipt is stock received on its date)', J(st.entryStore) === snap);
  const coll = (stores, crs) => {
    const e = createStatementEngine({ stores: { meRemitStore: {}, meGunnyStore: {}, meCardStore: {}, salesCloseStore: {}, meAllotStore: {}, meCardConfirmed: {}, meAdvanceStore: {}, ...stores }, users: [], CRS_LIST: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `CRS ${i + 1}` })), CRS_MASTER: [{ id: 23, coll: true, code: "22XX023PN" }], APP_CONFIG: {}, CRS_ACCOUNTS: {}, currentUser: null });
    return e.buildSection('coll', e.getData(crs, 9, 2026));
  };
  const reg = coll({ ...shops() }, 23), adv = coll(st, 23);
  const advPart = adv.slice(adv.indexOf('ADVANCE FOR THE MONTH OF'));
  check('COLL takes it out of RECEIVED and lists it under ADVANCE', reg !== adv && /ADVANCE FOR THE MONTH OF/.test(adv) && /3000/.test(advPart));
  const back = shops();
  edit(back, { type: 'advance' });
  edit(back, { type: 'regular' });
  check('…and back to Regular gives the Regular COLL again', coll(back, 23) === reg);
}

console.log('\n5. The statements read the register: the Receipt statement');
{
  const st = shops();
  edit(st, { receiptNo: 'S184600777', items: { BRA: { qty: 3150 } } });
  const e = createStatementEngine({ stores: { meRemitStore: {}, meGunnyStore: {}, meCardStore: {}, salesCloseStore: {}, meAllotStore: {}, meCardConfirmed: {}, meAdvanceStore: {}, ...st }, users: [], CRS_LIST: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `CRS ${i + 1}` })), CRS_MASTER: [], APP_CONFIG: {}, CRS_ACCOUNTS: {}, currentUser: null });
  const html = e.buildSection('receipt', e.getData(23, 9, 2026));
  check('the new number and quantity print; the old number is gone', html.includes('S184600777') && html.includes('3150') && !html.includes('R/2026/150'));
}

console.log('\n6. The server guard');
{
  const reg = [clone(RCP), clone(OTHER), { id: 7, crsId: 23, date: '2026-09-30', receiptNo: 'ME/23/9/2026', source: 'monthly-entry', items: { BRA: { qty: 1 } } }];
  const after = (f) => reg.map((r) => (r.id === 150 ? f(clone(r)) : r));
  const caught = (f) => E.savedReceiptEdits(reg, after(f)).map((e) => e.fields.join(','))[0] ?? '';
  check(`every field is caught: qty "${caught((r) => ((r.items.BRA.qty = 1), r))}", line added "${caught((r) => ((r.items.PALM = { qty: 1 }), r))}", removed "${caught((r) => (delete r.items.SUGAR, r))}"`,
    caught((r) => ((r.items.BRA.qty = 1), r)) === 'commodities' && caught((r) => ((r.items.PALM = { qty: 1 }), r)) === 'commodities' && caught((r) => (delete r.items.SUGAR, r)) === 'commodities');
  check(`…type "${caught((r) => ((r.type = 'advance'), r))}", number "${caught((r) => ((r.receiptNo = 'X'), r))}", date "${caught((r) => ((r.date = '2026-09-24'), r))}", shop "${caught((r) => ((r.crsId = 24), r))}"`,
    caught((r) => ((r.type = 'advance'), r)) === 'type' && caught((r) => ((r.receiptNo = 'X'), r)) === 'Receipt No.' && caught((r) => ((r.date = '2026-09-24'), r)) === 'date' && caught((r) => ((r.crsId = 24), r)) === 'CRS');
  check('a NEW receipt is not an edit (shops add receipts as before)', E.savedReceiptEdits(reg, [...reg, { id: 152, crsId: 23, date: '2026-09-26', receiptNo: 'R/2026/152', items: { BRA: { qty: 5 } } }]).length === 0);
  check('Monthly Entry\'s own month row is left to Monthly Entry', E.savedReceiptEdits(reg, reg.map((r) => (r.id === 7 ? { ...r, items: { BRA: { qty: 9 } } } : r))).length === 0);
  check('a history-only difference is not an edit', E.savedReceiptEdits(reg, after((r) => ((r.history = [{ at: 'x' }]), r))).length === 0);
  check('a removed receipt is left to the clear guard', E.savedReceiptEdits(reg, reg.filter((r) => r.id !== 150)).length === 0);
  const st = shops();
  const stored = clone(st);
  edit(st, { crsId: 24, date: '2026-10-01', items: { BRA: { qty: 3100 }, PALM: { qty: 10 } } });
  const incoming = Object.fromEntries(['receiptStore', 'entryStore', 'monthlyStore', 'meSourceStore', 'meManualStore'].map((k) => [k, st[k]]));
  check('the stock guard passes the administrator\'s edit and its republish', inspectStockWrite(stored, incoming, true).length === 0, J(inspectStockWrite(stored, incoming, true)).slice(0, 300));
}

console.log('\n7. The activity log: old and new values');
{
  const st = shops();
  const before = clone(st.receiptStore);
  edit(st, { crsId: 24, receiptNo: 'S1', type: 'advance', items: { BRA: { qty: 3100 } } });
  const rows = diffStateWrite({ receiptStore: before }, { receiptStore: st.receiptStore }, {});
  const r = rows.find((x) => x.module === 'Receipt');
  const has = (label, b, a) => r?.changes?.some((c) => c.label === label && String(c.before) === b && String(c.after) === a);
  check(`one Receipt row, updated: ${r?.summary}`, rows.filter((x) => x.module === 'Receipt').length === 1 && r?.action === 'updated');
  check('it carries CRS 23 → 24, the number, the type and the quantities', has('CRS', '23', '24') && has('Receipt no', 'R/2026/150', 'S1') && has('Type', 'Regular', 'Advance') && r.changes.some((c) => /BRA/.test(c.label)) && r.changes.some((c) => /sugar/i.test(c.label)), J(r?.changes));
}

console.log('\n8. Wiring');
{
  const page = readFileSync(join(root, 'src/app/(app)/receipt/page.tsx'), 'utf8');
  const editor = readFileSync(join(root, 'src/app/(app)/receipt/ReceiptEditor.tsx'), 'utf8');
  const route = readFileSync(join(root, 'src/app/api/state/route.ts'), 'utf8');
  check('✏️ Edit is shown to administrators only, never on Monthly Entry\'s row', /isAdmin && r\.source !== 'monthly-entry' && dateEdit\?\.id !== r\.id \? \(\s*<button\s+onClick=\{\(\) => setEditing\(r\)\}/.test(page));
  check('the editor mounts for administrators only', /\{editing && isAdmin \? \(\s*<ReceiptEditor/.test(page));
  check('the ✕ that removes a line is shown to administrators only', /\{isAdmin \? \(\s*<button\s+className="rcp-chip-x"/.test(page));
  check('the save validates, confirms, writes the same row, republishes the old and new shop / date, and ticks after the database',
    /receiptEditProblems\(/.test(page) && /appConfirm\(/.test(page) && /applyReceiptEdit\(fresh, rec\.id/.test(page) && /for \(const \[c, d\] of touched\.values\(\)\) republishMonth\(c, d, fresh\)/.test(page) && /saveConfirmed\(\)\)\) \{\s*setBanner\(refusal\(`Receipt \$\{rec\.receiptNo\} was NOT changed`\)\)/.test(page) && /saveSuccess\(receiptEdited\(/.test(page));
  check('the editor offers shop, date (not after today), Receipt No., type, add / remove / change every line', /aria-label="CRS shop"/.test(editor) && /max=\{today\}/.test(editor) && /aria-label="Receipt No\."/.test(editor) && /'regular', 'advance'/.test(editor) && /\+ Add a commodity/.test(editor) && /✕ Remove/.test(editor));
  check('/api/state refuses a shop user\'s change to a saved receipt', /savedReceiptEdits\(stored\.receiptStore, stores\.receiptStore\)/.test(route) && /Only an administrator may change a saved receipt\./.test(route));
}

console.log(failures ? `\n${failures} FAILED` : '\nRECEIPT EDIT OK');
process.exitCode = failures ? 1 : 0;
