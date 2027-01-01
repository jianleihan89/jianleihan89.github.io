// The data engine: holds the exchange connections and merges them per ticker.
//
// It needs only WebSocket, fetch and timers, so the same file runs in two places:
//   - in Node, where server.mjs relays it to the page (the local version);
//   - in the browser, where the page imports it directly (the hosted version: a static site
//     has no server of its own to hold the connections).
// Prices are passed on raw; the page does the maths.
//
//   Hyperliquid  stock perps on the `xyz` builder dex, quoted in USDC
//                best bid/ask per coin (bbo); reference = oracle price and the hourly funding
//                rate (activeAssetCtx)
//   Binance      US-equity perps (TRADIFI_PERPETUAL / EQUITY), quoted in USDT
//                best bid/ask per symbol (bookTicker); reference = index price and the funding
//                rate (markPrice stream); funding interval per symbol (fundingInfo)
//   USDC/USDT    Binance spot, to put both venues in the same currency
//   Last close   optional: each US stock's last official closing price, for the day's return,
//                from Alpaca's free market-data plan. Needs an Alpaca API key; without one this
//                part stays off and the page hides the column.
//
// Optional venues, connected only when the page asks for them (setVenues):
//   OKX          stock perps (instCategory 3), USDT: tickers, index-tickers and funding-rate channels
//   Bybit        US stock perps (symbolType stock), USDT: one tickers topic per symbol
//   Lighter      perps named like our tickers, USDC: ticker channels plus market_stats/all
//   Aster        stock perps (underlyingSubType STOCK), USDT: Binance's futures protocol
// They add columns for tickers already on the page; a stock only they list is not added.
//
// Hong Kong stocks are on the page too (Binance tags them HK_EQUITY; Hyperliquid and Bybit list
// some of the same ones), and so are Korean stocks (Binance: KR_EQUITY). Each row says which
// market its stock trades on. There is no stock market quote for a Korean stock: its row has the
// venues' reference prices only.
//
// The "stock" price in each venue's columns is that venue's own reference price.
// session.mjs tells the page when the stock market is actually trading.
//
// Real stock market quotes are not fetched here. Whoever has a source of them hands them in
// (attachQuotes): server.mjs does on its computer, and the hosted page passes on what it reads
// from that server.

import { marketSession, lastClose, hkOpen, krSession } from './session.mjs';

const HL_DEX = 'xyz';
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const HL_WS = 'wss://api.hyperliquid.xyz/ws';
const BN_REST = 'https://fapi.binance.com';
const BN_SPOT_REST = 'https://api.binance.com';
const BN_WS_BOOK = 'wss://fstream.binance.com/public/ws';
const BN_WS_MARK = 'wss://fstream.binance.com/market/ws/!markPrice@arr@1s';
const FX_WS = 'wss://stream.binance.com:9443/ws/usdcusdt@bookTicker';
const OKX_REST = 'https://www.okx.com';
const OKX_WS = 'wss://ws.okx.com/ws/v5/public';
const BYBIT_REST = 'https://api.bybit.com';
const BYBIT_WS = 'wss://stream.bybit.com/v5/public/linear';
const LIGHTER_REST = 'https://mainnet.zklighter.elliot.ai';
const LIGHTER_WS = 'wss://mainnet.zklighter.elliot.ai/stream';
const ASTER_REST = 'https://fapi.asterdex.com';
const ASTER_WS = 'wss://fstream.asterdex.com/ws';
const ALPACA_DATA = 'https://data.alpaca.markets';
const CLOSE_WATCH_MS = 30000;       // how often to check which session closed last
const CLOSE_POLL_MS = 10 * 60e3;    // how often to read the closing prices again
const CLOSE_SETTLE_MS = 20 * 60e3;  // a session's closing price is in Alpaca's free history 15 minutes after the close
const CLOSE_LOOKBACK_MS = 10 * 864e5; // days of history asked for: holds the last sessions around any holiday

// Which tickers are US stocks comes from Binance (it tags US equities separately from HK/KR/TW).
// Hyperliquid's "stocks" category mixes US and non-US names, so Hyperliquid-only tickers are
// included only if listed here.
const HL_ONLY_US = ['CVX', 'ICE', 'TLT', 'KRE', 'MAGS', 'WULF'];

// Binance adds an X to a stock's ticker when a crypto asset already uses the plain one (STX is
// Stacks there, so Seagate is listed as STXX). Map those back to the real stock ticker, which is
// what Hyperliquid and the stock exchange use. Found by matching prices; SNXX, LRCX and BX are
// real tickers and stay as they are.
const BN_RENAMED = { STXX: 'STX', BBX: 'BB', QNTX: 'QNT', USDEX: 'USDE' };

// Hong Kong stocks. The venues name them after the company; the stock exchange knows
// them by a five-digit code. Each pairing was checked against the stock's price in Hong Kong.
// Binance also lists a few under the code itself (HK0700): those contracts are priced in Hong
// Kong dollars, the named ones in US dollars. A name missing here still gets its row, without a code.
const HK_CODES = {
  TENCENT: '00700', XIAOMI: '01810', MEITUAN: '03690', KUAISHOU: '01024', BYD: '01211', POPMART: '09992', JD: '09618',
  MINIMAX: '00100', ZHIPU: '02513', GIGADEV: '03986', ZHONGJI: '03308', CSOPSKHYNIX2L: '07709', CSOPSAMSUNG2L: '07747',
  SHEIN: '00625', LENOVO: '00992', SMIC: '00981',
};
// Hyperliquid's contract of this name follows another listing of the company (its price sits 6% above
// the Hong Kong share's), so it is kept out of the Hong Kong stock's row.
const HL_OTHER_LISTING = ['GIGADEV'];
const HKD_PER_USD = [7.7, 7.9]; // the Hong Kong dollar is held between 7.75 and 7.85; a rate outside this is a mistake

// Korean stocks. The venues name them after the company and price their perps in US dollars.
// code = the stock's code on the Korea Exchange (Bybit knows its Korean markets by it), hl =
// Hyperliquid's name for the same stock where it differs (checked by price: the two perps sit
// within 0.2% of each other; its SKHY is the US-listed share, another row), etf = a fund, which
// the exchange's after-hours trading leaves out. A name missing here still gets its row, without a code.
const KR_STOCKS = {
  SKHYNIX: { code: '000660', hl: 'SKHX' }, SAMSUNG: { code: '005930', hl: 'SMSN' }, HYUNDAI: { code: '005380' },
  SAMSUNGEM: { code: '009150' }, HANMI: { code: '042700' }, LGELECTRONICS: { code: '066570' }, NAVER: { code: '035420' },
  KODEX200: { code: '069500', etf: true },
};
const KR_BY_HL = Object.fromEntries(Object.entries(KR_STOCKS).filter(([, s]) => s.hl).map(([ticker, s]) => [s.hl, ticker]));

/**
 * The venues, in the order the page shows them. short = its name in tight places, quote = the currency its prices are in, ref = what
 * its reference price is, optional = connected only when asked for. Binance and Hyperliquid decide
 * which tickers there are, so they always run.
 */
export const VENUES = [
  { id: 'bn', name: 'Binance', short: 'BN', quote: 'USDT', ref: 'index' },
  { id: 'hl', name: 'Hyperliquid', short: 'HL', quote: 'USDC', ref: 'oracle' },
  { id: 'okx', name: 'OKX', quote: 'USDT', ref: 'index', optional: true },
  { id: 'bybit', name: 'Bybit', quote: 'USDT', ref: 'index', optional: true },
  { id: 'lighter', name: 'Lighter', quote: 'USDC', ref: 'index', optional: true },
  { id: 'aster', name: 'Aster', quote: 'USDT', ref: 'index', optional: true },
];
const VENUE_FEEDS = { bn: ['bn', 'bnRef'], hl: ['hl'], okx: ['okx'], bybit: ['bybit'], lighter: ['lighter'], aster: ['aster', 'asterRef'] };
const FEED_STALE_MS = 15000;
// An optional venue's price this far from Binance's or Hyperliquid's for the same ticker means the
// ticker stands for another asset there (a crypto token with a stock's name), so it is left out.
const OTHER_ASSET = 0.25;

const num = (v) => (v == null ? null : Number(v));
const px = (v) => { const n = v == null || v === '' ? NaN : Number(v); return n > 0 ? n : null; }; // a price, or null for none
const alpacaSymbol = (ticker) => ({ BRKB: 'BRK.B' })[ticker] || ticker;
const noClose = () => ({ pc: null, pcd: null });

async function getJson(url, body) {
  const host = new URL(url).host;
  let res;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error(`${host} could not be reached`);
  }
  if (!res.ok) throw new Error(`${host} answered HTTP ${res.status}`);
  return res.json();
}

/**
 * Which stock perps there are, from Binance's and Hyperliquid's own lists. Returns Maps keyed by
 * ticker: bn = Binance's symbol for it, hl = Hyperliquid's coin, hkStock = { code, unit } for a
 * Hong Kong stock, krStock = { code, etf } for a Korean one. Also used by recorder.mjs.
 */
export async function listMarkets() {
  const [bnInfo, hlMeta, hlCats] = await Promise.all([
    getJson(`${BN_REST}/fapi/v1/exchangeInfo`),
    getJson(HL_INFO, { type: 'meta', dex: HL_DEX }),
    getJson(HL_INFO, { type: 'perpCategories' }).catch(() => []),
  ]);

  const bn = new Map(); // ticker -> symbol
  const hkStock = new Map(); // ticker of a Hong Kong stock -> { code, unit }
  const krStock = new Map(); // ticker of a Korean stock -> { code, etf }
  for (const s of bnInfo.symbols) {
    if (s.status !== 'TRADING' || s.contractType !== 'TRADIFI_PERPETUAL' || s.quoteAsset !== 'USDT') continue;
    if (s.underlyingType === 'EQUITY') {
      bn.set(BN_RENAMED[s.baseAsset] || s.baseAsset, s.symbol);
    } else if (s.underlyingType === 'HK_EQUITY') {
      const byCode = /^HK(\d{4})$/.exec(s.baseAsset); // listed under its stock code: priced in Hong Kong dollars
      bn.set(s.baseAsset, s.symbol);
      hkStock.set(s.baseAsset, { code: byCode ? '0' + byCode[1] : HK_CODES[s.baseAsset] || null, unit: byCode ? 'HKD' : 'USD' });
    } else if (s.underlyingType === 'KR_EQUITY') {
      bn.set(s.baseAsset, s.symbol);
      krStock.set(s.baseAsset, KR_STOCKS[s.baseAsset] || {});
    }
  }
  const category = new Map(hlCats);
  const hl = new Map(); // ticker -> coin
  for (const u of hlMeta.universe) {
    if (u.isDelisted) continue;
    const name = u.name.slice(HL_DEX.length + 1), ticker = KR_BY_HL[name] || name;
    const cat = category.get(u.name);
    if (cat && cat !== 'stocks') continue; // commodities, fx, indices that happen to share a ticker
    if (HL_OTHER_LISTING.includes(ticker)) continue;
    const hkName = hkStock.has(ticker) || Object.hasOwn(HK_CODES, ticker);
    const krName = krStock.has(ticker) || Object.hasOwn(KR_STOCKS, ticker);
    if (bn.has(ticker) || HL_ONLY_US.includes(ticker) || hkName || krName) hl.set(ticker, u.name);
    if (hkName && !hkStock.has(ticker)) hkStock.set(ticker, { code: HK_CODES[ticker], unit: 'USD' }); // only Hyperliquid lists it
    if (krName && !krStock.has(ticker)) krStock.set(ticker, KR_STOCKS[ticker]);
  }
  return { bn, hl, hkStock, krStock };
}

/**
 * Start the feeds. Options:
 *   alpaca      where the last closing prices come from: { key, secret } to ask Alpaca itself,
 *               { url } to ask the website's own function (it holds the key), or null for none
 *   alpacaUrl   override of Alpaca's data host (tests only)
 *   venues      optional venues to start with: a list of ids from VENUES, or 'all'
 *   stocksOnly  true on a computer that only passes on stock market quotes (the server): no venue
 *               is followed there. The tickers are still listed, and once a minute Binance is
 *               asked for the two things the Hong Kong dollar rate needs. Every perp price stays
 *               empty, so a page served from such a computer shows none.
 *   log         function for progress lines
 *   onSnapshot  called when every row should be sent again (the list of markets changed, or a
 *               source of stock quotes was attached)
 * Returns { snapshot(), tick(), setVenues() } and, for a source of stock market quotes (see
 * there), { attachQuotes(), setQuote(), quotes(), usStocks(), hkStocks(), hkdRate() }.
 */
export function startEngine({ alpaca = null, alpacaUrl = ALPACA_DATA, venues = [], stocksOnly = false, log = () => {}, onSnapshot = () => {} } = {}) {
  /**
   * ticker -> { s, hl: null | {coin,bid,ask,t,ref,vol,fund}, bn: null | {sym,bid,ask,t,ref,vol,fund,fundH,fundNext}, cl, mm }
   * plus, for each optional venue that is running and lists the ticker, a leg shaped like bn's
   * under the venue's id.
   * fund = funding rate per interval as a fraction (Hyperliquid: per hour; Binance: per fundH hours),
   * fundNext = time of Binance's next funding payment.
   * cl = {pc,pcd}: the stock's last closing price and its day (null without an Alpaca key, and
   * for a Hong Kong stock).
   * mkt = 'US', 'HK' or 'KR': where the stock trades. A Hong Kong stock also has code (its five-digit
   * stock code, when known) and unit: the currency its perps are priced in, 'USD' or 'HKD'. A
   * Korean stock has its six-digit code, and etf = true when it is a fund.
   * mm = the stock market quote handed in for the stock (see attachQuotes), or null.
   */
  const rows = new Map();
  const byHlCoin = new Map();
  const byBnSym = new Map();
  const dirty = new Set();
  const fx = { bid: null, ask: null }; // USDT per 1 USDC
  const feeds = {}; // name -> { connected, lastMsg, ws }
  let universeSig = '';
  let universeError = null;

  const key = alpaca?.url || (alpaca?.key && alpaca?.secret) ? alpaca : null;
  const close = { enabled: !!key, ok: false, error: null }; // the last closing prices
  const noSymbol = new Set(); // tickers Alpaca does not recognise

  function set(row, venue, field, value) {
    const leg = row[venue];
    if (!leg || leg[field] === value) return; // no leg: the venue was switched off meanwhile
    leg[field] = value;
    dirty.add(row.s);
  }

  /** Best bid/ask with the exchange's timestamp; ignores data older than what is already held. */
  function setBook(row, venue, bid, ask, t) {
    const leg = row[venue];
    if (!leg || (leg.t != null && t != null && t < leg.t)) return;
    leg.t = t ?? leg.t;
    set(row, venue, 'bid', bid);
    set(row, venue, 'ask', ask);
  }

  // ---- universe -------------------------------------------------------------------------------

  async function loadUniverse() {
    const { bn, hl, hkStock, krStock } = await listMarkets();

    const tickers = [...new Set([...bn.keys(), ...hl.keys()])].sort();
    const sig = tickers.map((t) => `${t}:${hl.get(t) || ''}:${bn.get(t) || ''}:${hkStock.get(t)?.code || ''}:${krStock.has(t) ? 'KR' : ''}`).join(',');
    if (sig === universeSig) return false;
    universeSig = sig;

    const old = new Map(rows);
    rows.clear(); byHlCoin.clear(); byBnSym.clear();
    for (const t of tickers) {
      const prev = old.get(t), hk = hkStock.get(t), kr = krStock.get(t);
      const row = {
        s: t,
        mkt: kr ? 'KR' : hk ? 'HK' : 'US', code: (kr || hk)?.code || null, unit: hk?.unit || 'USD', etf: !!kr?.etf,
        hl: hl.has(t) ? { bid: null, ask: null, ref: null, vol: null, fund: null, ...prev?.hl, coin: hl.get(t) } : null,
        bn: bn.has(t) ? { bid: null, ask: null, ref: null, vol: null, fund: null, fundH: 8, fundNext: null, ...prev?.bn, sym: bn.get(t) } : null,
        cl: prev?.cl ?? noClose(),
        mm: prev?.mm ?? null,
      };
      rows.set(t, row);
      if (row.hl) byHlCoin.set(row.hl.coin, row);
      if (row.bn) byBnSym.set(row.bn.sym, row);
    }
    log(`universe: ${rows.size} tickers (${hkStock.size} of them Hong Kong stocks, ${krStock.size} Korean) — ${byHlCoin.size} on Hyperliquid, ${byBnSym.size} on Binance, ${[...rows.values()].filter((r) => r.hl && r.bn).length} on both`);
    return true;
  }

  async function refreshUniverse() {
    try {
      const changed = await loadUniverse();
      universeError = null;
      if (changed) {
        restartVenues(); // their legs hang on the old rows
        for (const f of Object.values(feeds)) f.restart?.(); // resubscribe with the new lists
        onSnapshot();
      }
    } catch (e) {
      universeError = e.message;
      log('universe load failed:', e.message);
    }
    setTimeout(refreshUniverse, rows.size ? 15 * 60e3 : 5000);
  }

  // ---- exchange feeds -------------------------------------------------------------------------

  /** A WebSocket that reconnects on close and when it goes quiet for too long. */
  function feed(name, url, { onOpen, onMessage, idleMs = 20000 }) {
    const st = (feeds[name] = { connected: false, lastMsg: 0, ws: null });
    let backoff = 1000, stopped = false, again = 0;

    const retry = () => { if (!stopped) { again = setTimeout(open, backoff); backoff = Math.min(backoff * 2, 15000); } };
    const drop = (why) => {
      const ws = st.ws;
      if (!ws) return;
      log(`${name}: ${why}, reconnecting`);
      st.ws = null; st.connected = false;
      try { ws.close(); } catch { /* already gone */ }
      retry();
    };
    function open() {
      if (stopped) return;
      let ws;
      try { ws = new WebSocket(url); } catch { return retry(); }
      st.ws = ws;
      ws.onopen = () => {
        if (st.ws !== ws) return;
        st.connected = true; st.lastMsg = Date.now(); backoff = 1000;
        log(`${name}: connected`);
        onOpen?.(ws);
      };
      ws.onmessage = (ev) => {
        if (st.ws !== ws) return;
        st.lastMsg = Date.now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        onMessage(msg);
      };
      ws.onerror = () => {}; // a close event follows
      ws.onclose = () => { if (st.ws === ws) drop('closed'); };
    }
    const watch = setInterval(() => { if (st.connected && Date.now() - st.lastMsg > idleMs) drop('went quiet'); }, 5000);
    st.restart = () => drop('universe changed');
    st.stop = () => { // for good: an optional venue was switched off
      stopped = true;
      clearInterval(watch); clearTimeout(again);
      const ws = st.ws;
      st.ws = null; st.connected = false;
      try { ws?.close(); } catch { /* already gone */ }
      if (feeds[name] === st) delete feeds[name];
    };
    open();
    return st;
  }

  function startFeeds() {
    const hl = feed('hl', HL_WS, {
      onOpen(ws) {
        for (const coin of byHlCoin.keys()) {
          ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'bbo', coin } }));
          ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'activeAssetCtx', coin } }));
        }
        seedHyperliquidBooks();
      },
      onMessage(m) {
        const row = m.data && byHlCoin.get(m.data.coin);
        if (!row) return;
        if (m.channel === 'bbo') {
          const [bid, ask] = m.data.bbo;
          setBook(row, 'hl', num(bid?.px), num(ask?.px), m.data.time);
        } else if (m.channel === 'activeAssetCtx') {
          set(row, 'hl', 'ref', num(m.data.ctx.oraclePx));
          set(row, 'hl', 'vol', num(m.data.ctx.dayNtlVlm));
          set(row, 'hl', 'fund', num(m.data.ctx.funding));
        }
      },
    });
    setInterval(() => { if (hl.connected) hl.ws.send('{"method":"ping"}'); }, 30000); // Hyperliquid drops silent clients

    feed('bn', BN_WS_BOOK, {
      onOpen(ws) {
        const params = [...byBnSym.keys()].map((s) => `${s.toLowerCase()}@bookTicker`);
        for (let i = 0, id = 1; i < params.length; i += 100, id++) {
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: params.slice(i, i + 100), id }));
          }, (id - 1) * 300); // stay under Binance's 10 control messages per second
        }
        seedBinanceBooks();
      },
      onMessage(m) {
        if (m.e !== 'bookTicker') return;
        const row = byBnSym.get(m.s);
        if (!row) return;
        setBook(row, 'bn', num(m.b), num(m.a), m.T);
      },
    });

    feed('bnRef', BN_WS_MARK, {
      onMessage(m) {
        if (!Array.isArray(m)) return;
        for (const x of m) {
          const row = byBnSym.get(x.s);
          if (!row) continue;
          set(row, 'bn', 'ref', num(x.i));
          set(row, 'bn', 'fund', x.r === '' ? null : num(x.r));
          set(row, 'bn', 'fundNext', x.T || null);
        }
      },
    });

    feed('fx', FX_WS, {
      idleMs: 60000,
      onMessage(m) {
        if (m.b && m.a) { fx.bid = Number(m.b); fx.ask = Number(m.a); }
      },
    });
  }

  // Both book streams only speak when the top of book changes, so a quiet market would stay
  // blank after connecting. Fill every book once from REST; the streams take over from there.
  async function seedBinanceBooks() {
    try {
      for (const t of await getJson(`${BN_REST}/fapi/v1/ticker/bookTicker`)) {
        const row = byBnSym.get(t.symbol);
        if (row) setBook(row, 'bn', num(t.bidPrice), num(t.askPrice), t.time);
      }
    } catch (e) {
      log('binance book seed failed:', e.message);
    }
  }

  async function seedHyperliquidBooks() {
    const coins = [...byHlCoin.keys()];
    let next = 0;
    const worker = async () => {
      while (next < coins.length) {
        const coin = coins[next++];
        try {
          const book = await getJson(HL_INFO, { type: 'l2Book', coin });
          const row = byHlCoin.get(coin);
          if (row && book?.levels) setBook(row, 'hl', num(book.levels[0][0]?.px), num(book.levels[1][0]?.px), book.time);
        } catch { /* the stream will fill it in on the next change */ }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
  }

  async function pollBinanceVolume() {
    try {
      for (const t of await getJson(`${BN_REST}/fapi/v1/ticker/24hr`)) {
        const row = byBnSym.get(t.symbol);
        if (row) set(row, 'bn', 'vol', num(t.quoteVolume));
      }
    } catch (e) {
      log('binance 24h volume poll failed:', e.message);
    }
    setTimeout(pollBinanceVolume, 60e3);
  }

  // Binance pays funding every 8 hours unless a symbol is listed here with another interval.
  async function pollBinanceFundingInfo() {
    try {
      for (const f of await getJson(`${BN_REST}/fapi/v1/fundingInfo`)) {
        const row = byBnSym.get(f.symbol);
        if (row && f.fundingIntervalHours) set(row, 'bn', 'fundH', f.fundingIntervalHours);
      }
    } catch (e) {
      log('binance funding interval poll failed:', e.message);
    }
    setTimeout(pollBinanceFundingInfo, 15 * 60e3);
  }

  // With stocksOnly, instead of all the feeds above: Binance's reference prices and the USDC rate,
  // once a minute. hkdRate() works from those two and the rate moves little (it is pegged).
  async function pollRates() {
    try {
      const [marks, usdc] = await Promise.all([getJson(`${BN_REST}/fapi/v1/premiumIndex`), getJson(`${BN_SPOT_REST}/api/v3/ticker/bookTicker?symbol=USDCUSDT`)]);
      for (const x of marks) {
        const row = byBnSym.get(x.symbol);
        if (row) set(row, 'bn', 'ref', num(x.indexPrice));
      }
      const bid = Number(usdc.bidPrice), ask = Number(usdc.askPrice);
      if (bid > 0 && ask > 0) { fx.bid = bid; fx.ask = ask; }
    } catch (e) {
      log('hong kong dollar rate poll failed:', e.message);
    }
    setTimeout(pollRates, 60e3);
  }

  // ---- optional venues ------------------------------------------------------------------------

  const started = Date.now();
  const running = {};   // id -> { stop() } for the optional venues that are switched on
  const venueNote = {}; // id -> { error, since }: why its list of markets did not load (if so), and when it was switched on
  let wanted = venues;  // what was asked for; applied once the tickers are known
  let ready = false;

  const emptyLeg = () => ({ bid: null, ask: null, t: null, ref: null, vol: null, fund: null, fundH: 8, fundNext: null });

  /**
   * Runs one optional venue. `load` resolves to a Map of ticker -> leg fields (at least `sym`, the
   * venue's own name for the market). Every row with such a ticker gets a leg under the venue's
   * id, then `connect` starts the feeds. Returns { stop }.
   */
  function runVenue(id, load, connect) {
    const bySym = new Map(); // the venue's symbol -> row
    const stops = [];
    let stopped = false;
    const since = Date.now();
    venueNote[id] = { error: null, since };
    const later = (fn, ms) => { const t = setTimeout(fn, ms); stops.push(() => clearTimeout(t)); };
    const every = (fn, ms) => { const t = setInterval(fn, ms); stops.push(() => clearInterval(t)); };
    const open = (name, url, handlers) => { const f = feed(name, url, handlers); stops.push(f.stop); return f; };

    (async function start() {
      let legs;
      try {
        legs = await load();
      } catch (e) {
        if (stopped) return;
        venueNote[id] = { error: e.message, since };
        log(`${id}: its list of markets did not load:`, e.message);
        return later(start, 15000);
      }
      if (stopped) return;
      for (const [ticker, leg] of legs) {
        const row = rows.get(ticker);
        if (!row || row[id] || bySym.has(leg.sym)) continue;
        row[id] = { ...emptyLeg(), ...leg };
        bySym.set(leg.sym, row);
        dirty.add(ticker);
      }
      venueNote[id] = { error: null, since };
      log(`${id}: lists ${bySym.size} of our tickers`);
      connect({ bySym, open, later, every });
      onSnapshot();
    })();

    return {
      stop() {
        stopped = true;
        for (const s of stops) s();
        for (const row of bySym.values()) { row[id] = null; dirty.add(row.s); }
        delete venueNote[id];
      },
    };
  }

  function okx() {
    return runVenue('okx', async () => {
      const legs = new Map();
      for (const i of (await getJson(`${OKX_REST}/api/v5/public/instruments?instType=SWAP`)).data) {
        if (i.instCategory === '3' && i.state === 'live' && i.settleCcy === 'USDT' && i.ctType === 'linear') { // 3 = stocks
          legs.set(i.ctValCcy, { sym: i.instId, idx: i.uly || i.instFamily, ct: Number(i.ctVal) * (Number(i.ctMult) || 1) || null }); // ct = shares in one contract
        }
      }
      return legs;
    }, ({ bySym, open, every }) => {
      const byIdx = new Map([...bySym.values()].map((row) => [row.okx.idx, row]));
      const f = open('okx', OKX_WS, {
        onOpen(ws) {
          const args = [];
          for (const [sym, row] of bySym) {
            args.push({ channel: 'tickers', instId: sym }, { channel: 'index-tickers', instId: row.okx?.idx }, { channel: 'funding-rate', instId: sym });
          }
          for (let i = 0; i < args.length; i += 150) ws.send(JSON.stringify({ op: 'subscribe', args: args.slice(i, i + 150) }));
        },
        onMessage(m) {
          if (!m.data || !m.arg) return;
          for (const d of m.data) {
            if (m.arg.channel === 'tickers') {
              const row = bySym.get(d.instId);
              if (!row) continue;
              setBook(row, 'okx', px(d.bidPx), px(d.askPx), Number(d.ts));
              const last = px(d.last), shares = px(d.volCcy24h); // the day's volume arrives in shares
              if (last && shares) set(row, 'okx', 'vol', Math.round(shares * last));
            } else if (m.arg.channel === 'index-tickers') {
              const row = byIdx.get(d.instId);
              if (row) set(row, 'okx', 'ref', px(d.idxPx));
            } else if (m.arg.channel === 'funding-rate') {
              const row = bySym.get(d.instId);
              if (!row) continue;
              const due = Number(d.fundingTime), after = Number(d.nextFundingTime);
              set(row, 'okx', 'fund', d.fundingRate === '' ? null : num(d.fundingRate));
              set(row, 'okx', 'fundNext', due || null);
              if (due && after > due) set(row, 'okx', 'fundH', (after - due) / 3600e3);
            }
          }
        },
      });
      every(() => { if (f.connected) f.ws.send('ping'); }, 15000); // OKX closes a connection that says nothing for 30 s
    });
  }

  function bybit() {
    return runVenue('bybit', async () => {
      const legs = new Map();
      // Bybit gives a Hong Kong or Korean stock's code, which says which of our rows it is (the ones priced in US dollars, as Bybit's are).
      const byCode = new Map([...rows.values()].filter((r) => r.mkt !== 'US' && r.code && r.unit === 'USD').map((r) => [`${r.mkt}:${r.code}`, r.s]));
      let cursor = '';
      do {
        const page = (await getJson(`${BYBIT_REST}/v5/market/instruments-info?category=linear&limit=1000${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).result;
        for (const i of page.list) {
          if (i.symbolType !== 'stock' || i.status !== 'Trading' || i.quoteCoin !== 'USDT' || !i.underlyingTicker) continue;
          const leg = { sym: i.symbol, fundH: i.fundingInterval ? i.fundingInterval / 60 : 8 };
          if (i.marketRegion === 'US') legs.set(i.underlyingTicker.replace('.', ''), leg); // BRK.B is BRKB here
          else if (byCode.has(`${i.marketRegion}:${i.underlyingTicker}`)) legs.set(byCode.get(`${i.marketRegion}:${i.underlyingTicker}`), leg);
        }
        cursor = page.nextPageCursor || '';
      } while (cursor);
      return legs;
    }, ({ bySym, open, every }) => {
      const f = open('bybit', BYBIT_WS, {
        onOpen(ws) {
          const topics = [...bySym.keys()].map((s) => `tickers.${s}`);
          for (let i = 0; i < topics.length; i += 100) ws.send(JSON.stringify({ op: 'subscribe', args: topics.slice(i, i + 100) }));
        },
        onMessage(m) {
          const d = m.data, row = d && m.topic?.startsWith('tickers.') && bySym.get(d.symbol);
          if (!row?.bybit) return;
          // After the first full message, only the fields that changed arrive.
          if ('bid1Price' in d || 'ask1Price' in d) {
            setBook(row, 'bybit', 'bid1Price' in d ? px(d.bid1Price) : row.bybit.bid, 'ask1Price' in d ? px(d.ask1Price) : row.bybit.ask, m.ts);
          }
          if ('indexPrice' in d) set(row, 'bybit', 'ref', px(d.indexPrice));
          if ('fundingRate' in d) set(row, 'bybit', 'fund', d.fundingRate === '' ? null : num(d.fundingRate));
          if ('nextFundingTime' in d) set(row, 'bybit', 'fundNext', Number(d.nextFundingTime) || null);
          if (Number(d.fundingIntervalHour)) set(row, 'bybit', 'fundH', Number(d.fundingIntervalHour));
          if ('turnover24h' in d) set(row, 'bybit', 'vol', Math.round(Number(d.turnover24h)) || null);
        },
      });
      every(() => { if (f.connected) f.ws.send('{"op":"ping"}'); }, 15000);
    });
  }

  function lighter() {
    return runVenue('lighter', async () => {
      const legs = new Map();
      // Lighter does not say which of its markets are stocks. Take the ones named like our tickers;
      // a crypto asset that shares a stock's name is caught by the price check in wire().
      // Its Korean stocks carry USD after the name (SAMSUNGUSD).
      const kr = new Set([...rows.values()].filter((r) => r.mkt === 'KR').map((r) => r.s));
      for (const b of (await getJson(`${LIGHTER_REST}/api/v1/orderBooks`)).order_books) {
        if (b.market_type !== 'perp' || b.status !== 'active') continue;
        const plain = b.symbol.endsWith('USD') ? b.symbol.slice(0, -3) : null;
        legs.set(kr.has(plain) ? plain : b.symbol, { sym: String(b.market_id), fundH: 1 });
      }
      return legs;
    }, ({ bySym, open, every }) => {
      const live = new Set([...bySym.keys()].slice(0, 95)); // markets with a top-of-book channel of their own
      const f = open('lighter', LIGHTER_WS, {
        onOpen(ws) {
          ws.send(JSON.stringify({ type: 'subscribe', channel: 'market_stats/all' }));
          for (const id of live) ws.send(JSON.stringify({ type: 'subscribe', channel: `ticker/${id}` }));
        },
        onMessage(m) {
          if (m.ticker) {
            const row = bySym.get(String(m.channel).split(':')[1]);
            if (row) setBook(row, 'lighter', px(m.ticker.b?.price), px(m.ticker.a?.price), m.timestamp);
          } else if (m.market_stats) {
            for (const s of m.market_stats.market_id != null ? [m.market_stats] : Object.values(m.market_stats)) {
              const id = String(s.market_id), row = bySym.get(id);
              if (!row?.lighter) continue;
              set(row, 'lighter', 'ref', px(s.index_price));
              // Percent per hour; current_funding_rate is the running estimate for this hour.
              const rate = s.current_funding_rate ?? s.funding_rate;
              set(row, 'lighter', 'fund', rate == null || rate === '' ? null : Number(rate) / 100);
              if (s.daily_quote_token_volume != null) set(row, 'lighter', 'vol', Math.round(s.daily_quote_token_volume) || null);
              if (!live.has(id) || (row.lighter.bid == null && row.lighter.ask == null)) { // until, or instead of, its own channel
                setBook(row, 'lighter', px(s.best_bid_price), px(s.best_ask_price), null);
              }
            }
          }
        },
      });
      every(() => { if (f.connected) f.ws.send('{"type":"ping"}'); }, 30000); // Lighter closes a connection that sends nothing for two minutes
    });
  }

  function aster() {
    return runVenue('aster', async () => {
      const legs = new Map();
      for (const s of (await getJson(`${ASTER_REST}/fapi/v1/exchangeInfo`)).symbols) {
        if (s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.underlyingSubType?.includes('STOCK')) {
          legs.set(BN_RENAMED[s.baseAsset] || s.baseAsset, { sym: s.symbol }); // it renames the same tickers as Binance
        }
      }
      return legs;
    }, ({ bySym, open, later, every }) => {
      // Aster speaks Binance's futures protocol.
      const subscribe = (ws, stream) => {
        const params = [...bySym.keys()].map((s) => `${s.toLowerCase()}@${stream}`);
        for (let i = 0, id = 1; i < params.length; i += 100, id++) {
          later(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: params.slice(i, i + 100), id }));
          }, (id - 1) * 300);
        }
      };
      const poll = async (path, each) => {
        try {
          for (const x of await getJson(ASTER_REST + path)) { const row = bySym.get(x.symbol); if (row?.aster) each(row, x); }
        } catch (e) {
          log(`aster: ${path} failed:`, e.message);
        }
      };
      open('aster', ASTER_WS, {
        onOpen(ws) {
          subscribe(ws, 'bookTicker');
          poll('/fapi/v1/ticker/bookTicker', (row, t) => setBook(row, 'aster', px(t.bidPrice), px(t.askPrice), t.time)); // a quiet book says nothing
        },
        onMessage(m) {
          const row = m.e === 'bookTicker' && bySym.get(m.s);
          if (row) setBook(row, 'aster', px(m.b), px(m.a), m.T);
        },
      });
      open('asterRef', ASTER_WS, {
        onOpen(ws) { subscribe(ws, 'markPrice@1s'); },
        onMessage(m) {
          const row = m.e === 'markPriceUpdate' && bySym.get(m.s);
          if (!row) return;
          set(row, 'aster', 'ref', px(m.i));
          set(row, 'aster', 'fund', m.r === '' ? null : num(m.r));
          set(row, 'aster', 'fundNext', m.T || null);
        },
      });
      const volume = () => poll('/fapi/v1/ticker/24hr', (row, t) => set(row, 'aster', 'vol', Math.round(Number(t.quoteVolume)) || null));
      const intervals = () => poll('/fapi/v1/fundingInfo', (row, f) => { if (f.fundingIntervalHours) set(row, 'aster', 'fundH', f.fundingIntervalHours); });
      volume(); intervals();
      every(volume, 60e3); every(intervals, 15 * 60e3);
    });
  }

  const ADAPTERS = { okx, bybit, lighter, aster };

  /** Which optional venues to run: a list of ids, or 'all'. The others are disconnected. */
  function setVenues(ids) {
    wanted = ids;
    if (!ready) return; // applied when the tickers are known
    const want = ids === 'all' ? Object.keys(ADAPTERS) : (ids || []).filter((id) => ADAPTERS[id]);
    for (const id of Object.keys(running)) if (!want.includes(id)) { running[id].stop(); delete running[id]; }
    for (const id of want) running[id] ||= ADAPTERS[id]();
    onSnapshot();
  }

  function restartVenues() {
    for (const id of Object.keys(running)) { running[id].stop(); running[id] = ADAPTERS[id](); }
  }

  // ---- the last close (optional) ----------------------------------------------------------------

  // Each US stock's official closing price for the regular session that finished last, for the
  // day's return. From Alpaca's daily history (all US exchanges, adjusted for splits; the free plan
  // gives it once it is 15 minutes old). So a session counts as finished CLOSE_SETTLE_MS after its
  // close; until then the close before it stands.

  /** One request for stock data: to the site's own function ({ url }) or to Alpaca with the key. */
  async function askStocks(siteQuery, alpacaPath) {
    const who = key.url ? 'The site\u2019s stock data service' : 'Alpaca';
    let res;
    try {
      res = await fetch(key.url ? `${key.url}?${siteQuery}` : `${alpacaUrl}/v2/stocks/${alpacaPath}`, {
        headers: key.url ? {} : { 'APCA-API-KEY-ID': key.key, 'APCA-API-SECRET-KEY': key.secret },
        cache: 'no-store',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new Error(`${who} could not be reached`);
    }
    if (!res.ok) throw Object.assign(new Error(`${who} answered HTTP ${res.status}`), { status: res.status });
    try { return await res.json(); } catch { throw new Error(`${who} gave an answer that is not data`); }
  }

  const symbolList = (tickers) => encodeURIComponent(tickers.map(alpacaSymbol).join(','));
  const usTickers = () => [...rows.values()].filter((r) => r.mkt === 'US' && !noSymbol.has(r.s)).map((r) => r.s); // Alpaca has US stocks only

  const closes = new Map(); // ticker -> [{ d: '2026-12-21', c: 141.44 }, ...], oldest first
  let closeDay = null;      // the day whose close is wanted now
  let closesDue = 0;        // when to read the history again

  /** The daily history of one batch. A 400 means some symbol in it is unknown: halve the batch until it is found. */
  async function dailyBars(tickers, start, got) {
    const symbols = symbolList(tickers);
    try {
      for (let page = '', n = 0; n < 5; n++) { // one page holds them all; more only if Alpaca cuts the answer
        const body = await askStocks(`bars=day&symbols=${symbols}`,
          `bars?timeframe=1Day&feed=sip&adjustment=split&limit=10000&start=${start}&symbols=${symbols}${page && `&page_token=${encodeURIComponent(page)}`}`);
        for (const [symbol, bars] of Object.entries(body.bars || {})) {
          (got[symbol] ||= []).push(...bars.filter((b) => b?.t && b.c > 0).map((b) => ({ d: b.t.slice(0, 10), c: b.c })));
        }
        page = body.next_page_token || '';
        if (!page) break;
      }
    } catch (e) {
      if (e.status !== 400) throw e;
      if (tickers.length === 1) {
        noSymbol.add(tickers[0]);
        log(`last close: Alpaca has no symbol for ${tickers[0]}, leaving it out`);
        return;
      }
      const half = tickers.length >> 1;
      await dailyBars(tickers.slice(0, half), start, got);
      await dailyBars(tickers.slice(half), start, got);
    }
  }

  async function loadCloses() {
    const tickers = usTickers();
    const start = new Date(Date.now() - CLOSE_LOOKBACK_MS).toISOString().slice(0, 10);
    const got = {};
    for (let i = 0; i < tickers.length; i += 300) await dailyBars(tickers.slice(i, i + 300), start, got);
    closes.clear();
    for (const t of tickers) { const bars = got[alpacaSymbol(t)]; if (bars?.length) closes.set(t, bars); }
  }

  /** Every half minute: which session closed last, a fresh look at the history when due, and each row's close. */
  async function watchCloses() {
    const now = Date.now();
    const day = lastClose(now - CLOSE_SETTLE_MS)?.day ?? null;
    if (day !== closeDay) { closeDay = day; closesDue = 0; } // a session has just finished: its price is new
    if (now >= closesDue && rows.size) {
      try {
        await loadCloses();
        const have = [...closes.values()].some((bars) => bars.at(-1).d >= closeDay);
        closesDue = now + (have ? CLOSE_POLL_MS : 60e3); // until that day's price is there, look every minute
        if (!close.ok || !have) log(have ? 'last close: Alpaca is answering' : `last close: no price for ${closeDay} yet`);
        close.ok = true;
        close.error = null;
      } catch (e) {
        const denied = e.status === 401 || e.status === 403;
        const message = denied ? `Alpaca rejected the API key (HTTP ${e.status})`
          : e.status === 429 ? 'Alpaca rate limit reached'
          : e.status === 503 && key.url ? 'Closing prices are not set up on this site' : e.message;
        closesDue = now + (denied ? 5 * 60e3 : 60e3);
        if (message !== close.error) log('last close:', message);
        close.ok = false;
        close.error = message;
      }
    }
    for (const row of rows.values()) {
      const bar = closes.get(row.s)?.findLast((b) => b.d <= closeDay);
      set(row, 'cl', 'pc', bar?.c ?? null);
      set(row, 'cl', 'pcd', bar?.d ?? null);
    }
    setTimeout(watchCloses, rows.size ? CLOSE_WATCH_MS : 2000);
  }

  // ---- stock market quotes (optional, on this computer only) ------------------------------------

  // Real quotes for the stocks themselves, handed in by whoever has a source of them: the local
  // server reads a gateway on its computer, the hosted page reads them from that server. The
  // source is told which tickers matter most, hands in one quote per ticker (kept as row.mm and
  // passed on as it is), and reports its own state.
  let quoteSource = null; // () => { up, ever, n, hk, error, hkOpen } once a source is attached

  function attachQuotes(statusFn) { quoteSource = statusFn; onSnapshot(); }

  /** Hand in one ticker's quote. False when the ticker is not on the page (yet). */
  function setQuote(ticker, quote) {
    const row = rows.get(ticker);
    if (!row) return false;
    row.mm = quote;
    dirty.add(ticker);
    return true;
  }

  /** Every quote there is: { ticker: quote }. */
  const quotes = () => Object.fromEntries([...rows.values()].filter((r) => r.mm).map((r) => [r.s, r.mm]));

  /** Every US ticker on the page. */
  const usStocks = () => [...rows.values()].filter((r) => r.mkt === 'US').map((r) => r.s);

  /** The Hong Kong stocks whose stock code is known, with the currency their perps are priced in. */
  const hkStocks = () => [...rows.values()].filter((r) => r.mkt === 'HK' && r.code).map((r) => ({ ticker: r.s, code: r.code, unit: r.unit }));

  /**
   * Hong Kong dollars per US dollar, as Binance's own prices imply. It lists some stocks twice
   * (HK0700 and TENCENT): one index is the price in Hong Kong dollars, the other the same price
   * in USDT. Their ratio is Hong Kong dollars per USDT; times USDT per dollar (the USDC rate)
   * that is the dollar rate. Checked against the day's official rate: within 0.03%.
   * The middle one of those ratios; null when there is no such pair or no USDC rate.
   */
  function hkdRate() {
    const usdt = new Map(), ratios = [];
    for (const r of rows.values()) if (r.mkt === 'HK' && r.code && r.unit === 'USD' && r.bn?.ref) usdt.set(r.code, r.bn.ref);
    for (const r of rows.values()) if (r.unit === 'HKD' && r.bn?.ref && usdt.has(r.code)) ratios.push(r.bn.ref / usdt.get(r.code));
    const perUsdt = ratios.sort((a, b) => a - b)[ratios.length >> 1];
    const rate = perUsdt && fx.bid && fx.ask ? perUsdt * (fx.bid + fx.ask) / 2 : null;
    return rate >= HKD_PER_USD[0] && rate <= HKD_PER_USD[1] ? rate : null;
  }

  // ---- what the page receives -----------------------------------------------------------------

  /** False when an optional venue's price says its ticker stands for some other asset there. */
  function sameAsset(r, leg) {
    const base = r.bn?.ref ?? r.hl?.ref, mine = leg.ref ?? leg.bid ?? leg.ask;
    return base == null || mine == null || Math.abs(mine / base - 1) <= OTHER_ASSET;
  }

  const wire = (r) => {
    const out = {
      s: r.s,
      mkt: r.mkt === 'US' ? undefined : r.mkt, code: r.code || undefined, unit: r.unit === 'HKD' ? 'HKD' : undefined, etf: r.etf || undefined, // only on Hong Kong and Korean stocks
      mm: quoteSource ? r.mm : undefined,
      pc: close.enabled ? r.cl.pc : undefined, pcd: close.enabled ? r.cl.pcd : undefined,
      hl: r.hl && { bid: r.hl.bid, ask: r.hl.ask, ref: r.hl.ref, vol: r.hl.vol, fund: r.hl.fund },
      bn: r.bn && { bid: r.bn.bid, ask: r.bn.ask, ref: r.bn.ref, vol: r.bn.vol, fund: r.bn.fund, fundH: r.bn.fundH, fundNext: r.bn.fundNext },
    };
    for (const id in running) {
      const l = r[id];
      out[id] = l && sameAsset(r, l) ? { bid: l.bid, ask: l.ask, ref: l.ref, vol: l.vol, fund: l.fund, fundH: l.fundH, fundNext: l.fundNext } : null;
    }
    return out;
  };

  let clockCache = { at: 0, session: null, hkOpen: false, hkd: null, kr: 'closed' };
  function clock(now) { // the session clock only needs working out once a second
    if (now - clockCache.at >= 1000) clockCache = { at: now, session: marketSession(now), hkOpen: hkOpen(now), hkd: hkdRate(), kr: krSession(now) };
    return clockCache;
  }

  function status() {
    const now = Date.now();
    const qs = quoteSource?.();
    const up = (id) => VENUE_FEEDS[id].every((n) => feeds[n]?.connected && now - feeds[n].lastMsg < FEED_STALE_MS);
    const listed = (id) => { let n = 0; for (const r of rows.values()) if (r[id] && sameAsset(r, r[id])) n++; return n; };
    return {
      t: now,
      fx: fx.bid && fx.ask ? (fx.bid + fx.ask) / 2 : null,
      // Per venue that is running: is its data arriving, since when has it been switched on, how
      // many of our tickers it lists (n), and for an optional one why its list did not load (error).
      venues: Object.fromEntries(['bn', 'hl', ...Object.keys(running)].map((id) => [id, { up: up(id), since: started, n: listed(id), ...venueNote[id] }])),
      feeds: Object.fromEntries(Object.entries(feeds).map(([k, f]) => [k, { up: f.connected, age: f.lastMsg ? now - f.lastMsg : null }])),
      session: clock(now).session,
      close: { enabled: close.enabled, ok: close.ok, error: close.error }, // the last closing prices
      // Hong Kong: is it trading (the quote source knows, holidays included; otherwise by the clock), and the dollar rate.
      hk: { open: qs?.up && qs.hkOpen != null ? qs.hkOpen : clock(now).hkOpen, rate: clock(now).hkd },
      // Korea: 'regular', 'extended' or 'closed', by the clock and the listed holidays (no quote source covers it).
      kr: clock(now).kr,
      mm: qs ? { up: qs.up, ever: qs.ever, n: qs.n, hk: qs.hk, error: qs.error } : undefined, // the stock market quotes
      error: universeError,
      only: stocksOnly ? 'stocks' : undefined, // this computer follows no venue (see stocksOnly)
    };
  }

  /**
   * Each optional venue's own name for the markets it lists of our tickers: { venue: { up, since,
   * markets: { ticker: { sym, ct } } } }. sym is the venue's name for the perp (Lighter: its market
   * number), ct the shares in one contract where the venue counts in contracts (OKX). Left out, as
   * on the page, where the price says the ticker stands for another asset there. For recorder.mjs,
   * which records those venues' order books and trades; the page does not use it.
   */
  function markets() {
    const st = status();
    const out = {};
    for (const id in running) {
      const list = {};
      for (const r of rows.values()) { const l = r[id]; if (l && sameAsset(r, l)) list[r.s] = { sym: l.sym, ...(l.ct != null && { ct: l.ct }) }; }
      out[id] = { up: st.venues[id].up, since: st.venues[id].since, markets: list };
    }
    return { t: st.t, venues: out };
  }

  /** Everything: status, the list of venues there are, and every row. */
  const snapshot = () => ({ ...status(), venueList: VENUES, rows: [...rows.values()].map(wire) });

  /** Status plus only the rows that changed since the last call. */
  function tick() {
    const changed = [];
    for (const s of dirty) { const r = rows.get(s); if (r) changed.push(wire(r)); }
    dirty.clear();
    return { ...status(), rows: changed };
  }

  (async () => {
    await refreshUniverse();
    if (stocksOnly) {
      pollRates();
    } else {
      startFeeds();
      ready = true;
      setVenues(wanted);
      pollBinanceVolume();
      pollBinanceFundingInfo();
    }
    if (close.enabled) watchCloses();
  })();

  return { snapshot, tick, setVenues, markets, attachQuotes, setQuote, quotes, usStocks, hkStocks, hkdRate };
}
