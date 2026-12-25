'use client';

/**
 * Stands between the records and every screen that draws them.
 *
 * Before the first read lands the stores are empty, and an empty store looks
 * exactly like a shop with no data: default commodities, 0.000 everywhere, "No
 * day sheets this month". An office user took that for lost data (2026-12-25).
 * So until the records are here, the screen says it is loading, or that it
 * could not load, and never shows a figure.
 *
 * Once they have been read, the screen stays: a later failed re-read shows a
 * line above it and leaves what is typed alone.
 */
import { usePathname } from 'next/navigation';
import { crsData, useDataLoaded, useDataStatus } from '@/lib/dataStore';

/** Screens that read their own routes, not the stores. */
const OWN_DATA = ['/notifications', '/messages', '/audit', '/reminders', '/payments'];

export default function DataGate({ children }: { children: React.ReactNode }) {
  const loaded = useDataLoaded();
  const { status, lastError } = useDataStatus();
  const pathname = usePathname();
  if (OWN_DATA.some((p) => pathname === p || pathname.startsWith(p + '/'))) return <>{children}</>;

  const failed = status === 'error';
  const retry = (
    <button type="button" onClick={() => void crsData.load()} style={{ border: 'none', background: '#0369A1', color: '#fff', borderRadius: 8, padding: '9px 16px', fontSize: 13.5, fontWeight: 700, cursor: 'pointer' }}>
      Try again now
    </button>
  );

  if (!loaded) {
    return (
      <div className="card no-print" role={failed ? 'alert' : 'status'} style={{ padding: '36px 20px', textAlign: 'center' }}>
        <div style={{ fontSize: 17, fontWeight: 800, color: failed ? '#B91C1C' : '#1E293B' }}>{failed ? 'The records could not be loaded' : 'Loading the records…'}</div>
        {failed ? (
          <>
            <div style={{ fontSize: 14, color: '#475569', margin: '8px auto 16px', maxWidth: 520 }}>
              {lastError} Your saved entries are safe in the database. This page keeps trying by itself.
            </div>
            {retry}
          </>
        ) : null}
      </div>
    );
  }
  return (
    <>
      {failed ? (
        <div className="no-print" role="alert" style={{ background: '#FEF2F2', border: '1px solid #FCA5A5', color: '#991B1B', borderRadius: 10, padding: '10px 14px', marginBottom: 14, fontSize: 13.5, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
          <span style={{ flex: '1 1 260px' }}>{lastError} Nothing can be saved until the records are read again. This page keeps trying by itself.</span>
          {retry}
        </div>
      ) : null}
      {children}
    </>
  );
}
