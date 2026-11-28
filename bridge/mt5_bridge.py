"""
KRONOS·AU — MT5 live bridge
===========================
Streams YOUR broker's live XAUUSD candles from the MetaTrader 5 terminal to the KRONOS·AU app,
and serves the app itself, so your phone/PC reads the exact same chart you trade on.

Requirements (Windows, MT5 terminal installed & logged in):
    pip install MetaTrader5
Run (from the repo folder):
    python bridge/mt5_bridge.py                     # symbol XAUUSD, port 8787
    python bridge/mt5_bridge.py --symbol XAUUSDm    # if your broker uses a suffix (GOLD, XAUUSD.r, ...)
Then open  http://localhost:8787  on the PC, or  http://<PC-LAN-IP>:8787  on your phone (same Wi-Fi),
and choose  Settings → Data source → MT5 bridge.

API (JSON, CORS enabled):
    GET /api/ping
    GET /api/klines?tf=M15|H1|H4&count=1000[&symbol=XAUUSD]   -> [[t_ms_utc, o, h, l, c, tick_volume], ...]
    GET /api/price[?symbol=XAUUSD]                            -> {"bid":..,"ask":..,"t":ms_utc}
"""
import argparse, json, os, time, mimetypes
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
TF_SECONDS = {'M15': 900, 'H1': 3600, 'H4': 14400}

class Feed:
    """Wraps the MetaTrader5 package. MT5 reports bar times in broker server time; we convert to UTC."""
    def __init__(self, symbol, tz_hours=None):
        import MetaTrader5 as mt5  # imported lazily so --help works anywhere
        self.mt5 = mt5
        if not mt5.initialize():
            raise SystemExit(f'MT5 initialize() failed: {mt5.last_error()} — is the terminal open and logged in?')
        self.symbol = symbol
        self.tf = {'M15': mt5.TIMEFRAME_M15, 'H1': mt5.TIMEFRAME_H1, 'H4': mt5.TIMEFRAME_H4}
        self.ensure(symbol)
        self.tz = tz_hours * 3600 if tz_hours is not None else self.detect_offset(symbol)
        print(f'[bridge] {symbol}: broker server time = UTC{self.tz / 3600:+.0f}h')

    def ensure(self, symbol):
        if not self.mt5.symbol_select(symbol, True):
            raise ValueError(f'Symbol {symbol!r} not found at your broker. Try --symbol XAUUSDm / GOLD / XAUUSD.r')

    def detect_offset(self, symbol):
        tick = self.mt5.symbol_info_tick(symbol)
        if not tick:
            return 0
        # last tick time is in server time; round the difference to the nearest hour
        return round((tick.time - time.time()) / 3600) * 3600

    def klines(self, symbol, tf, count):
        self.ensure(symbol)
        rates = self.mt5.copy_rates_from_pos(symbol, self.tf[tf], 0, count)
        if rates is None:
            raise ValueError(f'copy_rates failed: {self.mt5.last_error()}')
        return [[int((r['time'] - self.tz) * 1000), float(r['open']), float(r['high']), float(r['low']),
                 float(r['close']), int(r['tick_volume'])] for r in rates]

    def price(self, symbol):
        self.ensure(symbol)
        t = self.mt5.symbol_info_tick(symbol)
        return {'bid': t.bid, 'ask': t.ask, 't': int((t.time - self.tz) * 1000)}


def make_handler(feed, default_symbol):
    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def send(self, code, body, ctype='application/json'):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            u = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            sym = q.get('symbol', default_symbol)
            try:
                if u.path == '/api/ping':
                    return self.send(200, {'ok': True, 'symbol': default_symbol, 'source': 'mt5'})
                if u.path == '/api/klines':
                    tf = q.get('tf', 'M15').upper()
                    if tf not in TF_SECONDS:
                        return self.send(400, {'error': 'tf must be M15, H1 or H4'})
                    return self.send(200, feed.klines(sym, tf, min(int(q.get('count', 1000)), 5000)))
                if u.path == '/api/price':
                    return self.send(200, feed.price(sym))
            except Exception as e:  # report to the app instead of crashing the server
                return self.send(500, {'error': str(e)})
            # static app files
            path = os.path.normpath(os.path.join(ROOT, u.path.lstrip('/') or 'index.html'))
            if not path.startswith(ROOT) or '/bridge' in path.replace('\\', '/') or not os.path.isfile(path):
                return self.send(404, b'not found', 'text/plain')
            ctype = mimetypes.guess_type(path)[0] or 'application/octet-stream'
            if path.endswith('.webmanifest'):
                ctype = 'application/manifest+json'
            with open(path, 'rb') as f:
                self.send(200, f.read(), ctype)
    return H


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description='KRONOS·AU MT5 live bridge')
    ap.add_argument('--symbol', default='XAUUSD')
    ap.add_argument('--port', type=int, default=8787)
    ap.add_argument('--host', default='0.0.0.0', help='0.0.0.0 = reachable from your phone on the same Wi-Fi')
    ap.add_argument('--tz', type=float, default=None, help='broker server UTC offset in hours (auto-detected if omitted)')
    a = ap.parse_args()
    feed = Feed(a.symbol, a.tz)
    srv = ThreadingHTTPServer((a.host, a.port), make_handler(feed, a.symbol))
    print(f'[bridge] KRONOS·AU running → http://localhost:{a.port}  (phone: http://<this-PC-IP>:{a.port})')
    srv.serve_forever()
