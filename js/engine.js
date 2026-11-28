// KRONOS·AU — signal engine: multi-timeframe confluence scoring + ATR/structure risk model.
import * as I from './indicators.js';

export const PIP = 0.10;                    // XAUUSD: 1 pip = $0.10
export const pips = d => Math.round(d / PIP);
const clamp = (v, a = -1, b = 1) => Math.max(a, Math.min(b, v));
const last = a => a[a.length - 1];

export const DEFAULTS = {
  minScore: 45,      // |confluence| needed to fire (0-100)
  rr: [1, 2, 3],     // TP1/TP2/TP3 as multiples of risk
  slMinAtr: 1.0, slMaxAtr: 3.0, slBufAtr: 0.3,
  maxBars: 96,       // close after 24h (96 × 15m) if nothing hit
  avoidRollover: true,
};

function prep(c) {
  const close = c.map(b => b.c);
  return {
    c, close,
    e20: I.ema(close, 20), e50: I.ema(close, 50), e200: I.ema(close, 200),
    rsi: I.rsi(close), macd: I.macd(close), atr: I.atr(c), adx: I.adx(c),
    ha: I.heikinAshi(c), bb: I.bollinger(close),
  };
}

export function precompute(mkt) {
  return { m15: prep(mkt.m15), h1: prep(mkt.h1), h4: prep(mkt.h4), eur: mkt.eur, demo: mkt.demo };
}

// Index of the last bar of `tf` (period ms) that is fully CLOSED at time `t` (no look-ahead).
function closedIdx(bars, t, ms) {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m].t + ms <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}

function tfScore(d, i) {
  const px = d.close[i], e20 = d.e20[i], e50 = d.e50[i], e200 = d.e200[i];
  if ([e20, e50, e200, d.rsi[i], d.macd.hist[i - 1], d.adx.adx[i]].some(isNaN)) return null;
  const parts = [];
  // Trend structure
  let trend = 0;
  trend += px > e200 ? 0.35 : -0.35;
  trend += e20 > e50 ? 0.35 : -0.35;
  trend += e50 > e200 ? 0.3 : -0.3;
  // Momentum
  const h = d.macd.hist[i], hp = d.macd.hist[i - 1];
  let mom = (h > 0 ? 0.6 : -0.6) + (h > hp ? 0.4 : -0.4);
  // RSI (penalise exhaustion)
  const r = d.rsi[i];
  let rs = clamp((r - 50) / 20);
  if (r > 72) rs -= 0.8; if (r < 28) rs += 0.8;
  // Heikin Ashi colour of last 2 bars
  const ha = d.ha, bull = k => ha[k].c > ha[k].o;
  const haS = (bull(i) ? 0.6 : -0.6) + (bull(i - 1) ? 0.4 : -0.4);
  // Trend strength
  const a = d.adx.adx[i], mult = a < 15 ? 0.55 : a < 20 ? 0.75 : a < 25 ? 0.9 : 1;
  const di = d.adx.pdi[i] > d.adx.ndi[i] ? 1 : -1;
  const raw = (0.35 * trend + 0.3 * mom + 0.15 * clamp(rs) + 0.2 * haS) * mult;
  parts.push({ trend, mom, rsi: r, ha: haS, adx: a, di });
  return { score: raw, px, e20, e50, e200, rsi: r, adx: a, hist: h, haBull: bull(i), haBullPrev: bull(i - 1), atr: d.atr[i], parts: parts[0] };
}

export function session(t) {
  const h = new Date(t).getUTCHours();
  if (h >= 12 && h < 16) return { name: 'London / NY overlap', q: 1 };
  if (h >= 7 && h < 12) return { name: 'London', q: 0.95 };
  if (h >= 16 && h < 21) return { name: 'New York', q: 0.9 };
  if (h >= 21 || h < 0) return { name: 'Rollover / thin', q: 0.5 };
  return { name: 'Asia', q: 0.75 };
}

// fund = { eurChg: %, ai: { bias: -1..1, at: ms } }
export function evaluate(P, i15, opts = DEFAULTS, fund = {}) {
  const m = P.m15, t = m.c[i15].t + 9e5; // decision time = close of this 15m bar
  const i1 = closedIdx(P.h1.c, t, 36e5), i4 = closedIdx(P.h4.c, t, 144e5);
  if (i1 < 210 || i4 < 210 || i15 < 210) return null;
  const s15 = tfScore(m, i15), s1 = tfScore(P.h1, i1), s4 = tfScore(P.h4, i4);
  if (!s15 || !s1 || !s4) return null;

  let tech = 100 * (0.4 * s4.score + 0.35 * s1.score + 0.25 * s15.score);
  let fundAdj = 0;
  const reasons = [];
  if (typeof fund.eurChg === 'number') {
    fundAdj += clamp(fund.eurChg / 0.3) * 6;
  }
  if (fund.ai && typeof fund.ai.bias === 'number' && Date.now() - fund.ai.at < 6 * 36e5) fundAdj += clamp(fund.ai.bias) * 15;
  const total = clamp(tech + fundAdj, -100, 100);
  const dir = total > 0 ? 'BUY' : 'SELL', sgn = total > 0 ? 1 : -1;

  // 15m trigger: fresh HA flip in direction OR MACD histogram crossing zero in direction
  const haFlip = sgn > 0 ? (s15.haBull && !s15.haBullPrev) : (!s15.haBull && s15.haBullPrev);
  const macdCross = Math.sign(m.macd.hist[i15]) === sgn && Math.sign(m.macd.hist[i15 - 1]) !== sgn;
  const atr = s15.atr, px = s15.px;
  const stretched = Math.abs(px - s15.e20) > 1.6 * atr;
  const exhausted = sgn > 0 ? s15.rsi > 74 : s15.rsi < 26;
  const sess = session(t);
  const aligned = Math.sign(s4.score) === sgn && Math.sign(s1.score) === sgn;

  const ok = Math.abs(total) >= opts.minScore && (haFlip || macdCross) && aligned && !stretched && !exhausted
    && !(opts.avoidRollover && sess.q < 0.6);

  // Reasons (human readable)
  if (aligned) reasons.push(`4H + 1H trend ${dir === 'BUY' ? 'bullish' : 'bearish'}`);
  if (haFlip) reasons.push(`HA ${dir === 'BUY' ? 'Bull' : 'Bear'} candle flip (15m)`);
  if (macdCross) reasons.push(`MACD momentum ${dir}`);
  reasons.push(`RSI15 ${s15.rsi.toFixed(0)} · ADX1H ${s1.adx.toFixed(0)}`);
  if (fundAdj) reasons.push(`Fundamental tilt ${fundAdj > 0 ? '+' : ''}${fundAdj.toFixed(0)}`);
  reasons.push(`Session: ${sess.name}`);

  return {
    t, i15, dir, ok, total, tech, fundAdj, atr, px, s15, s1, s4, sess, reasons,
    blockers: [!aligned && 'HTF not aligned', !(haFlip || macdCross) && 'No 15m trigger yet', stretched && 'Price stretched from EMA20',
      exhausted && 'RSI exhausted', Math.abs(total) < opts.minScore && `Confluence ${Math.abs(total).toFixed(0)} < ${opts.minScore}`,
      opts.avoidRollover && sess.q < 0.6 && 'Rollover / thin liquidity'].filter(Boolean),
  };
}

export function buildSignal(P, ev, opts = DEFAULTS, entryPx = ev.px) {
  const m = P.m15.c, sgn = ev.dir === 'BUY' ? 1 : -1, atr = ev.atr;
  const { highs, lows } = I.swings(m.slice(Math.max(0, ev.i15 - 40), ev.i15 + 1), 2);
  let slStruct = sgn > 0 ? (lows.length ? last(lows).p : entryPx - 1.5 * atr) - ev.atr * opts.slBufAtr
                         : (highs.length ? last(highs).p : entryPx + 1.5 * atr) + ev.atr * opts.slBufAtr;
  let risk = Math.abs(entryPx - slStruct);
  risk = Math.max(opts.slMinAtr * atr, Math.min(opts.slMaxAtr * atr, risk));
  if (sgn > 0 ? slStruct >= entryPx : slStruct <= entryPx) risk = 1.5 * atr;
  const sl = entryPx - sgn * risk;
  const tp = opts.rr.map(r => entryPx + sgn * r * risk);
  // Optional better entry: pullback to 15m EMA20 if it is on the favourable side & within 1 ATR
  const e20 = ev.s15.e20;
  const limit = (sgn > 0 ? e20 < entryPx : e20 > entryPx) && Math.abs(entryPx - e20) < atr ? e20 : null;
  const conf = Math.round(Math.min(97, 50 + Math.abs(ev.total) * 0.45 * ev.sess.q));
  const hiLo = sgn > 0 ? Math.max(...m.slice(ev.i15 - 20, ev.i15 + 1).map(b => b.h)) : Math.min(...m.slice(ev.i15 - 20, ev.i15 + 1).map(b => b.l));
  return {
    id: `${ev.t}-${ev.dir}`, sent: ev.t, dir: ev.dir, entry: entryPx, sl, sl0: sl, tp, limit, risk, conf,
    score: Math.round(ev.total), reasons: [...ev.reasons, `${sgn > 0 ? 'Recent high' : 'Recent low'} ${hiLo.toFixed(2)}`],
    status: 'RUNNING', hit: 0, be: false, pips: 0, closedAt: null, result: null, demo: !!P.demo,
  };
}

// Advance a signal through new bars. Position managed in thirds: ⅓ closed at each TP;
// after TP1 the stop moves to break-even. Stop checked before targets inside a bar (conservative).
export function step(sig, bar, opts = DEFAULTS) {
  if (sig.status !== 'RUNNING' || bar.t < sig.sent) return sig;
  const s = sig.dir === 'BUY' ? 1 : -1;
  const adverse = s > 0 ? bar.l : bar.h, favour = s > 0 ? bar.h : bar.l;
  sig.barsSeen = (sig.barsSeen || 0) + 1;
  const realised = () => {
    let p = 0;
    for (let k = 0; k < sig.hit; k++) p += pips(s * (sig.tp[k] - sig.entry)) / 3;
    return p;
  };
  if (s * (adverse - sig.sl) <= 0) {
    const rest = (3 - sig.hit) / 3;
    sig.pips = Math.round(realised() + rest * pips(s * (sig.sl - sig.entry)));
    sig.status = 'CLOSED'; sig.closedAt = bar.t;
    sig.result = sig.hit === 0 ? 'SL' : `TP${sig.hit}`;
    return sig;
  }
  while (sig.hit < 3 && s * (favour - sig.tp[sig.hit]) >= 0) {
    sig.hit++;
    if (sig.hit === 1) { sig.sl = sig.entry; sig.be = true; }
    if (sig.hit === 2) sig.sl = sig.tp[0]; // trail: lock TP1 after TP2
  }
  if (sig.hit === 3) { sig.pips = Math.round(realised()); sig.status = 'CLOSED'; sig.closedAt = bar.t; sig.result = 'TP3'; return sig; }
  sig.float = pips(s * (bar.c - sig.entry));
  if (sig.barsSeen >= opts.maxBars) {
    sig.pips = Math.round(realised() + (3 - sig.hit) / 3 * sig.float);
    sig.status = 'CLOSED'; sig.closedAt = bar.t; sig.result = sig.hit ? `TP${sig.hit}` : (sig.pips >= 0 ? 'TIME+' : 'TIME-');
  }
  return sig;
}

// Walk-forward backtest over the loaded 15m history (no look-ahead: decisions use closed bars only)
export function backtest(P, opts = DEFAULTS) {
  const out = [], m = P.m15.c;
  let open = null, cooldown = 0;
  for (let i = 210; i < m.length - 1; i++) {
    if (open) { step(open, m[i], opts); if (open.status === 'CLOSED') { out.push(open); open = null; cooldown = 4; } continue; }
    if (cooldown-- > 0) continue;
    const ev = evaluate(P, i, opts);
    if (ev && ev.ok) open = buildSignal(P, ev, opts, m[i + 1].o); // fill at next bar open
    if (open) open.sent = m[i + 1].t;
  }
  return { trades: out, open };
}

export function stats(trades) {
  const n = trades.length;
  const by = r => trades.filter(t => t.result === r).length;
  const wins = trades.filter(t => t.pips > 0).length;
  const total = trades.reduce((a, t) => a + t.pips, 0);
  const gw = trades.filter(t => t.pips > 0).reduce((a, t) => a + t.pips, 0);
  const gl = -trades.filter(t => t.pips < 0).reduce((a, t) => a + t.pips, 0);
  let peak = 0, eq = 0, dd = 0;
  for (const t of trades) { eq += t.pips; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return {
    n, wins, winRate: n ? Math.round(100 * wins / n) : 0, total,
    sl: by('SL'), tp1: by('TP1'), tp2: by('TP2'), tp3: by('TP3'),
    time: trades.filter(t => t.result && t.result.startsWith('TIME')).length,
    pf: gl ? (gw / gl).toFixed(2) : gw ? '∞' : '–', maxDD: Math.round(dd), avg: n ? Math.round(total / n) : 0,
  };
}
