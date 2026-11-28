// KRONOS·AU — market data layer. Two live sources:
//  • 'mt5'  — your own broker's XAUUSD candles via bridge/mt5_bridge.py (exact MT5 chart)
//  • 'paxg' — free, keyless Binance PAXG/USDT (PAX Gold = 1 oz LBMA gold), tracks spot XAUUSD closely;
//             a user-set offset aligns it with the broker quote.
const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const TF = { '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5 };
const M5_BARS = 5000; // ≈17 days of 5m history (bridge cap) — only fetched when the 5m entry mode is on

let hostIdx = 0;
async function get(path) {
  let lastErr;
  for (let k = 0; k < HOSTS.length; k++) {
    const h = HOSTS[(hostIdx + k) % HOSTS.length];
    try {
      const r = await fetch(h + path, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      hostIdx = (hostIdx + k) % HOSTS.length;
      return await r.json();
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

export async function klines(symbol, interval, limit = 500, offset = 0) {
  // Binance caps one request at 1000 bars, so page backwards for longer histories
  let out = [], end = '';
  while (out.length < limit) {
    const n = Math.min(1000, limit - out.length);
    const raw = await get(`/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${n}${end}`);
    if (!raw.length) break;
    out = raw.map(k => ({ t: k[0], o: +k[1] + offset, h: +k[2] + offset, l: +k[3] + offset, c: +k[4] + offset, v: +k[5], ct: k[6] })).concat(out);
    if (raw.length < n) break;
    end = `&endTime=${raw[0][0] - 1}`;
  }
  return out;
}

export async function price(symbol, offset = 0) {
  const r = await get(`/api/v3/ticker/price?symbol=${symbol}`);
  return +r.price + offset;
}

// ---- MT5 bridge ----
export const bridgeBase = cfg => (cfg.bridgeUrl || location.origin).replace(/\/$/, '');
async function bridge(cfg, path) {
  const r = await fetch(bridgeBase(cfg) + path, { cache: 'no-store' });
  if (!r.ok) throw new Error('MT5 bridge HTTP ' + r.status);
  const j = await r.json();
  if (j && j.error) throw new Error('MT5: ' + j.error);
  return j;
}
const mt5Bars = (cfg, tf, n, sym) => bridge(cfg, `/api/klines?tf=${tf}&count=${n}${sym ? '&symbol=' + encodeURIComponent(sym) : ''}`)
  .then(a => a.map(k => ({ t: k[0], o: k[1], h: k[2], l: k[3], c: k[4], v: k[5] })));
export const pingBridge = cfg => bridge(cfg, '/api/ping');
// Economic calendar + gold headlines (fetched by the bridge; used by the AI tab when it can't search the web)
export const marketNews = cfg => bridge(cfg, '/api/news');

// ---- MT5 order execution (bridge started with --trade). Same-origin only: open the app from the bridge. ----
async function tradeCall(cfg, path, body) {
  const r = await fetch(bridgeBase(cfg) + path, {
    method: body ? 'POST' : 'GET', cache: 'no-store', body: body ? JSON.stringify(body) : undefined,
    headers: { 'Content-Type': 'application/json', 'X-Kronos-Token': cfg.tradeToken || '' },
  });
  const j = await r.json().catch(() => ({ error: 'MT5 bridge HTTP ' + r.status }));
  if (!r.ok || j.error) throw new Error(j.error || 'MT5 bridge HTTP ' + r.status);
  return j;
}
export const trade = {
  token: cfg => bridge(cfg, '/api/trade/token'),          // only answers a page opened at http://localhost
  status: cfg => tradeCall(cfg, '/api/trade/status'),
  order: (cfg, o) => tradeCall(cfg, '/api/trade/order', o),
  close: (cfg, id) => tradeCall(cfg, '/api/trade/close', { id }),
};

export async function loadMarket(cfg) {
  const want5 = cfg.entryTf === 'm5';
  if (cfg.source === 'mt5') {
    const [m5, m15, h1, h4, eur] = await Promise.all([
      want5 ? mt5Bars(cfg, 'M5', M5_BARS) : null,
      mt5Bars(cfg, 'M15', 2000), mt5Bars(cfg, 'H1', 1000), mt5Bars(cfg, 'H4', 500),
      mt5Bars(cfg, 'H1', 100, cfg.eurSymbol || 'EURUSD').catch(() => null),
    ]);
    return { m5, m15, h1, h4, eur, demo: false, source: 'MT5 · ' + (cfg.symbolLabel || 'broker feed') };
  }
  const off = cfg.offset || 0;
  const [m5, m15, h1, h4, eur] = await Promise.all([
    want5 ? klines('PAXGUSDT', '5m', M5_BARS, off) : null,
    klines('PAXGUSDT', '15m', 2000, off),
    klines('PAXGUSDT', '1h', 1000, off),
    klines('PAXGUSDT', '4h', 500, off),
    klines('EURUSDT', '1h', 100).catch(() => null), // USD-strength proxy (EUR up ⇒ USD down ⇒ gold-supportive)
  ]);
  return { m5, m15, h1, h4, eur, demo: false, source: off ? 'PAXG · broker-aligned' : 'PAXG spot feed' };
}

export async function livePrice(cfg) {
  if (cfg.source === 'mt5') { const p = await bridge(cfg, '/api/price'); return p.bid; }
  return price('PAXGUSDT', cfg.offset || 0);
}

// Synthetic market (clearly labelled DEMO) used when the live feed is unreachable.
export function demoMarket(seed = 7, base = 4150) {
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const now = Math.floor(Date.now() / TF['15m']) * TF['15m'];
  const n = 4000, m15 = [];
  let p = base, drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 150 === 0) drift = (rnd() - 0.5) * 0.9;
    const o = p, vol = 2.2 + rnd() * 2;
    const c = o + drift + (rnd() - 0.5) * vol * 2;
    const h = Math.max(o, c) + rnd() * vol, l = Math.min(o, c) - rnd() * vol;
    m15.push({ t: now - (n - 1 - i) * TF['15m'], o, h, l, c, v: 100 + rnd() * 50 });
    p = c;
  }
  const agg = (ms) => {
    const out = [];
    for (const b of m15) {
      const t = Math.floor(b.t / ms) * ms, last = out[out.length - 1];
      if (last && last.t === t) { last.h = Math.max(last.h, b.h); last.l = Math.min(last.l, b.l); last.c = b.c; last.v += b.v; }
      else out.push({ ...b, t });
    }
    return out;
  };
  // 5m bars: split each 15m bar into 3 sub-bars whose combined OHLC equals the parent exactly
  const m5 = [];
  for (const b of m15.slice(-Math.ceil(M5_BARS / 3))) {
    const p = [b.o, b.l + rnd() * (b.h - b.l), b.l + rnd() * (b.h - b.l), b.c];
    const kh = Math.floor(rnd() * 3), kl = Math.floor(rnd() * 3);
    for (let k = 0; k < 3; k++) {
      const o = p[k], c = p[k + 1];
      m5.push({ t: b.t + k * TF['5m'], o, c, h: k === kh ? b.h : Math.max(o, c), l: k === kl ? b.l : Math.min(o, c), v: b.v / 3 });
    }
  }
  return { m5, m15: m15.slice(-2000), h1: agg(TF['1h']).slice(-1000), h4: agg(TF['4h']), eur: null, demo: true, source: 'DEMO · feed offline' };
}

export { TF };
