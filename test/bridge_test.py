"""Tests the MT5 bridge's time conversion and HTTP routing with a fake MetaTrader5 module (runs on any OS)."""
import io, json, sys, types, time, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'bridge'))

SERVER_TZ = 2 * 3600  # pretend broker runs on UTC+2
fake = types.SimpleNamespace(
    TIMEFRAME_M15=15, TIMEFRAME_H1=60, TIMEFRAME_H4=240,
    initialize=lambda: True, last_error=lambda: (0, 'ok'), symbol_select=lambda s, on: s == 'XAUUSD',
    symbol_info_tick=lambda s: types.SimpleNamespace(time=int(time.time()) + SERVER_TZ, bid=4150.1, ask=4150.4),
    copy_rates_from_pos=lambda s, tf, start, n: [dict(time=1_700_000_000 + SERVER_TZ, open=1.0, high=2.0, low=0.5, close=1.5, tick_volume=7)],
)
sys.modules['MetaTrader5'] = fake
import mt5_bridge as b

feed = b.Feed('XAUUSD')
assert feed.tz == SERVER_TZ, feed.tz
k = feed.klines('XAUUSD', 'M15', 1)
assert k == [[1_700_000_000_000, 1.0, 2.0, 0.5, 1.5, 7]], k   # converted back to UTC ms
H = b.make_handler(feed, 'XAUUSD')

def get(path):
    h = H.__new__(H); h.path = path; h.wfile = io.BytesIO(); out = {}
    h.send_response = lambda c: out.setdefault('code', c); h.send_header = lambda *a: None; h.end_headers = lambda: None
    h.do_GET(); return out['code'], h.wfile.getvalue()

assert get('/api/ping')[0] == 200
c, body = get('/api/klines?tf=H1&count=5'); assert c == 200 and json.loads(body)[0][0] == 1_700_000_000_000
assert get('/api/klines?tf=D1')[0] == 400
c, body = get('/api/price'); assert json.loads(body)['bid'] == 4150.1
assert get('/api/price?symbol=NOPE')[0] == 500
assert get('/index.html')[0] == 200 and get('/bridge/mt5_bridge.py')[0] == 404 and get('/../../etc/passwd')[0] == 404
print('bridge tests passed')
