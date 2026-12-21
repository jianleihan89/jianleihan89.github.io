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
// Apart from the optional IEX column the "stock" price is each venue's own reference price.
// session.mjs tells the page when the stock market is actually trading.

import { marketSession, iexOpen } from './session.mjs';

const HL_DEX = 'xyz';
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const HL_WS = 'wss://api.hyperliquid.xyz/ws';
const BN_REST = 'https://fapi.binance.com';
const BN_WS_BOOK = 'wss://fstream.binance.com/public/ws';
const BN_WS_MARK = 'wss://fstream.binance.com/market/ws/!markPrice@arr@1s';
const FX_WS = 'wss://stream.binance.com:9443/ws/usdcusdt@bookTicker';
const ALPACA_DATA = 'https://data.alpaca.markets';
const DIRECT_POLL_MS = 2000;        // 3 requests a round: about 90 a minute of the free plan's 200
const DIRECT_IDLE_POLL_MS = 60000;  // while IEX is closed its quotes do not change

// Which tickers are US stocks comes from Binance (it tags US equities separately from HK/KR/TW).
// Hyperliquid's "stocks" category mixes US and non-US names, so Hyperliquid-only tickers are
// included only if listed here.
const HL_ONLY_US = ['CVX', 'ICE', 'TLT', 'KRE', 'MAGS', 'WULF'];

// Binance adds an X to a stock's ticker when a crypto asset already uses the plain one (STX is
// Stacks there, so Seagate is listed as STXX). Map those back to the real stock ticker, which is
// what Hyperliquid and the stock exchange use. Found by matching prices; SNXX, LRCX and BX are
// real tickers and stay as they are.
const BN_RENAMED = { STXX: 'STX', BBX: 'BB', QNTX: 'QNT', USDEX: 'USDE' };

const num = (v) => (v == null ? null : Number(v));
const alpacaSymbol = (ticker) => ({ BRKB: 'BRK.B' })[ticker] || ticker;
const isoMs = (t) => (t ? Date.parse(t.replace(/(\.\d{3})\d+/, '$1')) : null); // times arrive with nanoseconds
const emptyDirect = () => ({ bid: null, ask: null, qt: null, last: null, tt: null });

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
 *   log         function for progress lines
 *   onSnapshot  called when every row should be sent again (the list of markets changed, or
 *               direct quotes were switched on or off)
 * Returns { snapshot(), tick(), setAlpacaKey() }.
 */
export function startEngine({ alpaca = null, alpacaUrl = ALPACA_DATA, log = () => {}, onSnapshot = () => {} } = {}) {
  /**
   * ticker -> { s, hl: null | {coin,bid,ask,t,ref,vol,fund}, bn: null | {sym,bid,ask,t,ref,vol,fund,fundH,fundNext}, dx }
   * fund = funding rate per interval as a fraction (Hyperliquid: per hour; Binance: per fundH hours),
   * fundNext = time of Binance's next funding payment.
   * dx = {bid,ask,qt,last,tt}: the IEX quote and last trade with their times (all null unless
   * direct quotes are switched on).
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
    if (row[venue][field] === value) return;
    row[venue][field] = value;
    dirty.add(row.s);
  }

  /** Best bid/ask with the exchange's timestamp; ignores data older than what is already held. */
  function setBook(row, venue, bid, ask, t) {
    const leg = row[venue];
    if (leg.t != null && t != null && t < leg.t) return;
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
    let backoff = 1000;

    const retry = () => { setTimeout(open, backoff); backoff = Math.min(backoff * 2, 15000); };
    const drop = (why) => {
      const ws = st.ws;
      if (!ws) return;
      log(`${name}: ${why}, reconnecting`);
      st.ws = null; st.connected = false;
      try { ws.close(); } catch { /* already gone */ }
      retry();
    };
    function open() {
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
    setInterval(() => { if (st.connected && Date.now() - st.lastMsg > idleMs) drop('went quiet'); }, 5000);
    st.restart = () => drop('universe changed');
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

  // ---- direct stock quotes (optional) ---------------------------------------------------------

  async function alpacaSnapshots(tickers) {
    const from = key;
    if (!from) throw new Error('direct quotes are off');
    const symbols = encodeURIComponent(tickers.map(alpacaSymbol).join(','));
    const who = from.url ? 'The site\u2019s quote service' : 'Alpaca';
    let res;
    try {
      res = await fetch(from.url ? `${from.url}?symbols=${symbols}` : `${alpacaUrl}/v2/stocks/snapshots?feed=iex&symbols=${symbols}`, {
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

  /** Switch direct quotes on with { key, secret } or { url }, or off with null. */
  function setAlpacaKey(next) {
    key = usable(next);
    directRun++;
    direct.enabled = !!key; direct.ok = false; direct.error = null;
    noSymbol.clear();
    for (const row of rows.values()) row.dx = emptyDirect();
    if (key) pollDirect(directRun);
    onSnapshot();
  }

  // ---- what the page receives -----------------------------------------------------------------

  const wire = (r) => ({
    s: r.s,
    hl: r.hl && { bid: r.hl.bid, ask: r.hl.ask, ref: r.hl.ref, vol: r.hl.vol, fund: r.hl.fund },
    bn: r.bn && { bid: r.bn.bid, ask: r.bn.ask, ref: r.bn.ref, vol: r.bn.vol, fund: r.bn.fund, fundH: r.bn.fundH, fundNext: r.bn.fundNext },
    dx: direct.enabled ? { ...r.dx } : undefined,
  });

  let clockCache = { at: 0, session: null, iexOpen: false };
  function clock(now) { // the session clock only needs working out once a second
    if (now - clockCache.at >= 1000) clockCache = { at: now, session: marketSession(now), iexOpen: iexOpen(now) };
    return clockCache;
  }

  function status() {
    const now = Date.now();
    return {
      t: now,
      fx: fx.bid && fx.ask ? (fx.bid + fx.ask) / 2 : null,
      feeds: Object.fromEntries(Object.entries(feeds).map(([k, f]) => [k, { up: f.connected, age: f.lastMsg ? now - f.lastMsg : null }])),
      session: clock(now).session,
      direct: { enabled: direct.enabled, open: clock(now).iexOpen, ok: direct.ok, error: direct.error },
      error: universeError,
    };
  }

  /** Everything: status plus every row. */
  const snapshot = () => ({ ...status(), rows: [...rows.values()].map(wire) });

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
    pollBinanceVolume();
    pollBinanceFundingInfo();
    if (direct.enabled) pollDirect(directRun);
  })();

  return { snapshot, tick, setAlpacaKey };
}
