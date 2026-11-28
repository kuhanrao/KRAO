// KRONOS·AU — app controller: live loop, signal lifecycle, rendering.
import { loadMarket, demoMarket, livePrice, price as paxgPrice, pingBridge, trade, marketNews } from './data.js';
import { precompute, evaluate, buildSignal, step, backtest, stats, DEFAULTS, PIP, pips, ENTRY_TF, lastClosed as lastBar } from './engine.js';
import { dailyPivots } from './indicators.js';
import { analyse, geminiModels } from './ai.js';

// ---------- state & storage ----------
const LS = {
  get(k, d) { try { const v = localStorage.getItem('kronos.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('kronos.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const cfg = Object.assign({ source: null, bridgeUrl: '', offset: 0, tvSymbol: 'OANDA:XAUUSD', minScore: DEFAULTS.minScore, avoidRollover: true,
  notify: false, apiKey: '', model: 'claude-opus-5-5', balance: '', riskPct: '1',
  entryTf: 'm5', execMode: 'off', lots: '0.03', tradeToken: '', aiProvider: null, gemKey: '', gemModel: '' }, LS.get('cfg', {}));
if (!cfg.aiProvider) cfg.aiProvider = cfg.apiKey ? 'anthropic' : 'gemini'; // keep existing Claude users on Claude
const aiKey = () => cfg.aiProvider === 'gemini' ? cfg.gemKey : cfg.apiKey;
const saveCfg = () => LS.set('cfg', cfg);
let history = LS.get('signals', []);
let mkt = null, P = null, lastPx = null, isDemo = false, lastEval = null, srcLabel = '', ai = LS.get('ai', null);
let tstat = null, tstatErr = ''; // last MT5 trade status from the bridge
const opts = () => ({ ...DEFAULTS, minScore: cfg.minScore, avoidRollover: cfg.avoidRollover, entryTf: cfg.entryTf });
const ET = () => ENTRY_TF[cfg.entryTf === 'm5' && P?.m5 ? 'm5' : 'm15'];

const $ = s => document.querySelector(s);
const f2 = v => v == null || isNaN(v) ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sgnp = v => (v > 0 ? '+' : '') + v;
const fmtT = t => new Date(t).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const zr = z => `${z.lo.toFixed(1)}–${z.hi.toFixed(1)}`;
const stars = s => '★'.repeat(Math.max(1, Math.min(5, Math.ceil((s - 2) / 3))));
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(() => t.style.display = 'none', 2200); }
async function copy(txt) { try { await navigator.clipboard.writeText(txt); toast('Copied ' + txt.split('\n')[0]); } catch { toast('Copy failed'); } }
const running = () => history.find(s => s.status === 'RUNNING' && s.demo === isDemo);
const view = () => document.querySelector('.view.on').id.slice(2);

// ---------- navigation ----------
function go(v) {
  document.querySelectorAll('nav.tabs button').forEach(x => x.classList.toggle('on', x.dataset.v === v));
  document.querySelectorAll('.view').forEach(x => x.classList.toggle('on', x.id === 'v-' + v));
  $('#gear').classList.toggle('on', v === 'settings');
  render();
  // Settings has no bottom tab: jump straight to its content so it's obvious it opened (on small screens the
  // header + price card would otherwise fill the whole view)
  if (v === 'settings') $('#v-settings').scrollIntoView({ block: 'start' }); else window.scrollTo(0, 0);
}
document.querySelectorAll('nav.tabs button').forEach(b => b.onclick = () => go(b.dataset.v));
$('#gear').onclick = () => go(view() === 'settings' ? 'signal' : 'settings'); // tap again to go back

// ---------- data loop ----------
let refreshing = false;
async function refreshMarket() {
  if (refreshing) return;
  refreshing = true;
  try { await loadAndScan(); } finally { refreshing = false; }
}
async function loadAndScan() {
  try {
    mkt = await loadMarket(cfg); isDemo = false; srcLabel = mkt.source;
  } catch (e) {
    console.warn('primary feed failed', e);
    let ok = false;
    if (cfg.source === 'mt5') { // MT5 bridge down → fall back to the PAXG feed
      try { mkt = await loadMarket({ ...cfg, source: 'paxg' }); isDemo = false; srcLabel = 'PAXG · MT5 bridge offline'; ok = true; toast('MT5 bridge unreachable, using the PAXG feed'); } catch {}
    }
    if (!ok) { if (!mkt || !mkt.demo) mkt = demoMarket(7, 4150 + (cfg.offset || 0)); isDemo = true; srcLabel = mkt.source; }
  }
  P = precompute(mkt);
  lastPx = mkt.m15.at(-1).c;
  trackSignals(); scan(); render();
}

async function refreshPrice() {
  if (isDemo || !mkt || document.hidden) return;
  try {
    lastPx = await livePrice(/PAXG/.test(srcLabel) ? { ...cfg, source: 'paxg' } : cfg);
    for (const b of [mkt.m15.at(-1), mkt.m5?.at(-1)]) if (b) { b.c = lastPx; b.h = Math.max(b.h, lastPx); b.l = Math.min(b.l, lastPx); }
    for (const sg of history) if (sg.status === 'RUNNING' && !sg.demo && Date.now() - sg.sent < 9e5 + 6e4) {
      sg.ext = sg.ext || { h: sg.entry, l: sg.entry }; sg.ext.h = Math.max(sg.ext.h, lastPx); sg.ext.l = Math.min(sg.ext.l, lastPx);
    }
    trackSignals(); renderHero();
    if (view() === 'signal') renderSignal();
    if (view() === 'chart') kchart.update();
  } catch { /* next tick */ }
}

// Replay each running signal from its original parameters over bars since it was sent (idempotent).
function trackSignals() {
  let changed = false;
  for (const s of history) {
    if (s.status !== 'RUNNING' || s.demo !== isDemo) continue;
    const fresh = { ...s, sl: s.sl0, hit: 0, be: false, barsSeen: 0, status: 'RUNNING', result: null, pips: 0 };
    const ext = s.ext || { h: s.entry, l: s.entry };
    const eb = mkt.m15.find(b => b.t <= s.sent && b.t + 9e5 > s.sent);
    step(fresh, { t: s.sent, o: s.entry, h: ext.h, l: ext.l, c: eb ? eb.c : lastPx }, opts());
    for (const b of mkt.m15) if (b.t > s.sent) step(fresh, b, opts());
    if (fresh.status === 'CLOSED') notify(`XAUUSD ${s.dir} closed · ${fresh.result} · ${sgnp(fresh.pips)} pip`);
    else if (fresh.hit > s.hit) notify(`XAUUSD ${s.dir} · TP${fresh.hit} hit${fresh.hit === 1 ? ' · SL → break-even' : ''}`);
    Object.assign(s, fresh); changed = true;
  }
  if (changed) LS.set('signals', history.filter(s => !s.demo));
}

function scan() {
  const i = lastBar(P, opts()); // last CLOSED bar of the entry timeframe (5m or 15m)
  lastEval = evaluate(P, i, opts(), { eurChg: eurChange(), ai: ai?.plan ? { bias: ai.plan.bias, at: ai.at } : null });
  if (!lastEval) return;
  const lastDone = history.filter(s => s.demo === isDemo && s.status === 'CLOSED').at(-1);
  const cooling = lastDone && lastDone.closedAt > lastEval.t - 36e5; // 1h pause after a trade closes
  if (lastEval.ok && !running() && !cooling && !history.some(s => s.id === `${lastEval.t}-${lastEval.dir}`)) {
    const sig = buildSignal(P, lastEval, opts(), lastPx);
    sig.sent = Date.now(); sig.demo = isDemo;
    history.push(sig);
    saveHist();
    notify(`NEW XAUUSD ${sig.dir} @ ${f2(sig.entry)} · SL ${f2(sig.sl)} · TP1 ${f2(sig.tp[0])}`);
    if (cfg.execMode === 'auto' && tradeReady()) execute(sig, 'auto');
  }
}
const saveHist = () => { if (!isDemo) LS.set('signals', history.filter(s => !s.demo)); };

// ---------- MT5 execution (via the bridge, started with --trade) ----------
const tradeReady = () => cfg.source === 'mt5' && !isDemo && !/offline/.test(srcLabel);
const maxSlip = s => +Math.max(0.5, 0.25 * s.risk).toFixed(2); // max price drift from the signal before we refuse
const orderLots = s => lotSize(s) ?? Math.max(0.01, +cfg.lots || 0.03);
const canClick = s => s.status === 'RUNNING' && !s.hit && !s.demo && (!s.exec || s.exec.status === 'error')
  && Math.abs(lastPx - s.entry) <= maxSlip(s) && Date.now() - s.sent < 15 * 6e4;

async function ensureToken() {
  if (cfg.tradeToken) return;
  try { cfg.tradeToken = (await trade.token(cfg)).token; saveCfg(); } catch { /* phone: user pastes it */ }
}

async function execute(sig, how) {
  if (sig.exec && sig.exec.status !== 'error') return;
  const volume = orderLots(sig);
  sig.exec = { status: 'sending', how, at: Date.now(), volume }; renderSignal();
  try {
    if (!tradeReady()) throw new Error('MT5 bridge is not the live data source');
    await ensureToken();
    const r = await trade.order(cfg, { id: sig.id, side: sig.dir, volume, sl: +sig.sl0.toFixed(2), tp: sig.tp.map(t => +t.toFixed(2)), ref: sig.entry, max_slip: maxSlip(sig) });
    sig.exec = { status: 'filled', how, at: Date.now(), volume, entry: r.entry, legs: r.legs, tickets: r.tickets, warn: r.warning || '' };
    notify(`MT5 ${sig.dir} ${volume.toFixed(2)} lot filled @ ${f2(r.entry)}${r.warning ? ' · ' + r.warning : ''}`);
  } catch (e) {
    sig.exec = { status: 'error', how, at: Date.now(), volume, msg: e.message };
    if (/token/.test(e.message)) { cfg.tradeToken = ''; saveCfg(); }
    notify('MT5 order not placed: ' + e.message);
  }
  saveHist(); renderSignal(); refreshTrade();
}

async function closeOnMt5(sig) {
  if (!confirm(`Close the ${sig.dir} trade on MT5 now at market?`)) return;
  try { await trade.close(cfg, sig.id); sig.exec.closedManually = Date.now(); saveHist(); toast('Closed on MT5'); }
  catch (e) { toast('Close failed: ' + e.message); }
  refreshTrade();
}

async function refreshTrade() {
  const live = history.some(s => s.exec?.status === 'filled' && !s.exec.done);
  if (!tradeReady() || (cfg.execMode === 'off' && !live) || document.hidden) return;
  try {
    await ensureToken();
    tstat = await trade.status(cfg); tstatErr = '';
    for (const s of history) if (s.exec?.status === 'filled' && !s.exec.done && !tstat.open.some(g => g.id === s.id)) { s.exec.done = Date.now(); saveHist(); }
  } catch (e) { tstat = null; tstatErr = e.message; }
  if (view() === 'signal') renderSignal();
}
const brokerGroup = s => tstat?.open.find(g => g.id === s.id);

function execBlock(s) {
  const ex = s.exec, g = brokerGroup(s);
  if (s.demo) return '';
  if (ex?.status === 'sending') return `<div class="exec"><span class="spin"></span> Sending ${ex.volume.toFixed(2)} lot to MT5…</div>`;
  if (ex?.status === 'filled') {
    const head = `<b class="up">✅ MT5 filled</b> ${ex.volume.toFixed(2)} lot @ <b class="num">${f2(ex.entry)}</b> · ${ex.legs} leg${ex.legs > 1 ? 's' : ''} · ${ex.how === 'auto' ? 'auto' : 'one-click'}`;
    const warn = ex.warn ? `<div class="dim" style="font-size:12.5px">⚠ ${esc(ex.warn)}</div>` : '';
    if (g) return `<div class="exec">${head}${warn}<div class="exec-row"><span class="muted">At broker: ${g.legs} open · ${g.volume.toFixed(2)} lot · SL ${f2(g.sl)} · P/L <b class="num ${g.profit < 0 ? 'dn' : 'up'}">${g.profit.toFixed(2)} ${esc(tstat.account?.currency || '')}</b></span>
      <button class="btn" data-act="close" data-id="${esc(s.id)}" style="color:var(--sell)">Close on MT5</button></div></div>`;
    return `<div class="exec">${head}${warn}<div class="dim" style="font-size:12.5px">${ex.done ? 'Closed at the broker.' : tstatErr ? 'Broker status: ' + esc(tstatErr) : 'Checking broker status…'}</div></div>`;
  }
  const err = ex?.status === 'error' ? `<div class="warnbox" style="margin:8px 0 0">MT5 order not placed: ${esc(ex.msg)}</div>` : '';
  if (cfg.execMode === 'off') return err;
  if (!tradeReady()) return `<div class="exec dim" style="font-size:12.5px">Execution needs the MT5 bridge as the live data source.</div>${err}`;
  if (canClick(s)) return `<div class="exec"><button class="btn primary block" data-act="exec" data-id="${esc(s.id)}">${ex ? 'Retry' : 'Execute'} ${s.dir} ${orderLots(s).toFixed(2)} lot on MT5</button>
    <div class="dim" style="font-size:12px;margin-top:6px">Market order with SL ${f2(s.sl0)} and TP1–3. Refused if price is more than ${maxSlip(s).toFixed(2)} away from the signal.</div></div>${err}`;
  return `${err}<div class="exec dim" style="font-size:12.5px">${s.hit ? 'TP1 already passed' : Date.now() - s.sent >= 15 * 6e4 ? 'Signal older than 15 min' : 'Price moved too far from the entry'}, so it can't be executed now.</div>`;
}

function eurChange() {
  const e = mkt?.eur; if (!e || e.length < 25) return undefined;
  return 100 * (e.at(-1).c / e.at(-25).c - 1);
}

// ---- alerts: toast always; with alerts on also beep, vibrate, system notification and a tab-title flag ----
// Phones only let a page play sound after the user has tapped it once, so unlock audio on the first tap.
let actx = null;
function unlockAudio() {
  try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch { /* no audio */ }
}
document.addEventListener('pointerdown', unlockAudio, { passive: true });
function beep() {
  try {
    unlockAudio();
    [0, 0.32].forEach(dt => { const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime + dt;
      o.connect(g); g.connect(actx.destination); o.frequency.value = 988; g.gain.setValueAtTime(.12, t); g.gain.exponentialRampToValueAtTime(.001, t + .25); o.start(t); o.stop(t + .26); });
  } catch { /* no audio */ }
}
async function systemNotify(msg) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  // Android Chrome forbids `new Notification()` (it throws); it must go through the service worker
  try { const reg = await navigator.serviceWorker?.getRegistration(); if (reg) return await reg.showNotification('KRONOS·AU', { body: msg, icon: 'icons/icon.svg', tag: 'kronos', renotify: true, vibrate: [200, 100, 200] }); } catch { /* fall through */ }
  try { new Notification('KRONOS·AU', { body: msg, icon: 'icons/icon.svg' }); } catch { /* unsupported */ }
}
const baseTitle = document.title;
document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = baseTitle; });
function notify(msg) {
  toast(msg);
  if (!cfg.notify) return;
  try { navigator.vibrate?.([200, 100, 200]); } catch {}
  beep();
  systemNotify(msg);
  if (document.hidden) document.title = '🔔 ' + msg.slice(0, 40);
}

// ---------- header: chrono dial + price hero ----------
let lastBucket = 0;
function tickDial() {
  const per = cfg.entryTf === 'm5' ? 3e5 : 9e5, now = Date.now();
  const ms = per - (now % per), frac = 1 - ms / per, s = Math.floor(ms / 1000);
  $('#dialArc').setAttribute('stroke-dasharray', `${(frac * 106.8).toFixed(1)} 107`);
  $('#dialTxt').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  $('#dial').title = `Next ${per === 3e5 ? '5m' : '15m'} candle`;
  // re-scan a few seconds after every entry-TF candle closes, so 5m entries aren't up to a minute late
  const bucket = Math.floor((now - 4000) / per);
  if (lastBucket && bucket !== lastBucket && mkt && !document.hidden) refreshMarket();
  lastBucket = bucket;
}
setInterval(tickDial, 1000); tickDial();

function renderHero() {
  if (lastPx == null) return;
  $('#px').textContent = f2(lastPx);
  const chip = $('#srcChip'); chip.className = 'chip' + (isDemo || /offline/.test(srcLabel) ? ' demo' : '');
  $('#srcTxt').textContent = isDemo ? 'DEMO' : /MT5/.test(srcLabel) && !/offline/.test(srcLabel) ? 'LIVE · MT5' : 'LIVE · PAXG';
  chip.title = srcLabel;
  const h1 = mkt.h1, ref = h1.length > 24 ? h1.at(-25).c : h1[0].c, ch = lastPx - ref, pct = 100 * ch / ref;
  $('#chg').innerHTML = `<span class="${ch >= 0 ? 'up' : 'dn'}">${ch >= 0 ? '▲' : '▼'} ${f2(Math.abs(ch))} (${pct.toFixed(2)}%)</span> <span class="dim">24h</span>`;
  const cl = mkt.m15.slice(-96).map(b => b.c), lo = Math.min(...cl), hi = Math.max(...cl);
  const W = 300, H = 36, d = cl.map((v, i) => `${i ? 'L' : 'M'}${(i * W / (cl.length - 1)).toFixed(1)},${(H - 2 - (v - lo) / (hi - lo || 1) * (H - 4)).toFixed(1)}`).join('');
  const sp = $('#spark'); sp.setAttribute('viewBox', `0 0 ${W} ${H}`);
  sp.innerHTML = `<defs><linearGradient id="sg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e9b949" stop-opacity=".35"/><stop offset="1" stop-color="#e9b949" stop-opacity="0"/></linearGradient></defs>
    <path d="${d}L${W},${H}L0,${H}Z" fill="url(#sg)"/><path d="${d}" fill="none" stroke="#e9b949" stroke-width="1.6" vector-effect="non-scaling-stroke"/>`;
}

function render() {
  renderHero();
  const v = view();
  if (v === 'signal') renderSignal();
  if (v === 'chart') renderChart();
  if (v === 'levels') renderLevels();
  if (v === 'stats') renderStats();
  if (v === 'ai') renderAI();
  if (v === 'settings') renderSettings();
}

// ---------- signal ----------
function lotSize(s) {
  const bal = +cfg.balance, r = +cfg.riskPct;
  if (!bal || !r) return null;
  return Math.max(0.01, Math.floor(bal * r / 100 / (s.risk / PIP * 10) * 100) / 100);
}

function signalCard(s) {
  const live = s.status === 'RUNNING', sg = s.dir === 'BUY' ? 1 : -1;
  const fl = live ? pips(sg * (lastPx - s.entry)) : s.pips;
  const tags = [`<span class="tag">Confidence ${s.conf}%</span>`, `<span class="tag">${s.entryTf === 'm5' ? '5m' : '15m'} entry</span>`];
  if (s.demo) tags.push('<span class="tag bad">DEMO DATA</span>');
  if (live && !s.hit) tags.push('<span class="tag">Live · awaiting TP1</span>');
  if (s.hit) tags.push(`<span class="tag ok">TP${s.hit} hit${s.be ? ' · SL at break-even' : ''}${s.hit >= 2 ? ' · trailing' : ''}</span>`);
  if (!live) tags.push(`<span class="tag ${s.pips < 0 ? 'bad' : 'ok'}">Closed · ${s.result}</span>`);
  const lot = lotSize(s);
  const rr = s.tp.map(t => (Math.abs(t - s.entry) / s.risk).toFixed(1));
  const rung = (cls, k, v, why) => `<div class="rung ${cls}"><span class="k">${k}</span><span class="v" data-copy="${v.toFixed(2)}">${f2(v)}<span class="cp">⧉</span></span><span class="why">${esc(why || '')}</span></div>`;
  const slK = s.hit >= 2 ? 'SL·TRAIL' : s.be ? 'SL·BE' : 'STOP';
  const pos = Math.max(0, Math.min(100, 100 * (sg * (lastPx - s.sl0)) / (sg * (s.tp[2] - s.sl0))));
  const all = `XAUUSD ${s.dir}\nEntry ${s.entry.toFixed(2)}\nSL ${s.sl.toFixed(2)}\nTP1 ${s.tp[0].toFixed(2)}\nTP2 ${s.tp[1].toFixed(2)}\nTP3 ${s.tp[2].toFixed(2)}`;
  return `<section class="card gold">
    <div class="sig-banner ${s.dir}"><div><div class="label">XAUUSD signal</div><div class="side">${s.dir === 'BUY' ? '▲' : '▼'} ${s.dir}</div></div>
      <div class="pnl"><div class="label">${live ? 'Running' : 'Result'}</div><b class="${fl < 0 ? 'dn' : 'up'}">${sgnp(fl)} pip</b></div></div>
    <div class="tags">${tags.join('')}</div>
    <div class="ladder">
      ${rung('tp' + (s.hit >= 3 ? ' hit' : ''), 'TP 3', s.tp[2], `${s.tpWhy?.[2] || ''} · ${rr[2]}R`)}
      ${rung('tp' + (s.hit >= 2 ? ' hit' : ''), 'TP 2', s.tp[1], `${s.tpWhy?.[1] || ''} · ${rr[1]}R`)}
      ${rung('tp' + (s.hit >= 1 ? ' hit' : ''), 'TP 1', s.tp[0], `${s.tpWhy?.[0] || ''} · ${rr[0]}R`)}
      ${rung('entry', 'ENTRY', s.entry, s.limit ? `limit ≈ ${f2(s.limit)}` : 'market')}
      ${rung('sl' + (s.be ? ' be' : ''), slK, s.sl, s.be ? 'risk-free' : (s.slWhy || '') + ` · ${pips(s.risk)} pip`)}
    </div>
    ${live ? `<div class="progress"><i style="left:${pos}%"></i></div><div class="pscale"><span>STOP</span><span>ENTRY → TARGETS</span><span>TP3</span></div>` : ''}
    ${execBlock(s)}
    <ul class="why-list">${s.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
    <div class="foot"><span class="muted" style="font-size:13px">⏱ ${fmtT(s.sent)}${lot ? ` · Lot <b class="num au">${lot.toFixed(2)}</b>` : ''}</span><button class="btn" data-copy="${esc(all)}">⧉ Copy all</button></div>
  </section>`;
}

function renderSignal() {
  const r = running();
  let html;
  if (r) html = signalCard(r);
  else if (lastEval) {
    const e = lastEval, a = Math.min(1, Math.abs(e.total) / 100), col = e.total >= 0 ? '#2fd8c0' : '#ff6a4d', thr = cfg.minScore / 100;
    const C = 2 * Math.PI * 62;
    const above = e.zones.filter(z => z.lo > lastPx).sort((x, y) => x.lo - y.lo)[0], below = e.zones.filter(z => z.hi < lastPx).sort((x, y) => y.hi - x.hi)[0];
    html = `<section class="card gold">
      <div class="label" style="text-align:center">Scanning · no trade yet</div>
      <div class="scan-ring"><svg viewBox="0 0 150 150">
        <circle cx="75" cy="75" r="62" fill="none" stroke="#2a241c" stroke-width="10"/>
        <circle cx="75" cy="75" r="62" fill="none" stroke="#e9b949" stroke-width="12" stroke-dasharray="2 ${C}" stroke-dashoffset="${-C * thr}" transform="rotate(-90 75 75)"/>
        <circle cx="75" cy="75" r="62" fill="none" stroke="${col}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${(C * a).toFixed(1)} ${C}" transform="rotate(-90 75 75)"/>
        <g class="sweep"><line x1="75" y1="75" x2="75" y2="20" stroke="#e9b94955" stroke-width="2"/></g></svg>
        <div class="c"><div><b class="${e.total >= 0 ? 'up' : 'dn'}">${sgnp(Math.round(e.total))}</b><span class="label">lean ${e.dir}</span></div></div></div>
      <p class="muted" style="text-align:center;font-size:13.5px">A signal fires when the score reaches ±${cfg.minScore} (gold tick), ${e.entryTf === 'm5' ? '4H, 1H and 15m agree, a 5m' : '4H and 1H agree, a 15m'} trigger prints and there's room before the next SnR zone.${cfg.execMode !== 'off' ? ` <b class="au">Execution: ${cfg.execMode === 'auto' ? 'AUTO' : 'one-click'}</b>` : ''}</p>
      <ul class="checks">${e.blockers.length ? e.blockers.map(b => `<li>⏳ <span>${esc(b)}</span></li>`).join('') : '<li>✅ All conditions met; the signal fires on the next scan</li>'}
        ${above ? `<li>🟥 <span>Resistance ${zr(above)} <span class="dim">· ${pips(above.lo - lastPx)} pip above</span></span></li>` : ''}
        ${below ? `<li>🟩 <span>Support ${zr(below)} <span class="dim">· ${pips(lastPx - below.hi)} pip below</span></span></li>` : ''}
        <li>🕰 <span class="muted">${esc(e.sess.name)} session</span></li></ul>
    </section>`;
  } else html = `<section class="card"><span class="spin"></span> Reading the market…</section>`;
  $('#signalSlot').innerHTML = html;
  const closed = history.filter(s => s.status === 'CLOSED' && s.demo === isDemo).slice(-5).reverse();
  $('#recentSlot').innerHTML = closed.length ? `<section class="card"><h3 class="sec">Recent signals</h3><table><tr><th>Sent</th><th>Side</th><th>Result</th><th class="r">Pips</th></tr>${closed.map(s => `<tr><td>${fmtT(s.sent)}</td><td class="${s.dir === 'BUY' ? 'up' : 'dn'}">${s.dir}</td><td>${s.result}</td><td class="r num ${s.pips < 0 ? 'dn' : 'up'}">${sgnp(s.pips)}</td></tr>`).join('')}</table></section>` : '';
}

// ---------- live chart (TradingView Lightweight Charts + SnR overlay) ----------
const tzShift = () => -new Date().getTimezoneOffset() * 60; // show local time on the axis
const kchart = {
  chart: null, series: null, lines: [], tf: 'm15', zonesEl: null, fitted: false,
  init() {
    if (this.chart) return true;
    if (!window.LightweightCharts) return false;
    const LC = window.LightweightCharts, el = $('#kchart');
    el.innerHTML = '';
    this.chart = LC.createChart(el, {
      autoSize: true, layout: { background: { color: '#100e0c' }, textColor: '#b9a98c', fontFamily: 'Space Grotesk, sans-serif' },
      grid: { vertLines: { color: '#1c1814' }, horzLines: { color: '#1c1814' } },
      rightPriceScale: { borderColor: '#2a241c' }, timeScale: { borderColor: '#2a241c', timeVisible: true, secondsVisible: false },
      crosshair: { mode: LC.CrosshairMode.Normal },
    });
    this.series = this.chart.addSeries(LC.CandlestickSeries, { upColor: '#2fd8c0', downColor: '#ff6a4d', borderVisible: false, wickUpColor: '#2fd8c0', wickDownColor: '#ff6a4d', priceFormat: { type: 'price', precision: 2, minMove: 0.01 } });
    this.zonesEl = document.createElement('div'); this.zonesEl.className = 'zlayer'; el.appendChild(this.zonesEl);
    const loop = () => { if (view() === 'chart') this.placeZones(); requestAnimationFrame(loop); };
    loop();
    return true;
  },
  setData(fit) {
    const bars = (mkt[this.tf] || mkt.m15).map(b => ({ time: Math.floor(b.t / 1000) + tzShift(), open: b.o, high: b.h, low: b.l, close: b.c }));
    this.series.setData(bars);
    this.lines.forEach(l => this.series.removePriceLine(l)); this.lines = [];
    const s = running(), St = window.LightweightCharts.LineStyle;
    if (s) {
      const add = (price, color, title, style = St.Solid) => this.lines.push(this.series.createPriceLine({ price, color, lineWidth: 2, lineStyle: style, axisLabelVisible: true, title }));
      add(s.entry, '#e9b949', 'ENTRY'); add(s.sl, '#ff6a4d', s.be ? 'SL·BE' : 'SL', St.Dashed);
      s.tp.forEach((t, k) => add(t, '#2fd8c0', 'TP' + (k + 1), St.Dashed));
    }
    if (fit) this.chart.timeScale().setVisibleLogicalRange({ from: bars.length - 120, to: bars.length + 4 });
    this.zonesEl.innerHTML = (lastEval?.zones || []).map((z, i) => `<div class="zone ${z.mid > lastPx ? 'R' : 'S'}" data-i="${i}"><span>${z.mid > lastPx ? 'RES' : 'SUP'} ${stars(z.strength)}</span></div>`).join('');
    this.placeZones();
  },
  placeZones() {
    if (!this.series || !lastEval) return;
    this.zonesEl.querySelectorAll('.zone').forEach(el => {
      const z = lastEval.zones[+el.dataset.i], y1 = this.series.priceToCoordinate(z.hi), y2 = this.series.priceToCoordinate(z.lo);
      if (y1 == null || y2 == null) { el.style.display = 'none'; return; }
      el.style.display = 'block'; el.style.top = Math.min(y1, y2) + 'px'; el.style.height = Math.max(3, Math.abs(y2 - y1)) + 'px';
    });
  },
  update() { if (this.chart) this.setData(false); },
};
function renderChart() {
  if (!mkt) return;
  if (!kchart.init()) { $('#kchart').innerHTML = '<p class="dim" style="padding:16px">Loading the chart library…</p>'; setTimeout(() => view() === 'chart' && renderChart(), 800); return; }
  kchart.setData(!kchart.fitted); kchart.fitted = true;
}
document.querySelectorAll('#tfSeg button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#tfSeg button').forEach(x => x.classList.toggle('on', x === b));
  kchart.tf = b.dataset.tf; if (kchart.chart) kchart.setData(true);
});
let tvLoaded = '';
document.querySelectorAll('#chartMode button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#chartMode button').forEach(x => x.classList.toggle('on', x === b));
  const tv = b.dataset.m === 'tv';
  $('#kWrap').style.display = tv ? 'none' : ''; $('#tvWrap').style.display = tv ? '' : 'none';
  if (tv && tvLoaded !== cfg.tvSymbol) loadTV();
});
function loadTV() { // official TradingView Advanced Chart widget
  tvLoaded = cfg.tvSymbol || 'OANDA:XAUUSD'; $('#tvSym').textContent = tvLoaded;
  const box = $('#tvchart'); box.innerHTML = '<div class="tradingview-widget-container" style="height:100%"><div class="tradingview-widget-container__widget" style="height:100%"></div></div>';
  const sc = document.createElement('script');
  sc.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js'; sc.async = true;
  sc.textContent = JSON.stringify({ autosize: true, symbol: tvLoaded, interval: '15', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC',
    theme: 'dark', style: '1', locale: 'en', backgroundColor: '#100e0c', gridColor: 'rgba(42,36,28,0.6)', allow_symbol_change: true,
    studies: ['STD;EMA', 'STD;RSI'], support_host: 'https://www.tradingview.com' });
  box.firstChild.appendChild(sc);
}

// ---------- levels & analysis ----------
function renderLevels() {
  if (!lastEval) { $('#anaSlot').innerHTML = '<div class="card"><span class="spin"></span> Loading…</div>'; return; }
  const e = lastEval, piv = dailyPivots(mkt.h1);
  const zs = e.zones.slice().sort((a, b) => b.mid - a.mid);
  const nowRow = `<tr class="zrow now"><td><b class="au">PRICE NOW</b></td><td class="r num au">${f2(lastPx)}</td><td></td><td></td></tr>`;
  let rows = '', placed = false;
  for (const z of zs) {
    if (!placed && z.hi < lastPx) { rows += nowRow; placed = true; }
    const R = z.lo > lastPx, inside = !R && z.hi >= lastPx;
    rows += `<tr class="zrow ${R ? 'R' : 'S'}"><td>${R ? 'Resistance' : inside ? 'Inside zone' : 'Support'}<div class="dim" style="font-size:11.5px">${z.tfs.join(' · ')}${z.flips ? ' · role-flip' : ''}</div></td>
      <td class="r num">${zr(z)}</td><td class="r stars">${stars(z.strength)}</td><td class="r dim num">${sgnp(pips((R ? z.lo : z.hi) - lastPx))}p</td></tr>`;
  }
  if (!placed) rows += nowRow;
  const trow = (n, s) => `<tr><td><b>${n}</b></td><td class="${s.score >= 0 ? 'up' : 'dn'}">${s.e20 > s.e50 && s.e50 > s.e200 ? 'Bull ▲' : s.e20 < s.e50 && s.e50 < s.e200 ? 'Bear ▼' : 'Mixed'}</td>
    <td class="r num">${s.rsi.toFixed(0)}</td><td class="r num ${s.hist >= 0 ? 'up' : 'dn'}">${s.hist.toFixed(2)}</td><td class="r num">${s.adx.toFixed(0)}</td><td>${s.haBull ? '<span class="up">▲</span>' : '<span class="dn">▼</span>'}</td>
    <td class="r num ${s.score >= 0 ? 'up' : 'dn'}">${sgnp(Math.round(s.score * 100))}</td></tr>`;
  const eur = eurChange(), aiFresh = ai?.plan && Date.now() - ai.at < 6 * 36e5;
  $('#anaSlot').innerHTML = `
    <section class="card gold"><h3 class="sec">Support &amp; resistance zones</h3>
      <p class="dim" style="font-size:12.5px;margin-bottom:8px">Built from clusters of confirmed swing highs/lows on 4H, 1H and 15m plus the previous day's high/low. More stars means more touches and higher timeframes. Role-flip means the level has acted as both support and resistance.</p>
      <div class="scroll"><table><tr><th>Zone</th><th class="r">Range</th><th class="r">Str</th><th class="r">Dist</th></tr>${rows}</table></div></section>
    <section class="card"><h3 class="sec">Confluence score</h3>
      <div class="kv"><div><span class="label">Technical</span><b>${sgnp(Math.round(e.tech))}</b></div><div><span class="label">SnR</span><b>${sgnp(Math.round(e.snrAdj))}</b></div>
        <div><span class="label">Fundamental</span><b>${sgnp(Math.round(e.fundAdj))}</b></div><div><span class="label">Total</span><b class="${e.total >= 0 ? 'up' : 'dn'}">${sgnp(Math.round(e.total))}</b></div></div>
      <p class="dim" style="font-size:12.5px;margin-top:10px">Weights: 4H 40% · 1H 35% · 15m 25%. A signal fires at ±${cfg.minScore}.${e.s5 ? ' Entry timed on 5m.' : ''}</p></section>
    <section class="card scroll"><h3 class="sec">Timeframes</h3><table>
      <tr><th>TF</th><th>Trend</th><th class="r">RSI</th><th class="r">MACD</th><th class="r">ADX</th><th>HA</th><th class="r">Score</th></tr>
      ${trow('4H', e.s4)}${trow('1H', e.s1)}${trow('15m', e.s15)}${e.s5 ? trow('5m · entry', e.s5) : ''}</table>
      <p class="dim" style="font-size:12.5px;margin-top:8px">ATR(15m) ${f2(e.atr)} ≈ ${pips(e.atr)} pip · ${esc(e.sess.name)} session</p></section>
    ${piv ? `<section class="card"><h3 class="sec">Daily pivots</h3><div class="kv">${['R2', 'R1', 'P', 'S1', 'S2', 'PDH', 'PDL'].map(k => `<div><span class="label">${k}</span><b class="num ${piv[k] > lastPx ? 'dn' : 'up'}">${f2(piv[k])}</b></div>`).join('')}</div></section>` : ''}
    <section class="card"><h3 class="sec">Fundamentals</h3>
      <table><tr><td>USD proxy (EUR/USD 24h)</td><td class="r num ${eur > 0 ? 'up' : 'dn'}">${eur == null ? '—' : sgnp(eur.toFixed(2)) + '%'}</td></tr>
      <tr><td class="dim" colspan="2" style="font-size:12.5px">If EUR rises, the dollar is weaker, which usually supports gold (and the other way round).</td></tr>
      <tr><td>AI news bias</td><td class="r">${aiFresh ? `<b class="num ${ai.plan.bias >= 0 ? 'up' : 'dn'}">${sgnp(ai.plan.bias)}</b> · news risk ${esc(ai.plan.news_risk || '?')}` : '<span class="dim">run the AI tab</span>'}</td></tr></table></section>`;
}

// ---------- small SVG charts ----------
const tip = $('#tip');
function showTip(ev, html) { tip.innerHTML = html; tip.style.display = 'block'; tip.style.left = Math.min(ev.clientX + 12, innerWidth - tip.offsetWidth - 8) + 'px'; tip.style.top = (ev.clientY - 44) + 'px'; }
const hideTip = () => tip.style.display = 'none';

function barChart(el, rows) {
  const W = el.clientWidth || 340, H = 170, pad = { t: 22, b: 22 };
  const max = Math.max(1, ...rows.map(r => Math.abs(r.v))), bw = W / rows.length;
  const zero = pad.t + (H - pad.t - pad.b) * (rows.some(r => r.v < 0) ? 0.6 : 1), sc = (zero - pad.t) / max;
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}"><line x1="0" x2="${W}" y1="${zero}" y2="${zero}" stroke="#3b3226" stroke-dasharray="3 4"/>
    ${rows.map((r, i) => { const h = Math.max(r.v ? 3 : 0, Math.abs(r.v) * sc), bx = i * bw + bw * .24, w = bw * .52, yT = r.v >= 0 ? zero - h : zero;
      return `<g data-i="${i}"><rect x="${i * bw}" y="0" width="${bw}" height="${H}" fill="transparent"/><rect x="${bx}" y="${yT}" width="${w}" height="${h}" rx="4" fill="${r.v >= 0 ? '#2fd8c0' : '#ff6a4d'}"/>
        ${r.v ? `<text x="${bx + w / 2}" y="${r.v >= 0 ? yT - 6 : yT + h + 13}" text-anchor="middle" style="fill:var(--ink);font-weight:700">${sgnp(r.v)}</text>` : ''}
        <text x="${bx + w / 2}" y="${H - 4}" text-anchor="middle" ${r.today ? 'style="fill:var(--gold);font-weight:700"' : ''}>${r.label}</text></g>`; }).join('')}</svg>`;
  el.querySelectorAll('g[data-i]').forEach(g => { const r = rows[+g.dataset.i]; g.onpointermove = ev => showTip(ev, `${r.full}: <b>${sgnp(r.v)} pip</b> · ${r.n} signals`); g.onpointerleave = hideTip; });
}

function lineChart(el, pts) {
  const W = el.clientWidth || 340, H = 160, pad = { l: 4, r: 46, t: 10, b: 16 };
  const vs = [0, ...pts.map(p => p.v)], lo = Math.min(...vs), hi = Math.max(...vs, 1);
  const x = i => pad.l + i * (W - pad.l - pad.r) / Math.max(1, vs.length - 1), y = v => pad.t + (hi - v) / (hi - lo || 1) * (H - pad.t - pad.b);
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}"><line x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}" stroke="#3b3226" stroke-dasharray="3 4"/>
    <path d="${vs.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v)}`).join('')}" fill="none" stroke="#e9b949" stroke-width="2"/>
    <text x="${W - pad.r + 4}" y="${y(vs.at(-1)) + 4}" style="fill:var(--ink);font-weight:700">${sgnp(vs.at(-1))}</text><text x="${W - pad.r + 4}" y="${y(0) + 4}">0</text>
    ${vs.slice(1).map((v, i) => `<circle cx="${x(i + 1)}" cy="${y(v)}" r="9" fill="transparent" data-i="${i}"/>`).join('')}</svg>`;
  el.querySelectorAll('circle').forEach(c => { const p = pts[+c.dataset.i]; c.onpointermove = ev => showTip(ev, `${fmtT(p.t)} · ${p.dir} · ${p.res}<br>${sgnp(p.d)} pip → <b>${sgnp(p.v)}</b>`); c.onpointerleave = hideTip; });
}

function ring(pct) {
  const C = 2 * Math.PI * 54;
  return `<div class="ring"><svg viewBox="0 0 130 130"><circle cx="65" cy="65" r="54" fill="none" stroke="#2a241c" stroke-width="11"/>
    <circle cx="65" cy="65" r="54" fill="none" stroke="#e9b949" stroke-width="11" stroke-linecap="round" stroke-dasharray="${(C * pct / 100).toFixed(1)} ${C}"/></svg>
    <div class="c"><div><b>${pct}%</b><div class="label">win rate</div></div></div></div>`;
}

// ---------- stats ----------
let statRange = 'daily';
function renderStats() {
  const closed = history.filter(s => s.status === 'CLOSED' && s.demo === isDemo);
  const dayKey = t => new Date(t).toDateString(), now = new Date();
  const inRange = s => { const d = new Date(s.closedAt);
    if (statRange === 'daily') return dayKey(s.closedAt) === dayKey(now);
    if (statRange === 'weekly') return now - d < 7 * 864e5;
    return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear(); };
  const st = stats(closed.filter(inRange));
  const days = [...Array(7)].map((_, k) => { const d = new Date(now); d.setDate(d.getDate() - (6 - k)); return d; });
  const rows = days.map((d, k) => { const ds = closed.filter(s => dayKey(s.closedAt) === d.toDateString());
    return { label: k === 6 ? 'Today' : d.toLocaleDateString([], { weekday: 'short' }), full: d.toDateString(), v: ds.reduce((a, s) => a + s.pips, 0), n: ds.length, today: k === 6 }; });
  const tot7 = rows.reduce((a, r) => a + r.v, 0);
  $('#statsSlot').innerHTML = `
    <div class="seg">${['daily', 'weekly', 'monthly'].map(r => `<button data-r="${r}" class="${r === statRange ? 'on' : ''}">${r[0].toUpperCase() + r.slice(1)}</button>`).join('')}</div>
    <section class="card gold"><div class="ring-row">${ring(st.winRate)}
      <div><div class="label">Net pips</div><div class="num ${st.total < 0 ? 'dn' : 'up'}" style="font-family:var(--disp);font-size:30px">${sgnp(st.total)}</div>
        <div class="muted" style="font-size:13px">${st.n} signals closed · PF ${st.pf}</div></div></div>
      <div class="kv" style="margin-top:14px"><div><span class="label">TP1 / TP2 / TP3</span><b class="up">${st.tp1} / ${st.tp2} / ${st.tp3}</b></div><div><span class="label">Stopped out</span><b class="dn">${st.sl}</b></div></div></section>
    <section class="card"><div style="display:flex;justify-content:space-between;align-items:baseline"><h3 class="sec">Last 7 days</h3><b class="num ${tot7 < 0 ? 'dn' : 'up'}">${sgnp(tot7)} pip</b></div><div id="weekChart"></div>
      ${closed.length ? '' : '<p class="dim" style="font-size:13px">No live signals have closed on this device yet. Run the backtest below to see how the engine did on recent history.</p>'}</section>`;
  document.querySelectorAll('#statsSlot .seg button').forEach(b => b.onclick = () => { statRange = b.dataset.r; renderStats(); });
  barChart($('#weekChart'), rows);
}

function runBacktest() {
  if (!P) return;
  $('#btSlot').innerHTML = '<div class="card"><span class="spin"></span> Replaying history…</div>';
  setTimeout(() => {
    const { trades } = backtest(P, opts()), st = stats(trades);
    let eq = 0; const pts = trades.map(t => ({ t: t.sent, v: (eq += t.pips), d: t.pips, dir: t.dir, res: t.result }));
    const bt = (cfg.entryTf === 'm5' && P.m5 ? P.m5 : P.m15).c, span = ((bt.at(-1).t - bt[210].t) / 864e5).toFixed(1);
    $('#btSlot').innerHTML = `
      ${isDemo ? '<div class="warnbox">This ran on DEMO (synthetic) data because the live feed is offline, so these numbers say nothing about real gold.</div>' : ''}
      <section class="card gold bighero"><div class="label">Backtest · ${ET().label} entry · ${span} days · ${st.n} trades · ${esc(srcLabel)}</div><b class="${st.total < 0 ? 'dn' : 'up'}">${sgnp(st.total)} pip</b></section>
      <div class="kv" style="margin-bottom:14px"><div><span class="label">Win rate</span><b>${st.winRate}%</b></div><div><span class="label">Profit factor</span><b>${st.pf}</b></div>
        <div><span class="label">TP1 / TP2 / TP3</span><b class="up">${st.tp1} / ${st.tp2} / ${st.tp3}</b></div><div><span class="label">SL / Max DD</span><b class="dn">${st.sl} / ${st.maxDD}</b></div></div>
      <section class="card"><h3 class="sec">Equity (pips)</h3><div id="eqChart"></div></section>
      <section class="card scroll"><table><tr><th>Sent</th><th>Side</th><th class="r">Entry</th><th>Result</th><th class="r">Pips</th></tr>
        ${trades.slice().reverse().map(t => `<tr><td>${fmtT(t.sent)}</td><td class="${t.dir === 'BUY' ? 'up' : 'dn'}">${t.dir}</td><td class="r num">${f2(t.entry)}</td><td>${t.result}</td><td class="r num ${t.pips < 0 ? 'dn' : 'up'}">${sgnp(t.pips)}</td></tr>`).join('')}</table></section>
      <button class="btn block" id="btRun">Re-run backtest</button>`;
    $('#btRun').onclick = runBacktest;
    if (pts.length) lineChart($('#eqChart'), pts); else $('#eqChart').innerHTML = '<p class="dim">No trades met the rules in this window. Lower the strictness in Settings to see more.</p>';
  }, 30);
}
$('#btRun').onclick = runBacktest;

// ---------- AI ----------
function md(s) {
  return esc(s).split(/\n{2,}/).map(p => {
    if (/^#{1,3} /.test(p)) return `<h3>${p.replace(/^#+ /, '')}</h3>`;
    if (/^\s*[-*] /m.test(p)) return '<ul>' + p.split('\n').filter(Boolean).map(l => `<li>${l.replace(/^\s*[-*] /, '')}</li>`).join('') + '</ul>';
    return `<p>${p.replace(/\n/g, '<br>')}</p>`;
  }).join('').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}
let aiBusy = '';  // progress text while an analysis runs (so background re-renders don't hide it)
function renderAI() {
  if (aiBusy) { $('#aiSlot').innerHTML = `<div class="card"><span class="spin"></span> ${esc(aiBusy)}</div>`; return; }
  if (!ai) { $('#aiSlot').innerHTML = aiKey() ? '' : `<div class="warnbox">${cfg.aiProvider === 'gemini'
    ? 'Add a free Gemini API key in Settings (⚙ at the top → AI analyst) to turn on the AI analyst. Get one at aistudio.google.com → Get API key.'
    : 'Add your Anthropic API key in Settings (⚙ at the top) to turn on the AI analyst.'} Everything else works without it.</div>`; return; }
  const p = ai.plan || {}, act = p.action || '—';
  const rg = (k, v, cls = '') => v ? `<div class="rung ${cls}"><span class="k">${k}</span><span class="v" data-copy="${(+v).toFixed(2)}">${f2(+v)}<span class="cp">⧉</span></span><span class="why"></span></div>` : '';
  $('#aiSlot').innerHTML = `
    <section class="card gold">
      <div class="sig-banner ${act === 'BUY' || act === 'SELL' ? act : ''}" ${act === 'WAIT' ? 'style="border-left:4px solid var(--gold);background:linear-gradient(90deg,var(--gold-d),transparent)"' : ''}>
        <div><div class="label">AI plan · ${fmtT(ai.at)}</div><div class="side" ${act === 'WAIT' ? 'style="color:var(--gold)"' : ''}>${esc(act)}</div></div>
        <div class="pnl"><div class="label">Confidence</div><b class="au">${p.confidence ?? '—'}%</b></div></div>
      <div class="tags"><span class="tag ${p.news_risk === 'HIGH' ? 'bad' : p.news_risk === 'LOW' ? 'ok' : ''}">News risk ${esc(p.news_risk || '—')}</span><span class="tag">Bias ${p.bias ?? '—'}</span><span class="tag">${esc(ai.model || '')}</span>
        ${ai.searched === false ? `<span class="tag bad">${ai.newsFeed ? 'No live web search · calendar + headlines only' : 'No live news'}</span>` : ''}</div>
      ${p.summary ? `<p style="margin-bottom:12px">${esc(p.summary)}</p>` : ''}
      <div class="ladder">${rg('TP 3', p.tp3, 'tp')}${rg('TP 2', p.tp2, 'tp')}${rg('TP 1', p.tp1, 'tp')}${rg('ENTRY', p.entry, 'entry')}${rg('STOP', p.sl, 'sl')}</div>
      ${p.drivers?.length ? `<h3 class="sec" style="margin-top:12px">Drivers</h3><ul class="why-list">${p.drivers.map(d => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
      ${p.events_next_24h?.length ? `<h3 class="sec" style="margin-top:12px">Next 24h</h3><ul class="why-list">${p.events_next_24h.map(d => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
    </section>
    <section class="card prose">${md(ai.prose)}</section>
    ${ai.sources?.length ? `<section class="card src"><div class="label" style="margin-bottom:6px">Sources</div>${ai.sources.map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>`).join('')}</section>` : ''}`;
}
$('#aiRun').onclick = async () => {
  if (!lastEval) return toast('Market data is still loading');
  const btn = $('#aiRun'); btn.disabled = true;
  const e = lastEval, piv = dailyPivots(mkt.h1);
  const snapshot = {
    time_utc: new Date().toISOString(), price: +lastPx.toFixed(2), data_source: srcLabel,
    confluence: Math.round(e.total), leaning: e.dir, atr15m: +e.atr.toFixed(2), session: e.sess.name,
    tf: Object.fromEntries([['4H', e.s4], ['1H', e.s1], ['15m', e.s15]].map(([k, s]) => [k, { ema20: +s.e20.toFixed(2), ema50: +s.e50.toFixed(2), ema200: +s.e200.toFixed(2), rsi: +s.rsi.toFixed(1), macd_hist: +s.hist.toFixed(2), adx: +s.adx.toFixed(1), ha: s.haBull ? 'bull' : 'bear' }])),
    snr_zones: e.zones.map(z => ({ type: z.lo > lastPx ? 'resistance' : z.hi < lastPx ? 'support' : 'at_price', lo: +z.lo.toFixed(2), hi: +z.hi.toFixed(2), strength: z.strength, timeframes: z.tfs })),
    pivots: piv && Object.fromEntries(Object.entries(piv).map(([k, v]) => [k, +v.toFixed(2)])),
    eurusd_24h_pct: eurChange() == null ? null : +eurChange().toFixed(2),
  };
  try {
    const gem = cfg.aiProvider === 'gemini';
    if (gem && cfg.gemKey && (!cfg.gemModel || $('#gemModel').options.length < 2)) await loadGemModels();
    // backup models if Google says the chosen one is overloaded: same family first (list is already best-first)
    // backups when Google says the chosen model is busy/slow: the next full Flash model, then a (usually idle) Flash Lite
    const others = gem ? [...$('#gemModel').options].map(o => o.value).filter(v => v && v !== cfg.gemModel && /flash/.test(v) && !/preview|exp/.test(v)) : [];
    const alternates = [others.find(v => !/lite/.test(v)), others.find(v => /lite/.test(v))].filter(Boolean);
    // calendar + headlines from the bridge (free); only needed when the model can't search, but cheap to include
    const news = await marketNews(cfg).catch(() => null);
    const t0 = Date.now(), tick = setInterval(() => { if (aiBusy) { aiBusy = aiBusy.replace(/ · \d+s$/, '') + ` · ${Math.round((Date.now() - t0) / 1000)}s`; renderAI(); } }, 1000);
    try {
      ai = await analyse({ provider: cfg.aiProvider, apiKey: aiKey(), model: gem ? cfg.gemModel : cfg.model, alternates, snapshot, news, onStatus: s => { aiBusy = s; renderAI(); } });
    } finally { clearInterval(tick); aiBusy = ''; }
    LS.set('ai', ai); scan();
  } catch (err) { aiBusy = ''; $('#aiSlot').innerHTML = `<div class="warnbox">${esc(err.message || err)}</div>`; btn.disabled = false; return; }
  btn.disabled = false; renderAI();
};

// ---------- settings ----------
function renderSettings() {
  document.querySelectorAll('#srcSeg button').forEach(b => b.classList.toggle('on', b.dataset.s === (cfg.source || 'paxg')));
  $('#paxgBox').style.display = cfg.source === 'mt5' ? 'none' : ''; $('#mt5Box').style.display = cfg.source === 'mt5' ? '' : 'none';
  $('#bridgeUrl').value = cfg.bridgeUrl; $('#tvSymbol').value = cfg.tvSymbol;
  $('#minScore').value = cfg.minScore; $('#minScoreV').textContent = cfg.minScore;
  $('#avoidRoll').checked = cfg.avoidRollover; $('#notify').checked = cfg.notify; alertInfo();
  $('#apiKey').value = cfg.apiKey; $('#model').value = cfg.model; $('#gemKey').value = cfg.gemKey;
  document.querySelectorAll('#aiSeg button').forEach(b => b.classList.toggle('on', b.dataset.p === cfg.aiProvider));
  $('#geminiBox').style.display = cfg.aiProvider === 'gemini' ? '' : 'none'; $('#claudeBox').style.display = cfg.aiProvider === 'gemini' ? 'none' : '';
  if (cfg.aiProvider === 'gemini' && cfg.gemKey && $('#gemModel').options.length < 2) loadGemModels(); $('#balance').value = cfg.balance; $('#riskPct').value = cfg.riskPct;
  $('#offsetInfo').textContent = `Current offset: ${cfg.offset >= 0 ? '+' : ''}${(+cfg.offset).toFixed(2)} (PAXG → your broker). Set it while the market is open.`;
  document.querySelectorAll('#entrySeg button').forEach(b => b.classList.toggle('on', b.dataset.e === cfg.entryTf));
  document.querySelectorAll('#execSeg button').forEach(b => b.classList.toggle('on', b.dataset.x === cfg.execMode));
  $('#execInfo').innerHTML = { off: 'Signals only: nothing is sent to MT5.',
    click: 'Each new signal shows an <b>Execute on MT5</b> button. Nothing is sent until you press it.',
    auto: '<b class="dn">AUTO:</b> every new signal is sent to MT5 as soon as it fires. Keep this page open (the PC or phone must stay awake). The bridge manages stops even if the page closes.' }[cfg.execMode];
  $('#lots').value = cfg.lots; $('#tradeToken').value = cfg.tradeToken;
}
document.querySelectorAll('#entrySeg button').forEach(b => b.onclick = () => {
  cfg.entryTf = b.dataset.e; saveCfg(); renderSettings(); refreshMarket(); toast(`Entry timeframe: ${cfg.entryTf === 'm5' ? '5m' : '15m'}`);
});
document.querySelectorAll('#execSeg button').forEach(b => b.onclick = () => {
  const x = b.dataset.x;
  if (x === 'auto' && cfg.execMode !== 'auto' && !confirm('AUTO mode sends every new signal to your MT5 account as a market order, without asking.\n\nTry it on a demo account first. Turn it on?')) return;
  cfg.execMode = x; saveCfg(); renderSettings(); refreshTrade();
});
$('#lots').onchange = e => { cfg.lots = e.target.value; saveCfg(); };
$('#tradeToken').onchange = e => { cfg.tradeToken = e.target.value.trim(); saveCfg(); };
$('#tradeCheck').onclick = async () => {
  const m = $('#tradeMsg'); m.innerHTML = '<span class="spin"></span>';
  try {
    if (cfg.source !== 'mt5') throw new Error('switch the data source to MT5 bridge first');
    await ensureToken();
    const s = await trade.status(cfg), a = s.account || {};
    const probs = [!s.enabled && 'the bridge is read-only: restart it with <code>--trade</code>', !s.connected && 'MT5 is not connected to the broker',
      !s.algo && 'turn on <b>Algo Trading</b> in the MT5 toolbar'].filter(Boolean);
    m.innerHTML = `<div class="${probs.length ? 'warnbox' : 'okbox'}">${probs.length ? '⚠ ' + probs.join('; ') : '✅ Ready to trade'}<br>
      Account ${esc(a.login)} · ${esc(a.server)} · <b>${a.real ? 'REAL MONEY' : 'demo'}</b> · ${a.hedging ? 'hedging (3 legs)' : 'netting (1 position)'}<br>
      Balance ${f2(a.balance)} ${esc(a.currency)} · max ${s.limits.max_lots} lots/trade${s.limits.max_daily_loss != null ? ` · 24h loss limit ${s.limits.max_daily_loss} (used ${s.limits.loss_24h})` : ''} · min lot ${s.volume_min}</div>`;
  } catch (e) { m.innerHTML = `<div class="warnbox">Can't trade yet: ${esc(e.message)}${/token/.test(e.message) ? '. On a phone, paste the token from the bridge window above.' : ''}</div>`; }
};
document.querySelectorAll('#srcSeg button').forEach(b => b.onclick = () => { cfg.source = b.dataset.s; saveCfg(); renderSettings(); refreshMarket(); });
$('#testBridge').onclick = async () => {
  const m = $('#bridgeMsg'); m.innerHTML = '<span class="spin"></span>';
  try { const r = await pingBridge(cfg); m.innerHTML = `<div class="okbox">✅ Connected to MT5 · symbol ${esc(r.symbol)}</div>`; refreshMarket(); }
  catch (e) { m.innerHTML = `<div class="warnbox">Couldn't reach the bridge: ${esc(e.message)}. Check that mt5_bridge.py is running, that your phone is on the same Wi-Fi, and that you opened the app from <code>http://PC-IP:8787</code>.</div>`; }
};
$('#bridgeUrl').onchange = e => { cfg.bridgeUrl = e.target.value.trim(); saveCfg(); };
$('#tvSymbol').onchange = e => { cfg.tvSymbol = e.target.value.trim().toUpperCase() || 'OANDA:XAUUSD'; saveCfg(); tvLoaded = ''; };
$('#minScore').oninput = e => { cfg.minScore = +e.target.value; $('#minScoreV').textContent = cfg.minScore; saveCfg(); };
$('#minScore').onchange = () => P && scan();
$('#avoidRoll').onchange = e => { cfg.avoidRollover = e.target.checked; saveCfg(); };
$('#notify').onchange = async e => {
  cfg.notify = e.target.checked; saveCfg(); unlockAudio();
  if (cfg.notify && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  alertInfo();
};
function alertInfo() {
  const p = 'Notification' in window ? Notification.permission : 'unsupported';
  $('#alertInfo').textContent = !cfg.notify ? 'Alerts are off: you only see the on-screen message.'
    : p === 'granted' ? 'Alerts on: sound, vibration and phone notification while this app is open on screen.'
    : p === 'denied' ? 'Notifications are blocked for this site: allow them in your browser\'s site settings. Sound and vibration still work while the app is open.'
    : p === 'unsupported' ? 'This browser has no notifications here (on iPhone: Add to Home Screen first). Sound and vibration still work while the app is open.'
    : 'Tap the switch again and allow notifications when asked.';
}
$('#testAlert').onclick = () => {
  const was = cfg.notify; cfg.notify = true; unlockAudio();
  notify('TEST · XAUUSD BUY @ 3,650.00 · SL 3,640.00 · TP1 3,660.00');
  cfg.notify = was;
  if (!was) toast('Test sent. Turn on "Alert me" above to get real alerts.');
};
$('#apiKey').onchange = e => { cfg.apiKey = e.target.value.trim(); saveCfg(); toast('API key saved on this device'); };
$('#model').onchange = e => { cfg.model = e.target.value; saveCfg(); };
document.querySelectorAll('#aiSeg button').forEach(b => b.onclick = () => { cfg.aiProvider = b.dataset.p; saveCfg(); renderSettings(); });
$('#gemKey').onchange = e => { cfg.gemKey = e.target.value.trim(); cfg.gemModel = ''; saveCfg(); toast('Gemini key saved on this device'); loadGemModels(); };
$('#gemModel').onchange = e => { cfg.gemModel = e.target.value; saveCfg(); };
// Fill the model list from what this key can actually use; keep the saved choice if it's still offered.
async function loadGemModels() {
  const sel = $('#gemModel'), info = $('#gemModelInfo');
  if (!cfg.gemKey) return;
  sel.innerHTML = '<option value="">Loading models…</option>';
  try {
    const ms = await geminiModels(cfg.gemKey);
    if (!ms.length) throw new Error('no text models available for this key');
    if (!ms.some(m => m.id === cfg.gemModel)) { cfg.gemModel = ms[0].id; saveCfg(); }
    sel.innerHTML = ms.map(m => `<option value="${esc(m.id)}">${esc(m.label)} · ${esc(m.id)}</option>`).join('');
    sel.value = cfg.gemModel;
    info.innerHTML = `✅ Key works · ${ms.length} models. "Flash" models are fast and have the most generous free limits.`;
  } catch (e) {
    sel.innerHTML = '<option value="">— couldn\'t load models —</option>';
    info.innerHTML = `<span class="dn">${esc(e.message)}</span>`;
  }
}
$('#balance').onchange = e => { cfg.balance = e.target.value; saveCfg(); };
$('#riskPct').onchange = e => { cfg.riskPct = e.target.value; saveCfg(); };
$('#calib').onclick = async () => {
  const bp = +$('#brokerPx').value; if (!bp) return toast('Enter your broker price');
  try { const raw = await paxgPrice('PAXGUSDT', 0); cfg.offset = +(bp - raw).toFixed(2); saveCfg(); toast(`Offset set to ${cfg.offset}`); refreshMarket(); renderSettings(); }
  catch { toast('Live feed offline, try again later'); }
};
$('#resetHist').onclick = () => { if (confirm('Delete all tracked signals on this device?')) { history = []; LS.set('signals', []); toast('History cleared'); render(); } };
$('#exportCsv').onclick = () => {
  const rows = [['sent', 'dir', 'entry', 'sl', 'tp1', 'tp2', 'tp3', 'status', 'result', 'pips', 'confidence', 'closed']]
    .concat(history.filter(s => !s.demo).map(s => [new Date(s.sent).toISOString(), s.dir, s.entry.toFixed(2), s.sl0.toFixed(2), ...s.tp.map(t => t.toFixed(2)), s.status, s.result || '', s.pips, s.conf, s.closedAt ? new Date(s.closedAt).toISOString() : '']));
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map(r => r.join(',')).join('\n')], { type: 'text/csv' }));
  a.download = 'kronos-au-signals.csv'; a.click();
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-copy]'); if (el) return copy(el.dataset.copy);
  const act = e.target.closest('[data-act]'); if (!act) return;
  const s = history.find(x => x.id === act.dataset.id); if (!s) return;
  if (act.dataset.act === 'exec' && canClick(s)) { act.disabled = true; execute(s, 'click'); }
  if (act.dataset.act === 'close') closeOnMt5(s);
});

// ---------- boot ----------
(async () => {
  if (!cfg.source) { // opened from the MT5 bridge? use it automatically
    try { await Promise.race([pingBridge({ bridgeUrl: '' }), new Promise((_, r) => setTimeout(r, 1500))]); cfg.source = 'mt5'; }
    catch { cfg.source = 'paxg'; }
    saveCfg();
  }
  await refreshMarket();
  setInterval(refreshMarket, 60_000);
  setInterval(refreshPrice, cfg.source === 'mt5' ? 2_000 : 5_000);
  setInterval(refreshTrade, 5_000); refreshTrade();
})();
document.addEventListener('visibilitychange', () => { if (!document.hidden && mkt) refreshMarket(); });
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
