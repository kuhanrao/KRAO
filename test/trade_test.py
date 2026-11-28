"""Tests the bridge's order execution + management against a fake in-memory MT5 (runs on any OS, no broker)."""
import io, json, os, sys, tempfile, time, types
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'bridge'))

NS = types.SimpleNamespace
TZ = 2 * 3600


class FakeMT5:
    TIMEFRAME_M1, TIMEFRAME_M5, TIMEFRAME_M15, TIMEFRAME_H1, TIMEFRAME_H4 = 1, 5, 15, 60, 240
    TRADE_ACTION_DEAL, TRADE_ACTION_SLTP = 1, 6
    ORDER_TYPE_BUY, ORDER_TYPE_SELL = 0, 1
    POSITION_TYPE_BUY, POSITION_TYPE_SELL = 0, 1
    ORDER_FILLING_FOK, ORDER_FILLING_IOC, ORDER_FILLING_RETURN = 0, 1, 2
    ORDER_TIME_GTC = 0
    TRADE_RETCODE_DONE, TRADE_RETCODE_DONE_PARTIAL, TRADE_RETCODE_PLACED = 10009, 10010, 10008
    ACCOUNT_TRADE_MODE_REAL, ACCOUNT_MARGIN_MODE_RETAIL_HEDGING = 2, 2

    def __init__(self):
        self.bid, self.ask = 4000.0, 4000.3
        self.positions, self.sent, self.next = {}, [], 1000
        self.algo, self.margin_mode, self.bars = True, 2, []

    def initialize(self): return True
    def last_error(self): return (0, 'ok')
    def symbol_select(self, s, on): return s == 'XAUUSD'
    def symbol_info_tick(self, s): return NS(time=int(time.time()) + TZ, bid=self.bid, ask=self.ask)
    def symbol_info(self, s): return NS(volume_min=0.01, volume_step=0.01, digits=2, point=0.01, trade_stops_level=0, filling_mode=2)
    def terminal_info(self): return NS(connected=True, trade_allowed=self.algo)
    def account_info(self): return NS(login=1, server='Demo', currency='USD', balance=1000, equity=1000, trade_allowed=True, trade_mode=0, margin_mode=self.margin_mode)
    def history_deals_get(self, a, b): return []
    def copy_rates_from_pos(self, s, tf, start, n): return self.bars
    def positions_get(self, symbol=None): return [NS(**p) for p in self.positions.values()]

    def order_send(self, r):
        self.sent.append(r)
        if r['action'] == self.TRADE_ACTION_SLTP:
            self.positions[r['position']]['sl'] = r['sl']
        elif 'position' in r:
            self.positions.pop(r['position'])
        else:
            t = self.next; self.next += 1
            self.positions[t] = dict(ticket=t, identifier=t, magic=r['magic'], volume=r['volume'], sl=r['sl'], tp=r['tp'],
                                     price_open=r['price'], profit=0.0, type=0 if r['type'] == self.ORDER_TYPE_BUY else 1)
        return NS(retcode=self.TRADE_RETCODE_DONE, order=t if 'position' not in r and r['action'] == 1 else 0, price=r.get('price'), comment='done')


mt = FakeMT5()
sys.modules['MetaTrader5'] = mt
import mt5_bridge as b

tmp = tempfile.mkdtemp()
b.Feed.TZ_FILE = os.path.join(tmp, 'tz')
feed = b.Feed('XAUUSD')
T = b.Trader(feed, enabled=True, max_lots=0.30, state_path=os.path.join(tmp, 's.json'), token_path=os.path.join(tmp, 'tok'), manage=False)
ok_order = dict(id='sig1', side='BUY', volume=0.06, sl=3990, tp=[4010, 4020, 4030], ref=4000.0, max_slip=1)

def err(fn, *a):
    try:
        fn(*a)
    except b.TradeError as e:
        return str(e)
    raise AssertionError('expected TradeError')

# 1. guards
assert 'max-lots' in err(T.order, {**ok_order, 'volume': 0.5})
assert 'price moved' in err(T.order, {**ok_order, 'ref': 3990.0})
assert 'wrong side' in err(T.order, {**ok_order, 'sl': 4005})
mt.algo = False; assert 'Algo Trading' in err(T.order, ok_order); mt.algo = True
off = b.Trader(feed, enabled=False, state_path=os.path.join(tmp, 'o.json'), token_path=os.path.join(tmp, 'tok'), manage=False)
assert '--trade' in err(off.order, ok_order)
assert not mt.sent, 'no order may be sent when a guard fails'

# 2. hedging account: 3 legs of 0.02 with TP1/TP2/TP3
r = T.order(ok_order)
assert r['legs'] == 3 and [p['tp'] for p in mt.positions.values()] == [4010, 4020, 4030]
assert all(p['volume'] == 0.02 and p['sl'] == 3990 for p in mt.positions.values())
assert 'already sent' in err(T.order, ok_order)
assert 'one at a time' in err(T.order, {**ok_order, 'id': 'sig2'})

# 3. TP1 reached → broker closes leg 1, bridge moves the rest to break-even
mt.bid, mt.ask = 4011.0, 4011.3
mt.positions.pop(1000)
T.manage_once()
assert T.groups['sig1']['stage'] == 1 and all(p['sl'] == 4000.3 for p in mt.positions.values()), mt.positions
# 4. TP2 reached via an M1 wick (price already back) → stop to TP1
mt.bars = [dict(time=int(time.time()) + TZ, high=4021.0, low=4008.0)]
mt.bid, mt.ask = 4015.0, 4015.3
mt.positions.pop(1001)
T.manage_once()
assert T.groups['sig1']['stage'] == 2 and mt.positions[1002]['sl'] == 4010, mt.positions
# 5. last leg stopped at the broker → group closes; status reflects it
mt.positions.clear(); T.manage_once()
assert T.groups['sig1']['status'] == 'closed' and T.status()['open'] == []

# 6. netting account or tiny volume → single leg with TP3
mt.margin_mode = 0; mt.bars = []; mt.bid, mt.ask = 4000.0, 4000.3
T.order({**ok_order, 'id': 'sig3', 'volume': 0.05})
assert len(mt.positions) == 1 and list(mt.positions.values())[0]['tp'] == 4030
T.close('sig3'); assert not mt.positions and T.groups['sig3']['status'] == 'closed'
mt.margin_mode = 2
T.order({**ok_order, 'id': 'sig4', 'volume': 0.02}); assert len(mt.positions) == 1  # 0.02/3 < min lot
T.close('sig4')

# 7. time stop
T.order({**ok_order, 'id': 'sig5'}); T.groups['sig5']['opened'] -= 25 * 3600_000
T.manage_once(); assert not mt.positions and T.groups['sig5']['status'] == 'closed'

# 8. HTTP layer: token required, no CORS header, token only for same-origin localhost
H = b.make_handler(feed, 'XAUUSD', T)
def call(method, path, body=None, headers=None, client='127.0.0.1'):
    h = H.__new__(H); h.path, h.command = path, method; h.client_address = (client, 5555)
    raw = json.dumps(body).encode() if body is not None else b''
    h.headers = {'Content-Length': str(len(raw)), **(headers or {})}
    h.rfile, h.wfile, out = io.BytesIO(raw), io.BytesIO(), {'hdr': {}}
    h.send_response = lambda c: out.setdefault('code', c); h.send_header = lambda k, v: out['hdr'].__setitem__(k, v); h.end_headers = lambda: None
    (h.do_POST if method == 'POST' else h.do_GET)(); return out['code'], json.loads(h.wfile.getvalue()), out['hdr']

assert call('GET', '/api/trade/status')[0] == 403
assert call('POST', '/api/trade/order', ok_order, {'X-Kronos-Token': 'wrong'})[0] == 403
assert call('GET', '/api/trade/token', headers={'Host': 'localhost:8787', 'Sec-Fetch-Site': 'cross-site'})[0] == 403
assert call('GET', '/api/trade/token', headers={'Host': 'evil.example:8787', 'Sec-Fetch-Site': 'same-origin'})[0] == 403
assert call('GET', '/api/trade/token', headers={'Host': 'localhost:8787', 'Sec-Fetch-Site': 'same-origin'}, client='192.168.1.5')[0] == 403
c, j, hdr = call('GET', '/api/trade/token', headers={'Host': 'localhost:8787', 'Sec-Fetch-Site': 'same-origin'})
assert c == 200 and j['token'] == T.token and 'Access-Control-Allow-Origin' not in hdr
auth = {'X-Kronos-Token': T.token}
c, j, hdr = call('POST', '/api/trade/order', {**ok_order, 'id': 'sig6'}, auth)
assert c == 200 and j['legs'] == 3 and 'Access-Control-Allow-Origin' not in hdr
assert call('POST', '/api/trade/order', {**ok_order, 'id': 'sig7'}, auth)[0] == 409
c, j, _ = call('GET', '/api/trade/status', headers=auth); assert c == 200 and j['open'][0]['id'] == 'sig6' and j['open'][0]['legs'] == 3
assert call('POST', '/api/trade/close', {'id': 'sig6'}, auth)[0] == 200 and not mt.positions
# state survives a bridge restart
assert b.Trader(feed, state_path=os.path.join(tmp, 's.json'), token_path=os.path.join(tmp, 'tok'), manage=False).groups.keys() == T.groups.keys()
print('trade tests passed')
