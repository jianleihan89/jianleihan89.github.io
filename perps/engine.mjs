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
//   IEX          optional: a US stock exchange's own top of book and last trade, relayed by
//                Alpaca's free market-data plan. Needs an Alpaca API key; without one this part
//                stays off and the page hides the column.
//
//
// Optional venues, connected only when the page asks for them (setVenues):
//   OKX          stock perps (instCategory 3), USDT: tickers, index-tickers and funding-rate channels
//   Bybit        US stock perps (symbolType stock), USDT: one tickers topic per symbol
//   Lighter      perps named like our tickers, USDC: ticker channels plus market_stats/all
//   Aster        stock perps (underlyingSubType STOCK), USDT: Binance's futures protocol
// They add columns for tickers already on the page; a stock only they list is not added.
//
// Apart from the optional IEX column the "stock" price is each venue's own reference price.
// session.mjs tells the page when the stock market is actually trading.

import { marketSession, iexOpen, lastClose } from './session.mjs';

const HL_DEX = 'xyz';
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const HL_WS = 'wss://api.hyperliquid.xyz/ws';
const BN_REST = 'https://fapi.binance.com';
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
const DIRECT_POLL_MS = 2000;        // 3 requests a round: about 90 a minute of the free plan's 200
const DIRECT_IDLE_POLL_MS = 60000;  // while IEX is closed its quotes do not change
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
const isoMs = (t) => (t ? Date.parse(t.replace(/(\.\d{3})\d+/, '$1')) : null); // times arrive with nanoseconds
const emptyDirect = () => ({ bid: null, ask: null, qt: null, last: null, tt: null, pc: null, pcd: null });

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
 * Start the feeds. Options:
 *   alpaca      where direct stock quotes come from: { key, secret } to ask Alpaca itself,
 *               { url } to ask the website's own function (it holds the key), or null for none
 *   alpacaUrl   override of Alpaca's data host (tests only)
 *   venues      optional venues to start with: a list of ids from VENUES, or 'all'
 *   log         function for progress lines
 *   onSnapshot  called when every row should be sent again (the list of markets changed, or
 *               direct quotes were switched on or off)
 * Returns { snapshot(), tick(), setAlpacaKey(), setVenues() }.
 */
export function startEngine({ alpaca = null, alpacaUrl = ALPACA_DATA, venues = [], log = () => {}, onSnapshot = () => {} } = {}) {
  /**
   * ticker -> { s, hl: null | {coin,bid,ask,t,ref,vol,fund}, bn: null | {sym,bid,ask,t,ref,vol,fund,fundH,fundNext}, dx }
   * plus, for each optional venue that is running and lists the ticker, a leg shaped like bn's
   * under the venue's id.
   * fund = funding rate per interval as a fraction (Hyperliquid: per hour; Binance: per fundH hours),
   * fundNext = time of Binance's next funding payment.
   * dx = {bid,ask,qt,last,tt,pc,pcd}: the IEX quote and last trade with their times, and the
   * stock's last closing price with its day (all null unless direct quotes are switched on).
   */
  const rows = new Map();
  const byHlCoin = new Map();
  const byBnSym = new Map();
  const dirty = new Set();
  const fx = { bid: null, ask: null }; // USDT per 1 USDC
  const feeds = {}; // name -> { connected, lastMsg, ws }
  let universeSig = '';
  let universeError = null;

  const usable = (a) => (a?.url || (a?.key && a?.secret) ? a : null);
  let key = usable(alpaca);
  const direct = { enabled: !!key, ok: false, error: null };
  let directRun = 0; // goes up whenever the key changes, which stops the polling loop of the old key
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
    const [bnInfo, hlMeta, hlCats] = await Promise.all([
      getJson(`${BN_REST}/fapi/v1/exchangeInfo`),
      getJson(HL_INFO, { type: 'meta', dex: HL_DEX }),
      getJson(HL_INFO, { type: 'perpCategories' }).catch(() => []),
    ]);

    const bn = new Map(); // ticker -> symbol
    for (const s of bnInfo.symbols) {
      if (s.status === 'TRADING' && s.contractType === 'TRADIFI_PERPETUAL' && s.underlyingType === 'EQUITY' && s.quoteAsset === 'USDT') {
        bn.set(BN_RENAMED[s.baseAsset] || s.baseAsset, s.symbol);
      }
    }
    const category = new Map(hlCats);
    const hl = new Map(); // ticker -> coin
    for (const u of hlMeta.universe) {
      if (u.isDelisted) continue;
      const ticker = u.name.slice(HL_DEX.length + 1);
      const cat = category.get(u.name);
      if (cat && cat !== 'stocks') continue; // commodities, fx, indices that happen to share a ticker
      if (bn.has(ticker) || HL_ONLY_US.includes(ticker)) hl.set(ticker, u.name);
    }

    const tickers = [...new Set([...bn.keys(), ...hl.keys()])].sort();
    const sig = tickers.map((t) => `${t}:${hl.get(t) || ''}:${bn.get(t) || ''}`).join(',');
    if (sig === universeSig) return false;
    universeSig = sig;

    const old = new Map(rows);
    rows.clear(); byHlCoin.clear(); byBnSym.clear();
    for (const t of tickers) {
      const prev = old.get(t);
      const row = {
        s: t,
        hl: hl.has(t) ? { bid: null, ask: null, ref: null, vol: null, fund: null, ...prev?.hl, coin: hl.get(t) } : null,
        bn: bn.has(t) ? { bid: null, ask: null, ref: null, vol: null, fund: null, fundH: 8, fundNext: null, ...prev?.bn, sym: bn.get(t) } : null,
        dx: prev?.dx ?? emptyDirect(),
      };
      rows.set(t, row);
      if (row.hl) byHlCoin.set(row.hl.coin, row);
      if (row.bn) byBnSym.set(row.bn.sym, row);
    }
    log(`universe: ${rows.size} tickers — ${byHlCoin.size} on Hyperliquid, ${byBnSym.size} on Binance, ${[...rows.values()].filter((r) => r.hl && r.bn).length} on both`);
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
          legs.set(i.ctValCcy, { sym: i.instId, idx: i.uly || i.instFamily });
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
      let cursor = '';
      do {
        const page = (await getJson(`${BYBIT_REST}/v5/market/instruments-info?category=linear&limit=1000${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).result;
        for (const i of page.list) {
          if (i.symbolType === 'stock' && i.marketRegion === 'US' && i.status === 'Trading' && i.quoteCoin === 'USDT' && i.underlyingTicker) {
            legs.set(i.underlyingTicker.replace('.', ''), { sym: i.symbol, fundH: i.fundingInterval ? i.fundingInterval / 60 : 8 }); // BRK.B is BRKB here
          }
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
      for (const b of (await getJson(`${LIGHTER_REST}/api/v1/orderBooks`)).order_books) {
        if (b.market_type === 'perp' && b.status === 'active') legs.set(b.symbol, { sym: String(b.market_id), fundH: 1 });
      }
      return legs;
    }, ({ bySym, open }) => {
      const live = new Set([...bySym.keys()].slice(0, 95)); // markets with a top-of-book channel of their own
      open('lighter', LIGHTER_WS, {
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

  // ---- direct stock quotes (optional) ---------------------------------------------------------

  /** One request for stock data: to the site's own function ({ url }) or to Alpaca with the key. */
  async function askStocks(siteQuery, alpacaPath) {
    const from = key;
    if (!from) throw new Error('direct quotes are off');
    const who = from.url ? 'The site\u2019s quote service' : 'Alpaca';
    let res;
    try {
      res = await fetch(from.url ? `${from.url}?${siteQuery}` : `${alpacaUrl}/v2/stocks/${alpacaPath}`, {
        headers: from.url ? {} : { 'APCA-API-KEY-ID': from.key, 'APCA-API-SECRET-KEY': from.secret },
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
  const alpacaSnapshots = (tickers) => askStocks(`symbols=${symbolList(tickers)}`, `snapshots?feed=iex&symbols=${symbolList(tickers)}`);

  /** Fetch one batch. A 400 means some symbol in it is unknown: halve the batch until it is found. */
  async function loadDirect(tickers, run) {
    let snaps;
    try {
      snaps = await alpacaSnapshots(tickers);
    } catch (e) {
      if (e.status !== 400) throw e;
      if (tickers.length === 1) {
        noSymbol.add(tickers[0]);
        log(`direct quotes: Alpaca has no symbol for ${tickers[0]}, leaving it out`);
        return;
      }
      const half = tickers.length >> 1;
      await loadDirect(tickers.slice(0, half), run);
      await loadDirect(tickers.slice(half), run);
      return;
    }
    if (run !== directRun) return; // the key changed while this was on its way
    for (const ticker of tickers) {
      const row = rows.get(ticker), snap = snaps[alpacaSymbol(ticker)];
      if (!row || !snap) continue;
      const q = snap.latestQuote, t = snap.latestTrade;
      set(row, 'dx', 'bid', q?.bp > 0 ? q.bp : null); // 0 means nobody is bidding
      set(row, 'dx', 'ask', q?.ap > 0 ? q.ap : null);
      set(row, 'dx', 'qt', isoMs(q?.t));
      set(row, 'dx', 'last', t?.p ?? null);
      set(row, 'dx', 'tt', isoMs(t?.t));
    }
  }

  async function pollDirect(run) {
    if (run !== directRun) return;
    let delay = iexOpen() ? DIRECT_POLL_MS : DIRECT_IDLE_POLL_MS;
    try {
      const tickers = [...rows.keys()].filter((t) => !noSymbol.has(t));
      const batch = key?.url ? 300 : 100; // the site's function takes the whole list in one request
      for (let i = 0; i < tickers.length; i += batch) await loadDirect(tickers.slice(i, i + batch), run);
      if (run !== directRun) return;
      if (tickers.length && !direct.ok) log('direct quotes: IEX via Alpaca is answering');
      if (!tickers.length) delay = DIRECT_POLL_MS; // the list of markets is still loading
      direct.ok = tickers.length > 0;
      direct.error = null;
    } catch (e) {
      if (run !== directRun) return;
      const denied = e.status === 401 || e.status === 403;
      const message = denied ? `Alpaca rejected the API key (HTTP ${e.status})`
        : e.status === 429 ? 'Alpaca rate limit reached'
        : e.status === 503 && key?.url ? 'Stock quotes are not set up on this site' : e.message;
      if (message !== direct.error) log('direct quotes:', message);
      direct.ok = false;
      direct.error = message;
      delay = denied ? 5 * 60e3 : 30e3;
    }
    setTimeout(() => pollDirect(run), delay);
  }

  // ---- the last close (comes with the direct quotes) ------------------------------------------

  // Each stock's official closing price for the regular session that finished last, from Alpaca's
  // daily history (all US exchanges, adjusted for splits; the free plan gives it once it is 15
  // minutes old). So a session counts as finished CLOSE_SETTLE_MS after its close; until then the
  // close before it stands.
  const closes = new Map(); // ticker -> [{ d: '2026-12-21', c: 141.44 }, ...], oldest first
  let closeDay = null;      // the day whose close is wanted now
  let closesDue = 0;        // when to read the history again
  let closesError = null;

  async function loadCloses(run) {
    const tickers = [...rows.keys()].filter((t) => !noSymbol.has(t));
    const start = new Date(Date.now() - CLOSE_LOOKBACK_MS).toISOString().slice(0, 10);
    const got = {};
    for (let i = 0; i < tickers.length; i += 300) {
      const symbols = symbolList(tickers.slice(i, i + 300));
      for (let page = '', n = 0; n < 5; n++) { // one page holds them all; more only if Alpaca cuts the answer
        const body = await askStocks(`bars=day&symbols=${symbols}`,
          `bars?timeframe=1Day&feed=sip&adjustment=split&limit=10000&start=${start}&symbols=${symbols}${page && `&page_token=${encodeURIComponent(page)}`}`);
        for (const [symbol, bars] of Object.entries(body.bars || {})) {
          (got[symbol] ||= []).push(...bars.filter((b) => b?.t && b.c > 0).map((b) => ({ d: b.t.slice(0, 10), c: b.c })));
        }
        page = body.next_page_token || '';
        if (!page) break;
      }
    }
    if (run !== directRun) return;
    closes.clear();
    for (const t of tickers) { const bars = got[alpacaSymbol(t)]; if (bars?.length) closes.set(t, bars); }
  }

  /** Every half minute: which session closed last, a fresh look at the history when due, and each row's close. */
  async function watchCloses(run) {
    if (run !== directRun) return;
    const now = Date.now();
    const day = lastClose(now - CLOSE_SETTLE_MS)?.day ?? null;
    if (day !== closeDay) { closeDay = day; closesDue = 0; } // a session has just finished: its price is new
    if (now >= closesDue && rows.size) {
      try {
        await loadCloses(run);
        if (run !== directRun) return;
        const have = [...closes.values()].some((bars) => bars.at(-1).d >= closeDay);
        closesDue = now + (have ? CLOSE_POLL_MS : 60e3); // until that day's price is there, look every minute
        if (closesError || !have) log(have ? 'last close: answering again' : `last close: no price for ${closeDay} yet`);
        closesError = null;
      } catch (e) {
        if (run !== directRun) return;
        closesDue = now + 60e3;
        if (e.message !== closesError) log('last close:', e.message);
        closesError = e.message;
      }
    }
    for (const row of rows.values()) {
      const bar = closes.get(row.s)?.findLast((b) => b.d <= closeDay);
      set(row, 'dx', 'pc', bar?.c ?? null);
      set(row, 'dx', 'pcd', bar?.d ?? null);
    }
    setTimeout(() => watchCloses(run), rows.size ? CLOSE_WATCH_MS : DIRECT_POLL_MS);
  }

  /** Switch direct quotes on with { key, secret } or { url }, or off with null. */
  function setAlpacaKey(next) {
    key = usable(next);
    directRun++;
    direct.enabled = !!key; direct.ok = false; direct.error = null;
    noSymbol.clear();
    closes.clear(); closeDay = null; closesDue = 0; closesError = null;
    for (const row of rows.values()) row.dx = emptyDirect();
    if (key) { pollDirect(directRun); watchCloses(directRun); }
    onSnapshot();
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
      hl: r.hl && { bid: r.hl.bid, ask: r.hl.ask, ref: r.hl.ref, vol: r.hl.vol, fund: r.hl.fund },
      bn: r.bn && { bid: r.bn.bid, ask: r.bn.ask, ref: r.bn.ref, vol: r.bn.vol, fund: r.bn.fund, fundH: r.bn.fundH, fundNext: r.bn.fundNext },
      dx: direct.enabled ? { ...r.dx } : undefined,
    };
    for (const id in running) {
      const l = r[id];
      out[id] = l && sameAsset(r, l) ? { bid: l.bid, ask: l.ask, ref: l.ref, vol: l.vol, fund: l.fund, fundH: l.fundH, fundNext: l.fundNext } : null;
    }
    return out;
  };

  let clockCache = { at: 0, session: null, iexOpen: false };
  function clock(now) { // the session clock only needs working out once a second
    if (now - clockCache.at >= 1000) clockCache = { at: now, session: marketSession(now), iexOpen: iexOpen(now) };
    return clockCache;
  }

  function status() {
    const now = Date.now();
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
      direct: { enabled: direct.enabled, open: clock(now).iexOpen, ok: direct.ok, error: direct.error },
      error: universeError,
    };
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
    startFeeds();
    ready = true;
    setVenues(wanted);
    pollBinanceVolume();
    pollBinanceFundingInfo();
    if (direct.enabled) { pollDirect(directRun); watchCloses(directRun); }
  })();

  return { snapshot, tick, setAlpacaKey, setVenues };
}
