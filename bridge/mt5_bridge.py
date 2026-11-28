"""
KRONOS·AU — MT5 live bridge
===========================
Streams YOUR broker's live XAUUSD candles from the MetaTrader 5 terminal to the KRONOS·AU app,
and serves the app itself, so your phone/PC reads the exact same chart you trade on.
Optionally (only with --trade) it also places and manages the app's trades on your MT5 account.

Requirements (Windows, MT5 terminal installed & logged in):
    pip install MetaTrader5
Run (from the repo folder):
    python bridge/mt5_bridge.py                     # symbol XAUUSD, port 8787, read-only
    python bridge/mt5_bridge.py --symbol XAUUSDm    # if your broker uses a suffix (GOLD, XAUUSD.r, ...)
    python bridge/mt5_bridge.py --trade --max-lots 0.10 --max-daily-loss 100   # allow order execution
Then open  http://localhost:8787  on the PC, or  http://<PC-LAN-IP>:8787  on your phone (same Wi-Fi),
and choose  Settings → Data source → MT5 bridge.

API (JSON):
    GET  /api/ping
    GET  /api/klines?tf=M5|M15|H1|H4&count=1000[&symbol=XAUUSD]  -> [[t_ms_utc, o, h, l, c, tick_volume], ...]
    GET  /api/price[?symbol=XAUUSD]                               -> {"bid":..,"ask":..,"t":ms_utc}
    GET  /api/news       -> economic calendar (USD + high impact, -12h..+72h) and recent gold headlines, for the AI tab
  Trading (header X-Kronos-Token required, same-origin only — no CORS):
    GET  /api/trade/token    -> {"token":..}  only to a same-origin page opened at http://localhost
    GET  /api/trade/status   -> account, limits, open KRONOS trades
    POST /api/trade/order    {"id","side":"BUY|SELL","volume","sl","tp":[tp1,tp2,tp3],"ref","max_slip"}
    POST /api/trade/close    {"id"}
"""
import argparse, json, os, time, mimetypes, threading, secrets, hmac, math
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
HERE = os.path.dirname(os.path.abspath(__file__))
TF_SECONDS = {'M5': 300, 'M15': 900, 'H1': 3600, 'H4': 14400}
MT5_LOCK = threading.RLock()  # serialise calls into the MetaTrader5 package


class Feed:
    """Wraps the MetaTrader5 package. MT5 reports bar times in broker server time; we convert to UTC."""
    def __init__(self, symbol, tz_hours=None):
        import MetaTrader5 as mt5  # imported lazily so --help works anywhere
        self.mt5 = mt5
        if not mt5.initialize():
            raise SystemExit(f'MT5 initialize() failed: {mt5.last_error()} — is the terminal open and logged in?')
        self.symbol = symbol
        self.tf = {'M5': mt5.TIMEFRAME_M5, 'M15': mt5.TIMEFRAME_M15, 'H1': mt5.TIMEFRAME_H1, 'H4': mt5.TIMEFRAME_H4}
        self.ensure(symbol)
        self.tz = tz_hours * 3600 if tz_hours is not None else self.detect_offset(symbol)
        print(f'[bridge] {symbol}: broker server time = UTC{self.tz / 3600:+.0f}h')

    def ensure(self, symbol):
        with MT5_LOCK:
            if self.mt5.symbol_select(symbol, True):
                return
            # MT5 was closed/restarted since we connected → the old link is dead: reconnect once, then retry
            if not self.reconnect():
                raise ValueError('Lost the connection to MT5 — is the MT5 terminal open and logged in? (the bridge reconnects by itself once it is)')
            if not self.mt5.symbol_select(symbol, True):
                raise ValueError(f'Symbol {symbol!r} not found at your broker. Try --symbol XAUUSDm / GOLD / XAUUSD.r')

    def reconnect(self):
        with MT5_LOCK:
            try:
                self.mt5.shutdown()
            except Exception:
                pass
            ok = bool(self.mt5.initialize())
            print('[bridge] reconnected to MT5' if ok else f'[bridge] MT5 reconnect failed: {self.mt5.last_error()}')
            return ok

    TZ_FILE = os.path.join(HERE, '.server_tz')

    def detect_offset(self, symbol):
        """Broker server UTC offset. The last tick is only 'now' while the market trades: on weekends or holidays it
        is hours old and gives nonsense (e.g. UTC-12). So we trust it only when it lands in the range brokers use
        (UTC-1..+4), remember it, and fall back to the remembered value (or UTC+2) when the market is closed."""
        with MT5_LOCK:
            tick = self.mt5.symbol_info_tick(symbol)
        guess = round((tick.time - time.time()) / 3600) if tick else None
        if guess is not None and -1 <= guess <= 4:
            try:
                with open(self.TZ_FILE, 'w') as fh:
                    fh.write(str(guess))
            except OSError:
                pass
            return guess * 3600
        try:
            with open(self.TZ_FILE) as fh:
                saved = int(fh.read().strip())
            print(f'[bridge] market looks closed (last tick is stale) — using the saved server offset UTC{saved:+d}h')
            return saved * 3600
        except (OSError, ValueError):
            print('[bridge] market looks closed and no saved server offset — assuming UTC+2 (pass --tz to override)')
            return 2 * 3600

    def klines(self, symbol, tf, count):
        self.ensure(symbol)
        with MT5_LOCK:
            rates = self.mt5.copy_rates_from_pos(symbol, self.tf[tf], 0, count)
            if rates is None:
                raise ValueError(f'copy_rates failed: {self.mt5.last_error()}')
        return [[int((r['time'] - self.tz) * 1000), float(r['open']), float(r['high']), float(r['low']),
                 float(r['close']), int(r['tick_volume'])] for r in rates]

    def price(self, symbol):
        self.ensure(symbol)
        with MT5_LOCK:
            t = self.mt5.symbol_info_tick(symbol)
        return {'bid': t.bid, 'ask': t.ask, 't': int((t.time - self.tz) * 1000)}


class News:
    """Free market context for the AI analyst when it can't search the web itself (e.g. Gemini free tier):
    the ForexFactory economic calendar (this week + next week) and recent gold headlines from Google News RSS.
    Cached for 15 min; any source that fails is just left out."""
    CAL = ['https://nfs.faireconomy.media/ff_calendar_thisweek.json', 'https://nfs.faireconomy.media/ff_calendar_nextweek.json']
    RSS = 'https://news.google.com/rss/search?q=gold+price+OR+XAUUSD+OR+%22gold+futures%22+when:2d&hl=en-US&gl=US&ceid=US:en'
    UA = {'User-Agent': 'Mozilla/5.0 (KRONOS-AU news fetch)'}

    def __init__(self, ttl=900, fetch=None):
        self.ttl, self.cache, self.at, self.lock = ttl, None, 0, threading.Lock()
        self.fetch = fetch or self._fetch

    def _fetch(self, url):
        import urllib.request
        with urllib.request.urlopen(urllib.request.Request(url, headers=self.UA), timeout=10) as r:
            return r.read()

    def get(self, now=None):
        with self.lock:
            if self.cache and time.time() - self.at < self.ttl:
                return self.cache
            now = now or time.time()
            out = {'calendar': [], 'headlines': [], 'fetched': int(now * 1000), 'errors': []}
            from datetime import datetime, timezone
            from email.utils import parsedate_to_datetime
            import xml.etree.ElementTree as ET
            seen = set()
            for url in self.CAL:
                try:
                    for e in json.loads(self.fetch(url)):
                        t = datetime.fromisoformat(e['date']).timestamp()
                        key = (e.get('title'), e.get('date'), e.get('country'))
                        # USD (moves gold most) or any high-impact event, from 12h ago to 3 days ahead
                        if key in seen or not (now - 12 * 3600 <= t <= now + 72 * 3600):
                            continue
                        if e.get('country') != 'USD' and e.get('impact') != 'High':
                            continue
                        seen.add(key)
                        out['calendar'].append({'time_utc': datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%d %H:%M'), 'country': e.get('country'),
                                                'event': e.get('title'), 'impact': e.get('impact'), 'forecast': e.get('forecast') or None,
                                                'previous': e.get('previous') or None, 'done': t < now})
                except Exception as ex:
                    out['errors'].append(f'calendar: {ex}')
            out['calendar'].sort(key=lambda e: e['time_utc'])
            try:
                for it in ET.fromstring(self.fetch(self.RSS)).findall('./channel/item')[:20]:
                    pub = it.findtext('pubDate')
                    out['headlines'].append({'title': (it.findtext('title') or '').strip(),
                                             'published_utc': parsedate_to_datetime(pub).astimezone(timezone.utc).strftime('%Y-%m-%d %H:%M') if pub else None})
            except Exception as ex:
                out['errors'].append(f'headlines: {ex}')
            if out['calendar'] or out['headlines']:
                self.cache, self.at = out, time.time()
            return out


class TradeError(Exception):
    pass


class Trader:
    """Places the app's signals as market orders and manages them on the broker side.

    A trade ("group") is split into 3 equal legs with TP1/TP2/TP3 on hedging accounts (one leg with TP3 on
    netting accounts or when the volume is too small to split). Once price reaches TP1 every remaining leg's
    stop moves to break-even; at TP2 it moves to TP1. Open legs are closed after `max_hours`.
    Safety: one open trade at a time, a hard lot cap, an optional rolling-24h loss limit, a price-drift check,
    and MT5's own Algo Trading switch must be on.
    """
    MAGIC = 515_151

    def __init__(self, feed, enabled=False, max_lots=0.10, max_daily_loss=None, max_hours=24, deviation=50,
                 state_path=os.path.join(HERE, '.kronos_trades.json'), token_path=os.path.join(HERE, '.trade_token'),
                 manage=True):
        self.f, self.mt5, self.sym = feed, feed.mt5, feed.symbol
        self.enabled, self.max_lots, self.max_daily_loss = enabled, max_lots, max_daily_loss
        self.max_hours, self.deviation, self.state_path = max_hours, deviation, state_path
        self.token = self._token(token_path)
        self.groups = self._load()
        if enabled and manage:
            threading.Thread(target=self._loop, daemon=True).start()

    # ---------- persistence ----------
    @staticmethod
    def _token(path):
        try:
            with open(path) as fh:
                tok = fh.read().strip()
            if len(tok) >= 16:
                return tok
        except OSError:
            pass
        tok = secrets.token_urlsafe(18)
        with open(path, 'w') as fh:
            fh.write(tok)
        return tok

    def _load(self):
        try:
            with open(self.state_path) as fh:
                return json.load(fh)
        except (OSError, ValueError):
            return {}

    def _save(self):
        tmp = self.state_path + '.tmp'
        with open(tmp, 'w') as fh:
            json.dump(self.groups, fh, indent=1)
        os.replace(tmp, self.state_path)

    # ---------- MT5 helpers ----------
    def _positions(self, group=None):
        ps = self.mt5.positions_get(symbol=self.sym) or []
        ps = [p for p in ps if p.magic == self.MAGIC]
        if group is not None:
            ids = set(group['ids'])
            ps = [p for p in ps if p.identifier in ids or p.ticket in ids]
        return ps

    def _filling(self, info):
        fm = getattr(info, 'filling_mode', 0)
        if fm & 1:
            return self.mt5.ORDER_FILLING_FOK
        if fm & 2:
            return self.mt5.ORDER_FILLING_IOC
        return self.mt5.ORDER_FILLING_RETURN

    def _send(self, req):
        res = self.mt5.order_send(req)
        if res is None:
            raise TradeError(f'order_send failed: {self.mt5.last_error()}')
        if res.retcode not in (self.mt5.TRADE_RETCODE_DONE, getattr(self.mt5, 'TRADE_RETCODE_DONE_PARTIAL', -1),
                               getattr(self.mt5, 'TRADE_RETCODE_PLACED', -1)):
            raise TradeError(f'broker rejected the order: {res.retcode} {getattr(res, "comment", "")}'.strip())
        return res

    def _close_position(self, p, why):
        tick = self.mt5.symbol_info_tick(self.sym)
        buy = p.type == self.mt5.POSITION_TYPE_BUY
        self._send({'action': self.mt5.TRADE_ACTION_DEAL, 'symbol': self.sym, 'volume': p.volume, 'position': p.ticket,
                    'type': self.mt5.ORDER_TYPE_SELL if buy else self.mt5.ORDER_TYPE_BUY,
                    'price': tick.bid if buy else tick.ask, 'deviation': self.deviation, 'magic': self.MAGIC,
                    'comment': f'KRONOS {why}'[:31], 'type_time': self.mt5.ORDER_TIME_GTC,
                    'type_filling': self._filling(self.mt5.symbol_info(self.sym))})
        print(f'[trade] closed #{p.ticket} ({why})')

    def _modify_sl(self, p, sl):
        self._send({'action': self.mt5.TRADE_ACTION_SLTP, 'symbol': self.sym, 'position': p.ticket, 'sl': sl, 'tp': p.tp,
                    'magic': self.MAGIC})
        print(f'[trade] #{p.ticket} stop → {sl}')

    def _check_terminal(self):
        if not self.enabled:
            raise TradeError('trading is off — restart the bridge with --trade to allow orders')
        term, acc = self.mt5.terminal_info(), self.mt5.account_info()
        if not term or not term.connected:
            raise TradeError('MT5 terminal is not connected to the broker')
        if not term.trade_allowed:
            raise TradeError('turn on "Algo Trading" in the MT5 toolbar')
        if not acc or not acc.trade_allowed:
            raise TradeError('this MT5 account does not allow trading')
        return acc

    def _loss_24h(self):
        from datetime import datetime, timedelta
        now = datetime.now()
        deals = self.mt5.history_deals_get(now - timedelta(days=1, hours=14), now + timedelta(days=1)) or []
        cutoff = time.time() + self.f.tz - 86400  # deal.time is broker server time
        return -sum(d.profit + d.commission + d.swap for d in deals if d.magic == self.MAGIC and d.time >= cutoff)

    def _legs(self, volume, info, hedging):
        step, vmin = info.volume_step or 0.01, info.volume_min or 0.01
        snap = lambda v: math.floor(v / step + 1e-9) * step
        if hedging:
            leg = snap(volume / 3)
            if leg >= vmin - 1e-9:
                return [round(leg, 8), round(leg, 8), round(snap(volume - 2 * leg), 8)]
        v = snap(volume)
        if v < vmin - 1e-9:
            raise TradeError(f'volume {volume} is below the broker minimum {vmin}')
        return [round(v, 8)]

    # ---------- public API ----------
    def status(self):
        with MT5_LOCK:
            term, acc, info = self.mt5.terminal_info(), self.mt5.account_info(), self.mt5.symbol_info(self.sym)
            pos = self._positions()
            loss = self._loss_24h() if acc else 0
        groups = []
        for gid, g in self.groups.items():
            if g['status'] != 'open':
                continue
            legs = [p for p in pos if p.identifier in g['ids'] or p.ticket in g['ids']]
            groups.append({'id': gid, 'side': g['side'], 'entry': g['entry'], 'sl': min((p.sl for p in legs), default=g['sl']) if g['side'] == 'SELL' else max((p.sl for p in legs), default=g['sl']),
                           'tp': g['tp'], 'stage': g['stage'], 'legs': len(legs), 'volume': round(sum(p.volume for p in legs), 2),
                           'profit': round(sum(p.profit for p in legs), 2), 'opened': g['opened']})
        return {
            'enabled': self.enabled, 'algo': bool(term and term.trade_allowed), 'connected': bool(term and term.connected),
            'account': acc and {'login': acc.login, 'server': acc.server, 'currency': acc.currency, 'balance': acc.balance,
                                'equity': acc.equity, 'real': acc.trade_mode == getattr(self.mt5, 'ACCOUNT_TRADE_MODE_REAL', 2),
                                'hedging': acc.margin_mode == getattr(self.mt5, 'ACCOUNT_MARGIN_MODE_RETAIL_HEDGING', 2)},
            'symbol': self.sym, 'volume_min': info and info.volume_min, 'volume_step': info and info.volume_step,
            'limits': {'max_lots': self.max_lots, 'max_daily_loss': self.max_daily_loss, 'loss_24h': round(loss, 2), 'max_hours': self.max_hours},
            'open': groups,
        }

    def order(self, o):
        side = str(o.get('side', '')).upper()
        if side not in ('BUY', 'SELL'):
            raise TradeError('side must be BUY or SELL')
        try:
            gid = str(o['id'])[:48]
            volume, sl, ref = float(o['volume']), float(o['sl']), float(o['ref'])
            tps = [float(x) for x in o['tp']][:3]
            max_slip = float(o.get('max_slip', 1.0))
        except (KeyError, TypeError, ValueError):
            raise TradeError('order needs id, volume, sl, tp[3] and ref')
        if len(tps) != 3 or not all(map(math.isfinite, [volume, sl, ref, max_slip, *tps])) or volume <= 0:
            raise TradeError('bad order values')
        if volume > self.max_lots + 1e-9:
            raise TradeError(f'volume {volume} is above the bridge limit --max-lots {self.max_lots}')
        sgn = 1 if side == 'BUY' else -1
        with MT5_LOCK:
            acc = self._check_terminal()
            if gid in self.groups:
                raise TradeError('this signal was already sent to MT5')
            if self._positions():
                raise TradeError('a KRONOS trade is already open — one at a time')
            if self.max_daily_loss is not None:
                loss = self._loss_24h()
                if loss >= self.max_daily_loss:
                    raise TradeError(f'24h loss limit reached ({loss:.2f} ≥ {self.max_daily_loss})')
            info, tick = self.mt5.symbol_info(self.sym), self.mt5.symbol_info_tick(self.sym)
            if not info or not tick:
                raise TradeError('no quote for ' + self.sym)
            price = tick.ask if sgn > 0 else tick.bid
            if abs(price - ref) > max_slip:
                raise TradeError(f'price moved: now {price}, signal {ref} (max drift {max_slip:.2f})')
            gap = (getattr(info, 'trade_stops_level', 0) or 0) * info.point
            if sgn * (price - sl) <= gap or any(sgn * (tp - price) <= gap for tp in tps):
                raise TradeError('stop / targets are on the wrong side of the current price')
            hedging = acc.margin_mode == getattr(self.mt5, 'ACCOUNT_MARGIN_MODE_RETAIL_HEDGING', 2)
            legs = self._legs(volume, info, hedging)
            r = lambda v: round(v, info.digits)
            ids, fills, err = [], [], None
            for k, v in enumerate(legs):
                tp = tps[k] if len(legs) == 3 else tps[2]
                try:
                    res = self._send({'action': self.mt5.TRADE_ACTION_DEAL, 'symbol': self.sym, 'volume': v,
                                      'type': self.mt5.ORDER_TYPE_BUY if sgn > 0 else self.mt5.ORDER_TYPE_SELL,
                                      'price': price, 'sl': r(sl), 'tp': r(tp), 'deviation': self.deviation,
                                      'magic': self.MAGIC, 'comment': f'KRONOS {k + 1}/{len(legs)}',
                                      'type_time': self.mt5.ORDER_TIME_GTC, 'type_filling': self._filling(info)})
                except TradeError as e:
                    err = str(e)
                    break
                ids.append(res.order)
                fills.append(res.price or price)
                tick = self.mt5.symbol_info_tick(self.sym)
                price = tick.ask if sgn > 0 else tick.bid
            if not ids:
                raise TradeError(err)
            entry = sum(fills) / len(fills)
            self.groups[gid] = {'side': side, 'entry': entry, 'sl': sl, 'tp': tps, 'ids': ids, 'legs': len(legs),
                                'stage': 0, 'best': entry, 'status': 'open', 'opened': int(time.time() * 1000)}
            self._save()
        print(f'[trade] {side} {sum(legs[:len(ids)]):.2f} {self.sym} @ {entry:.2f} SL {sl:.2f} TP {tps} → tickets {ids}')
        return {'ok': True, 'id': gid, 'tickets': ids, 'entry': entry, 'legs': len(ids), 'warning': err and f'only {len(ids)}/{len(legs)} legs filled: {err}'}

    def close(self, gid):
        with MT5_LOCK:
            g = self.groups.get(gid)
            if not g or g['status'] != 'open':
                raise TradeError('no open trade with that id')
            for p in self._positions(g):
                self._close_position(p, 'manual')
            g['status'], g['closed'] = 'closed', int(time.time() * 1000)
            self._save()
        return {'ok': True}

    # ---------- background management ----------
    def manage_once(self):
        with MT5_LOCK:
            dirty = False
            for gid, g in self.groups.items():
                if g['status'] != 'open':
                    continue
                pos = self._positions(g)
                if not pos:
                    g['status'], g['closed'] = 'closed', int(time.time() * 1000)
                    dirty = True
                    print(f'[trade] {gid} finished at the broker (SL/TP)')
                    continue
                tick, info = self.mt5.symbol_info_tick(self.sym), self.mt5.symbol_info(self.sym)
                sgn = 1 if g['side'] == 'BUY' else -1
                spread = tick.ask - tick.bid
                # best favourable price since entry: live tick + M1 bars (bars are bid; sells close on ask)
                mins = int((time.time() * 1000 - g['opened']) / 60000) + 2
                rates = self.mt5.copy_rates_from_pos(self.sym, self.mt5.TIMEFRAME_M1, 0, min(mins, 1500))
                opened_srv = g['opened'] / 1000 + self.f.tz - 60
                best = tick.bid if sgn > 0 else tick.ask
                if rates is not None:
                    for b in rates:
                        if b['time'] >= opened_srv:
                            best = max(best, b['high']) if sgn > 0 else min(best, b['low'] + spread)
                g['best'] = max(g['best'], best) if sgn > 0 else min(g['best'], best)
                stage = 2 if sgn * (g['best'] - g['tp'][1]) >= 0 else 1 if sgn * (g['best'] - g['tp'][0]) >= 0 else 0
                if stage > g['stage']:
                    target = round(g['entry'] if stage == 1 else g['tp'][0], info.digits)
                    now_px = tick.bid if sgn > 0 else tick.ask
                    gap = (getattr(info, 'trade_stops_level', 0) or 0) * info.point
                    for p in pos:
                        if sgn * (target - p.sl) <= 0 and p.sl:
                            continue  # stop is already at least this good
                        if sgn * (now_px - target) > gap:
                            self._modify_sl(p, target)
                        else:  # price is already back through the new stop → exit like the stop would have
                            self._close_position(p, 'BE' if stage == 1 else 'trail')
                    g['stage'] = stage
                    dirty = True
                if time.time() * 1000 - g['opened'] > self.max_hours * 3600_000:
                    for p in self._positions(g):
                        self._close_position(p, 'time')
                    g['status'], g['closed'] = 'closed', int(time.time() * 1000)
                    dirty = True
            if dirty:
                self._save()

    def _loop(self):
        while True:
            try:
                self.manage_once()
            except Exception as e:  # keep managing even if one pass fails
                print('[trade] manage error:', e)
            time.sleep(1)


def make_handler(feed, default_symbol, trader=None, news=None):
    news = news or News()

    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def send(self, code, body, ctype='application/json', cors=True):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            if cors:
                self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)

        # ---- trading auth: secret token, and the request must come from the app's own origin ----
        def _authed(self):
            tok = self.headers.get('X-Kronos-Token', '')
            return bool(trader) and bool(tok) and hmac.compare_digest(tok, trader.token)

        def _trade(self, u):
            if not trader:
                return self.send(404, {'error': 'trading not available'}, cors=False)
            if u.path == '/api/trade/token':
                host = (self.headers.get('Host') or '').rsplit(':', 1)[0].strip('[]')
                local = self.client_address[0] in ('127.0.0.1', '::1') and host in ('localhost', '127.0.0.1', '::1')
                if local and self.headers.get('Sec-Fetch-Site') == 'same-origin':
                    return self.send(200, {'token': trader.token}, cors=False)
                return self.send(403, {'error': 'copy the trade token from the bridge window'}, cors=False)
            if not self._authed():
                return self.send(403, {'error': 'bad or missing trade token'}, cors=False)
            try:
                if self.command == 'GET' and u.path == '/api/trade/status':
                    return self.send(200, trader.status(), cors=False)
                if self.command == 'POST':
                    n = int(self.headers.get('Content-Length') or 0)
                    if n > 10_000:
                        return self.send(413, {'error': 'body too large'}, cors=False)
                    body = json.loads(self.rfile.read(n) or b'{}')
                    if u.path == '/api/trade/order':
                        return self.send(200, trader.order(body), cors=False)
                    if u.path == '/api/trade/close':
                        return self.send(200, trader.close(str(body.get('id', ''))), cors=False)
            except TradeError as e:
                return self.send(409, {'error': str(e)}, cors=False)
            except Exception as e:
                return self.send(500, {'error': str(e)}, cors=False)
            return self.send(404, {'error': 'unknown trade route'}, cors=False)

        def do_POST(self):
            u = urlparse(self.path)
            if u.path.startswith('/api/trade/'):
                return self._trade(u)
            return self.send(404, {'error': 'not found'}, cors=False)

        def do_GET(self):
            u = urlparse(self.path)
            if u.path.startswith('/api/trade/'):
                return self._trade(u)
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            sym = q.get('symbol', default_symbol)
            try:
                if u.path == '/api/ping':
                    return self.send(200, {'ok': True, 'symbol': default_symbol, 'source': 'mt5', 'trading': bool(trader and trader.enabled)})
                if u.path == '/api/klines':
                    tf = q.get('tf', 'M15').upper()
                    if tf not in TF_SECONDS:
                        return self.send(400, {'error': 'tf must be M5, M15, H1 or H4'})
                    return self.send(200, feed.klines(sym, tf, min(int(q.get('count', 1000)), 5000)))
                if u.path == '/api/price':
                    return self.send(200, feed.price(sym))
                if u.path == '/api/news':
                    return self.send(200, news.get())
            except Exception as e:  # report to the app instead of crashing the server
                return self.send(500, {'error': str(e)})
            # static app files
            path = os.path.normpath(os.path.join(ROOT, u.path.lstrip('/') or 'index.html'))
            rel = os.path.relpath(path, ROOT).replace('\\', '/') if path.startswith(ROOT) else '..'
            parts = rel.split('/')
            # never serve the bridge folder (trade token, trade state) or dot-files
            if rel.startswith('..') or parts[0] == 'bridge' or any(p.startswith('.') for p in parts) or not os.path.isfile(path):
                return self.send(404, b'not found', 'text/plain')
            ctype = mimetypes.guess_type(path)[0] or 'application/octet-stream'
            if path.endswith('.webmanifest'):
                ctype = 'application/manifest+json'
            elif path.endswith('.js'):
                ctype = 'text/javascript'  # Windows registry can map .js to text/plain, which breaks ES modules
            with open(path, 'rb') as f:
                self.send(200, f.read(), ctype)
    return H


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description='KRONOS·AU MT5 live bridge')
    ap.add_argument('--symbol', default='XAUUSD')
    ap.add_argument('--port', type=int, default=8787)
    ap.add_argument('--host', default='0.0.0.0', help='0.0.0.0 = reachable from your phone on the same Wi-Fi')
    ap.add_argument('--tz', type=float, default=None, help='broker server UTC offset in hours (auto-detected if omitted)')
    ap.add_argument('--trade', action='store_true', help='allow the app to place and manage orders on this MT5 account')
    ap.add_argument('--max-lots', type=float, default=0.10, help='hard cap on the lots of one trade (default 0.10)')
    ap.add_argument('--max-daily-loss', type=float, default=None, help='refuse new trades after this loss (account currency) in the last 24h')
    ap.add_argument('--max-hours', type=float, default=24, help='close a KRONOS trade after this many hours (default 24)')
    a = ap.parse_args()
    class Server(ThreadingHTTPServer):
        # On Windows SO_REUSEADDR lets a 2nd bridge silently share the port with an old one (and the old one may
        # keep answering with old code / old trade state). Refuse instead, so a duplicate fails loudly.
        allow_reuse_address = os.name != 'nt'
    try:
        srv0 = Server((a.host, a.port), BaseHTTPRequestHandler)
        srv0.server_close()
    except OSError:
        raise SystemExit(f'Port {a.port} is already in use — is another bridge still running? Close it first (or use --port).')
    feed = Feed(a.symbol, a.tz)
    trader = Trader(feed, enabled=a.trade, max_lots=a.max_lots, max_daily_loss=a.max_daily_loss, max_hours=a.max_hours)
    srv = Server((a.host, a.port), make_handler(feed, a.symbol, trader))
    print(f'[bridge] KRONOS·AU running → http://localhost:{a.port}  (phone: http://<this-PC-IP>:{a.port})')
    if a.trade:
        acc = feed.mt5.account_info()
        kind = 'REAL MONEY' if acc and acc.trade_mode == getattr(feed.mt5, 'ACCOUNT_TRADE_MODE_REAL', 2) else 'demo'
        print(f'[trade] ORDER EXECUTION ON · account {acc and acc.login} ({kind}) · max {a.max_lots} lots'
              + (f' · 24h loss limit {a.max_daily_loss}' if a.max_daily_loss is not None else ''))
        print(f'[trade] phone trade token: {trader.token}   (the PC browser at http://localhost picks it up automatically)')
    else:
        print('[bridge] read-only (start with --trade to allow order execution)')
    srv.serve_forever()
