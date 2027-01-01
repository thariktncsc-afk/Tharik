/**
 * A PDF fetched in small pieces and put back together as ONE file (office,
 * 2027-01-01: CRS 30's PDF was made six times and never arrived).
 *
 * From the office's network, a download from Vercel stopped part way, usually
 * between 70 and 200 KB in, for any site hosted there, while answers of about
 * 50 KB always arrived. So the server keeps the finished PDF for a few minutes
 * (pdfPartsServer.ts), and the browser asks for it PART_BYTES at a time, one
 * after another. A piece that stalls is given up after PART_TIMEOUT_MS and
 * only that piece is asked for again. The whole is checked against the
 * server's size and SHA-256 before anybody sees it.
 */

export const PART_BYTES = 40_000;
const PART_TIMEOUT_MS = 6_000;
/** Waits before each further try at the same piece. */
const PART_RETRY_MS = [200, 500, 1000, 2000, 3000];

/** Waits before asking again for a document whose connection dropped. */
const DROPPED_RETRY_MS = [1000, 3000];

/** What a PDF or statement that never arrived says, in place of "Failed to fetch". */
export const DOCUMENT_LOST =
  'The connection to the server kept stopping before the document reached this computer. Nothing saved was lost. Press the button again; if it still stops, try another internet connection, such as a phone hotspot.';

/** What a PDF route answers when asked with `parts: true`. */
export type PdfReady = { pdf: { id: string; size: number; sha256: string } };

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Ask for a document, and ask again when the connection drops on the way
 * (office, 2026-12-31). A browser reports a dropped connection as a TypeError,
 * while reading the answer too, so `read` is inside the retry. An answer the
 * server gave, a refusal included, is never asked for again.
 */
export async function fetchDocument<T>(url: string, input: unknown, read: (res: Response) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read(
        await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
      );
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (attempt >= DROPPED_RETRY_MS.length) throw new Error(DOCUMENT_LOST);
      await wait(DROPPED_RETRY_MS[attempt]);
    }
  }
}

/** One piece. null = it stalled or was cut: worth another try. */
async function fetchPart(id: string, from: number, want: number): Promise<Uint8Array | null> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), PART_TIMEOUT_MS);
  try {
    const res = await fetch(`/api/pdf-parts?id=${id}&from=${from}`, { cache: 'no-store', signal: stop.signal });
    if (res.status === 401 || res.status === 404) throw new Error('This PDF is no longer waiting on the server. Press the button again.');
    if (!res.ok) return null;
    const got = new Uint8Array(await res.arrayBuffer());
    return got.length === want ? got : null;
  } catch (e) {
    if (e instanceof TypeError || (e as { name?: string }).name === 'AbortError') return null;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function collect({ id, size, sha256 }: PdfReady['pdf']): Promise<Uint8Array> {
  const whole = new Uint8Array(size);
  for (let from = 0; from < size; from += PART_BYTES) {
    const want = Math.min(PART_BYTES, size - from);
    let part: Uint8Array | null = null;
    for (let attempt = 0; !part; attempt++) {
      part = await fetchPart(id, from, want);
      if (part) break;
      if (attempt >= PART_RETRY_MS.length) throw new Error(DOCUMENT_LOST);
      await wait(PART_RETRY_MS[attempt]);
    }
    whole.set(part, from);
  }
  // crypto.subtle exists on https and localhost only.
  if (globalThis.crypto?.subtle) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', whole));
    if ([...hash].map((b) => b.toString(16).padStart(2, '0')).join('') !== sha256) throw new Error(DOCUMENT_LOST);
  }
  return whole;
}

/** The PDF a route makes for `input`, whole. `refused` words an answer that is not one. */
export async function fetchPdf(url: string, input: Record<string, unknown>, refused: (res: Response) => Promise<Error>): Promise<Uint8Array> {
  const answer = await fetchDocument(url, { ...input, parts: true }, async (res) => {
    if (!res.ok) throw await refused(res);
    // The server could not keep it: it sends the PDF itself, as it used to.
    if (!/json/.test(res.headers.get('content-type') ?? '')) return new Uint8Array(await res.arrayBuffer());
    return (await res.json()) as PdfReady;
  });
  return answer instanceof Uint8Array ? answer : collect(answer.pdf);
}
