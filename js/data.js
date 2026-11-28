// KRONOS·AU — market data layer.
// Free, keyless, CORS-friendly feed: Binance PAXG/USDT (PAX Gold = 1 troy oz of LBMA gold),
// which tracks spot XAUUSD closely. A user-set offset aligns it with their own MT5 broker quote.
const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const TF = { '15m': 9e5, '1h': 36e5, '4h': 144e5 };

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
  const raw = await get(`/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`);
  return raw.map(k => ({ t: k[0], o: +k[1] + offset, h: +k[2] + offset, l: +k[3] + offset, c: +k[4] + offset, v: +k[5], ct: k[6] }));
}

export async function price(symbol, offset = 0) {
  const r = await get(`/api/v3/ticker/price?symbol=${symbol}`);
  return +r.price + offset;
}

export async function loadMarket(offset = 0) {
  const [m15, h1, h4, eur] = await Promise.all([
    klines('PAXGUSDT', '15m', 1000, offset),
    klines('PAXGUSDT', '1h', 1000, offset),
    klines('PAXGUSDT', '4h', 500, offset),
    klines('EURUSDT', '1h', 100).catch(() => null), // USD-strength proxy (EUR up ⇒ USD down ⇒ gold-supportive)
  ]);
  return { m15, h1, h4, eur, demo: false };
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
  return { m15: m15.slice(-1000), h1: agg(TF['1h']).slice(-1000), h4: agg(TF['4h']), eur: null, demo: true };
}

export { TF };
