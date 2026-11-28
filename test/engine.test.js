import { demoMarket } from '../js/data.js';
import { precompute, backtest, stats, evaluate, step, buildSignal } from '../js/engine.js';
import assert from 'node:assert/strict';

// 1. Backtest runs on synthetic data and produces sane numbers
for (const seed of [7, 42, 99]) {
  const P = precompute(demoMarket(seed));
  const { trades } = backtest(P);
  const s = stats(trades);
  console.log(`seed ${seed}:`, s);
  assert.ok(s.n > 0, 'expected some trades');
  for (const t of trades) {
    const sg = t.dir === 'BUY' ? 1 : -1;
    assert.ok(sg * (t.sl0 - t.entry) < 0, 'SL on wrong side');
    assert.ok(t.tp.every((p, k) => sg * (p - t.entry) > 0 && (k === 0 || sg * (p - t.tp[k - 1]) > 0)), 'TPs out of order');
  }
}
// 2. Trade lifecycle: TP1 then BE stop
const sig = { sent: 0, dir: 'SELL', entry: 100, sl: 101, sl0: 101, tp: [99, 98, 97], status: 'RUNNING', hit: 0 };
step(sig, { t: 1, h: 100.2, l: 98.9, c: 99.2 });
assert.equal(sig.hit, 1); assert.equal(sig.sl, 100);
step(sig, { t: 2, h: 100.1, l: 99.5, c: 100 });
assert.equal(sig.status, 'CLOSED'); assert.equal(sig.result, 'TP1'); assert.equal(sig.pips, 3); // ⅓ × 10 pips
console.log('all tests passed');
