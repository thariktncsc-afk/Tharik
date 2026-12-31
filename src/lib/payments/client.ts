'use client';

/**
 * Browser side of the payment flow: types and thin fetch wrappers.
 *
 * Everything here is for presentation. No decision made in this file is
 * trusted by the server — /api/statements/render re-runs the entitlement check
 * on every request, so a page that got its state wrong shows the wrong buttons
 * but cannot hand out an unpaid statement.
 */
import type { PaymentSettings } from './pricing';

export type Section = {
  id: string;
  label: string;
  icon: string;
  desc: string;
  copies: number;
  color: string;
  availableFor: string;
};

export type Access = {
  /** Statements are free here: an admin, charging off, or this shop's Statement switch OFF. */
  free: boolean;
  /** The DSS is free here: an admin, charging off, or this shop's DSS switch OFF. */
  dssFree: boolean;
  charging: boolean;
  isAdmin: boolean;
  settings: PaymentSettings;
  sections: Section[];
  avail: Record<string, boolean | number>;
  paidSections: string[];
  dssPaid: boolean;
};

export type Order = {
  id: number;
  orderNo: string;
  userId: number;
  username: string;
  fullName: string;
  crsId: number;
  kind: 'statement' | 'dss';
  month: number;
  year: number;
  sectionIds: string[];
  sheetCount: number;
  dayCount: number;
  basePaise: number;
  gstPaise: number;
  totalPaise: number;
  gstRateBp: number;
  gstInclusive: boolean;
  status: 'pending' | 'awaiting_approval' | 'approved' | 'rejected';
  utr: string;
  rejectReason: string;
  createdAt: string;
  submittedAt: string | null;
  decidedAt: string | null;
  decidedByName: string;
};

export type Upi = { uri: string; qr: string; vpa: string; payeeName: string };

export type RenderedSection = { id: string; label: string; copies: number; html: string };
export type Rendered = { css: string; period: { mo: string; yr: number }; free: boolean; sections: RenderedSection[] };

/** Non-2xx responses carry `{ error }`; `unpaid` lists the sheets still owing. */
export class ApiError extends Error {
  status: number;
  unpaid: string[];
  constructor(status: number, message: string, unpaid: string[] = []) {
    super(message);
    this.status = status;
    this.unpaid = unpaid;
  }
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body?.error ?? `Server returned ${res.status}`, body?.unpaid ?? []);
  return body as T;
}

export async function fetchAccess(crsId: number, month: number, year: number): Promise<Access> {
  return json<Access>(
    await fetch(`/api/payments/access?crsId=${crsId}&month=${month}&year=${year}`, { headers: { Accept: 'application/json' } }),
  );
}

/**
 * One order plus a freshly-built payment intent, so a half-finished order can
 * be reopened later and still show its QR.
 */
export async function fetchOrder(id: number): Promise<{ order: Order; upi: Upi | null }> {
  return json(await fetch(`/api/payments/${id}`, { headers: { Accept: 'application/json' } }));
}

export async function fetchOrders(status?: string): Promise<Order[]> {
  const q = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : '';
  const body = await json<{ orders: Order[] }>(await fetch(`/api/payments${q}`, { headers: { Accept: 'application/json' } }));
  return body.orders;
}

export async function createOrder(input: {
  kind: 'statement' | 'dss';
  month: number;
  year: number;
  sectionIds?: string[];
}): Promise<{ order: Order; upi: Upi }> {
  return json(
    await fetch('/api/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );
}

export async function submitUtr(id: number, utr: string): Promise<Order> {
  const body = await json<{ order: Order }>(
    await fetch(`/api/payments/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'submit', utr }),
    }),
  );
  return body.order;
}

export async function decideOrder(id: number, action: 'approve' | 'reject', reason?: string): Promise<Order> {
  const body = await json<{ order: Order }>(
    await fetch(`/api/payments/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, reason }),
    }),
  );
  return body.order;
}

/** Waits before asking again for a document whose connection dropped. */
const DROPPED_RETRY_MS = [1000, 3000];

/** What a statement that never arrived says, in place of "Failed to fetch". */
export const DOCUMENT_LOST =
  'The internet connection dropped before the statement reached this computer. Nothing saved was lost. Check the connection and press the button again.';

/**
 * Ask for a document, and ask again when the connection drops on the way
 * (office, 2026-12-31: CRS 11's PDF was made twice on the server and never
 * arrived; the screen said "Failed to fetch"). A browser reports a dropped
 * connection as a TypeError, while reading the answer too, so `read` is inside
 * the retry. An answer the server gave, a refusal included, is never retried.
 */
async function fetchDocument<T>(url: string, input: unknown, read: (res: Response) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read(
        await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
      );
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (attempt >= DROPPED_RETRY_MS.length) throw new Error(DOCUMENT_LOST);
      await new Promise((r) => setTimeout(r, DROPPED_RETRY_MS[attempt]));
    }
  }
}

export async function renderStatements(input: {
  crsId: number;
  month: number;
  year: number;
  sectionIds: string[];
  /** What the sheets are for — recorded in the activity log. */
  purpose?: 'preview' | 'print' | 'excel';
}): Promise<Rendered> {
  return fetchDocument('/api/statements/render', input, (res) => json<Rendered>(res));
}

/**
 * The selected statements as ONE PDF (/api/statements/pdf) — same gate as
 * renderStatements, so an unpaid sheet comes back as the same 402 with the
 * same `unpaid` list and the page raises the payment exactly as before.
 */
export async function statementsPdf(input: {
  crsId: number;
  month: number;
  year: number;
  sectionIds: string[];
  purpose: 'print' | 'download';
}): Promise<Blob> {
  return fetchDocument('/api/statements/pdf', input, async (res) => {
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; unpaid?: string[] };
      throw new ApiError(res.status, body.error || `Request failed (${res.status}).`, body.unpaid ?? []);
    }
    return res.blob();
  });
}

export async function saveSettings(s: PaymentSettings): Promise<PaymentSettings> {
  const body = await json<{ settings: PaymentSettings }>(
    await fetch('/api/payments/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(s),
    }),
  );
  return body.settings;
}

export const STATUS_LABEL: Record<Order['status'], string> = {
  pending: 'Awaiting payment',
  awaiting_approval: 'Awaiting admin approval',
  approved: 'Approved',
  rejected: 'Rejected',
};

export const STATUS_COLOR: Record<Order['status'], { bg: string; fg: string; border: string }> = {
  pending: { bg: '#FEF3C7', fg: '#92400E', border: '#FDE68A' },
  awaiting_approval: { bg: '#DBEAFE', fg: '#1E40AF', border: '#BFDBFE' },
  approved: { bg: '#DCFCE7', fg: '#15803D', border: '#86EFAC' },
  rejected: { bg: '#FEE2E2', fg: '#B91C1C', border: '#FECACA' },
};
