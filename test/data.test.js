// Checks Binance paging (2 requests for 2000 bars, oldest→newest, no duplicates) with a mocked fetch.
import assert from 'node:assert/strict';
import { klines } from '../js/data.js';
const calls = [];
globalThis.fetch = async url => {
  calls.push(url);
  const u = new URL(url), n = +u.searchParams.get('limit'), end = +(u.searchParams.get('endTime') || 1e13);
  const lastT = Math.min(end, 3e9) - (Math.min(end, 3e9) % 9e5);
  const rows = Array.from({ length: n }, (_, i) => { const t = lastT - (n - 1 - i) * 9e5; return [t, '1', '2', '0.5', '1.5', '10', t + 9e5 - 1]; });
  return { ok: true, json: async () => rows };
};
const bars = await klines('PAXGUSDT', '15m', 2000, 5);
assert.equal(calls.length, 2);
assert.equal(bars.length, 2000);
assert.ok(bars.every((b, i) => i === 0 || b.t - bars[i - 1].t === 9e5), 'continuous & ascending');
assert.equal(bars[0].c, 6.5); // offset applied
console.log('data tests passed');
