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
