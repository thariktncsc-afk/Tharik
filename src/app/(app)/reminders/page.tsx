'use client';

/**
 * Reminder Agent Management (administrators only): when the entry reminders
 * go out, what they say, what counts as pending, which shops get them, who
 * received and read them, and an extra one by hand. The rules are
 * src/lib/reminders/core.ts; every route checks the role itself.
 */
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import PhoneReminders from '@/components/PhoneReminders';
import DateField from '@/components/DateField';
import { appAlert, appConfirm } from '@/components/dialog';
import { useAuth } from '@/lib/authClient';
import { dmyTime } from '@/lib/dateFormat';
import { SHOPS } from '@/lib/engine/shops';
import {
  KIND_LABEL, SECTIONS, SECTION_LABEL, SLOTS, SLOT_LABEL, deliveryLabel, istNow, settingsProblems,
  type HistoryRow, type ReminderSettings,
} from '@/lib/reminders/core';
import type { RunRecord } from '@/lib/reminders/server';

type Staff = { id: number; fullName: string; role: string; crsId: number; phones: number };
type Data = { settings: ReminderSettings; version: number; staff: Staff[]; beat: { at: string; source: string } | null; setupSql: string | null };
type Tab = 'settings' | 'shops' | 'send' | 'history';
const TABS: [Tab, string][] = [['settings', '⚙️ Settings'], ['shops', '🏪 Shops & Phones'], ['send', '📣 Send Now'], ['history', '📜 History']];

const api = async (path: string, method = 'GET', body?: unknown) => {
  const r = await fetch(path, { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(b?.error || `Server returned ${r.status}`), { status: r.status });
  return b;
};

const input = { border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px', fontSize: 13, background: '#fff', width: '100%', minWidth: 0, fontFamily: 'inherit' } as const;
const primary = { border: 'none', background: '#0369A1', color: '#fff', borderRadius: 8, padding: '10px 18px', fontSize: 13.5, fontWeight: 700, cursor: 'pointer' } as const;
const quiet = { border: '1px solid var(--border)', background: '#fff', color: '#334155', borderRadius: 8, padding: '7px 12px', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' } as const;
const TONE = { ok: '#15803D', wait: '#B45309', bad: '#B91C1C' };
const BEAT_OK_MS = 3 * 60 * 60_000;

function Check({ on, set, label, hint }: { on: boolean; set: (b: boolean) => void; label: string; hint?: string }) {
  return (
    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '7px 0', cursor: 'pointer' }}>
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} style={{ width: 18, height: 18, flexShrink: 0 }} />
      <span>
        <span style={{ fontWeight: 700, fontSize: 13.5 }}>{label}</span>
        {hint ? <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>{hint}</span> : null}
      </span>
    </label>
  );
}

const SECTION_HINT: Record<(typeof SECTIONS)[number], string> = {
  daily: 'Shops keyed by day: today’s sheet and recent working days without one. Not asked for on a holiday.',
  receipt: 'Only when the whole month has no receipt.',
  monthly: 'Shops keyed by month: a month that has not been closed.',
  cards: 'Card Details not saved for the month.',
  allotment: 'Allotment not saved for the month.',
  gunny: 'Gunny Stock not saved for the month.',
};

export default function RemindersPage() {
  const { user, status } = useAuth();
  const router = useRouter();
  const isAdmin = user?.role === 'ADMIN';
  const [tab, setTab] = useState<Tab>('settings');
  const [data, setData] = useState<Data | null>(null);
  const [draft, setDraft] = useState<ReminderSettings | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (status === 'signedIn' && user && !isAdmin) router.replace('/dashboard');
  }, [status, user, isAdmin, router]);

  const load = useCallback(async () => {
    try {
      const b = (await api('/api/reminders')) as Data;
      setData(b);
      setDraft(b.settings);
      setErr('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  const dirty = !!data && !!draft && JSON.stringify(data.settings) !== JSON.stringify(draft);
  const edit = (p: Partial<ReminderSettings>) => {
    setSaved(false);
    setDraft((d) => (d ? { ...d, ...p } : d));
  };

  const save = async () => {
    if (!draft || !data) return;
    const problems = settingsProblems(draft);
    if (problems.length) return void appAlert({ title: 'Not saved', tone: 'danger', message: problems.join('\n') });
    setBusy(true);
    try {
      const b = (await api('/api/reminders', 'PUT', { settings: draft, version: data.version })) as Pick<Data, 'settings' | 'version'>;
      setData({ ...data, ...b });
      setDraft(b.settings);
      setSaved(true);
    } catch (e) {
      if ((e as { status?: number }).status === 409) await load();
      void appAlert({ title: 'Not saved', tone: 'danger', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="page active">
        <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--muted)' }}>The Reminder Agent is for administrators only.</div>
      </div>
    );
  }

  const running = !!data?.beat && Date.now() - Date.parse(data.beat.at) < BEAT_OK_MS;

  return (
    <div className="page active" id="page-reminders">
      {/* The app's form labels are small capitals; these carry whole sentences. */}
      <style>{'#page-reminders label{text-transform:none;letter-spacing:normal;color:#1E293B}'}</style>
      <div className="page-header">
        <div className="page-title">Reminder Agent</div>
        <div className="page-sub">Checks every shop three times a day and reminds its staff of the entries still to be completed.</div>
      </div>

      {err ? <div role="alert" style={{ background: '#FEF2F2', border: '1px solid #FCA5A5', color: '#B91C1C', borderRadius: 10, padding: '10px 14px', marginBottom: 14, fontSize: 13 }}>{err}</div> : null}
      {!data || !draft ? (
        err ? null : <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--muted)' }}>Loading…</div>
      ) : (
        <>
          <div className="card" style={{ padding: 14, marginBottom: 14, borderLeft: `4px solid ${!data.settings.enabled ? '#94A3B8' : running ? '#16A34A' : '#DC2626'}` }}>
            <div style={{ fontWeight: 800, fontSize: 14 }}>
              {!data.settings.enabled ? 'Reminders are switched off' : running ? 'Running' : 'The schedule is not running'}
            </div>
            <div style={{ fontSize: 13, color: '#475569', marginTop: 2 }}>
              {data.settings.enabled ? `Every day at ${SLOTS.map((s) => data.settings.slots[s].time).join(', ')} (India time). ` : ''}
              {data.beat ? `Schedule last seen ${dmyTime(data.beat.at)}.` : 'The schedule has never called this site, so no automatic reminder has been sent.'}
            </div>
            {!running ? <Setup sql={data.setupSql} /> : null}
          </div>

          <div role="tablist" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} style={{ ...quiet, padding: '9px 14px', background: tab === id ? '#0369A1' : '#fff', color: tab === id ? '#fff' : '#334155' }}>
                {label}
              </button>
            ))}
          </div>

          {tab === 'settings' ? <PhoneReminders variant="card" admin stay={dirty} /> : null}
          {tab === 'settings' ? (
            <div style={{ display: 'grid', gap: 14 }}>
              <div className="card" style={{ padding: 16 }}>
                <Check on={draft.enabled} set={(b) => edit({ enabled: b })} label="Send automatic reminders" />
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14, marginTop: 8 }}>
                  {SLOTS.map((s) => {
                    const set = (p: Partial<{ time: string; message: string }>) => edit({ slots: { ...draft.slots, [s]: { ...draft.slots[s], ...p } } });
                    return (
                      <div key={s}>
                        <label style={{ fontWeight: 700, fontSize: 13 }}>
                          {SLOT_LABEL[s]}
                          <input type="time" step={300} value={draft.slots[s].time} onChange={(e) => set({ time: e.target.value })} style={{ ...input, margin: '4px 0 8px' }} />
                        </label>
                        <textarea aria-label={`${SLOT_LABEL[s]} message`} rows={5} maxLength={400} value={draft.slots[s].message} onChange={(e) => set({ message: e.target.value })} style={{ ...input, resize: 'vertical' }} />
                      </div>
                    );
                  })}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>The shop’s pending sections are added under each message.</div>
              </div>

              <div className="card" style={{ padding: 16 }}>
                <Check on={draft.holidayEnabled} set={(b) => edit({ holidayEnabled: b })} label="Send reminders on holidays" hint="Friday, Sunday and government holidays, from the holiday calendar." />
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14, marginTop: 8 }}>
                  <label style={{ fontWeight: 700, fontSize: 13 }}>
                    When entries are pending
                    <textarea rows={4} maxLength={400} value={draft.holidayMessage} onChange={(e) => edit({ holidayMessage: e.target.value })} style={{ ...input, marginTop: 4, resize: 'vertical' }} />
                  </label>
                  <label style={{ fontWeight: 700, fontSize: 13 }}>
                    When everything is completed (sent once that day)
                    <textarea rows={4} maxLength={400} value={draft.doneMessage} onChange={(e) => edit({ doneMessage: e.target.value })} style={{ ...input, marginTop: 4, resize: 'vertical' }} />
                  </label>
                </div>
              </div>

              <div className="card" style={{ padding: 16 }}>
                <div style={{ fontWeight: 800, fontSize: 14, marginBottom: 4 }}>Entries to check</div>
                {SECTIONS.map((s) => (
                  <Check key={s} on={draft.sections[s]} set={(b) => edit({ sections: { ...draft.sections, [s]: b } })} label={SECTION_LABEL[s]} hint={SECTION_HINT[s]} />
                ))}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 14, marginTop: 10 }}>
                  {(
                    [
                      ['dailyBackDays', 'Missed days to look back', 0],
                      ['receiptFromDay', 'Ask for a receipt from day', 1],
                      ['monthFromDay', 'Ask for month-end sections from day', 1],
                    ] as const
                  ).map(([k, label, min]) => (
                    <label key={k} style={{ fontWeight: 700, fontSize: 13 }}>
                      {label}
                      <input type="number" min={min} max={31} value={Number.isNaN(draft[k]) ? '' : draft[k]} onWheel={(e) => e.currentTarget.blur()} onChange={(e) => edit({ [k]: e.target.value === '' ? NaN : Number(e.target.value) })} style={{ ...input, marginTop: 4 }} />
                    </label>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {tab === 'shops' ? <Shops staff={data.staff} off={draft.shopsOff} set={(shopsOff) => edit({ shopsOff })} /> : null}
          {tab === 'send' ? <SendNow staff={data.staff} /> : null}
          {tab === 'history' ? <History /> : null}

          {tab === 'settings' || tab === 'shops' ? (
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginTop: 14 }}>
              <button type="button" disabled={busy || !dirty} onClick={() => void save()} style={{ ...primary, opacity: busy || !dirty ? 0.5 : 1 }}>
                {busy ? 'Saving…' : 'Save changes'}
              </button>
              {dirty ? <button type="button" onClick={() => setDraft(data.settings)} style={quiet}>Undo changes</button> : null}
              <span role="status" style={{ fontSize: 13, fontWeight: 700, color: dirty ? '#B45309' : '#15803D' }}>{dirty ? 'Changes not saved' : saved ? '✓ Saved' : ''}</span>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** The one-time step that starts the schedule. It carries a key, so it is shown only when asked for. */
function Setup({ sql }: { sql: string | null }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!sql) return <div style={{ fontSize: 13, marginTop: 8 }}>Open this page on the live site to get the one-time setup.</div>;
  return (
    <div style={{ marginTop: 10 }}>
      <button type="button" style={quiet} onClick={() => setOpen(!open)}>{open ? 'Hide setup' : 'Show one-time setup'}</button>
      {open ? (
        <div style={{ marginTop: 10, fontSize: 13 }}>
          In Supabase, open SQL Editor, paste this and press Run. It contains a private key: do not share it.
          <pre style={{ background: '#0F172A', color: '#E2E8F0', padding: 12, borderRadius: 8, overflowX: 'auto', fontSize: 12, margin: '8px 0' }}>{sql}</pre>
          <button type="button" style={quiet} onClick={() => void navigator.clipboard.writeText(sql).then(() => setCopied(true))}>{copied ? '✓ Copied' : 'Copy'}</button>
        </div>
      ) : null}
    </div>
  );
}

function Shops({ staff, off, set }: { staff: Staff[]; off: number[]; set: (l: number[]) => void }) {
  const ready = staff.filter((p) => p.phones).length;
  return (
    <div className="card" style={{ padding: 16 }}>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
        <span style={{ flex: '1 1 220px', fontSize: 13 }}><strong>{ready} of {staff.length}</strong> people have turned on reminders on a phone. The others see them in the app’s bell only.</span>
        <button type="button" style={quiet} onClick={() => set([])}>All shops on</button>
        <button type="button" style={quiet} onClick={() => set(SHOPS.map((s) => s.id))}>All shops off</button>
      </div>
      {SHOPS.map((s) => {
        const people = staff.filter((p) => p.crsId === s.id);
        return (
          <div key={s.id} style={{ borderTop: '1px solid #F1F5F9', padding: '4px 0' }}>
            <Check on={!off.includes(s.id)} set={(b) => set(b ? off.filter((x) => x !== s.id) : [...off, s.id].sort((a, c) => a - c))} label={`CRS ${s.id} — ${s.name}`} hint={people.length ? people.map((p) => `${p.fullName} (${p.role}) ${p.phones ? '📱 on' : '— phone not turned on'}`).join(' · ') : 'No active staff'} />
          </div>
        );
      })}
    </div>
  );
}

function SendNow({ staff }: { staff: Staff[] }) {
  const shops = useMemo(() => SHOPS.filter((s) => staff.some((p) => p.crsId === s.id)), [staff]);
  const [picked, setPicked] = useState<number[]>([]);
  const [message, setMessage] = useState('Please complete and save the pending entries for your CRS shop.');
  const [pendingOnly, setPendingOnly] = useState(true);
  const [id, setId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');

  const send = async () => {
    const ok = await appConfirm({ title: 'Send reminder now', tone: 'warning', message: `Send this reminder to ${picked.length} shop${picked.length === 1 ? '' : 's'}${pendingOnly ? ', leaving out any with nothing pending' : ''}?`, cancelLabel: 'Cancel', confirmLabel: 'Send', defaultCancel: true });
    if (!ok) return;
    setBusy(true);
    setResult('');
    try {
      const b = (await api('/api/reminders/send', 'POST', { id, crsIds: picked, message, pendingOnly })) as { shops: number; people: number; sent: number; failed: number; skipped: number; note: string | null };
      setResult(`${b.shops ? `Sent to ${b.shops} shop${b.shops === 1 ? '' : 's'} (${b.people} people, ${b.sent} by phone alert).` : 'Nothing was sent.'}${b.skipped ? ` ${b.skipped} left out: nothing pending or no active staff.` : ''}${b.failed ? ` ${b.failed} phone alerts failed.` : ''}${b.note ? ` ${b.note}` : ''}`);
      setId(crypto.randomUUID()); // the next press is a new reminder
    } catch (e) {
      // The same id is kept: pressing again cannot tell a shop twice.
      setResult(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const can = picked.length > 0 && !!message.trim() && !busy;
  return (
    <div className="card" style={{ padding: 16 }}>
      <label style={{ fontWeight: 700, fontSize: 13 }}>
        Message
        <textarea rows={3} maxLength={400} value={message} onChange={(e) => setMessage(e.target.value)} style={{ ...input, margin: '4px 0 8px', resize: 'vertical' }} />
      </label>
      <Check on={pendingOnly} set={setPendingOnly} label="Only shops with something pending" />
      <div style={{ display: 'flex', gap: 8, margin: '8px 0' }}>
        <button type="button" style={quiet} onClick={() => setPicked(shops.map((s) => s.id))}>Select all</button>
        <button type="button" style={quiet} onClick={() => setPicked([])}>Clear</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: '0 12px' }}>
        {shops.map((s) => (
          <Check key={s.id} on={picked.includes(s.id)} set={(b) => setPicked(b ? [...picked, s.id] : picked.filter((x) => x !== s.id))} label={`CRS ${s.id}`} />
        ))}
      </div>
      <button type="button" disabled={!can} onClick={() => void send()} style={{ ...primary, marginTop: 12, opacity: can ? 1 : 0.5 }}>{busy ? 'Sending…' : 'Send reminder'}</button>
      {result ? <div role="status" style={{ marginTop: 10, fontSize: 13, fontWeight: 600 }}>{result}</div> : null}
    </div>
  );
}

const RUN_STATE: Record<RunRecord['state'], string> = { running: 'sending', retry: 'will retry', done: 'finished', failed: 'some not sent' };

function History() {
  const [date, setDate] = useState(() => istNow(new Date()).date);
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [err, setErr] = useState('');

  useEffect(() => {
    let live = true;
    const read = async () => {
      try {
        const b = (await api(`/api/reminders/history?date=${date}`)) as { rows: HistoryRow[]; runs: RunRecord[] };
        if (!live) return;
        setRows(b.rows);
        setRuns(b.runs);
        setErr('');
      } catch (e) {
        if (live) setErr(e instanceof Error ? e.message : String(e));
      }
    };
    setRows(null);
    void read();
    // Delivered and read times arrive on their own.
    const t = setInterval(() => void read(), 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [date]);

  const n = (f: (r: HistoryRow) => boolean) => (rows ?? []).filter(f).length;
  const th = { textAlign: 'left', padding: '9px 12px', whiteSpace: 'nowrap' } as const;
  const td = { padding: '9px 12px', verticalAlign: 'top' } as const;
  return (
    <div className="card" style={{ padding: 16 }}>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
        <div style={{ width: 170 }}><DateField value={date} onChange={(v: string) => v && setDate(v)} /></div>
        {rows ? <span style={{ fontSize: 13 }}><strong>{rows.length}</strong> sent · <strong>{n((r) => !!r.deliveredAt)}</strong> delivered · <strong>{n((r) => !!r.readAt)}</strong> read</span> : null}
      </div>
      {runs.length ? (
        <div style={{ fontSize: 12.5, color: '#475569', marginBottom: 10 }}>
          {runs.map((r) => <div key={r.startedAt + r.kind}>{KIND_LABEL[r.kind]} — {dmyTime(r.startedAt)}: {r.shops} shops, {r.complete} with nothing pending, {RUN_STATE[r.state]}{r.note ? `. ${r.note}` : ''}</div>)}
        </div>
      ) : null}
      {err ? <div role="alert" style={{ color: '#B91C1C', fontSize: 13 }}>{err}</div> : !rows ? <div style={{ color: 'var(--muted)', fontSize: 13 }}>Loading…</div> : !rows.length ? (
        <div style={{ color: 'var(--muted)', fontSize: 13, padding: '16px 0' }}>No reminder was sent on this date.</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', minWidth: 900, fontSize: 13 }}>
            <thead><tr>{['CRS', 'Name', 'Sent', 'Type', 'Pending entries', 'Message', 'Delivery', 'Read'].map((h) => <th key={h} style={th}>{h}</th>)}</tr></thead>
            <tbody>
              {rows.map((r) => {
                const d = deliveryLabel(r);
                return (
                  <tr key={`${r.id}:${r.userId}`}>
                    <td style={{ ...td, fontWeight: 700, whiteSpace: 'nowrap' }}>CRS {r.crsId}</td>
                    <td style={td}>{r.name} ({r.role})</td>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>{dmyTime(r.at)}</td>
                    <td style={td}>{KIND_LABEL[r.kind]}</td>
                    <td style={td}>{r.pending.length ? r.pending.map((p) => <div key={p.label}><strong>{p.label}:</strong> {p.value}</div>) : 'None'}</td>
                    <td style={{ ...td, maxWidth: 260 }}>{r.message.split('\n')[0]}</td>
                    <td style={{ ...td, color: TONE[d.tone], fontWeight: 700 }}>{d.text}{r.deliveredAt ? <div style={{ fontWeight: 400 }}>{dmyTime(r.deliveredAt)}</div> : null}</td>
                    <td style={{ ...td, fontWeight: 700, color: r.readAt ? TONE.ok : '#64748B' }}>{r.readAt ? <>Read<div style={{ fontWeight: 400 }}>{dmyTime(r.readAt)}</div></> : 'Not read'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
