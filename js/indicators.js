// KRONOS·AU — technical indicator library (pure functions on number arrays)
export const sma = (src, p) => src.map((_, i) => i < p - 1 ? NaN : src.slice(i - p + 1, i + 1).reduce((a, b) => a + b, 0) / p);

export function ema(src, p) {
  const k = 2 / (p + 1), out = new Array(src.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (i === p - 1) prev = src.slice(0, p).reduce((a, b) => a + b, 0) / p;
    else if (i >= p) prev = src[i] * k + prev * (1 - k);
    out[i] = i >= p - 1 ? prev : NaN;
  }
  return out;
}

function rma(src, p) { // Wilder smoothing
  const out = new Array(src.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (i === p - 1) prev = src.slice(0, p).reduce((a, b) => a + b, 0) / p;
    else if (i >= p) prev = (prev * (p - 1) + src[i]) / p;
    if (i >= p - 1) out[i] = prev;
  }
  return out;
}

export function rsi(close, p = 14) {
  const g = [0], l = [0];
  for (let i = 1; i < close.length; i++) { const d = close[i] - close[i - 1]; g.push(Math.max(d, 0)); l.push(Math.max(-d, 0)); }
  const ag = rma(g, p), al = rma(l, p);
  return ag.map((v, i) => i < p ? NaN : al[i] === 0 ? 100 : 100 - 100 / (1 + v / al[i]));
}

export function macd(close, f = 12, s = 26, sig = 9) {
  const ef = ema(close, f), es = ema(close, s);
  const line = close.map((_, i) => ef[i] - es[i]);
  const start = line.findIndex(v => !isNaN(v));
  const sigLine = new Array(close.length).fill(NaN);
  const e = ema(line.slice(start), sig);
  e.forEach((v, j) => sigLine[start + j] = v);
  return { line, signal: sigLine, hist: line.map((v, i) => v - sigLine[i]) };
}

export function trueRange(c) {
  return c.map((b, i) => i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - c[i - 1].c), Math.abs(b.l - c[i - 1].c)));
}
export const atr = (c, p = 14) => rma(trueRange(c), p);

export function adx(c, p = 14) {
  const pdm = [0], ndm = [0];
  for (let i = 1; i < c.length; i++) {
    const up = c[i].h - c[i - 1].h, dn = c[i - 1].l - c[i].l;
    pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0);
  }
  const tr = rma(trueRange(c), p), sp = rma(pdm, p), sn = rma(ndm, p);
  const pdi = sp.map((v, i) => 100 * v / tr[i]), ndi = sn.map((v, i) => 100 * v / tr[i]);
  const dx = pdi.map((v, i) => { const s = v + ndi[i]; return s === 0 ? 0 : 100 * Math.abs(v - ndi[i]) / s; });
  const start = dx.findIndex(v => !isNaN(v));
  const out = new Array(c.length).fill(NaN);
  rma(dx.slice(start), p).forEach((v, j) => out[start + j] = v);
  return { adx: out, pdi, ndi };
}

export function bollinger(close, p = 20, k = 2) {
  const mid = sma(close, p);
  const sd = close.map((_, i) => i < p - 1 ? NaN : Math.sqrt(close.slice(i - p + 1, i + 1).reduce((a, v) => a + (v - mid[i]) ** 2, 0) / p));
  return { mid, upper: mid.map((m, i) => m + k * sd[i]), lower: mid.map((m, i) => m - k * sd[i]) };
}

export function heikinAshi(c) {
  const out = [];
  c.forEach((b, i) => {
    const hc = (b.o + b.h + b.l + b.c) / 4;
    const ho = i === 0 ? (b.o + b.c) / 2 : (out[i - 1].o + out[i - 1].c) / 2;
    out.push({ o: ho, c: hc, h: Math.max(b.h, ho, hc), l: Math.min(b.l, ho, hc) });
  });
  return out;
}

// Fractal swing points: a high with `n` lower highs on each side
export function swings(c, n = 3) {
  const highs = [], lows = [];
  for (let i = n; i < c.length - n; i++) {
    let hi = true, lo = true;
    for (let j = 1; j <= n; j++) {
      if (c[i].h <= c[i - j].h || c[i].h < c[i + j].h) hi = false;
      if (c[i].l >= c[i - j].l || c[i].l > c[i + j].l) lo = false;
    }
    if (hi) highs.push({ i, p: c[i].h, t: c[i].t });
    if (lo) lows.push({ i, p: c[i].l, t: c[i].t });
  }
  return { highs, lows };
}

// Classic floor pivots from the previous UTC day's H/L/C
export function dailyPivots(c) {
  const day = t => Math.floor(t / 864e5);
  const today = day(c[c.length - 1].t);
  const prev = c.filter(b => day(b.t) === today - 1);
  if (!prev.length) return null;
  const H = Math.max(...prev.map(b => b.h)), L = Math.min(...prev.map(b => b.l)), C = prev[prev.length - 1].c;
  const P = (H + L + C) / 3;
  return { P, R1: 2 * P - L, S1: 2 * P - H, R2: P + (H - L), S2: P - (H - L), PDH: H, PDL: L };
}
