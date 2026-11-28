// KRONOS·AU — app controller: live loop, signal lifecycle, rendering.
import { loadMarket, demoMarket, price as fetchPrice } from './data.js';
import { precompute, evaluate, buildSignal, step, backtest, stats, DEFAULTS, PIP, pips, session } from './engine.js';
import { dailyPivots, swings } from './indicators.js';
import { analyse } from './ai.js';

// ---------- state & storage ----------
const LS = {
  get(k, d) { try { const v = localStorage.getItem('kronos.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('kronos.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const cfg = Object.assign({ offset: 0, minScore: DEFAULTS.minScore, avoidRollover: true, notify: false, apiKey: '', model: 'claude-opus-5-5', balance: '', riskPct: '1' }, LS.get('cfg', {}));
const saveCfg = () => LS.set('cfg', cfg);
let history = LS.get('signals', []);   // persisted live signals
let mkt = null, P = null, lastPx = null, isDemo = false, lastEval = null, ai = LS.get('ai', null);
const opts = () => ({ ...DEFAULTS, minScore: cfg.minScore, avoidRollover: cfg.avoidRollover });

const $ = s => document.querySelector(s);
const f2 = v => v == null || isNaN(v) ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sgnp = v => (v > 0 ? '+' : '') + v;
const fmtT = t => new Date(t).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(() => t.style.display = 'none', 1800); }
async function copy(txt) { try { await navigator.clipboard.writeText(txt); toast('Copied ' + txt.split('\n')[0]); } catch { toast('Copy failed'); } }

// ---------- tabs ----------
document.querySelectorAll('nav.tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('nav.tabs button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === 'v-' + b.dataset.v));
  window.scrollTo(0, 0); render();
});

// ---------- data loop ----------
async function refreshMarket() {
  try {
    mkt = await loadMarket(cfg.offset); isDemo = false;
  } catch (e) {
    console.warn('Live feed unavailable, using DEMO data', e);
    if (!mkt || !mkt.demo) mkt = demoMarket(7, 4150 + cfg.offset);
    isDemo = true;
  }
  P = precompute(mkt);
  lastPx = mkt.m15[mkt.m15.length - 1].c;
  trackSignals();
  scan();
  render();
}

async function refreshPrice() {
  if (isDemo || !mkt) return;
  try {
    lastPx = await fetchPrice('PAXGUSDT', cfg.offset);
    const b = mkt.m15[mkt.m15.length - 1];
    b.c = lastPx; b.h = Math.max(b.h, lastPx); b.l = Math.min(b.l, lastPx);
    for (const sg of history) if (sg.status === 'RUNNING' && !sg.demo && Date.now() - sg.sent < 9e5 + 6e4) {
      sg.ext = sg.ext || { h: sg.entry, l: sg.entry };
      sg.ext.h = Math.max(sg.ext.h, lastPx); sg.ext.l = Math.min(sg.ext.l, lastPx);
    }
    trackSignals(); renderTicker(); if ($('#v-signal').classList.contains('on')) renderSignal();
  } catch { /* next tick */ }
}

// Replay every running signal from its original parameters over the bars since it was sent (idempotent).
function trackSignals() {
  let changed = false;
  for (const s of history) {
    if (s.status !== 'RUNNING' || s.demo !== isDemo) continue;
    const fresh = { ...s, sl: s.sl0, hit: 0, be: false, barsSeen: 0, status: 'RUNNING', result: null, pips: 0 };
    // Entry bar: only the price range seen since the signal was sent (tracked tick-by-tick);
    // then every later 15m bar in full, including the one still forming.
    const ext = s.ext || { h: s.entry, l: s.entry };
    const entryBar = mkt.m15.find(b => b.t <= s.sent && b.t + 9e5 > s.sent);
    step(fresh, { t: s.sent, o: s.entry, h: ext.h, l: ext.l, c: entryBar ? entryBar.c : lastPx }, opts());
    for (const b of mkt.m15) if (b.t > s.sent) step(fresh, b, opts());
    if (fresh.status === 'CLOSED') { Object.assign(s, fresh); changed = true; notify(`XAUUSD ${s.dir} closed · ${s.result} · ${sgnp(s.pips)} pip`); }
    else { if (fresh.hit > s.hit) notify(`XAUUSD ${s.dir} · TP${fresh.hit} hit${fresh.hit === 1 ? ' · SL → break-even' : ''}`); Object.assign(s, fresh); changed = true; }
  }
  if (changed) LS.set('signals', history.filter(s => !s.demo));
}

function scan() {
  const i = P.m15.c.length - 2; // last CLOSED 15m bar
  lastEval = evaluate(P, i, opts(), { eurChg: eurChange(), ai: ai?.plan ? { bias: ai.plan.bias, at: ai.at } : null });
  if (!lastEval) return;
  const running = history.find(s => s.status === 'RUNNING' && s.demo === isDemo);
  const lastClosed = history.filter(s => s.demo === isDemo && s.status === 'CLOSED').at(-1);
  const cooling = lastClosed && lastClosed.closedAt > lastEval.t - 4 * 9e5;
  if (lastEval.ok && !running && !cooling && !history.some(s => s.id === `${lastEval.t}-${lastEval.dir}`)) {
    const sig = buildSignal(P, lastEval, opts(), lastPx);
    sig.sent = Date.now(); sig.demo = isDemo;
    history.push(sig);
    if (!isDemo) LS.set('signals', history.filter(s => !s.demo));
    notify(`NEW XAUUSD ${sig.dir} @ ${f2(sig.entry)} · SL ${f2(sig.sl)} · TP1 ${f2(sig.tp[0])}`);
  }
}

function eurChange() {
  const e = mkt?.eur; if (!e || e.length < 25) return undefined;
  return 100 * (e.at(-1).c / e.at(-25).c - 1); // 24h % change of EURUSDT
}

// ---------- notifications ----------
function notify(msg) {
  toast(msg);
  if (!cfg.notify) return;
  try { navigator.vibrate?.([120, 60, 120]); } catch {}
  try {
    const a = new (window.AudioContext || window.webkitAudioContext)(), o = a.createOscillator(), g = a.createGain();
    o.connect(g); g.connect(a.destination); o.frequency.value = 880; g.gain.value = .08; o.start(); o.stop(a.currentTime + .25);
  } catch {}
  if ('Notification' in window && Notification.permission === 'granted') new Notification('KRONOS·AU', { body: msg, icon: 'icons/icon.svg' });
}

// ---------- rendering ----------
function render() {
  renderTicker();
  const v = document.querySelector('.view.on').id;
  if (v === 'v-signal') renderSignal();
  if (v === 'v-stats') renderStats();
  if (v === 'v-analysis') renderAnalysis();
  if (v === 'v-ai') renderAI();
  if (v === 'v-settings') renderSettings();
}

function renderTicker() {
  if (lastPx == null) return;
  $('#px').textContent = f2(lastPx);
  $('#feedLbl').textContent = isDemo ? 'DEMO DATA · FEED OFFLINE' : (cfg.offset ? 'PAXG FEED · BROKER-ALIGNED' : 'PAXG SPOT FEED');
  $('#liveLbl').className = 'live' + (isDemo ? ' demo' : '');
  $('#liveLbl').innerHTML = `<span class="dot${isDemo ? ' off' : ''}"></span>${isDemo ? 'DEMO' : 'LIVE'}`;
  const running = history.find(s => s.status === 'RUNNING' && s.demo === isDemo);
  $('#statusTxt').textContent = running ? 'Signal Running' : 'Scanning';
  $('#scanTxt').textContent = running ? `${running.dir} active` : lastEval ? `Confluence ${sgnp(Math.round(lastEval.total))}` : 'Scanning';
}

function lotSize(s) {
  const bal = +cfg.balance, r = +cfg.riskPct;
  if (!bal || !r) return null;
  const riskUsd = bal * r / 100, slPips = s.risk / PIP;
  return Math.max(0.01, Math.floor(riskUsd / (slPips * 10) * 100) / 100); // $10/pip per lot
}

function signalCard(s) {
  const live = s.status === 'RUNNING';
  const fl = live ? pips((s.dir === 'BUY' ? 1 : -1) * (lastPx - s.entry)) : s.pips;
  const badges = [];
  if (s.demo) badges.push('<span class="badge warn">DEMO DATA</span>');
  if (live && s.hit === 0) badges.push('<span class="badge v">LIVE · AWAITING TP1</span>');
  if (s.hit >= 1) badges.push(`<span class="badge">TP${s.hit} HIT${s.be ? ' · BREAK EVEN SET' : ''}</span>`);
  if (!live) badges.push(`<span class="badge ${s.pips < 0 ? 'red' : ''}">CLOSED · ${s.result} · ${sgnp(s.pips)} pip</span>`);
  const lot = lotSize(s);
  const lvl = (name, v, hit, cls = '') => `<div class="lvl ${hit ? 'hit' : ''} ${cls}"><div class="label">${name}${hit ? ' ✓' : ''}</div>
     <div class="num" data-copy="${v.toFixed(2)}">${f2(v)}<span class="copy">⧉</span></div></div>`;
  const slLabel = s.hit >= 2 ? 'STOP LOSS (TRAIL)' : s.be ? 'STOP LOSS (BE)' : 'STOP LOSS';
  const all = `XAUUSD ${s.dir}\nEntry ${s.entry.toFixed(2)}\nSL ${s.sl.toFixed(2)}\nTP1 ${s.tp[0].toFixed(2)}\nTP2 ${s.tp[1].toFixed(2)}\nTP3 ${s.tp[2].toFixed(2)}`;
  return `<section class="card sig ${s.dir === 'BUY' ? 'buy' : ''}">
    <div class="sig-head"><h2>XAUUSD</h2><span class="dir ${s.dir}">${s.dir === 'BUY' ? '↗' : '↘'} ${s.dir}</span></div>
    ${badges.join('')}
    <div class="running ${fl < 0 ? 'neg' : ''}"><span class="label">${live ? 'Running' : 'Result'}</span><b class="num ${fl < 0 ? 'dn' : 'up'}">${sgnp(live ? fl : s.pips)} pip</b>
      <span class="muted" style="margin-left:auto;font-size:13px">Confidence <b class="num" style="font-size:15px">${s.conf}%</b></span></div>
    <div class="reason"><div class="label" style="color:var(--violet)">Signal reason</div>
      <h4>${esc(s.reasons.find(r => /HA|MACD/.test(r)) || s.reasons[0])}</h4>
      <ul>${s.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul></div>
    <div class="entry"><div class="label" style="color:var(--cyan)">Entry</div><div class="num" data-copy="${s.entry.toFixed(2)}">${f2(s.entry)}<span class="copy">⧉</span></div>
      ${s.limit ? `<div class="muted" style="font-size:13px">Better fill: limit near <b class="num">${f2(s.limit)}</b> (15m EMA20 pull-back)</div>` : ''}</div>
    <div class="grid2">
      ${lvl(slLabel, s.sl, false, 'sl' + (s.be ? ' be' : ''))}
      ${lvl('TP 1', s.tp[0], s.hit >= 1)}
      ${lvl('TP 2', s.tp[1], s.hit >= 2)}
      ${lvl('TP 3', s.tp[2], s.hit >= 3)}
    </div>
    <div class="muted" style="font-size:13px;margin-top:10px">Risk ${pips(s.risk)} pip · R:R 1:1 / 1:2 / 1:3${lot ? ` · Lot size <b class="num">${lot.toFixed(2)}</b>` : ''}</div>
    <div class="foot"><span class="muted">🕐 Sent: ${fmtT(s.sent)}</span><button class="btn" data-copy="${esc(all)}">⧉ Copy all</button></div>
  </section>`;
}

function renderSignal() {
  const running = history.find(s => s.status === 'RUNNING' && s.demo === isDemo);
  let html = '';
  if (running) html = signalCard(running);
  else if (lastEval) {
    const e = lastEval, pos = 50 + e.total / 2;
    html = `<section class="card">
      <div class="sig-head"><h2>XAUUSD</h2><span class="pill"><span class="spin"></span> Scanning</span></div>
      <p class="muted">No trade right now — KRONOS·AU only fires when 4H, 1H and 15m agree and a 15m trigger prints. Waiting beats forcing.</p>
      <div class="gauge"><i style="left:calc(${pos}% - 2px)"></i></div>
      <div class="gscale"><span>Strong SELL</span><span>Neutral</span><span>Strong BUY</span></div>
      <div style="text-align:center;margin-top:8px">Confluence <b class="num ${e.total >= 0 ? 'up' : 'dn'}" style="font-size:22px">${sgnp(Math.round(e.total))}</b> <span class="muted">(fires at ±${cfg.minScore})</span></div>
      <ul class="checks">${e.blockers.length ? e.blockers.map(b => `<li>⏳ <span>${esc(b)}</span></li>`).join('') : '<li>✅ All conditions met — signal on next scan</li>'}
        <li>🧭 <span class="muted">Leaning ${e.dir} · ${esc(e.sess.name)} session</span></li></ul>
    </section>`;
  } else html = `<section class="card"><span class="spin"></span> Loading market data…</section>`;
  $('#signalSlot').innerHTML = html;
  const closed = history.filter(s => s.status === 'CLOSED' && s.demo === isDemo).slice(-3).reverse();
  $('#lastClosed').innerHTML = closed.length ? `<h3 class="sec">Recent signals</h3><div class="card"><table><tr><th>Sent</th><th>Side</th><th>Result</th><th class="r">Pips</th></tr>${closed.map(s => `<tr><td>${fmtT(s.sent)}</td><td class="${s.dir === 'BUY' ? 'up' : 'dn'}">${s.dir}</td><td>${s.result}</td><td class="r num ${s.pips < 0 ? 'dn' : 'up'}">${sgnp(s.pips)}</td></tr>`).join('')}</table></div>` : '';
  if (P) priceChart($('#priceChart'), mkt.m15.slice(-96), running);
}

// ---------- charts (inline SVG, single series → no legend; hover tooltips) ----------
const tip = $('#tip');
function showTip(ev, html) { tip.innerHTML = html; tip.style.display = 'block'; const x = Math.min(ev.clientX + 12, innerWidth - tip.offsetWidth - 8); tip.style.left = x + 'px'; tip.style.top = (ev.clientY - 40) + 'px'; }
const hideTip = () => tip.style.display = 'none';

function priceChart(el, bars, sig) {
  const W = el.clientWidth || 340, H = 200, pad = { l: 4, r: 58, t: 8, b: 18 };
  const lv = sig ? [sig.entry, sig.sl, ...sig.tp] : [];
  const lo = Math.min(...bars.map(b => b.l), ...lv), hi = Math.max(...bars.map(b => b.h), ...lv);
  const x = i => pad.l + i * (W - pad.l - pad.r) / (bars.length - 1), y = v => pad.t + (hi - v) / (hi - lo) * (H - pad.t - pad.b);
  const path = bars.map((b, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(b.c).toFixed(1)}`).join('');
  let levels = '';
  if (sig) { // draw level lines; nudge labels apart so they never overlap
    const L = [[sig.entry, 'E', '#4dd8ff'], ...sig.tp.map((t, k) => [t, 'TP' + (k + 1), '#3df5a0'])];
    const same = L.find(l => Math.abs(l[0] - sig.sl) < 0.01);
    if (same) same[1] = 'SL=' + same[1]; else L.push([sig.sl, 'SL', '#ff4d6d']);
    const lab = L.map(([v, n, c]) => ({ v, n, c, ly: y(v) + 4 })).sort((a, b) => a.ly - b.ly);
    for (let k = 1; k < lab.length; k++) lab[k].ly = Math.max(lab[k].ly, lab[k - 1].ly + 12);
    levels = lab.map(({ v, n, c, ly }) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="${c}" stroke-dasharray="4 4" stroke-width="1"/><text x="${W - pad.r + 4}" y="${ly}">${n} ${v.toFixed(1)}</text>`).join('');
  }
  else levels = `<text x="${W - pad.r + 4}" y="${y(hi) + 10}">${hi.toFixed(1)}</text><text x="${W - pad.r + 4}" y="${y(lo)}">${lo.toFixed(1)}</text>`;
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}">
    <path d="${path}" fill="none" stroke="#4dd8ff" stroke-width="2" stroke-linejoin="round"/>
    ${levels}
    <text x="${pad.l}" y="${H - 2}">${fmtT(bars[0].t)}</text><text x="${W - pad.r}" y="${H - 2}" text-anchor="end">now</text>
    <line id="xh" y1="${pad.t}" y2="${H - pad.b}" stroke="#5f6b8c" stroke-width="1" visibility="hidden"/>
    <rect x="0" y="0" width="${W - pad.r}" height="${H}" fill="transparent" id="hit"/></svg>`;
  const svg = el.querySelector('svg'), xh = svg.querySelector('#xh');
  svg.querySelector('#hit').onpointermove = ev => {
    const r = svg.getBoundingClientRect(), i = Math.max(0, Math.min(bars.length - 1, Math.round((ev.clientX - r.left - pad.l) / ((W - pad.l - pad.r) / (bars.length - 1)))));
    xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i)); xh.setAttribute('visibility', 'visible');
    const b = bars[i]; showTip(ev, `${fmtT(b.t)}<br>O ${f2(b.o)} H ${f2(b.h)}<br>L ${f2(b.l)} C <b>${f2(b.c)}</b>`);
  };
  svg.querySelector('#hit').onpointerleave = () => { xh.setAttribute('visibility', 'hidden'); hideTip(); };
}

function barChart(el, rows) { // rows: [{label, v}] polarity bars around zero
  const W = el.clientWidth || 340, H = 170, pad = { t: 22, b: 22 };
  const max = Math.max(1, ...rows.map(r => Math.abs(r.v))), bw = W / rows.length;
  const zero = pad.t + (H - pad.t - pad.b) * (rows.some(r => r.v < 0) ? 0.6 : 1);
  const sc = (zero - pad.t) / max;
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}">
    <line x1="0" x2="${W}" y1="${zero}" y2="${zero}" stroke="#2a3760" stroke-dasharray="3 4"/>
    ${rows.map((r, i) => { const h = Math.max(r.v ? 3 : 0, Math.abs(r.v) * sc), bx = i * bw + bw * 0.22, w = bw * 0.56;
      const yTop = r.v >= 0 ? zero - h : zero;
      return `<g data-i="${i}"><rect x="${i * bw}" y="0" width="${bw}" height="${H}" fill="transparent"/>
        <rect x="${bx}" y="${yTop}" width="${w}" height="${h}" rx="4" fill="${r.v >= 0 ? '#3df5a0' : '#ff4d6d'}"/>
        ${r.v ? `<text x="${bx + w / 2}" y="${r.v >= 0 ? yTop - 6 : yTop + h + 13}" text-anchor="middle" style="fill:var(--ink);font-weight:700">${sgnp(r.v)}</text>` : ''}
        <text x="${bx + w / 2}" y="${H - 4}" text-anchor="middle" ${r.today ? 'style="fill:var(--gold);font-weight:700"' : ''}>${r.label}</text></g>`; }).join('')}
  </svg>`;
  el.querySelectorAll('g[data-i]').forEach(g => { const r = rows[+g.dataset.i]; g.onpointermove = ev => showTip(ev, `${r.full || r.label}: <b>${sgnp(r.v)} pip</b> · ${r.n ?? 0} signals`); g.onpointerleave = hideTip; });
}

function lineChart(el, pts) { // equity curve
  const W = el.clientWidth || 340, H = 160, pad = { l: 4, r: 46, t: 10, b: 16 };
  const vs = [0, ...pts.map(p => p.v)], lo = Math.min(...vs), hi = Math.max(...vs, 1);
  const x = i => pad.l + i * (W - pad.l - pad.r) / Math.max(1, vs.length - 1), y = v => pad.t + (hi - v) / (hi - lo || 1) * (H - pad.t - pad.b);
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}">
    <line x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}" stroke="#2a3760" stroke-dasharray="3 4"/>
    <path d="${vs.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v)}`).join('')}" fill="none" stroke="#9b7bff" stroke-width="2"/>
    <text x="${W - pad.r + 4}" y="${y(vs.at(-1)) + 4}" style="fill:var(--ink);font-weight:700">${sgnp(vs.at(-1))}</text>
    <text x="${W - pad.r + 4}" y="${y(0) + 4}">0</text>
    ${vs.slice(1).map((v, i) => `<circle cx="${x(i + 1)}" cy="${y(v)}" r="9" fill="transparent" data-i="${i}"/>`).join('')}</svg>`;
  el.querySelectorAll('circle').forEach(c => { const p = pts[+c.dataset.i]; c.onpointermove = ev => showTip(ev, `${fmtT(p.t)} · ${p.dir} · ${p.res}<br>${sgnp(p.d)} pip → equity <b>${sgnp(p.v)}</b>`); c.onpointerleave = hideTip; });
}

// ---------- stats ----------
let statRange = 'daily';
function renderStats() {
  const closed = history.filter(s => s.status === 'CLOSED' && s.demo === isDemo);
  const dayKey = t => new Date(t).toDateString();
  const now = new Date();
  const inRange = s => { const d = new Date(s.closedAt);
    if (statRange === 'daily') return dayKey(s.closedAt) === dayKey(now);
    if (statRange === 'weekly') return now - d < 7 * 864e5;
    return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear(); };
  const st = stats(closed.filter(inRange));
  const days = [...Array(7)].map((_, k) => { const d = new Date(now); d.setDate(d.getDate() - (6 - k)); return d; });
  const rows = days.map((d, k) => { const ds = closed.filter(s => dayKey(s.closedAt) === d.toDateString());
    return { label: k === 6 ? 'Today' : d.toLocaleDateString([], { weekday: 'short' }), full: d.toDateString(), v: ds.reduce((a, s) => a + s.pips, 0), n: ds.length, today: k === 6 }; });
  const tot7 = rows.reduce((a, r) => a + r.v, 0);
  const title = { daily: 'Today', weekly: 'Last 7 days', monthly: 'This month' }[statRange];
  $('#statsSlot').innerHTML = `
    <div class="seg">${['daily', 'weekly', 'monthly'].map(r => `<button data-r="${r}" class="${r === statRange ? 'on' : ''}">${r[0].toUpperCase() + r.slice(1)}</button>`).join('')}</div>
    <section class="card hero"><div class="label">Total profit · ${title}</div><div class="num ${st.total < 0 ? 'dn' : 'up'}">${sgnp(st.total)} pip</div></section>
    <div class="grid2">
      <div class="card tile"><div class="label">Win rate</div><div class="num up">${st.winRate}%</div></div>
      <div class="card tile"><div class="label">Signals closed</div><div class="num">${st.n}</div></div>
      <div class="card tile"><div class="label">TP1 / TP2 / TP3</div><div class="num up">${st.tp1} / ${st.tp2} / ${st.tp3}</div></div>
      <div class="card tile"><div class="label">SL hit</div><div class="num dn">${st.sl}</div></div>
    </div>
    <section class="card"><div class="row" style="margin-bottom:4px"><h3 class="sec" style="margin:0">Last 7 days</h3><b class="num ${tot7 < 0 ? 'dn' : 'up'}">${sgnp(tot7)} pip</b></div><div id="weekChart"></div>
      ${closed.length ? '' : '<p class="dim" style="font-size:13px">No live signals closed yet on this device — run the backtest below to see how the engine performs on recent history.</p>'}</section>`;
  document.querySelectorAll('#statsSlot .seg button').forEach(b => b.onclick = () => { statRange = b.dataset.r; renderStats(); });
  barChart($('#weekChart'), rows);
}

function runBacktest() {
  if (!P) return;
  const { trades } = backtest(P, opts());
  const st = stats(trades);
  let eq = 0; const pts = trades.map(t => ({ t: t.sent, v: (eq += t.pips), d: t.pips, dir: t.dir, res: t.result }));
  const span = ((P.m15.c.at(-1).t - P.m15.c[210].t) / 864e5).toFixed(1);
  $('#btSlot').innerHTML = `
    ${isDemo ? '<div class="warnbox">Running on DEMO (synthetic) data because the live feed is offline — these numbers mean nothing for real gold.</div>' : ''}
    <section class="card hero"><div class="label">Backtest · ${span} days · ${st.n} trades</div><div class="num ${st.total < 0 ? 'dn' : 'up'}">${sgnp(st.total)} pip</div></section>
    <div class="grid2">
      <div class="card tile"><div class="label">Win rate</div><div class="num">${st.winRate}%</div></div>
      <div class="card tile"><div class="label">Profit factor</div><div class="num">${st.pf}</div></div>
      <div class="card tile"><div class="label">TP1 / TP2 / TP3</div><div class="num up">${st.tp1} / ${st.tp2} / ${st.tp3}</div></div>
      <div class="card tile"><div class="label">SL / Max DD</div><div class="num dn">${st.sl} / ${st.maxDD}</div></div>
    </div>
    <section class="card"><h3 class="sec">Equity (pips)</h3><div id="eqChart"></div></section>
    <section class="card scroll"><table><tr><th>Sent</th><th>Side</th><th class="r">Entry</th><th>Result</th><th class="r">Pips</th></tr>
      ${trades.slice().reverse().map(t => `<tr><td>${fmtT(t.sent)}</td><td class="${t.dir === 'BUY' ? 'up' : 'dn'}">${t.dir}</td><td class="r num">${f2(t.entry)}</td><td>${t.result}</td><td class="r num ${t.pips < 0 ? 'dn' : 'up'}">${sgnp(t.pips)}</td></tr>`).join('')}</table></section>
    <button class="btn block" id="btRun">Re-run backtest</button>`;
  $('#btRun').onclick = runBacktest;
  if (pts.length) lineChart($('#eqChart'), pts); else $('#eqChart').innerHTML = '<p class="dim">No trades met the criteria in this window. Try lowering strictness in Settings.</p>';
}
$('#btRun').onclick = runBacktest;

// ---------- analysis ----------
function renderAnalysis() {
  if (!lastEval) { $('#anaSlot').innerHTML = '<div class="card"><span class="spin"></span> Loading…</div>'; return; }
  const e = lastEval, piv = dailyPivots(mkt.h1), sw = swings(mkt.h1.slice(-120), 3);
  const row = (n, s) => `<tr><td><b>${n}</b></td><td class="${s.score >= 0 ? 'up' : 'dn'}">${s.e20 > s.e50 && s.e50 > s.e200 ? 'Bull ▲' : s.e20 < s.e50 && s.e50 < s.e200 ? 'Bear ▼' : 'Mixed'}</td>
    <td class="r num">${s.rsi.toFixed(0)}</td><td class="r num ${s.hist >= 0 ? 'up' : 'dn'}">${s.hist.toFixed(2)}</td><td class="r num">${s.adx.toFixed(0)}</td><td>${s.haBull ? '🟢' : '🔴'}</td>
    <td class="r num ${s.score >= 0 ? 'up' : 'dn'}">${sgnp(Math.round(s.score * 100))}</td></tr>`;
  const levels = [];
  if (piv) levels.push(['R2', piv.R2], ['R1', piv.R1], ['Prev-day high', piv.PDH], ['Pivot', piv.P], ['Prev-day low', piv.PDL], ['S1', piv.S1], ['S2', piv.S2]);
  sw.highs.slice(-2).forEach(h => levels.push(['1H swing high', h.p])); sw.lows.slice(-2).forEach(l => levels.push(['1H swing low', l.p]));
  levels.push(['EMA200 (1H)', e.s1.e200], ['EMA200 (4H)', e.s4.e200]);
  levels.sort((a, b) => b[1] - a[1]);
  const eur = eurChange();
  const aiFresh = ai?.plan && Date.now() - ai.at < 6 * 36e5;
  $('#anaSlot').innerHTML = `
    <section class="card"><div class="label">Overall confluence</div>
      <div class="gauge"><i style="left:calc(${50 + e.total / 2}% - 2px)"></i></div>
      <div class="gscale"><span>SELL</span><span>Neutral</span><span>BUY</span></div>
      <p style="margin-top:10px">Technical <b class="num">${sgnp(Math.round(e.tech))}</b> + Fundamental <b class="num">${sgnp(Math.round(e.fundAdj))}</b> = <b class="num ${e.total >= 0 ? 'up' : 'dn'}">${sgnp(Math.round(e.total))}</b></p>
      <p class="muted" style="font-size:13px">Weights: 4H 40% · 1H 35% · 15m 25%. Signal fires at ±${cfg.minScore} with HTF alignment and a 15m trigger.</p></section>
    <section class="card scroll"><h3 class="sec">Timeframes</h3><table>
      <tr><th>TF</th><th>Trend</th><th class="r">RSI</th><th class="r">MACD h</th><th class="r">ADX</th><th>HA</th><th class="r">Score</th></tr>
      ${row('4H', e.s4)}${row('1H', e.s1)}${row('15m', e.s15)}</table>
      <p class="dim" style="font-size:12.5px;margin-top:8px">ATR(15m) ${f2(e.atr)} ≈ ${pips(e.atr)} pip · Session: ${esc(e.sess.name)}</p></section>
    <section class="card"><h3 class="sec">Key levels</h3><table>${levels.map(([n, v]) => `<tr><td>${n}</td><td class="r num ${v > lastPx ? 'dn' : 'up'}">${f2(v)}</td><td class="r dim num">${sgnp(pips(v - lastPx))}p</td></tr>`).join('')}
      <tr><td><b>Price now</b></td><td class="r num" style="color:var(--cyan)"><b>${f2(lastPx)}</b></td><td></td></tr></table>
      <p class="dim" style="font-size:12px;margin-top:6px">Red = resistance above price, green = support below.</p></section>
    <section class="card"><h3 class="sec">Fundamentals</h3>
      <table><tr><td>USD proxy (EUR/USD 24h)</td><td class="r num ${eur > 0 ? 'up' : 'dn'}">${eur == null ? '—' : sgnp(eur.toFixed(2)) + '%'}</td></tr>
      <tr><td class="dim" colspan="2" style="font-size:12.5px">EUR up ⇒ dollar weaker ⇒ supportive for gold (and vice-versa).</td></tr>
      <tr><td>AI news bias</td><td class="r">${aiFresh ? `<b class="num ${ai.plan.bias >= 0 ? 'up' : 'dn'}">${sgnp(ai.plan.bias)}</b> · news risk ${esc(ai.plan.news_risk || '?')}` : '<span class="dim">run AI tab</span>'}</td></tr></table></section>`;
}

// ---------- AI ----------
function md(s) { // tiny safe markdown → html
  return esc(s).split(/\n{2,}/).map(p => {
    if (/^#{1,3} /.test(p)) return `<h3>${p.replace(/^#+ /, '')}</h3>`;
    if (/^\s*[-*] /m.test(p)) return '<ul>' + p.split('\n').filter(Boolean).map(l => `<li>${l.replace(/^\s*[-*] /, '')}</li>`).join('') + '</ul>';
    return `<p>${p.replace(/\n/g, '<br>')}</p>`;
  }).join('').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}
function renderAI() {
  if (!ai) { $('#aiSlot').innerHTML = cfg.apiKey ? '' : '<div class="warnbox">Add your Anthropic API key under More → Settings to enable the AI analyst. The rest of KRONOS·AU works without it.</div>'; return; }
  const p = ai.plan || {};
  const lvl = (n, v) => v ? `<div class="lvl"><div class="label">${n}</div><div class="num" data-copy="${(+v).toFixed(2)}" style="font-size:20px">${f2(+v)}<span class="copy">⧉</span></div></div>` : '';
  $('#aiSlot').innerHTML = `
    <section class="card sig ${p.action === 'BUY' ? 'buy' : ''}">
      <div class="sig-head"><div><div class="label">AI plan · ${fmtT(ai.at)}</div><div class="dim" style="font-size:12px">${esc(ai.model || '')}</div></div>
        <span class="dir ${p.action === 'WAIT' ? '' : p.action}" style="${p.action === 'WAIT' ? 'color:var(--amber);border-color:var(--amber)' : ''}">${esc(p.action || '—')}</span></div>
      ${p.summary ? `<p style="margin-bottom:12px">${esc(p.summary)}</p>` : ''}
      <span class="badge v">Confidence ${p.confidence ?? '—'}%</span><span class="badge ${p.news_risk === 'HIGH' ? 'red' : p.news_risk === 'MEDIUM' ? 'warn' : ''}">News risk ${esc(p.news_risk || '—')}</span>
      <div class="grid2" style="margin-top:6px">${lvl('Entry', p.entry)}${lvl('Stop loss', p.sl)}${lvl('TP 1', p.tp1)}${lvl('TP 2', p.tp2)}${lvl('TP 3', p.tp3)}</div>
      ${p.drivers?.length ? `<div class="reason" style="margin-top:12px"><div class="label" style="color:var(--violet)">Drivers</div><ul>${p.drivers.map(d => `<li>${esc(d)}</li>`).join('')}</ul></div>` : ''}
      ${p.events_next_24h?.length ? `<div class="reason"><div class="label" style="color:var(--amber)">Next 24h events</div><ul>${p.events_next_24h.map(d => `<li>${esc(d)}</li>`).join('')}</ul></div>` : ''}
    </section>
    <section class="card prose">${md(ai.prose)}</section>
    ${ai.sources?.length ? `<section class="card src"><div class="label" style="margin-bottom:6px">Sources</div>${ai.sources.map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>`).join('')}</section>` : ''}`;
}
$('#aiRun').onclick = async () => {
  if (!lastEval) return toast('Market data still loading');
  const btn = $('#aiRun'); btn.disabled = true;
  const e = lastEval, piv = dailyPivots(mkt.h1);
  const snapshot = {
    time_utc: new Date().toISOString(), price: +lastPx.toFixed(2), data: isDemo ? 'DEMO synthetic data (feed offline)' : 'live PAXG/USDT aligned to broker',
    confluence: Math.round(e.tech), leaning: e.dir, atr15m: +e.atr.toFixed(2), session: e.sess.name,
    tf: Object.fromEntries([['4H', e.s4], ['1H', e.s1], ['15m', e.s15]].map(([k, s]) => [k, { ema20: +s.e20.toFixed(2), ema50: +s.e50.toFixed(2), ema200: +s.e200.toFixed(2), rsi: +s.rsi.toFixed(1), macd_hist: +s.hist.toFixed(2), adx: +s.adx.toFixed(1), ha: s.haBull ? 'bull' : 'bear' }])),
    pivots: piv && Object.fromEntries(Object.entries(piv).map(([k, v]) => [k, +v.toFixed(2)])),
    eurusd_24h_pct: eurChange() == null ? null : +eurChange().toFixed(2),
  };
  try {
    ai = await analyse({ apiKey: cfg.apiKey, model: cfg.model, snapshot, onStatus: s => $('#aiSlot').innerHTML = `<div class="card"><span class="spin"></span> ${esc(s)}</div>` });
    LS.set('ai', ai); scan();
  } catch (err) { $('#aiSlot').innerHTML = `<div class="warnbox">${esc(err.message || err)}</div>`; btn.disabled = false; return; }
  btn.disabled = false; renderAI();
};

// ---------- settings ----------
function renderSettings() {
  $('#minScore').value = cfg.minScore; $('#minScoreV').textContent = cfg.minScore;
  $('#avoidRoll').checked = cfg.avoidRollover; $('#notify').checked = cfg.notify;
  $('#apiKey').value = cfg.apiKey; $('#model').value = cfg.model; $('#balance').value = cfg.balance; $('#riskPct').value = cfg.riskPct;
  $('#offsetInfo').textContent = `Current offset: ${cfg.offset >= 0 ? '+' : ''}${cfg.offset.toFixed(2)} (PAXG feed → your broker). Set it once while the market is open.`;
}
$('#minScore').oninput = e => { cfg.minScore = +e.target.value; $('#minScoreV').textContent = cfg.minScore; saveCfg(); };
$('#minScore').onchange = () => { if (P) { scan(); } };
$('#avoidRoll').onchange = e => { cfg.avoidRollover = e.target.checked; saveCfg(); };
$('#notify').onchange = async e => {
  cfg.notify = e.target.checked; saveCfg();
  if (cfg.notify && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
};
$('#apiKey').onchange = e => { cfg.apiKey = e.target.value.trim(); saveCfg(); toast('API key saved on this device'); };
$('#model').onchange = e => { cfg.model = e.target.value; saveCfg(); };
$('#balance').onchange = e => { cfg.balance = e.target.value; saveCfg(); };
$('#riskPct').onchange = e => { cfg.riskPct = e.target.value; saveCfg(); };
$('#calib').onclick = async () => {
  const bp = +$('#brokerPx').value; if (!bp) return toast('Enter your broker price');
  try { const raw = await fetchPrice('PAXGUSDT', 0); cfg.offset = +(bp - raw).toFixed(2); saveCfg(); toast(`Offset set to ${cfg.offset}`); refreshMarket(); renderSettings(); }
  catch { toast('Live feed offline — try again later'); }
};
$('#resetHist').onclick = () => { if (confirm('Delete all tracked signals on this device?')) { history = []; LS.set('signals', []); toast('History cleared'); render(); } };
$('#exportCsv').onclick = () => {
  const rows = [['sent', 'dir', 'entry', 'sl', 'tp1', 'tp2', 'tp3', 'status', 'result', 'pips', 'confidence', 'closed']]
    .concat(history.filter(s => !s.demo).map(s => [new Date(s.sent).toISOString(), s.dir, s.entry.toFixed(2), s.sl0.toFixed(2), ...s.tp.map(t => t.toFixed(2)), s.status, s.result || '', s.pips, s.conf, s.closedAt ? new Date(s.closedAt).toISOString() : '']));
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map(r => r.join(',')).join('\n')], { type: 'text/csv' }));
  a.download = 'kronos-au-signals.csv'; a.click();
};

// copy buttons (event delegation)
document.addEventListener('click', e => { const el = e.target.closest('[data-copy]'); if (el) copy(el.dataset.copy); });

// ---------- boot ----------
refreshMarket();
setInterval(refreshMarket, 60_000);
setInterval(refreshPrice, 5_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshMarket(); });
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
