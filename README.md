# KRONOS·AU — XAUUSD Gold Intelligence

*By Kuhan Rao.* A mobile-first trading assistant for XAUUSD (gold). It scans the market all the time, does its own multi-timeframe technical analysis and gives you a plan with **entry, stop loss and TP1/TP2/TP3** when the timeframes line up. An optional **Claude AI analyst** adds fundamental analysis from live news, the US dollar, bond yields and the economic calendar.

> ⚠️ **Not financial advice.** No system gives "perfect" entries. Gold can gap on news, and any signal can lose. Check the backtest first, use a stop loss on every trade, and keep your risk per trade small.

## Features

| Tab | What it does |
|---|---|
| **Signal** | Shows the live signal card: BUY/SELL, entry, SL and TP1–3 with copy buttons, plus the running pips and the reasons for the signal. It also shows a lot size for your risk. After TP1, the stop moves to break-even. After TP2, the stop trails to TP1. When there is no trade, you see a confluence gauge and what the engine is still waiting for. |
| **Stat** | Win rate, pips, TP1/TP2/TP3 and SL counts, and a 7-day chart of signals tracked live on your device. Includes a **one-tap backtest**: the same engine is replayed bar by bar over about 10 days of 15m history, with no look-ahead. |
| **Analysis** | A 4H/1H/15m table (trend, RSI, MACD, ADX, Heikin Ashi, score), key levels (daily pivots, previous-day high/low, swings, EMA200) and the fundamental tilt. |
| **AI** | Claude searches the web for news, DXY, yields, the Fed and upcoming events. It combines these with the engine's technical snapshot and returns a bias, a trade plan or **WAIT**, the next 24h of events, and its sources. Its bias then feeds into the signal engine for 6 hours. |
| **More** | Broker price calibration, signal strictness, a risk/lot calculator, notifications, the API key and model, and CSV export. |

## How the engine decides

1. **Score each timeframe** from −1 to +1:
   - trend (35%): price vs EMA200, EMA20 vs EMA50, EMA50 vs EMA200
   - momentum (30%): MACD histogram sign and slope
   - RSI (15%): with a penalty when RSI is exhausted
   - Heikin Ashi colour (20%)
   
   Each score is scaled by ADX trend strength.
2. **Combine the timeframes:** 4H 40%, 1H 35%, 15m 25%. The fundamental tilt is then added: the EUR/USD 24h move as a USD proxy (±6), and the AI news bias if it is fresh (±15).
3. **Fire a signal only when all of these hold:**
   - the total score is at least the strictness setting (default ±45)
   - 4H and 1H agree on direction
   - a 15m trigger prints: a Heikin Ashi colour flip or a MACD zero-cross
   - price is not stretched more than 1.6 ATR from the 15m EMA20
   - RSI is not exhausted
   - it is not the rollover / thin-liquidity hours
4. **Set the risk levels:**
   - SL goes beyond the latest 15m swing, plus 0.3 ATR, kept between 1 and 3 ATR.
   - TP1/TP2/TP3 are at 1R, 2R and 3R.
   - A "better fill" limit is suggested at the 15m EMA20 pull-back when that is close.

The engine uses only **closed** candles, so signals don't repaint. 1 pip = $0.10.

## Data

The live prices come from Binance **PAXG/USDT**. PAX Gold is a token backed 1:1 by a troy ounce of LBMA gold, so it tracks spot XAUUSD closely. The feed is free, needs no key and works from a phone browser. Under **More → Calibrate**, enter your MT5 broker's price once, and every level will line up with your broker's chart. If the feed can't be reached, the app switches to clearly labelled **DEMO** synthetic data and does not save signals.

## Run it

It is a static web app: no build step and no server code.

- **Phone:** host the folder with GitHub Pages, Netlify or Vercel. Open it in Safari or Chrome and choose **Add to Home Screen**, and it runs like a native app.
- **Local:** run `python3 -m http.server` in this folder, then open http://localhost:8000.
- **Tests:** `npm test` checks the engine and the trade lifecycle.

### AI analyst setup (optional)
1. Get an API key at console.anthropic.com and set a monthly spend limit.
2. Paste the key in **More → Anthropic API key**. It stays in your browser's local storage and is sent only to `api.anthropic.com`.
3. Open the **AI** tab and tap **Run AI analysis**. The default model is Claude Opus 5.5. Sonnet 5.5 and Haiku 5.5 are faster and cheaper.

## Files

```
index.html            UI shell (5 tabs)
css/style.css         theme
js/indicators.js      EMA, RSI, MACD, ATR, ADX, Bollinger, Heikin Ashi, swings, pivots
js/engine.js          confluence scoring, signal builder, trade lifecycle, backtest, stats
js/data.js            Binance PAXG feed + demo generator
js/ai.js              Claude analyst (web search + structured plan)
js/app.js             live loop, tracking, rendering, settings
test/engine.test.js   engine tests
```
