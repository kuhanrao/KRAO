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
  entryTf: 'm15',    // 'm15' = classic 15m trigger · 'm5' = same 4H/1H/15m analysis, entry timed on 5m
};
// Entry-timeframe settings: bar length, how many bars ≈ 1h (bounce/breakout window), bars in 24h
export const ENTRY_TF = {
  m15: { ms: 9e5, hour: 4, day: 96, label: '15m' },
  m5: { ms: 3e5, hour: 12, day: 288, label: '5m' },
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
  return { m5: mkt.m5?.length ? prep(mkt.m5) : null, m15: prep(mkt.m15), h1: prep(mkt.h1), h4: prep(mkt.h4), eur: mkt.eur, demo: mkt.demo };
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

// SnR zones as they were known at time t (only confirmed swings from closed bars → no look-ahead)
export function zonesAt(P, i15, i1, i4) {
  const m = P.m15.c.slice(0, i15 + 1), h1 = P.h1.c.slice(0, i1 + 1), h4 = P.h4.c.slice(0, i4 + 1);
  const width = 0.6 * P.h1.atr[i1];
  const piv = I.dailyPivots(h1);
  const extra = piv ? [{ p: piv.PDH, t: h1.at(-1).t, w: 2, kind: 'H', tf: 'D' }, { p: piv.PDL, t: h1.at(-1).t, w: 2, kind: 'L', tf: 'D' }] : [];
  const zones = I.snrZones([
    { bars: m, n: 3, weight: 1, lookback: 300, tf: '15m' },
    { bars: h1, n: 3, weight: 2, lookback: 400, tf: '1H' },
    { bars: h4, n: 2, weight: 3, lookback: 250, tf: '4H' },
  ], width, extra);
  // keep the zones that matter now: the 6 nearest above price, the 6 nearest below, and any price is inside
  const px = m.at(-1).c;
  const above = zones.filter(z => z.lo > px).sort((a, b) => a.lo - b.lo).slice(0, 5);
  const below = zones.filter(z => z.hi < px).sort((a, b) => b.hi - a.hi).slice(0, 5);
  const inside = zones.filter(z => z.lo <= px && z.hi >= px);
  return [...above, ...inside, ...below].sort((a, b) => b.mid - a.mid);
}
const zr = z => `${z.lo.toFixed(1)}–${z.hi.toFixed(1)}`;

export function session(t) {
  const h = new Date(t).getUTCHours();
  if (h >= 12 && h < 16) return { name: 'London / NY overlap', q: 1 };
  if (h >= 7 && h < 12) return { name: 'London', q: 0.95 };
  if (h >= 16 && h < 21) return { name: 'New York', q: 0.9 };
  if (h >= 21 || h < 0) return { name: 'Rollover / thin', q: 0.5 };
  return { name: 'Asia', q: 0.75 };
}

// Last CLOSED bar index of the entry timeframe in P (the bar before the still-forming one).
export const lastClosed = (P, opts = DEFAULTS) => (opts.entryTf === 'm5' && P.m5 ? P.m5 : P.m15).c.length - 2;

// fund = { eurChg: %, ai: { bias: -1..1, at: ms } }
// `i` indexes the entry timeframe's bars: 15m bars normally, 5m bars when opts.entryTf === 'm5'.
// In 5m mode the analysis (score, SnR, ATR, risk) still comes from 4H/1H/15m; 5m only times the entry,
// and the 15m score must agree with the 4H and 1H as well.
export function evaluate(P, i, opts = DEFAULTS, fund = {}) {
  const m = P.m15, five = opts.entryTf === 'm5' && !!P.m5;
  const E = five ? P.m5 : m, ET = ENTRY_TF[five ? 'm5' : 'm15'];
  const t = E.c[i].t + ET.ms; // decision time = close of this entry bar
  const i15 = five ? closedIdx(m.c, t, 9e5) : i;
  const i1 = closedIdx(P.h1.c, t, 36e5), i4 = closedIdx(P.h4.c, t, 144e5);
  if (i1 < 210 || i4 < 210 || i15 < 210 || i < 210) return null;
  const s15 = tfScore(m, i15), s1 = tfScore(P.h1, i1), s4 = tfScore(P.h4, i4);
  const s5 = five ? tfScore(E, i) : null;
  if (!s15 || !s1 || !s4 || (five && !s5)) return null;
  const sT = five ? s5 : s15; // trigger-timeframe snapshot

  let tech = 100 * (0.4 * s4.score + 0.35 * s1.score + 0.25 * s15.score);
  let fundAdj = 0;
  const reasons = [];
  if (typeof fund.eurChg === 'number') {
    fundAdj += clamp(fund.eurChg / 0.3) * 6;
  }
  if (fund.ai && typeof fund.ai.bias === 'number' && Date.now() - fund.ai.at < 6 * 36e5) fundAdj += clamp(fund.ai.bias) * 15;
  const dir0 = tech + fundAdj > 0 ? 1 : -1;

  // ---- Support & Resistance ----
  const atr = s15.atr, px = sT.px;
  const zones = zonesAt(P, i15, i1, i4);
  const ahead = zones.filter(z => dir0 > 0 ? z.lo > px : z.hi < px).sort((a, b) => dir0 > 0 ? a.lo - b.lo : b.hi - a.hi);
  const behind = zones.filter(z => dir0 > 0 ? z.hi <= px : z.lo >= px).sort((a, b) => dir0 > 0 ? b.hi - a.hi : a.lo - b.lo);
  const opp = ahead[0] || null;
  const room = opp ? Math.max(0, dir0 > 0 ? opp.lo - px : px - opp.hi) : Infinity;
  const near = behind[0] || null;
  const recent = E.c.slice(i - ET.hour + 1, i + 1); // last ~hour of entry-TF bars
  const bounce = near && (dir0 > 0 ? Math.min(...recent.map(b => b.l)) <= near.hi + 0.2 * atr : Math.max(...recent.map(b => b.h)) >= near.lo - 0.2 * atr);
  const prevClose = E.c[i - ET.hour].c;
  const breakout = near && !bounce && (dir0 > 0 ? prevClose < near.lo && px > near.hi : prevClose > near.hi && px < near.lo);
  let snrAdj = 0;
  if (bounce) snrAdj += dir0 * Math.min(10, 4 + near.strength);
  if (breakout) snrAdj += dir0 * 6;
  const wall = ahead.find(z => z.strength >= 5); // a strong zone in the way
  const wallRoom = wall ? (dir0 > 0 ? wall.lo - px : px - wall.hi) : Infinity;
  if (wall && wallRoom < 0.75 * atr) snrAdj -= dir0 * 8;

  const total = clamp(tech + fundAdj + snrAdj, -100, 100);
  const dir = total > 0 ? 'BUY' : 'SELL', sgn = total > 0 ? 1 : -1;

  // Entry trigger on the entry TF: fresh HA flip in direction OR MACD histogram crossing zero in direction
  const haFlip = sgn > 0 ? (sT.haBull && !sT.haBullPrev) : (!sT.haBull && sT.haBullPrev);
  const macdCross = Math.sign(E.macd.hist[i]) === sgn && Math.sign(E.macd.hist[i - 1]) !== sgn;
  const snrBlock = sgn === dir0 && wall && wallRoom < 0.75 * atr;
  const stretched = Math.abs(px - s15.e20) > 1.6 * atr;
  const exhausted = (sgn > 0 ? s15.rsi > 74 : s15.rsi < 26) || (five && (sgn > 0 ? s5.rsi > 80 : s5.rsi < 20));
  const sess = session(t);
  const aligned = Math.sign(s4.score) === sgn && Math.sign(s1.score) === sgn && (!five || Math.sign(s15.score) === sgn);

  const ok = Math.abs(total) >= opts.minScore && (haFlip || macdCross) && aligned && !stretched && !exhausted
    && !snrBlock && sgn === dir0 && !(opts.avoidRollover && sess.q < 0.6);

  // Reasons (human readable)
  if (aligned) reasons.push(`${five ? '4H + 1H + 15m' : '4H + 1H'} trend ${dir === 'BUY' ? 'bullish' : 'bearish'}`);
  if (haFlip) reasons.push(`HA ${dir === 'BUY' ? 'Bull' : 'Bear'} candle flip (${ET.label})`);
  if (macdCross) reasons.push(`MACD momentum ${dir} (${ET.label})`);
  reasons.push(`RSI15 ${s15.rsi.toFixed(0)}${five ? ` · RSI5 ${s5.rsi.toFixed(0)}` : ''} · ADX1H ${s1.adx.toFixed(0)}`);
  if (bounce) reasons.push(`${dir === 'BUY' ? 'Bounce off support' : 'Rejected at resistance'} ${zr(near)} (★${near.strength})`);
  if (breakout) reasons.push(`${dir === 'BUY' ? 'Breakout above' : 'Breakdown below'} ${zr(near)}`);
  if (opp) reasons.push(`Next ${dir === 'BUY' ? 'resistance' : 'support'} ${zr(opp)} · ${Math.round(room / PIP)} pip room`);
  if (fundAdj) reasons.push(`Fundamental tilt ${fundAdj > 0 ? '+' : ''}${fundAdj.toFixed(0)}`);
  reasons.push(`Session: ${sess.name}`);

  return {
    t, i, i15, entryTf: five ? 'm5' : 'm15', dir, ok, total, tech, fundAdj, snrAdj, zones, snr: { opp, room, near, bounce, breakout }, atr, px, s5, s15, s1, s4, sess, reasons,
    blockers: [!aligned && (five ? '4H / 1H / 15m not aligned' : 'HTF not aligned'), !(haFlip || macdCross) && `No ${ET.label} trigger yet`, stretched && 'Price stretched from EMA20',
      exhausted && 'RSI exhausted', Math.abs(total) < opts.minScore && `Confluence ${Math.abs(total).toFixed(0)} < ${opts.minScore}`,
      opts.avoidRollover && sess.q < 0.6 && 'Rollover / thin liquidity',
      snrBlock && `${dir0 > 0 ? 'Resistance' : 'Support'} ${zr(wall)} too close (${Math.round(wallRoom / PIP)} pip)`].filter(Boolean),
  };
}

export function buildSignal(P, ev, opts = DEFAULTS, entryPx = ev.px) {
  const five = ev.entryTf === 'm5' && P.m5, ei = ev.i ?? ev.i15;
  const m = (five ? P.m5 : P.m15).c, sgn = ev.dir === 'BUY' ? 1 : -1, atr = ev.atr, zones = ev.zones || [];
  // swings on the entry TF: last 40 × 15m bars, or last 10h of 5m bars (the 1-3 ATR(15m) clamp below still applies)
  const { highs, lows } = I.swings(m.slice(Math.max(0, ei - (five ? 120 : 40)), ei + 1), five ? 3 : 2);
  // Stop: behind the nearest protective SnR zone if one sits within range, else behind the last swing
  const prot = zones.filter(z => sgn > 0 ? z.hi < entryPx && z.lo > entryPx - opts.slMaxAtr * atr : z.lo > entryPx && z.hi < entryPx + opts.slMaxAtr * atr)
    .sort((a, b) => sgn > 0 ? b.hi - a.hi : a.lo - b.lo)[0];
  let slWhy = 'swing';
  let slStruct;
  if (prot) { slStruct = sgn > 0 ? prot.lo - atr * opts.slBufAtr : prot.hi + atr * opts.slBufAtr; slWhy = `beyond ${sgn > 0 ? 'support' : 'resistance'} ${zr(prot)}`; }
  else slStruct = sgn > 0 ? (lows.length ? last(lows).p : entryPx - 1.5 * atr) - atr * opts.slBufAtr
                          : (highs.length ? last(highs).p : entryPx + 1.5 * atr) + atr * opts.slBufAtr;
  let risk = Math.abs(entryPx - slStruct);
  risk = Math.max(opts.slMinAtr * atr, Math.min(opts.slMaxAtr * atr, risk));
  if (sgn > 0 ? slStruct >= entryPx : slStruct <= entryPx) risk = 1.5 * atr;
  const sl = entryPx - sgn * risk;
  // Targets: snap to the front edge of opposing SnR zones when they fall in a sensible R window
  const targets = zones.filter(z => sgn > 0 ? z.lo > entryPx : z.hi < entryPx)
    .map(z => ({ d: (sgn > 0 ? z.lo - entryPx : entryPx - z.hi) - 0.1 * atr, z })).sort((a, b) => a.d - b.d);
  const R = risk, win = [[0.8 * R, 1.6 * R], [0.6 * R, 3 * R], [0.8 * R, 5 * R]];
  const tpD = [], tpWhy = [];
  for (let k = 0; k < 3; k++) {
    const prev = k ? tpD[k - 1] : 0;
    const lo = k ? prev + win[k][0] : win[0][0], hi = win[k][1];
    const hit = targets.find(t => t.d >= lo && t.d <= hi);
    if (hit) { tpD.push(hit.d); tpWhy.push(`${sgn > 0 ? 'R' : 'S'} ${zr(hit.z)}`); }
    else { tpD.push(Math.max(opts.rr[k] * R, prev + (k === 1 ? 0.8 : 1) * R)); tpWhy.push(`${opts.rr[k]}R`); }
  }
  const tp = tpD.map(d => entryPx + sgn * d);
  // Optional better entry: pullback to 15m EMA20 if it is on the favourable side & within 1 ATR
  const e20 = ev.s15.e20;
  const limit = (sgn > 0 ? e20 < entryPx : e20 > entryPx) && Math.abs(entryPx - e20) < atr ? e20 : null;
  const conf = Math.round(Math.min(97, 50 + Math.abs(ev.total) * 0.45 * ev.sess.q));
  const back = five ? 60 : 20; // ~5h either way
  const hiLo = sgn > 0 ? Math.max(...m.slice(ei - back, ei + 1).map(b => b.h)) : Math.min(...m.slice(ei - back, ei + 1).map(b => b.l));
  return {
    id: `${ev.t}-${ev.dir}`, sent: ev.t, dir: ev.dir, entryTf: five ? 'm5' : 'm15', entry: entryPx, sl, sl0: sl, tp, tpWhy, slWhy, limit, risk, conf,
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

// Walk-forward backtest over the loaded entry-TF history (no look-ahead: decisions use closed bars only).
// Trades are managed on the entry-TF bars; the 24h time stop and the 1h cooldown scale with the bar size.
export function backtest(P, opts = DEFAULTS) {
  const five = opts.entryTf === 'm5' && !!P.m5, ET = ENTRY_TF[five ? 'm5' : 'm15'];
  const o = { ...opts, maxBars: Math.round(opts.maxBars * ET.day / 96) };
  const out = [], m = (five ? P.m5 : P.m15).c;
  let open = null, cooldown = 0;
  for (let i = 210; i < m.length - 1; i++) {
    if (open) { step(open, m[i], o); if (open.status === 'CLOSED') { out.push(open); open = null; cooldown = ET.hour; } continue; }
    if (cooldown-- > 0) continue;
    const ev = evaluate(P, i, o);
    if (ev && ev.ok) open = buildSignal(P, ev, o, m[i + 1].o); // fill at next bar open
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
