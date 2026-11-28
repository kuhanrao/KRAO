// KRONOS·AU — Claude-powered fundamental + technical analyst (optional; uses the user's own API key).
// The key is stored only in this browser's localStorage and sent only to api.anthropic.com.
const SDK_URL = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.8.0/+esm';

const SYSTEM = `You are KRONOS·AU, a senior XAUUSD (spot gold) analyst working for a discretionary intraday trader.
Use web search to check what is moving gold RIGHT NOW: US dollar (DXY), US 10y real/nominal yields, Fed / FOMC expectations and speaker remarks,
upcoming high-impact US data in the next 24h (CPI, NFP, PCE, FOMC, jobless claims, ISM), geopolitical risk, central-bank gold buying and ETF flows.
Combine that with the technical snapshot you are given. Be concrete, cite levels, and be honest about uncertainty: no setup is guaranteed,
and "no trade" is a valid answer when news risk is high or the picture is mixed.
Finish your answer with ONE fenced \`\`\`json block exactly matching:
{"bias": number between -1 (strong bearish) and 1 (strong bullish),
 "action": "BUY" | "SELL" | "WAIT",
 "entry": number | null, "sl": number | null, "tp1": number | null, "tp2": number | null, "tp3": number | null,
 "confidence": integer 0-100,
 "news_risk": "LOW" | "MEDIUM" | "HIGH",
 "drivers": [short strings],
 "events_next_24h": [short strings],
 "summary": "two sentences"}`;

export async function analyse({ apiKey, model, snapshot, onStatus = () => {} }) {
  if (!apiKey) throw new Error('Add your Anthropic API key in Settings to enable the AI analyst.');
  onStatus('Loading AI engine…');
  const { default: Anthropic } = await import(SDK_URL);
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });

  const messages = [{ role: 'user', content: `Technical snapshot from the KRONOS·AU engine (prices aligned to my broker):\n${JSON.stringify(snapshot, null, 1)}\n\nGive me your full XAUUSD read and the best trade plan (or WAIT) for the next few hours.` }];
  const tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: 6 }];

  let response;
  for (let turn = 0; turn < 4; turn++) {
    onStatus(turn ? 'Still researching…' : 'Researching news, DXY, yields & calendar…');
    try {
      response = await client.beta.messages.create({
        model, max_tokens: 16000, system: SYSTEM, messages, tools,
        output_config: { effort: 'medium' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default', // if a request is declined, the API reroutes it to a suitable model automatically
      });
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new Error('API key rejected — check it in Settings.');
      if (e instanceof Anthropic.RateLimitError) throw new Error('Rate limited — try again in a minute.');
      if (e instanceof Anthropic.APIConnectionError) throw new Error('Could not reach Anthropic — check your connection.');
      if (e instanceof Anthropic.APIError) throw new Error(`Anthropic API error ${e.status ?? ''}: ${e.message}`);
      throw e;
    }
    if (response.stop_reason === 'pause_turn') { // long server-tool turn: continue it
      messages.push({ role: 'assistant', content: response.content });
      continue;
    }
    break;
  }
  if (response.stop_reason === 'refusal') throw new Error('The model declined this request.');

  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
  const sources = [];
  for (const b of response.content) {
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content))
      for (const r of b.content) if (r.url && !sources.some(s => s.url === r.url)) sources.push({ url: r.url, title: r.title || r.url });
  }
  const m = text.match(/```json\s*([\s\S]*?)```/);
  let plan = null;
  if (m) { try { plan = JSON.parse(m[1]); } catch { /* leave null */ } }
  const prose = text.replace(/```json[\s\S]*?```/, '').trim();
  return { plan, prose, sources: sources.slice(0, 8), at: Date.now(), model: response.model };
}
