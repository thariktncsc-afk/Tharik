/**
 * GET /api/pdf-parts?id=&from= — one small piece of a PDF just made for the
 * signed-in person (lib/pdfParts.ts). The person comes from the session alone,
 * so another person's PDF answers 404.
 */
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/payments/server';
import { readPart } from '@/lib/pdfPartsServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const session = await requireSession();
  if (!session) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });
  const q = new URL(req.url).searchParams;
  try {
    const part = await readPart(Number(session.userId), q.get('id') ?? '', Number(q.get('from') ?? NaN));
    if (!part) return NextResponse.json({ error: 'No such PDF.' }, { status: 404 });
    return new NextResponse(Buffer.from(part), { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
  } catch (e) {
    console.error('[api/pdf-parts]', (e as Error)?.message ?? e);
    return NextResponse.json({ error: 'The PDF could not be read.' }, { status: 503 });
  }
}
