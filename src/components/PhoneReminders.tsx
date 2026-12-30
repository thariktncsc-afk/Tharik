'use client';

/**
 * "Turn on reminders on this phone" — the one step nobody can do for a shop:
 * a browser asks permission for notifications only from the person's own tap.
 *
 * `banner` sits above every screen until it is turned on (or put off until
 * tomorrow); `card` stays on the Notifications screen (and, for an
 * administrator, on the Reminder Agent), with test and turn-off.
 *
 * Turning on finishes with a test alert. Once the phone has SHOWN it, the
 * person goes back to the screen they came from; if it is refused, blocked or
 * does not arrive, they stay here and are told why (office, 2026-12-30: the
 * app was left sitting on the test screen).
 */
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { previousScreen } from '@/lib/lastScreen';
import { phoneState, testPhone, turnOff, turnOn, type PhoneState } from '@/lib/reminders/phone';

const LATER = 'crs_reminder_later';
/** Long enough to read "it works" before the screen changes. */
const BACK_AFTER_MS = 1800;
const today = () => new Date().toDateString();

/** `admin`: an administrator's own device, for the test alert only. `stay`: do not leave the screen (it holds unsaved changes). */
export default function PhoneReminders({ variant, admin = false, stay = false }: { variant: 'banner' | 'card'; admin?: boolean; stay?: boolean }) {
  const [state, setState] = useState<PhoneState>('checking');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [later, setLater] = useState(true);
  const [testing, setTesting] = useState(false);
  const router = useRouter();
  const staying = useRef(stay);
  staying.current = stay;
  const back = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Leaving by hand cancels the way back, so nobody is moved twice.
  useEffect(() => () => { if (back.current) clearTimeout(back.current); }, []);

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

  const act = (fn: () => Promise<PhoneState | void>) => async () => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const s = await fn();
      if (s) setState(s);
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), bad: true });
      // The person may have changed the permission meanwhile: show how it stands.
      if (typeof Notification !== 'undefined' && Notification.permission === 'denied') setState('blocked');
    } finally {
      setBusy(false);
      setTesting(false);
    }
  };

  /** Test this phone, then go back to where the person came from. */
  const test = async () => {
    setTesting(true);
    if ((await testPhone()) === 'sent') {
      setNote({ text: 'The test was sent but has not appeared on this device. Check that notifications are allowed for the browser in the phone’s settings, then try again.', bad: true });
      return;
    }
    setNote({ text: variant === 'card' && !staying.current ? 'The test arrived. Reminders are working. Taking you back…' : 'The test arrived. Reminders are working.', bad: false });
    if (back.current) clearTimeout(back.current);
    // The banner is already on the person's own screen: it only goes away.
    back.current = setTimeout(() => (variant === 'banner' ? setNote(null) : staying.current ? undefined : router.replace(previousScreen())), BACK_AFTER_MS);
  };
  const turnOnAndTest = async () => {
    const s = await turnOn();
    setState(s);
    if (s === 'on') await test();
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
  if (variant === 'banner' && ((state === 'on' && !note && !busy) || state === 'unsupported' || later)) return null;

  const words: Record<Exclude<PhoneState, 'checking'>, string> = {
    on: admin ? 'Alerts are on for this device. Send a test to see and hear what the shops receive. The entry reminders themselves go to shop staff.' : 'Reminders are on for this phone. They arrive with a sound even when the app is closed; in Silent Mode they show without a sound.',
    off: admin ? 'Turn on alerts on this device to try the reminder the shops receive.' : 'Get a reminder with a sound when your shop has entries to complete, even when this app is closed.',
    blocked: 'Notifications are blocked for this site. Open the browser’s site settings (the icon beside the address), set Notifications to Allow, then reload this page.',
    'iphone-install': 'On an iPhone, tap Share, then “Add to Home Screen”. Open TNCSC CRS from the Home Screen, sign in and turn reminders on there.',
    unsupported: 'This browser cannot receive reminders. On an Android phone, open this site in Chrome.',
  };
  const btn = (primary: boolean) =>
    ({ border: primary ? 'none' : '1px solid var(--border)', background: primary ? '#0369A1' : '#fff', color: primary ? '#fff' : '#334155', borderRadius: 8, padding: '9px 14px', fontSize: 13, fontWeight: 700, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1 }) as const;

  return (
    <div className="card no-print" role="region" aria-label="Entry reminders on this phone" style={{ padding: 14, marginBottom: 14, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', borderLeft: `4px solid ${state === 'on' ? '#16A34A' : '#F59E0B'}` }}>
      <div style={{ flex: '1 1 240px', minWidth: 0 }}>
        <div style={{ fontWeight: 800, fontSize: 14 }}>⏰ {admin ? 'Test on this device' : 'Entry reminders'}{state === 'on' ? ' — ON' : ''}</div>
        <div style={{ fontSize: 13, color: '#475569', marginTop: 2 }}>{words[state]}</div>
        {busy && state === 'off' ? <div role="status" style={{ fontSize: 13, marginTop: 6, fontWeight: 600 }}>If the phone asks, tap Allow. The first time can take up to a minute.</div> : null}
        {testing ? <div role="status" style={{ fontSize: 13, marginTop: 6, fontWeight: 600 }}>Sending a test alert to this device…</div> : null}
        {note ? (
          <div role="status" style={{ fontSize: 13, marginTop: 6, fontWeight: 600, color: note.bad ? '#B91C1C' : '#15803D' }}>
            {note.text}
          </div>
        ) : null}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {state === 'off' ? (
          <button type="button" disabled={busy} style={btn(true)} onClick={() => void act(turnOnAndTest)()}>
            {busy ? 'Turning on…' : admin ? 'Turn on and test' : 'Turn on reminders'}
          </button>
        ) : null}
        {state === 'on' ? (
          <>
            <button type="button" disabled={busy} style={btn(true)} onClick={() => void act(test)()}>
              {testing ? 'Testing…' : 'Send a test'}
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
