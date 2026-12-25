'use client';

/**
 * "Turn on reminders on this phone" — the one step nobody can do for a shop:
 * a browser asks permission for notifications only from the person's own tap.
 *
 * `banner` sits above every screen until it is turned on (or put off until
 * tomorrow); `card` stays on the Notifications screen, with test and turn-off.
 */
import { useEffect, useState } from 'react';
import { phoneState, testPhone, turnOff, turnOn, type PhoneState } from '@/lib/reminders/phone';

const LATER = 'crs_reminder_later';
const today = () => new Date().toDateString();

export default function PhoneReminders({ variant }: { variant: 'banner' | 'card' }) {
  const [state, setState] = useState<PhoneState>('checking');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [later, setLater] = useState(true);

  useEffect(() => {
    let live = true;
    try {
      setLater(localStorage.getItem(LATER) === today());
    } catch {
      setLater(false);
    }
    phoneState()
      .then((s) => live && setState(s))
      .catch(() => live && setState('off'));
    return () => {
      live = false;
    };
  }, []);

  const act = (fn: () => Promise<PhoneState | void>, done?: string) => async () => {
    setBusy(true);
    setNote(null);
    try {
      const s = await fn();
      if (s) setState(s);
      if (done && (!s || s === 'on')) setNote({ text: done, bad: false });
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), bad: true });
    } finally {
      setBusy(false);
    }
  };

  const putOff = () => {
    try {
      localStorage.setItem(LATER, today());
    } catch {
      /* asked again on the next page */
    }
    setLater(true);
  };

  if (state === 'checking') return null;
  if (variant === 'banner' && ((state === 'on' && !note) || state === 'unsupported' || later)) return null;

  const words: Record<Exclude<PhoneState, 'checking'>, string> = {
    on: 'Reminders are on for this phone. They arrive with a sound even when the app is closed; in Silent Mode they show without a sound.',
    off: 'Get a reminder with a sound when your shop has entries to complete, even when this app is closed.',
    blocked: 'Notifications are blocked for this site. Open the browser’s site settings (the icon beside the address), set Notifications to Allow, then reload this page.',
    'iphone-install': 'On an iPhone, tap Share, then “Add to Home Screen”. Open TNCSC CRS from the Home Screen, sign in and turn reminders on there.',
    unsupported: 'This browser cannot receive reminders. On an Android phone, open this site in Chrome.',
  };
  const btn = (primary: boolean) =>
    ({ border: primary ? 'none' : '1px solid var(--border)', background: primary ? '#0369A1' : '#fff', color: primary ? '#fff' : '#334155', borderRadius: 8, padding: '9px 14px', fontSize: 13, fontWeight: 700, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1 }) as const;

  return (
    <div className="card no-print" role="region" aria-label="Entry reminders on this phone" style={{ padding: 14, marginBottom: 14, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', borderLeft: `4px solid ${state === 'on' ? '#16A34A' : '#F59E0B'}` }}>
      <div style={{ flex: '1 1 240px', minWidth: 0 }}>
        <div style={{ fontWeight: 800, fontSize: 14 }}>⏰ Entry reminders{state === 'on' ? ' — ON' : ''}</div>
        <div style={{ fontSize: 13, color: '#475569', marginTop: 2 }}>{words[state]}</div>
        {busy && state === 'off' ? <div role="status" style={{ fontSize: 13, marginTop: 6, fontWeight: 600 }}>If the phone asks, tap Allow. The first time can take up to a minute.</div> : null}
        {note ? (
          <div role="status" style={{ fontSize: 13, marginTop: 6, fontWeight: 600, color: note.bad ? '#B91C1C' : '#15803D' }}>
            {note.text}
          </div>
        ) : null}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {state === 'off' ? (
          <button type="button" disabled={busy} style={btn(true)} onClick={() => void act(turnOn, 'Reminders are on.')()}>
            {busy ? 'Turning on…' : 'Turn on reminders'}
          </button>
        ) : null}
        {state === 'on' ? (
          <>
            <button type="button" disabled={busy} style={btn(true)} onClick={() => void act(testPhone, 'Test sent. It should appear in a few seconds.')()}>
              Send a test
            </button>
            <button type="button" disabled={busy} style={btn(false)} onClick={() => void act(turnOff)()}>
              Turn off
            </button>
          </>
        ) : null}
        {variant === 'banner' && state !== 'on' ? (
          <button type="button" style={btn(false)} onClick={putOff}>
            Later
          </button>
        ) : null}
      </div>
    </div>
  );
}
