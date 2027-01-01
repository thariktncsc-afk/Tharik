/**
 * The server's side of lib/pdfParts.ts. Route handlers only.
 *
 * A finished PDF waits in a PRIVATE Storage bucket, under the id of the person
 * it was made for, because the next piece may be asked of another server
 * process. Payment was checked before the PDF was made, and nobody but that
 * person can name it. Files older than KEEP_MS go when that person next makes
 * a PDF. The process that made it, or has read it once, answers from memory, so
 * Storage is read at most once per process.
 */
import { createHash, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { PART_BYTES, type PdfReady } from '@/lib/pdfParts';

const BUCKET = 'pdf-downloads';
const KEEP_MS = 15 * 60_000;
const HELD_MAX = 6;

const held = new Map<string, Uint8Array>();
function hold(path: string, pdf: Uint8Array) {
  held.delete(path);
  held.set(path, pdf);
  while (held.size > HELD_MAX) held.delete(held.keys().next().value!);
}

const bucket = () => supabaseAdmin().storage.from(BUCKET);
const pathOf = (userId: number, id: string) => `${userId}/${id}.pdf`;

async function upload(path: string, pdf: Uint8Array): Promise<void> {
  const put = () => bucket().upload(path, Buffer.from(pdf), { contentType: 'application/pdf', upsert: false });
  let { error } = await put();
  if (error && /bucket not found/i.test(error.message)) {
    const made = await supabaseAdmin().storage.createBucket(BUCKET, { public: false, allowedMimeTypes: ['application/pdf'] });
    if (made.error && !/already exists|duplicate/i.test(made.error.message)) throw made.error;
    ({ error } = await put());
  }
  if (error) throw error;
}

async function sweep(userId: number): Promise<void> {
  const { data } = await bucket().list(String(userId), { limit: 100 });
  const old = (data ?? []).filter((f) => f.created_at && Date.now() - Date.parse(f.created_at) > KEEP_MS).map((f) => `${userId}/${f.name}`);
  if (old.length) await bucket().remove(old);
}

/** The answer to a PDF request: where to collect it, or the PDF itself when it cannot be kept. */
export async function pdfAnswer(pdf: Uint8Array, opts: { parts: boolean; userId: number; fileName: string; inline?: boolean }): Promise<NextResponse> {
  if (opts.parts && Number.isInteger(opts.userId)) {
    const id = randomUUID();
    const path = pathOf(opts.userId, id);
    try {
      await Promise.all([upload(path, pdf), sweep(opts.userId).catch((e) => console.error('[pdf-parts] old files not removed:', e?.message ?? e))]);
      hold(path, pdf);
      const ready: PdfReady = { pdf: { id, size: pdf.length, sha256: createHash('sha256').update(pdf).digest('hex') } };
      return NextResponse.json(ready, { headers: { 'Cache-Control': 'no-store' } });
    } catch (e) {
      console.error('[pdf-parts] not kept, sent whole:', (e as Error)?.message ?? e);
    }
  }
  return new NextResponse(Buffer.from(pdf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${opts.inline ? 'inline' : 'attachment'}; filename="${opts.fileName}"`,
      'Cache-Control': 'no-store',
    },
  });
}

/** One piece of a PDF made for this person; null when there is none. */
export async function readPart(userId: number, id: string, from: number): Promise<Uint8Array | null> {
  if (!Number.isInteger(userId) || !/^[0-9a-f-]{36}$/.test(id) || !Number.isInteger(from) || from < 0) return null;
  const path = pathOf(userId, id);
  let pdf = held.get(path);
  if (!pdf) {
    const { data, error } = await bucket().download(path);
    if (error || !data) {
      if (!error || /not found/i.test(error.message)) return null;
      throw error;
    }
    pdf = new Uint8Array(await data.arrayBuffer());
    hold(path, pdf);
  }
  return from < pdf.length ? pdf.subarray(from, from + PART_BYTES) : null;
}
