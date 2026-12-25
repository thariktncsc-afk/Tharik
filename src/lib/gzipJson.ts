/**
 * A large JSON answer, compressed by us before it leaves the function.
 *
 * Vercel refuses a function's answer over 4.5 MB, measured as the function
 * sends it, before its own network compresses it. Every shop's records in one
 * answer had reached 4.03 MB (2026-12-25) and grow by about 1 MB a month; past
 * the limit no screen could load for anybody. The same records are about
 * 0.3 MB compressed. The browser unpacks it by itself.
 */
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

export async function gzipJson(req: Request, body: unknown): Promise<Response> {
  const text = JSON.stringify(body);
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
  if (!/\bgzip\b/.test(req.headers.get('accept-encoding') ?? '')) return new Response(text, { headers });
  const packed = await promisify(gzip)(text, { level: 5 });
  return new Response(new Uint8Array(packed), { headers: { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': String(packed.length) } });
}
