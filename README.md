# KRONOS·AU — XAUUSD Gold Intelligence

*By Kuhan Rao.* A mobile-first trading assistant for XAUUSD (gold). It scans the market all the time, does its own multi-timeframe technical analysis and gives you a plan with **entry, stop loss and TP1/TP2/TP3** when the timeframes line up. An optional **Claude AI analyst** adds fundamental analysis from live news, the US dollar, bond yields and the economic calendar.

> ⚠️ **Not financial advice.** No system gives "perfect" entries. Gold can gap on news, and any signal can lose. Check the backtest first, use a stop loss on every trade, and keep your risk per trade small.

## Features

| Tab | What it does |
|---|---|
| **Chart** | Live candlesticks (15m / 1H / 4H) with the SnR zones drawn as bands and the active signal's entry/SL/TP lines. One tap switches to the full **TradingView** chart (default `OANDA:XAUUSD`; change it in Settings). |
| **Signal** | Shows the live signal card: BUY/SELL, entry, SL and TP1–3 with copy buttons, plus the running pips and the reasons for the signal. It also shows a lot size for your risk. After TP1, the stop moves to break-even. After TP2, the stop trails to TP1. When there is no trade, you see a confluence gauge and what the engine is still waiting for. |
| **Stat** | Win rate, pips, TP1/TP2/TP3 and SL counts, and a 7-day chart of signals tracked live on your device. Includes a **one-tap backtest**: the same engine is replayed bar by bar over about 10 days of 15m history, with no look-ahead. |
| **Levels** | **Support & resistance zones** with strength stars, the timeframes each one comes from, role-flips and distance in pips. Plus a 4H/1H/15m table (trend, RSI, MACD, ADX, Heikin Ashi, score), key levels (daily pivots, previous-day high/low, swings, EMA200) and the fundamental tilt. |
| **AI** | Claude searches the web for news, DXY, yields, the Fed and upcoming events. It combines these with the engine's technical snapshot and returns a bias, a trade plan or **WAIT**, the next 24h of events, and its sources. Its bias then feeds into the signal engine for 6 hours. |
| **⚙ Settings** | Data source (PAXG or MT5), broker price calibration, TradingView symbol, signal strictness, a risk/lot calculator, notifications, the API key and model, and CSV export. |

## How the engine decides

1. **Score each timeframe** from −1 to +1:
   - trend (35%): price vs EMA200, EMA20 vs EMA50, EMA50 vs EMA200
   - momentum (30%): MACD histogram sign and slope
   - RSI (15%): with a penalty when RSI is exhausted
   - Heikin Ashi colour (20%)
   
   Each score is scaled by ADX trend strength.
2. **Find SnR zones:** confirmed swing highs/lows from 4H (weight 3), 1H (2) and 15m (1), plus the previous day's high/low, are grouped into zones. Strength goes up with more touches, higher timeframes, recent touches and role-flips. A bounce off a zone or a breakout through one adds to the score.
3. **Combine the timeframes:** 4H 40%, 1H 35%, 15m 25%. The fundamental tilt is then added: the EUR/USD 24h move as a USD proxy (±6), and the AI news bias if it is fresh (±15).
4. **Fire a signal only when all of these hold:**
   - the total score is at least the strictness setting (default ±45)
   - 4H and 1H agree on direction
   - a 15m trigger prints: a Heikin Ashi colour flip or a MACD zero-cross
   - price is not stretched more than 1.6 ATR from the 15m EMA20
   - RSI is not exhausted
   - it is not the rollover / thin-liquidity hours
   - there is no strong SnR zone within 0.75 ATR in the trade's direction
5. **Set the risk levels:**
   - SL goes behind the nearest protective SnR zone (or the latest 15m swing), plus 0.3 ATR, kept between 1 and 3 ATR.
   - TP1/TP2/TP3 snap to the front edge of the next SnR zones when they fall in a sensible range, otherwise 1R/2R/3R. The card shows why each level was chosen.
   - A "better fill" limit is suggested at the 15m EMA20 pull-back when that is close.

The engine uses only **closed** candles, so signals don't repaint. 1 pip = $0.10.

## Live data: MT5 or PAXG

**Option A: your MT5 broker (exact chart).** The engine reads your broker's own XAUUSD candles.
1. On a Windows PC with MetaTrader 5 open and logged in: `pip install MetaTrader5`
2. From this folder, run `python bridge/mt5_bridge.py`. If your broker names gold differently, add e.g. `--symbol XAUUSDm`, `--symbol GOLD` or `--symbol XAUUSD.r`.
3. On the PC, open http://localhost:8787. On your phone (same Wi-Fi), open `http://<PC-IP>:8787`. The app finds the bridge automatically and the chip shows **LIVE · MT5**.

The bridge serves the app and a small JSON API (`/api/klines`, `/api/price`). It converts broker server time to UTC automatically (or use `--tz 2`). By default it is read-only and never places trades. The PC has to stay on with MT5 running.

### 5m entries and MT5 execution

- **Entry timeframe (⚙ → Entry & MT5 execution):** in **5m** mode the analysis is unchanged (4H/1H/15m score, SnR, ATR stop and targets). The 15m trend must also agree with the 4H and 1H, the entry fires on a 5m Heikin Ashi flip or MACD zero-cross, and the engine re-checks a few seconds after every 5m close. **15m** mode is the original behaviour.
- **Execution:** *Signals only* (default), *One-click* (an **Execute on MT5** button on each new signal) or *Auto* (every new signal is sent at once; keep the page open).
- Start the bridge with trading allowed, and turn on **Algo Trading** in MT5:
  `python bridge/mt5_bridge.py --symbol XAUUSD --trade --max-lots 0.10 --max-daily-loss 100`
- **What the bridge does:**
  - It sends a market order with the signal's SL. On hedging accounts it splits the order into 3 legs with TP1/TP2/TP3; on netting accounts, or when the lot is too small to split, it sends 1 position with TP3.
  - It then manages the trade at the broker, even if the page is closed: when price reaches TP1, every remaining leg's stop moves to break-even; at TP2 the stops move to TP1. Any trade still open after 24h is closed.
- **Safety:**
  - Orders need the `--trade` flag and a secret token. The PC browser at `http://localhost` picks the token up automatically; on a phone, paste it from the bridge window.
  - Trade routes have no CORS, so other websites can't call them.
  - Only one KRONOS trade can be open at a time, and `--max-lots` is a hard cap.
  - An optional rolling 24h loss limit stops new trades once it is reached.
  - An order is refused if price has moved more than max(0.5, ¼ of the risk) from the signal.
- Test it on a demo account first.

**Option B: PAXG feed (no setup).** Binance **PAXG/USDT** is a token backed 1:1 by a troy ounce of LBMA gold, so it tracks spot XAUUSD closely. It's free, needs no key, and works from anywhere. Under **⚙ → Align to your broker's price**, enter your MT5 price once so the levels match your chart. If the MT5 bridge drops out, the app falls back to this feed. If no feed is reachable, it shows clearly labelled **DEMO** data and saves nothing.

**TradingView:** the Chart tab includes the official TradingView chart widget for viewing. TradingView doesn't let other apps read data out of its charts, so the engine itself uses MT5 or PAXG.

## Run it

It is a static web app: no build step and no server code.

- **Phone:** host the folder with GitHub Pages, Netlify or Vercel. Open it in Safari or Chrome and choose **Add to Home Screen**, and it runs like a native app.
- **Local:** run `python3 -m http.server` in this folder, then open http://localhost:8000.
- **Tests:** `npm test` checks the engine, the SnR zones, data paging and the MT5 bridge.

### AI analyst setup (optional)
Choose a provider under **⚙ → AI analyst**:

- **Google Gemini (free):**
  1. Get a key at aistudio.google.com → **Get API key**.
  2. Paste it in Settings. The model list fills itself from what your key can use; a stable "Flash" model is picked by default.
  3. Gemini searches the news with Google Search.
  4. The free tier has daily limits, and Google may use free-tier prompts to improve its products. The app only sends gold chart data.
  5. Google Search is often **not** included in the free quota. The app then retries without search and gives Gemini the economic calendar (ForexFactory) and recent gold headlines (Google News) that the bridge fetches via `/api/news`. The plan is tagged "No live web search".
- **Anthropic Claude (paid):**
  1. Get a key at console.anthropic.com and set a monthly spend limit.
  2. Paste it in Settings. The default model is Claude Opus 5.5; Sonnet 5.5 and Haiku 5.5 are faster and cheaper.

Each key stays in your browser's local storage and is sent only to its own provider. Then open the **AI** tab and tap **Run AI analysis**.

## Files

```
index.html            UI shell (5 tabs)
css/style.css         theme
js/indicators.js      EMA, RSI, MACD, ATR, ADX, Bollinger, Heikin Ashi, swings, pivots
js/engine.js          confluence scoring, signal builder, trade lifecycle, backtest, stats
js/data.js            MT5 bridge client, Binance PAXG feed (paged), demo generator
bridge/mt5_bridge.py  MT5 → app bridge (serves the app + live candles; optional order execution with --trade)
js/ai.js              Claude analyst (web search + structured plan)
js/app.js             live loop, tracking, rendering, settings
test/*                engine, SnR, data-paging and bridge tests (npm test)
```
