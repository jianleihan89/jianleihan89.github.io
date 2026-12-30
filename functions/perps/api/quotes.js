// Server-side function for the hosted page, served at /perps/api/quotes on the website
// (a Cloudflare Pages Function: `npm run site` copies this file to functions/perps/api/quotes.js).
//
// The stock market quotes come from one computer (server.mjs, which has their source). It hands
// them to the website here, and every visitor's page reads them from here, so no visitor ever
// reaches that computer:
//
//   POST /perps/api/quotes     from that computer, every five seconds, over https
//        authorization: Bearer <QUOTES_PUSH_KEY>
//        { "source": { "up", "n", "hk", "hkOpen" }, "quotes": { "NVDA": {...}, ... } }
//
//   GET /perps/api/quotes      from the page
//   → { "age": milliseconds since they were handed in, "source", "quotes" }
//
// Set up in the Cloudflare dashboard, never in this repository:
//   QUOTES_DB         a D1 database, bound to the Pages project under this name. It holds one row.
//   QUOTES_PUSH_KEY   a secret, the same as in .env on the computer that sends: only a request
//                     that carries it may hand quotes in.
//
// server.mjs mounts the same function at /api/quotes, so it can be tried locally.

const MAX_BYTES = 300_000;   // about 240 quotes are 45,000 bytes
const CACHE_SECONDS = 1;     // visitors asking within the same second share one look into the database

const json = (status, body, cacheControl = 'no-store') =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': cacheControl } });

const TABLE = 'CREATE TABLE IF NOT EXISTS quotes (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL)';
const noTable = (e) => /no such table/i.test(String(e?.message || e));

async function sha256(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function onRequestPost({ request, env }) {
  if (!env.QUOTES_DB || !env.QUOTES_PUSH_KEY) return json(503, { message: 'quotes are not set up on this site' });
  // Compared as digests, so the time the comparison takes says nothing about the key.
  if ((await sha256(request.headers.get('authorization') || '')) !== (await sha256(`Bearer ${env.QUOTES_PUSH_KEY}`))) return json(401, { message: 'wrong key' });

  const text = await request.text();
  if (text.length > MAX_BYTES) return json(413, { message: 'too large' });
  let body;
  try { body = JSON.parse(text); } catch { /* reported below */ }
  if (!body || typeof body.quotes !== 'object' || body.quotes === null || typeof body.source !== 'object') return json(400, { message: 'expected { source, quotes }' });
  const row = JSON.stringify({ source: body.source, quotes: body.quotes });

  const save = async () => {
    const done = await env.QUOTES_DB.prepare('UPDATE quotes SET at = ?1, body = ?2 WHERE id = 1').bind(Date.now(), row).run();
    if (!done.meta?.changes) await env.QUOTES_DB.prepare('INSERT INTO quotes (id, at, body) VALUES (1, ?1, ?2)').bind(Date.now(), row).run();
  };
  try {
    await save();
  } catch (e) {
    if (!noTable(e)) return json(500, { message: 'the database refused the quotes' });
    await env.QUOTES_DB.exec(TABLE); // the first time: make the table
    await save();
  }
  return json(200, { ok: true });
}

export async function onRequestGet({ request, env, waitUntil }) {
  // Only the page on this same site may ask (see stock.js): the daily allowance of requests is the site's.
  if (request.headers.get('sec-fetch-site') !== 'same-origin') return json(403, { message: 'only the page on this site may use this' });
  if (!env.QUOTES_DB) return json(503, { message: 'quotes are not set up on this site' });

  // The row is kept for a second in Cloudflare's edge cache (absent when run locally). The age is
  // worked out anew for every answer: the page times its next question by it.
  const url = new URL(request.url);
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`${url.origin}${url.pathname}`);
  const cached = await cache?.match(cacheKey);
  let row = null;
  if (cached) {
    row = await cached.json();
  } else {
    try {
      row = (await env.QUOTES_DB.prepare('SELECT at, body FROM quotes WHERE id = 1').first()) || null;
    } catch (e) {
      if (!noTable(e)) return json(500, { message: 'the database did not answer' });
    }
    if (cache) waitUntil(cache.put(cacheKey, json(200, row ? { at: row.at, body: row.body } : null, `public, max-age=${CACHE_SECONDS}`)));
  }
  // Nothing handed in yet: an answer all the same, so the page knows there is no source.
  return json(200, row ? `{"age":${Date.now() - row.at},${row.body.slice(1)}` : { age: null, source: null, quotes: {} });
}
