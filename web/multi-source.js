/* Public cross-exchange context for shortlisting only. Never used as an execution price.
 * Wallex public REST routes are allowlisted by the native bridge on Android.
 */
(() => {
  'use strict';

  const API = 'https://api.wallex.ir';
  const MARKET_TTL_MS = 30_000;
  const SYMBOL_TTL_MS = 15_000;
  const MAX_SYMBOLS_PER_PASS = 4;
  const MAX_CONCURRENT_REQUESTS = 2;
  const REQUEST_TIMEOUT_MS = 6_000;
  const state = new Map();
  const inflight = new Map();
  const dueAt = new Map();
  const requestQueue = [];
  let activeRequests = 0;
  let markets = new Map();
  let marketsAt = 0;
  let marketJob = null;
  let cooldownUntil = 0;
  let lastError = null;
  let lastSuccessAt = 0;

  const symbolPattern = /^[A-Z0-9][A-Z0-9_]{0,23}USDT$/;
  const finite = value => {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const parseTime = value => {
    if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
    if (typeof value === 'string') {
      const n = Number(value);
      if (Number.isFinite(n) && value.trim() !== '') return n > 1e12 ? n : n * 1000;
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };
  const emit = () => {
    try { window.dispatchEvent(new CustomEvent('nobitex:multisource:update')); } catch {}
  };
  const errorWithStatus = (message, status, retryAfter = 0) => {
    const error = new Error(message);
    error.status = status;
    error.retryAfter = retryAfter;
    return error;
  };

  async function transport(path) {
    if (Date.now() < cooldownUntil) throw errorWithStatus('Wallex cooldown active', 429, Math.ceil((cooldownUntil - Date.now()) / 1000));
    const bridge = window.NobitexNativeBridge;
    if (bridge?.serviceOwned) throw new Error('Wallex feed is disabled in isolated background mode');
    if (bridge?.isAndroid && typeof bridge.publicWallex === 'function') {
      return bridge.publicWallex(path, REQUEST_TIMEOUT_MS);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(API + path, {
        method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: controller.signal,
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache, no-store' }
      });
      if (!response.ok) {
        const retryAfter = Math.max(0, Number(response.headers.get('Retry-After')) || 0);
        if (response.status === 429) cooldownUntil = Date.now() + Math.max(15, retryAfter) * 1000;
        throw errorWithStatus('Wallex HTTP ' + response.status, response.status, retryAfter);
      }
      try { return JSON.parse(await response.text()); }
      catch { throw errorWithStatus('Wallex returned invalid JSON', response.status); }
    } finally { clearTimeout(timer); }
  }

  function enqueue(path) {
    return new Promise((resolve, reject) => {
      requestQueue.push({ path, resolve, reject, queuedAt: Date.now() });
      drain();
    });
  }
  function drain() {
    while (activeRequests < MAX_CONCURRENT_REQUESTS && requestQueue.length) {
      const job = requestQueue.shift();
      activeRequests++;
      transport(job.path).then(job.resolve, error => {
        if (error?.status === 429) cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.max(15, Number(error.retryAfter) || 0) * 1000);
        job.reject(error);
      }).finally(() => { activeRequests--; drain(); });
    }
  }

  function normalizeMarkets(payload, now = Date.now()) {
    const symbols = payload?.result?.symbols;
    if (payload?.success !== true || !symbols || typeof symbols !== 'object') throw new Error('Wallex markets payload is invalid');
    const out = new Map();
    for (const [key, row] of Object.entries(symbols)) {
      const symbol = String(row?.symbol || key).toUpperCase();
      if (!symbolPattern.test(symbol) || !symbol.endsWith('USDT')) continue;
      const stats = row?.stats || {};
      const last = finite(stats.lastPrice), bid = finite(stats.bidPrice), ask = finite(stats.askPrice);
      if (!(last > 0) || !(bid > 0) || !(ask >= bid)) continue;
      const spreadBps = ((ask - bid) / ((ask + bid) / 2)) * 10_000;
      out.set(symbol, {
        symbol, lastPrice: last, bestBid: bid, bestAsk: ask,
        volumeQuote24h: finite(stats['24h_quoteVolume']), volumeBase24h: finite(stats['24h_volume']),
        change24h: finite(stats['24h_ch']), bidVolume: finite(stats.bidVolume), askVolume: finite(stats.askVolume),
        lastTradeSide: String(stats.lastTradeSide || '').toUpperCase(),
        spreadBps, observedAt: now, sourceTimestamp: null, timestampQuality: 'request-observed; market snapshot has no exchange event timestamp'
      });
    }
    return out;
  }

  function normalizeBook(payload, now = Date.now()) {
    const root = payload?.result || payload?.data || payload;
    const asksRaw = Array.isArray(root?.ask) ? root.ask : Array.isArray(root?.asks) ? root.asks : [];
    const bidsRaw = Array.isArray(root?.bid) ? root.bid : Array.isArray(root?.bids) ? root.bids : [];
    const clean = rows => rows.slice(0, 20).map(row => {
      const price = finite(row?.price), quantity = finite(row?.quantity ?? row?.amount ?? row?.volume);
      const quote = finite(row?.sum) ?? (price && quantity ? price * quantity : null);
      return price > 0 && quantity > 0 && quote > 0 ? { price, quantity, quote } : null;
    }).filter(Boolean);
    const asks = clean(asksRaw).sort((a,b)=>a.price-b.price), bids = clean(bidsRaw).sort((a,b)=>b.price-a.price);
    if (!asks.length || !bids.length) throw new Error('Wallex order book has no valid two-sided depth');
    const bestAsk = Math.min(...asks.map(x => x.price));
    const bestBid = Math.max(...bids.map(x => x.price));
    if (!(bestAsk >= bestBid && bestBid > 0)) throw new Error('Wallex order book is crossed or invalid');
    const bidDepthQuote = bids.slice(0, 10).reduce((sum, x) => sum + x.quote, 0);
    const askDepthQuote = asks.slice(0, 10).reduce((sum, x) => sum + x.quote, 0);
    const total = bidDepthQuote + askDepthQuote;
    return {
      bestBid, bestAsk, spreadBps: ((bestAsk - bestBid) / ((bestAsk + bestBid) / 2)) * 10_000,
      bidDepthQuote, askDepthQuote, imbalance: total > 0 ? (bidDepthQuote - askDepthQuote) / total : null,
      bidLevels: bids.length, askLevels: asks.length, observedAt: now,
      timestampQuality: 'request-observed; exchange timestamp not supplied by this REST snapshot'
    };
  }

  function normalizeTrades(payload, now = Date.now()) {
    const rows = payload?.result?.latestTrades;
    if (payload?.success !== true || !Array.isArray(rows)) throw new Error('Wallex trades payload is invalid');
    const trades = rows.map(row => {
      const price = finite(row?.price), quantity = finite(row?.quantity), time = parseTime(row?.timestamp);
      const side = typeof row?.isBuyOrder === 'boolean' ? (row.isBuyOrder ? 'buy-reported' : 'sell-reported') : null;
      return price > 0 && quantity > 0 && time ? { price, quantity, quote: price * quantity, time, side } : null;
    }).filter(Boolean).filter(row => row.time <= now + 1000 && now - row.time <= 60_000).sort((a, b) => a.time - b.time);
    const buyQuote = trades.filter(x => x.side === 'buy-reported').reduce((s, x) => s + x.quote, 0);
    const sellQuote = trades.filter(x => x.side === 'sell-reported').reduce((s, x) => s + x.quote, 0);
    const total = buyQuote + sellQuote;
    return {
      trades, count: trades.length, buyQuote, sellQuote,
      buyShare: total > 0 ? buyQuote / total : null,
      reportedFlowDelta: total > 0 ? (buyQuote - sellQuote) / total : null,
      latestTradeAt: trades.at(-1)?.time || 0,
      fresh: trades.length >= 5 && !!trades.at(-1) && now - trades.at(-1).time <= 15_000,
      sideSemantics: 'Wallex isBuyOrder flag; treated as reported order side, not independently verified aggressor classification'
    };
  }

  async function refreshMarkets(force = false) {
    if (!force && markets.size && Date.now() - marketsAt < MARKET_TTL_MS) return markets;
    if (marketJob) return marketJob;
    marketJob = enqueue('/v1/markets').then(payload => {
      const next = normalizeMarkets(payload);
      if (!next.size) throw new Error('Wallex returned no supported USDT markets');
      markets = next; marketsAt = Date.now(); lastSuccessAt = marketsAt; lastError = null; emit();
      return markets;
    }).catch(error => { lastError = String(error?.message || error); emit(); throw error; }).finally(() => { marketJob = null; });
    return marketJob;
  }

  async function pollSymbol(symbol, force = false) {
    symbol = String(symbol || '').toUpperCase();
    if (!symbolPattern.test(symbol)) throw new Error('Invalid cross-exchange symbol');
    const previous = state.get(symbol);
    if (!force && previous && Date.now() - previous.observedAt < SYMBOL_TTL_MS) return previous;
    if (!force && Date.now() < (dueAt.get(symbol) || 0)) return previous || null;
    if (inflight.has(symbol)) return inflight.get(symbol);
    const job = (async () => {
      await refreshMarkets();
      const market = markets.get(symbol) || null;
      if (!market) throw new Error('Symbol is not listed in Wallex USDT spot markets');
      const encoded = encodeURIComponent(symbol);
      const [book, tradePayload] = await Promise.all([
        enqueue('/v1/depth?symbol=' + encoded).then(data => normalizeBook(data)), enqueue('/v1/trades?symbol=' + encoded)
      ]);
      const now = Date.now();
      const trades = normalizeTrades(tradePayload, now);
      const snapshot = {
        source: 'wallex', symbol, market, book, trades,
        lastPrice: trades.trades.at(-1)?.price ?? market.lastPrice, observedAt: now,
        priceDifferencePct: null,
        status: book && trades.fresh ? 'fresh' : 'partial',
        warnings: []
      };
      if (!trades.fresh) snapshot.warnings.push('کمتر از پنج معامله تازه یا معامله جدید در ۱۵ ثانیه اخیر وجود دارد');
      if (market.spreadBps > 40) snapshot.warnings.push('اسپرد والکس بیش از ۰٫۴٪ است');
      state.set(symbol, snapshot); dueAt.set(symbol, now + SYMBOL_TTL_MS); lastSuccessAt = now; lastError = null; emit();
      return snapshot;
    })().catch(error => {
      const now = Date.now();
      dueAt.set(symbol, Math.max(now + SYMBOL_TTL_MS, cooldownUntil));
      lastError = String(error?.message || error);
      const old = state.get(symbol);
      if (old) { old.status = 'stale'; old.warnings = [...(old.warnings || []), lastError].slice(-4); }
      emit();
      throw error;
    }).finally(() => inflight.delete(symbol));
    inflight.set(symbol, job);
    return job;
  }

  async function pollSymbols(symbols = [], options = {}) {
    if (window.NobitexNativeBridge?.serviceOwned) return { skipped: 'isolated-background-mode' };
    if (Date.now() < cooldownUntil) return { skipped: 'cooldown' };
    const unique = [...new Set((Array.isArray(symbols) ? symbols : []).map(x => String(x || '').toUpperCase()).filter(x => symbolPattern.test(x)))].slice(0, MAX_SYMBOLS_PER_PASS);
    if (!unique.length) return { polled: 0, skipped: 'no-candidates' };
    try { await refreshMarkets(!!options.forceMarkets); } catch (error) { return { polled: 0, error: String(error?.message || error) }; }
    const results = await Promise.allSettled(unique.map(symbol => pollSymbol(symbol, !!options.force)));
    return { polled: results.filter(x => x.status === 'fulfilled').length, failed: results.filter(x => x.status === 'rejected').length };
  }

  function get(symbol, localPrice = null) {
    const snapshot = state.get(String(symbol || '').toUpperCase());
    if (!snapshot) return null;
    const now = Date.now(), ageMs = now - snapshot.observedAt;
    const isFresh = snapshot.status === 'fresh' && [snapshot.observedAt,snapshot.book.observedAt,snapshot.trades.latestTradeAt].every(t => t <= now && now-t <= SYMBOL_TTL_MS);
    const result = { ...snapshot, ageMs, isFresh, status: !isFresh && snapshot.status === 'fresh' ? 'stale' : snapshot.status };
    const local = finite(localPrice);
    if (isFresh && local > 0 && result.lastPrice > 0) result.priceDifferencePct = (result.lastPrice / local - 1) * 100;
    return result;
  }

  function report(localPriceFor) {
    const rows = [...state.keys()].map(symbol=>get(symbol,localPriceFor?.(symbol)));
    return {
      source: 'Wallex public REST cross-exchange context', status: marketsAt && Date.now() - marketsAt <= MARKET_TTL_MS * 2 ? 'connected' : 'not-verified',
      marketsCount: markets.size, marketsAt, lastSuccessAt, lastError,
      cooldownUntil, trackedSymbols: rows.length, freshSymbols: rows.filter(x => x.isFresh).length,
      requestQueue: requestQueue.length, activeRequests, symbols: rows.map(x => ({ symbol: x.symbol, observedAt: x.observedAt, status: x.status, trades: x.trades.count, spreadBps: x.book.spreadBps,
        latestTradeAt:x.trades.latestTradeAt, wallexPrice:x.lastPrice, priceDifferencePct:x.priceDifferencePct,
        bidDepthQuote:x.book.bidDepthQuote, askDepthQuote:x.book.askDepthQuote, reportedFlowDelta:x.trades.reportedFlowDelta }))
    };
  }

  window.NobitexMultiSource = Object.freeze({
    refreshMarkets, pollSymbol, pollSymbols, get, report,
    __test: Object.freeze({ normalizeMarkets, normalizeBook, normalizeTrades, parseTime })
  });
})();
