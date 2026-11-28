"""Tests the MT5 bridge's time conversion and HTTP routing with a fake MetaTrader5 module (runs on any OS)."""
import io, json, sys, types, time, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'bridge'))

SERVER_TZ = 2 * 3600  # pretend broker runs on UTC+2
fake = types.SimpleNamespace(
    TIMEFRAME_M5=5, TIMEFRAME_M15=15, TIMEFRAME_H1=60, TIMEFRAME_H4=240,
    initialize=lambda: True, last_error=lambda: (0, 'ok'), symbol_select=lambda s, on: s == 'XAUUSD',
    symbol_info_tick=lambda s: types.SimpleNamespace(time=int(time.time()) + SERVER_TZ, bid=4150.1, ask=4150.4),
    copy_rates_from_pos=lambda s, tf, start, n: [dict(time=1_700_000_000 + SERVER_TZ, open=1.0, high=2.0, low=0.5, close=1.5, tick_volume=7)],
)
sys.modules['MetaTrader5'] = fake
import mt5_bridge as b

import tempfile
b.Feed.TZ_FILE = os.path.join(tempfile.mkdtemp(), 'tz')
feed = b.Feed('XAUUSD')
assert feed.tz == SERVER_TZ, feed.tz
# weekend: last tick is ~38h old → must not become UTC-12; reuse the offset remembered while the market was open
fresh = fake.symbol_info_tick
fake.symbol_info_tick = lambda s: types.SimpleNamespace(time=int(time.time()) + SERVER_TZ - 38 * 3600, bid=1, ask=1)
assert b.Feed('XAUUSD').tz == SERVER_TZ
open(b.Feed.TZ_FILE, 'w').write('3'); assert b.Feed('XAUUSD').tz == 3 * 3600  # uses the saved value, not the stale tick
os.remove(b.Feed.TZ_FILE); assert b.Feed('XAUUSD').tz == 2 * 3600  # nothing saved → UTC+2 default
fake.symbol_info_tick = fresh
k = feed.klines('XAUUSD', 'M15', 1)
assert k == [[1_700_000_000_000, 1.0, 2.0, 0.5, 1.5, 7]], k   # converted back to UTC ms
H = b.make_handler(feed, 'XAUUSD')

def get(path):
    h = H.__new__(H); h.path = path; h.wfile = io.BytesIO(); out = {}
    h.send_response = lambda c: out.setdefault('code', c); h.send_header = lambda *a: None; h.end_headers = lambda: None
    h.do_GET(); return out['code'], h.wfile.getvalue()

assert get('/api/ping')[0] == 200
# MT5 restarted while the bridge runs: symbol_select fails until we re-initialize → bridge reconnects by itself
state = {'alive': False, 'inits': 0}
fake.symbol_select = lambda s, on: state['alive'] and s == 'XAUUSD'
fake.shutdown = lambda: None
def _init():
    state['inits'] += 1; state['alive'] = True; return True
fake.initialize = _init
assert get('/api/klines?tf=M15&count=1')[0] == 200 and state['inits'] == 1
fake.initialize = lambda: False; state['alive'] = False  # MT5 closed for good → clear message, not "symbol not found"
c, body = get('/api/price'); assert c == 500 and b'Lost the connection to MT5' in body, body
fake.initialize = lambda: True; fake.symbol_select = lambda s, on: s == 'XAUUSD'
c, body = get('/api/klines?tf=H1&count=5'); assert c == 200 and json.loads(body)[0][0] == 1_700_000_000_000
assert get('/api/klines?tf=M5&count=5')[0] == 200
assert get('/api/klines?tf=D1')[0] == 400
assert get('/api/trade/status')[0] == 404  # no trader attached → no trade routes
c, body = get('/api/price'); assert json.loads(body)['bid'] == 4150.1
assert get('/api/price?symbol=NOPE')[0] == 500
assert get('/index.html')[0] == 200 and get('/bridge/mt5_bridge.py')[0] == 404 and get('/../../etc/passwd')[0] == 404
assert get('/bridge/.trade_token')[0] == 404 and get('/.claude/settings.json')[0] == 404
# /api/news: calendar filtered to USD/high impact within -12h..+72h, headlines parsed, cached, failures tolerated
from datetime import datetime, timezone, timedelta
now = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
iso = lambda h: (now + timedelta(hours=h)).astimezone(timezone(timedelta(hours=-5))).isoformat()
cal = [dict(title='CPI m/m', country='USD', date=iso(5), impact='High', forecast='0.3%', previous='0.2%'),
       dict(title='ECB Rate', country='EUR', date=iso(10), impact='High', forecast='', previous=''),
       dict(title='Retail NZ', country='NZD', date=iso(3), impact='Low', forecast='', previous=''),
       dict(title='Old USD', country='USD', date=iso(-20), impact='High', forecast='', previous=''),
       dict(title='Far USD', country='USD', date=iso(100), impact='High', forecast='', previous='')]
rss = b'<rss><channel><item><title>Gold jumps on Fed bets - Reuters</title><pubDate>Mon, 30 Nov 2026 09:00:00 GMT</pubDate></item></channel></rss>'
hits = []
def fetch(url):
    hits.append(url)
    if 'nextweek' in url: raise OSError('404')
    return json.dumps(cal).encode() if 'calendar' in url else rss
nw = b.News(fetch=fetch)
n = nw.get(now=now.timestamp())
assert [e['event'] for e in n['calendar']] == ['CPI m/m', 'ECB Rate'], n['calendar']
assert n['calendar'][0]['time_utc'] == '2026-11-30 17:00' and n['calendar'][0]['done'] is False
assert n['headlines'] == [{'title': 'Gold jumps on Fed bets - Reuters', 'published_utc': '2026-11-30 09:00'}]
assert n['errors'] == ['calendar: 404'], n['errors']  # next-week feed failed, the rest still came through
k = len(hits); nw.get(now=now.timestamp()); assert len(hits) == k, 'cached'
H2 = b.make_handler(feed, 'XAUUSD', news=nw)
h = H2.__new__(H2); h.path = '/api/news'; h.wfile = io.BytesIO(); out = {}
h.send_response = lambda c: out.setdefault('code', c); h.send_header = lambda *a: None; h.end_headers = lambda: None
h.do_GET(); assert out['code'] == 200 and json.loads(h.wfile.getvalue())['calendar'][0]['event'] == 'CPI m/m'
print('bridge tests passed')
