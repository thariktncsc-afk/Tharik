'use client';
/**
 * The administrator's full edit of a saved receipt (engine/receiptEdit.ts):
 * CRS shop, date, type, Receipt No. and every commodity line — added,
 * removed, more or less. It only builds the draft; the Receipt page validates,
 * confirms, writes and republishes, so the rules live in one place.
 */
import { useMemo, useState } from 'react';
import DateField from '@/components/DateField';
import { commodityListsFor, useCommodityMaster } from '@/lib/masters';
import { PACK_SWITCHABLE } from '@/lib/engine/gunnyPack';
import { fieldsOf, type ReceiptFields } from '@/lib/engine/receiptEdit';

type Line = { id: string; qty: string; pack?: 'GUNNY' | 'POLY' };
type Props = {
  rec: { id: number; crsId: number; date: string; receiptNo: string; type?: 'regular' | 'advance'; items: Record<string, { qty: number; pack?: 'GUNNY' | 'POLY' }> };
  shopIds: number[];
  shopLabel: (id: number) => string;
  today: string;
  saving: boolean;
  onCancel: () => void;
  onSave: (draft: ReceiptFields) => void;
};

/** Packing lines, not stock received from the godown (as on the Receipt form). */
const EXCLUDED = new Set(['EMPTY_BOX', 'EMPTY_BAG']);

export default function ReceiptEditor({ rec, shopIds, shopLabel, today, saving, onCancel, onSave }: Props) {
  const start = fieldsOf(rec);
  const master = useCommodityMaster();
  const [crsId, setCrsId] = useState(start.crsId);
  const [date, setDate] = useState(start.date);
  const [receiptNo, setReceiptNo] = useState(start.receiptNo);
  const [type, setType] = useState<'regular' | 'advance'>(start.type);
  const [lines, setLines] = useState<Line[]>(() => Object.entries(start.items).map(([id, it]) => ({ id, qty: String(it.qty), pack: it.pack })));
  const [adding, setAdding] = useState('');

  const comms = useMemo(() => {
    const l = commodityListsFor(master, crsId);
    return [...l.a, ...l.b].filter((c) => !EXCLUDED.has(c.id));
  }, [master, crsId]);
  const name = (id: string) => comms.find((c) => c.id === id)?.en ?? id;
  const free = comms.filter((c) => !lines.some((l) => l.id === c.id));

  const setLine = (id: string, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const draft = (): ReceiptFields => ({
    crsId,
    date,
    receiptNo,
    type,
    items: Object.fromEntries(
      lines.map((l) => [l.id, PACK_SWITCHABLE.has(l.id) ? { qty: Number(l.qty), pack: l.pack === 'POLY' ? 'POLY' : 'GUNNY' } : { qty: Number(l.qty) }]),
    ),
  });

  const box = { border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px', fontSize: 13, width: '100%', boxSizing: 'border-box' as const };
  const label = { fontSize: 11, fontWeight: 700, color: 'var(--muted)', marginBottom: 4, display: 'block' } as const;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Edit receipt ${rec.receiptNo}`}
      data-receipt-editor
      style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.45)', zIndex: 9000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', overflowY: 'auto', padding: '24px 16px' }}
    >
      <div style={{ background: '#fff', borderRadius: 12, width: '100%', maxWidth: 680, boxShadow: '0 20px 50px rgba(0,0,0,.25)' }}>
        <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ fontWeight: 800, fontSize: 15, color: '#0F172A' }}>✏️ Edit receipt {rec.receiptNo}</div>
          <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--muted)' }}>Administrators only</span>
        </div>

        <div style={{ padding: 18, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
          <div>
            <span style={label}>CRS shop</span>
            <select value={crsId} onChange={(e) => setCrsId(Number(e.target.value))} style={box} aria-label="CRS shop">
              {shopIds.map((id) => (
                <option key={id} value={id}>
                  {shopLabel(id)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <span style={label}>Receipt date</span>
            <DateField value={date} max={today} onChange={setDate} aria-label="Receipt date" style={box} />
          </div>
          <div>
            <span style={label}>Receipt No.</span>
            <input value={receiptNo} onChange={(e) => setReceiptNo(e.target.value)} style={box} aria-label="Receipt No." />
          </div>
          <div>
            <span style={label}>Type</span>
            <div style={{ display: 'flex', gap: 6 }}>
              {(['regular', 'advance'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setType(t)}
                  aria-pressed={type === t}
                  style={{
                    flex: 1, padding: '8px 6px', borderRadius: 8, fontSize: 12, fontWeight: 800, cursor: 'pointer',
                    border: `1px solid ${type === t ? (t === 'advance' ? '#F59E0B' : '#0284C7') : 'var(--border)'}`,
                    background: type === t ? (t === 'advance' ? '#FEF3C7' : '#E0F2FE') : '#fff',
                    color: type === t ? (t === 'advance' ? '#B45309' : '#0369A1') : 'var(--muted)',
                  }}
                >
                  {t === 'advance' ? 'ADVANCE' : 'REGULAR'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div style={{ padding: '0 18px 6px' }}>
          <span style={label}>Commodities received</span>
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
            {lines.map((l) => (
              <div key={l.id} data-receipt-line={l.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderBottom: '1px solid #F1F5F9', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 160px', fontSize: 13, fontWeight: 700, color: comms.some((c) => c.id === l.id) ? '#0F172A' : '#DC2626' }}>
                  {name(l.id)}
                  {comms.some((c) => c.id === l.id) ? null : <span style={{ fontSize: 10, fontWeight: 600 }}> — not on this shop&apos;s list</span>}
                </div>
                {PACK_SWITCHABLE.has(l.id) ? (
                  <select value={l.pack === 'POLY' ? 'POLY' : 'GUNNY'} onChange={(e) => setLine(l.id, { pack: e.target.value as 'GUNNY' | 'POLY' })} style={{ ...box, width: 90 }} aria-label={`${name(l.id)} packing`}>
                    <option value="GUNNY">Gunny</option>
                    <option value="POLY">Poly</option>
                  </select>
                ) : null}
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={0.001}
                  value={l.qty}
                  onChange={(e) => setLine(l.id, { qty: e.target.value })}
                  onWheel={(e) => (e.currentTarget as HTMLInputElement).blur()}
                  aria-label={`${name(l.id)} quantity`}
                  style={{ ...box, width: 120, textAlign: 'right', fontWeight: 700 }}
                />
                <button type="button" onClick={() => setLines((ls) => ls.filter((x) => x.id !== l.id))} title={`Remove ${name(l.id)}`} style={{ border: '1px solid #FCA5A5', background: '#fff', color: '#DC2626', borderRadius: 8, padding: '7px 10px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                  ✕ Remove
                </button>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 8, padding: '8px 10px', background: '#F8FAFC', flexWrap: 'wrap' }}>
              <select value={adding} onChange={(e) => setAdding(e.target.value)} style={{ ...box, flex: '1 1 200px', width: 'auto' }} aria-label="Commodity to add">
                <option value="">+ Add a commodity…</option>
                {free.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.en}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!adding}
                onClick={() => {
                  setLines((ls) => [...ls, { id: adding, qty: '', pack: PACK_SWITCHABLE.has(adding) ? 'GUNNY' : undefined }]);
                  setAdding('');
                }}
                style={{ border: '1px solid #93C5FD', background: adding ? '#EFF6FF' : '#F8FAFC', color: '#0369A1', borderRadius: 8, padding: '7px 14px', fontSize: 12, fontWeight: 700, cursor: adding ? 'pointer' : 'default' }}
              >
                Add
              </button>
            </div>
          </div>
          <div style={{ fontSize: 11, color: 'var(--muted)', margin: '8px 0 0' }}>
            Saving updates this receipt in place (no duplicate). Daily Entry, Monthly Entry, the DSS, Gunny Stock and the statements of the old and new date are recalculated.
          </div>
        </div>

        <div style={{ padding: '14px 18px', display: 'flex', gap: 8, justifyContent: 'flex-end', borderTop: '1px solid var(--border)', marginTop: 12 }}>
          <button type="button" onClick={onCancel} disabled={saving} style={{ background: '#fff', border: '1px solid var(--border)', color: 'var(--muted)', padding: '8px 16px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
            Cancel
          </button>
          <button type="button" onClick={() => onSave(draft())} disabled={saving} style={{ background: '#0369A1', border: 'none', color: '#fff', padding: '8px 18px', borderRadius: 8, fontSize: 13, fontWeight: 800, cursor: saving ? 'wait' : 'pointer' }}>
            {saving ? 'Saving…' : '💾 Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}
