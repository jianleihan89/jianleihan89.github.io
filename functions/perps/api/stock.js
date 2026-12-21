// Server-side function for the hosted page, served at /perps/api/stock on the website
// (a Cloudflare Pages Function: `npm run site` copies this file to functions/perps/api/stock.js).
//
// It keeps the Alpaca key on the server, so the hosted page can show stock exchange quotes
// without the key ever reaching a browser:
//
//   GET /perps/api/stock?symbols=NVDA,TSLA,...
//   → { "NVDA": { "latestQuote": { "bp", "ap", "t" }, "latestTrade": { "p", "t" } }, ... }
//
// The key is two secrets set in the Cloudflare dashboard, never in this repository:
//   APCA_API_KEY_ID, APCA_API_SECRET_KEY
//
// server.mjs mounts the same function at /api/stock, so it can be tried locally.

const ALPACA = 'https://data.alpaca.markets/v2/stocks/snapshots';
const MAX_SYMBOLS = 300;   // the page asks for about 220
const BATCH = 100;         // symbols per request to Alpaca
const CACHE_SECONDS = 2;   // several open tabs share one answer, so Alpaca's rate limit holds

const json = (status, body, cacheControl = 'no-store') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': cacheControl } });

export async function onRequestGet({ request, env, waitUntil }) {
  // Only the page on this same site may ask. Browsers set this header themselves and other
  // websites cannot fake it; it keeps other sites and casual scripts from using the key's quota.
  if (request.headers.get('sec-fetch-site') !== 'same-origin') return json(403, { message: 'only the page on this site may use this' });
  if (!env.APCA_API_KEY_ID || !env.APCA_API_SECRET_KEY) return json(503, { message: 'stock quotes are not set up on this site' });

  const url = new URL(request.url);
  const symbols = [...new Set((url.searchParams.get('symbols') || '').split(',').filter(Boolean))].sort();
  if (!symbols.length || symbols.length > MAX_SYMBOLS || symbols.some((s) => !/^[A-Z][A-Z.]{0,6}$/.test(s))) {
    return json(400, { message: 'symbols must be 1 to 300 stock tickers' });
  }

  const cache = globalThis.caches?.default; // Cloudflare's edge cache; absent when run locally
  const cacheKey = new Request(`${url.origin}${url.pathname}?symbols=${symbols.join(',')}`);
  const cached = await cache?.match(cacheKey);
  if (cached) return cached;

  const headers = { 'APCA-API-KEY-ID': env.APCA_API_KEY_ID, 'APCA-API-SECRET-KEY': env.APCA_API_SECRET_KEY };
  const batches = [];
  for (let i = 0; i < symbols.length; i += BATCH) batches.push(symbols.slice(i, i + BATCH));
  let replies;
  try {
    replies = await Promise.all(batches.map((b) => fetch(`${ALPACA}?feed=iex&symbols=${encodeURIComponent(b.join(','))}`, { headers })));
  } catch {
    return json(502, { message: 'Alpaca could not be reached' });
  }
  // Pass Alpaca's own status on (400 unknown symbol, 401/403 key rejected, 429 rate limit), so
  // the page reacts exactly as it does when it talks to Alpaca itself.
  const failed = replies.find((r) => !r.ok);
  if (failed) return json(failed.status, { message: `Alpaca answered HTTP ${failed.status}` });

  // Keep only what the page reads; Alpaca's answer also carries three price bars per stock.
  const out = {};
  for (const reply of replies) {
    for (const [symbol, s] of Object.entries(await reply.json())) {
      out[symbol] = {
        latestQuote: s.latestQuote ? { bp: s.latestQuote.bp, ap: s.latestQuote.ap, t: s.latestQuote.t } : null,
        latestTrade: s.latestTrade ? { p: s.latestTrade.p, t: s.latestTrade.t } : null,
      };
    }
  }
  const answer = json(200, out, `public, max-age=${CACHE_SECONDS}`);
  if (cache) waitUntil(cache.put(cacheKey, answer.clone()));
  return answer;
}
