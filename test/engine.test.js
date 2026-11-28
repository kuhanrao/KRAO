import { demoMarket } from '../js/data.js';
import { precompute, backtest, stats, evaluate, step, buildSignal } from '../js/engine.js';
import assert from 'node:assert/strict';
import { snrZones } from '../js/indicators.js';

// 1. Backtest runs on synthetic data and produces sane numbers
let allTrades = 0;
for (const seed of [7, 42, 99, 123, 2024]) {
  const P = precompute(demoMarket(seed));
  const { trades } = backtest(P);
  const s = stats(trades);
  console.log(`seed ${seed}:`, s);
  allTrades += s.n;
  for (const t of trades) {
    const sg = t.dir === 'BUY' ? 1 : -1;
    assert.ok(sg * (t.sl0 - t.entry) < 0, 'SL on wrong side');
    assert.ok(t.tp.every((p, k) => sg * (p - t.entry) > 0 && (k === 0 || sg * (p - t.tp[k - 1]) > 0)), 'TPs out of order');
  }
}
assert.ok(allTrades > 0, 'expected some trades across seeds');

// 1b. 5m entry mode: same 4H/1H/15m analysis, 5m trigger; 5m bars rebuild the 15m bars exactly
{
  const mk = demoMarket(7);
  for (let k = 0; k < mk.m5.length; k += 3) {
    const g = mk.m5.slice(k, k + 3), p = mk.m15.find(b => b.t === g[0].t);
    if (!p) continue;
    assert.ok(Math.abs(g[0].o - p.o) < 1e-9 && Math.abs(g[2].c - p.c) < 1e-9 && Math.max(...g.map(b => b.h)) === p.h && Math.min(...g.map(b => b.l)) === p.l, '5m bars must aggregate to 15m');
  }
  let n5 = 0;
  for (const seed of [7, 42, 99, 123, 2024]) {
    const P = precompute(demoMarket(seed)), o = { entryTf: 'm5', minScore: 45, rr: [1, 2, 3], slMinAtr: 1, slMaxAtr: 3, slBufAtr: 0.3, maxBars: 96, avoidRollover: true };
    const { trades } = backtest(P, o), s = stats(trades);
    console.log(`seed ${seed} (5m entry):`, { n: s.n, winRate: s.winRate, total: s.total, pf: s.pf });
    n5 += s.n;
    for (const t of trades) {
      const sg = t.dir === 'BUY' ? 1 : -1;
      assert.equal(t.entryTf, 'm5');
      assert.ok(sg * (t.sl0 - t.entry) < 0 && t.tp.every((p, k) => sg * (p - t.entry) > 0 && (k === 0 || sg * (p - t.tp[k - 1]) > 0)), 'bad 5m levels');
      assert.ok(t.sent % 3e5 === 0, 'enters on a 5m bar open');
    }
    // every 5m signal must have 4H, 1H AND 15m on its side
    for (let i = 300; i < P.m5.c.length - 1; i += 7) {
      const ev = evaluate(P, i, o);
      if (ev?.ok) { const sg = ev.dir === 'BUY' ? 1 : -1; assert.ok([ev.s4, ev.s1, ev.s15].every(s => Math.sign(s.score) === sg), 'HTF + 15m alignment'); }
    }
  }
  assert.ok(n5 > 0, 'expected some 5m-entry trades across seeds');
}

// 2. SnR: a level touched repeatedly becomes a zone at that price
{
  const bars = [];
  for (let i = 0; i < 300; i++) { const c = 100 + 5 * Math.sin(i / 6); bars.push({ t: i * 9e5, o: c, h: c + 0.3, l: c - 0.3, c }); }
  const zones = snrZones([{ bars, n: 3, weight: 1, lookback: 300, tf: '15m' }], 1);
  assert.ok(zones.some(z => z.lo <= 105.3 && z.hi >= 105) && zones.some(z => z.lo <= 95 && z.hi >= 94.7), 'expected zones at swing extremes');
  assert.ok(zones.every(z => z.touches >= 3), 'zones need repeated touches');
}

// 3. Trade lifecycle: TP1 then BE stop
const sig = { sent: 0, dir: 'SELL', entry: 100, sl: 101, sl0: 101, tp: [99, 98, 97], status: 'RUNNING', hit: 0 };
step(sig, { t: 1, h: 100.2, l: 98.9, c: 99.2 });
assert.equal(sig.hit, 1); assert.equal(sig.sl, 100);
step(sig, { t: 2, h: 100.1, l: 99.5, c: 100 });
assert.equal(sig.status, 'CLOSED'); assert.equal(sig.result, 'TP1'); assert.equal(sig.pips, 3); // ⅓ × 10 pips
console.log('all tests passed');
