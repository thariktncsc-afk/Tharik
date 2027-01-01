/**
 * A PDF fetched in small pieces and joined into one file (lib/pdfParts.ts,
 * lib/pdfPartsServer.ts), through the real piece route.
 *
 *   node tools/verify-pdf-parts.mjs
 *
 * The network between the two is made to fail the way the office's did
 * (2027-01-01): an answer over 60 KB never finishes.
 */
import http from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcUrl = pathToFileURL(join(root, 'src') + '/').href;
register(
  `data:text/javascript,${encodeURIComponent(`
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const SRC = ${JSON.stringify(srcUrl)};
export async function resolve(spec, ctx, next) {
  if (spec === 'next/headers') return { url: 'data:text/javascript,export const cookies = async () => ({ get: () => ({ value: globalThis.__cookie }) });', shortCircuit: true };
  if (spec === 'next/server') return { url: 'data:text/javascript,' + encodeURIComponent('export const NextResponse = Response; export const after = (f) => { (globalThis.__after ??= []).push(f()); };'), shortCircuit: true };
  let s = spec.startsWith('@/') ? SRC + spec.slice(2) : spec;
  if ((s.startsWith('file:') || s.startsWith('.')) && !/\\.(m?js|ts|tsx|json)$/.test(s)) {
    const base = s.startsWith('.') ? new URL(s, ctx.parentURL).href : s;
    for (const ext of ['.ts', '.tsx', '/index.ts', '.js']) if (existsSync(fileURLToPath(base + ext))) return next(base + ext, ctx);
  }
  return next(s, ctx);
}`)}`,
  import.meta.url,
);

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) return console.log(`  ok    ${label}`);
  failures++;
  console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`);
};

/** Enough of Supabase Storage for lib/pdfPartsServer.ts. */
const files = new Map();
const buckets = new Set();
let storageDown = false, downloads = 0;
function storage(q, s, u, raw) {
  const send = (c, o) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
  if (storageDown) return send(500, { statusCode: '500', error: 'Internal', message: 'storage is down' });
  const p = u.pathname.replace('/storage/v1/', '');
  if (p === 'bucket') { const b = JSON.parse(raw); if (b.public !== false) return send(400, { message: 'must be private' }); buckets.add(b.id ?? b.name); return send(200, { name: b.name }); }
  const list = /^object\/list\/([^/]+)$/.exec(p);
  if (list) { const pre = JSON.parse(raw).prefix + '/'; return send(200, [...files].filter(([k]) => k.startsWith(list[1] + '/' + pre)).map(([k, f]) => ({ name: k.split('/').pop(), id: k, created_at: new Date(f.at).toISOString() }))); }
  if (q.method === 'DELETE') { for (const x of JSON.parse(raw).prefixes) files.delete(p.replace(/^object\//, '') + '/' + x); return send(200, []); }
  const key = p.replace(/^object\/(authenticated\/)?/, '');
  if (q.method === 'POST') {
    if (!buckets.has(key.split('/')[0])) return send(400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
    files.set(key, { bytes: raw, at: Date.now() });
    return send(200, { Key: key, Id: key });
  }
  const f = files.get(key);
  if (!f) return send(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
  downloads++;
  s.writeHead(200, { 'content-type': 'application/pdf' }); s.end(f.bytes);
}

const server = http.createServer((q, s) => {
  const c = [];
  q.on('data', (d) => c.push(d)).on('end', () => storage(q, s, new URL(q.url, 'http://x'), Buffer.concat(c)));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.APP_SESSION_SECRET = 'verify-only-secret';

const imp = (p) => import(pathToFileURL(join(root, 'src', p)).href);
const signIn = (userId) => {
  if (!userId) return void (globalThis.__cookie = undefined);
  const p = Buffer.from(JSON.stringify({ userId, username: 'u', role: 'BC', crsId: 7, iat: Math.floor(Date.now() / 1000) })).toString('base64url');
  globalThis.__cookie = `${p}.${createHmac('sha256', process.env.APP_SESSION_SECRET).update(p).digest('base64url')}`;
};
const S = await imp('lib/pdfPartsServer.ts');
const { GET } = await imp('app/api/pdf-parts/route.ts');
const C = await imp('lib/pdfParts.ts');
const P = await imp('lib/payments/client.ts');

const pdf = new Uint8Array(randomBytes(1_123_456)); // random: a piece out of place cannot go unseen
const same = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, error: console.error };

/** The app's requests over the office's line; `fault(n, url)` may break the n-th. */
let asked = [], fault = () => null, post = null;
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith('/')) return real.fetch(url, init); // the server's own calls to Storage
  const n = asked.push(String(url));
  const how = fault(n, String(url));
  if (how === 'drop') throw new TypeError('Failed to fetch');
  if (how === 'stall') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  const res = init.method === 'POST' ? await post(JSON.parse(init.body)) : await GET(new Request('http://x' + url));
  const size = (await res.clone().arrayBuffer()).byteLength;
  if (size > 60_000) throw new TypeError('network error');
  if (how === 'short') return new Response(Buffer.from(await res.arrayBuffer()).subarray(0, 100), { headers: res.headers });
  return res;
};
globalThis.setTimeout = (fn, ms, ...a) => real.setTimeout(fn, ms === 6000 ? ms : 0, ...a);
const run = async (input = {}, f = () => null) => {
  asked = []; fault = f;
  try { return { got: new Uint8Array(await (await P.statementsPdf(input)).arrayBuffer()) }; } catch (e) { return { err: e }; }
};
const make = (input) => S.pdfAnswer(pdf, { parts: input.parts === true, userId: 11, fileName: 'x.pdf' });

console.log('\nThe office’s line: nothing over 60 KB arrives');
signIn(11); post = make;
let r = await run();
check('the whole PDF arrives, byte for byte', !!r.got && same(r.got, pdf), r.err?.message);
check(`…in pieces of ${C.PART_BYTES / 1000} KB, each asked for once`, asked.length === 1 + Math.ceil(pdf.length / C.PART_BYTES), String(asked.length));
post = async (i) => make({ ...i, parts: false });
r = await run();
check('sent whole, as it was before, it never arrives', !r.got && r.err.message === C.DOCUMENT_LOST);
post = make;

console.log('\nA piece that fails');
r = await run({}, (n) => (n === 5 || n === 6 ? 'stall' : n === 12 ? 'drop' : n === 20 ? 'short' : null));
check('a stalled, a dropped and a cut piece are asked for again, alone', !!r.got && same(r.got, pdf) && asked.length === 1 + Math.ceil(pdf.length / C.PART_BYTES) + 4, `${asked.length} ${r.err?.message}`);
check('…the PDF itself is made once', asked.filter((u) => u.includes('/statements/pdf')).length === 1);
r = await run({}, (n) => (n > 9 ? 'stall' : null));
check('a line that never comes back is given up, in words', r.err?.message === C.DOCUMENT_LOST && asked.length < 20 && !/Failed to fetch/.test(r.err.message));
post = async (i) => { const a = await (await make(i)).json(); return Response.json({ pdf: { ...a.pdf, sha256: '0'.repeat(64) } }); };
r = await run();
check('a file that is not the one the server made is never handed over', !r.got);
post = make;

console.log('\nAsking for the PDF');
r = await run({}, (n) => (n <= 2 ? 'drop' : null));
check('dropped before the answer: asked again', !!r.got && same(r.got, pdf));
r = await run({}, () => 'drop');
check('never reachable: three tries, then said in words', asked.length === 3 && r.err?.message === C.DOCUMENT_LOST);
post = async () => Response.json({ error: 'Not paid', unpaid: ['gunny'] }, { status: 402 });
r = await run();
check('a refusal is never asked again, the unpaid sheets kept', asked.length === 1 && r.err?.status === 402 && r.err.unpaid[0] === 'gunny');
post = async () => Response.json({ sections: [] });
asked = []; fault = (n) => (n === 1 ? 'drop' : null);
check('Preview and Excel are asked for again too', !!(await P.renderStatements({})) && asked.length === 2);
fault = () => null;

console.log('\nWho may collect it, and for how long');
const { pdf: mine } = await (await make({ parts: true })).json();
const get = (id, from) => GET(new Request(`http://x/api/pdf-parts?id=${id}&from=${from}`));
check('the person it was made for', (await get(mine.id, 0)).status === 200);
signIn(12);
check('another person: 404', (await get(mine.id, 0)).status === 404);
signIn(null);
check('signed out: 401', (await get(mine.id, 0)).status === 401);
signIn(11);
check('past the end, a bad position or a made-up id: 404', (await Promise.all([get(mine.id, pdf.length), get(mine.id, -1), get(mine.id, 'x'), get('../12/a', 0)])).every((x) => x.status === 404));
for (let i = 0; i < 7; i++) await make({ parts: true }); // pushes it out of this process's memory
downloads = 0;
const again = [await get(mine.id, 0), await get(mine.id, 40_000)];
check('another server process reads it from Storage, once', again.every((x) => x.status === 200) && downloads === 1 && same(await again[1].arrayBuffer(), pdf.subarray(40_000, 80_000)), String(downloads));
for (const f of files.values()) f.at -= 16 * 60_000;
await make({ parts: true });
check('older ones go when the next is made', files.size === 1, String(files.size));

console.log('\nStorage not answering');
storageDown = true; console.error = () => {};
const whole = await make({ parts: true });
console.error = real.error;
check('the PDF is still sent, whole, as before', whole.headers.get('content-type') === 'application/pdf' && same(await whole.arrayBuffer(), pdf));
storageDown = false;

Object.assign(globalThis, { fetch: real.fetch, setTimeout: real.setTimeout });
server.close();
console.log(`\n${failures ? `${failures} FAILED` : 'PDF PARTS OK'}`);
process.exitCode = failures ? 1 : 0;
