// Server-side function for the hosted page, served at /perps/api/stock on the website
// (a Cloudflare Pages Function: `npm run site` copies this file to functions/perps/api/stock.js).
//
// It keeps the Alpaca key on the server, so the hosted page can show stock exchange quotes
// without the key ever reaching a browser:
//
//   GET /perps/api/stock?symbols=NVDA,TSLA,...
//   → { "NVDA": { "latestQuote": { "bp", "ap", "t" }, "latestTrade": { "p", "t" } }, ... }
//
//   GET /perps/api/stock?bars=day&symbols=NVDA,TSLA,...     the last few daily closing prices
//   → { "bars": { "NVDA": [{ "t": "2026-12-21T05:00:00Z", "c": 141.44 }, ...], ... } }
//
// The key is two secrets set in the Cloudflare dashboard, never in this repository:
//   APCA_API_KEY_ID, APCA_API_SECRET_KEY
//
// server.mjs mounts the same function at /api/stock, so it can be tried locally.

const ALPACA = 'https://data.alpaca.markets/v2/stocks';
const MAX_SYMBOLS = 300;   // the page asks for about 220
const BATCH = 100;         // symbols per quote request to Alpaca
const CACHE_SECONDS = 2;   // several open tabs share one answer, so Alpaca's rate limit holds
const CLOSES_CACHE_SECONDS = 60; // closing prices change once a day
const CLOSES_DAYS = 10;    // days of history asked for: holds the last sessions around any holiday
const CLOSES_KEPT = 3;     // sessions per stock in the answer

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
  const daily = url.searchParams.get('bars') === 'day';

  const cache = globalThis.caches?.default; // Cloudflare's edge cache; absent when run locally
  const cacheKey = new Request(`${url.origin}${url.pathname}?${daily ? 'bars=day&' : ''}symbols=${symbols.join(',')}`);
  const cached = await cache?.match(cacheKey);
  if (cached) return cached;

  const headers = { 'APCA-API-KEY-ID': env.APCA_API_KEY_ID, 'APCA-API-SECRET-KEY': env.APCA_API_SECRET_KEY };
  let status, body;
  try {
    [status, body] = await (daily ? dailyBars : quotes)(symbols, headers);
  } catch {
    return json(502, { message: 'Alpaca could not be reached' });
  }
  // Pass Alpaca's own status on (400 unknown symbol, 401/403 key rejected, 429 rate limit), so
  // the page reacts exactly as it does when it talks to Alpaca itself.
  if (status !== 200) return json(status, { message: `Alpaca answered HTTP ${status}` });

  const answer = json(200, body, `public, max-age=${daily ? CLOSES_CACHE_SECONDS : CACHE_SECONDS}`);
  if (cache) waitUntil(cache.put(cacheKey, answer.clone()));
  return answer;
}

/** The IEX quote and last trade of each stock. */
async function quotes(symbols, headers) {
  const batches = [];
  for (let i = 0; i < symbols.length; i += BATCH) batches.push(symbols.slice(i, i + BATCH));
  const replies = await Promise.all(batches.map((b) => fetch(`${ALPACA}/snapshots?feed=iex&symbols=${encodeURIComponent(b.join(','))}`, { headers })));
  const failed = replies.find((r) => !r.ok);
  if (failed) return [failed.status];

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
  return [200, out];
}

/**
 * The official closing price of each stock's last few sessions: Alpaca's daily history over all
 * US exchanges, adjusted for splits. The free plan gives it once it is 15 minutes old, which is
 * also what Alpaca answers with when no end time is asked for.
 */
async function dailyBars(symbols, headers) {
  const start = new Date(Date.now() - CLOSES_DAYS * 864e5).toISOString().slice(0, 10);
  const query = `timeframe=1Day&feed=sip&adjustment=split&limit=10000&start=${start}&symbols=${encodeURIComponent(symbols.join(','))}`;
  const bars = {};
  for (let page = '', n = 0; n < 5; n++) { // one page holds them all; more only if Alpaca cuts the answer
    const reply = await fetch(`${ALPACA}/bars?${query}${page && `&page_token=${encodeURIComponent(page)}`}`, { headers });
    if (!reply.ok) return [reply.status];
    const body = await reply.json();
    for (const [symbol, list] of Object.entries(body.bars || {})) (bars[symbol] ||= []).push(...list.map((b) => ({ t: b.t, c: b.c })));
    page = body.next_page_token || '';
    if (!page) break;
  }
  for (const symbol in bars) bars[symbol] = bars[symbol].slice(-CLOSES_KEPT);
  return [200, { bars }];
}
