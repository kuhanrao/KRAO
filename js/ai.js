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

const USER_PROMPT = (snapshot, news) => `Technical snapshot from the KRONOS·AU engine (prices aligned to my broker):\n${JSON.stringify(snapshot, null, 1)}\n\n`
  + (news && (news.calendar?.length || news.headlines?.length)
    ? `Market context fetched just now (times in UTC):\nEconomic calendar (USD + high impact, last 12h → next 72h; "done": already released):\n${JSON.stringify(news.calendar || [], null, 1)}\n\nRecent gold headlines:\n${(news.headlines || []).map(h => `- ${h.published_utc || ''} ${h.title}`).join('\n')}\n\n`
    : '')
  + 'Give me your full XAUUSD read and the best trade plan (or WAIT) for the next few hours.';
const NO_SEARCH = '\n\nIMPORTANT: web search is NOT available for this request. Base the fundamental part ONLY on the economic calendar and headlines provided '
  + '(if none are provided, say so and rely on the technicals). Do not invent news, prices or data you were not given; say clearly that this read has no live web search.';

// Split the model's answer into prose + the trailing ```json plan block.
export function parseAnswer(text) {
  const m = text.match(/```json\s*([\s\S]*?)```/);
  let plan = null;
  if (m) { try { plan = JSON.parse(m[1]); } catch { /* leave null */ } }
  return { plan, prose: text.replace(/```json[\s\S]*?```/, '').trim() };
}

// provider: 'anthropic' (paid, Claude + web search) or 'gemini' (free tier, Gemini + Google Search grounding)
export async function analyse({ provider = 'anthropic', ...args }) {
  return provider === 'gemini' ? analyseGemini(args) : analyseClaude(args);
}

// ---------------- Google Gemini (free API key from aistudio.google.com) ----------------
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_TIMEOUT_MS = { value: 75_000 }; // a search + thinking answer can take a while, but never hang forever
async function gemini(path, apiKey, body) {
  let r;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), GEMINI_TIMEOUT_MS.value);
  try {
    r = await fetch(`${GEMINI}/${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body: body && JSON.stringify(body), signal: ctl.signal });
  } catch {
    throw new Error(ctl.signal.aborted ? `Google AI took longer than ${GEMINI_TIMEOUT_MS.value / 1000}s — try again, or pick a faster model (e.g. a "Flash Lite" one).` : 'Could not reach Google AI — check your connection.');
  } finally { clearTimeout(timer); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.error?.message || `HTTP ${r.status}`;
    if (r.status === 429) throw new Error('Gemini free-tier limit reached — wait a minute (or until tomorrow for the daily limit). ' + msg);
    if (r.status === 400 && /api key/i.test(msg) || r.status === 401 || r.status === 403) throw new Error('Gemini API key rejected — check it in Settings. ' + msg);
    throw new Error(`Gemini error ${r.status}: ${msg}`);
  }
  return j;
}

// Text models this key can call, best first (stable "flash" models lead: fast, free-tier friendly, can use Google Search).
export async function geminiModels(apiKey) {
  const out = [];
  let page = '';
  do {
    const j = await gemini(`models?pageSize=200${page ? '&pageToken=' + encodeURIComponent(page) : ''}`, apiKey);
    for (const m of j.models || []) {
      const id = m.name.replace(/^models\//, '');
      if (!(m.supportedGenerationMethods || []).includes('generateContent') || !/^gemini-/.test(id)) continue;
      if (/(image|tts|audio|live|embedding|vision|robotics|computer-use|nano)/.test(id)) continue;
      out.push({ id, label: m.displayName || id });
    }
    page = j.nextPageToken;
  } while (page);
  const ver = id => +(id.match(/gemini-(\d+(?:\.\d+)?)/)?.[1] || 0);
  const rank = id => (/preview|exp/.test(id) ? 4 : 0) + (/-latest$/.test(id) ? 1 : 0) + (/lite/.test(id) ? 2 : /flash/.test(id) ? 0 : 1);
  return out.sort((a, b) => rank(a.id) - rank(b.id) || ver(b.id) - ver(a.id) || a.id.localeCompare(b.id));
}

// Google Search grounding is often NOT in the free quota (429) even when plain answers are. Then we retry without
// search and let Gemini work from the calendar + headlines the bridge fetched (`news`). `geminiSearch.blocked`
// remembers that search was refused (until the page reloads), so later runs skip the doomed request.
export const geminiSearch = { blocked: false };
export const GEMINI_RETRY_MS = { value: [3000, 8000] };
const busy = e => /Gemini error (500|502|503|504)\b/.test(e.message) || slow(e);
const slow = e => /took longer than/.test(e.message);
async function analyseGemini({ apiKey, model, alternates = [], snapshot, news, onStatus = () => {} }) {
  if (!apiKey) throw new Error('Add your free Gemini API key in Settings to enable the AI analyst.');
  if (!model) throw new Error('Pick a Gemini model in Settings.');
  // "high demand" (503) and other server hiccups are temporary: retry the chosen model, then try other models
  const models = [model, ...alternates.filter(m => m !== model)].slice(0, 3);
  const ask = async search => {
    let last;
    for (let mi = 0; mi < models.length; mi++) {
      for (let k = 0; k <= (mi ? 0 : GEMINI_RETRY_MS.value.length); k++) {
        if (mi || k) onStatus(`Google is busy — ${mi ? `trying ${models[mi]}` : `retrying ${models[0]} (${k}/${GEMINI_RETRY_MS.value.length})`}…`);
        if (k) await new Promise(r => setTimeout(r, GEMINI_RETRY_MS.value[k - 1]));
        try { return await askModel(models[mi], search); } catch (e) {
          if (!busy(e)) throw e;
          last = e;
          if (slow(e)) break; // a model that's this slow won't be faster on retry: go straight to the next one
        }
      }
    }
    throw new Error(last.message + ' (tried ' + models.join(', ') + ')');
  };
  const askModel = (m, search) => gemini(`models/${encodeURIComponent(m)}:generateContent`, apiKey, {
    systemInstruction: { parts: [{ text: SYSTEM + (search ? '' : NO_SEARCH) }] },
    contents: [{ role: 'user', parts: [{ text: USER_PROMPT(snapshot, news) }] }],
    ...(search ? { tools: [{ google_search: {} }] } : {}),
    generationConfig: { maxOutputTokens: 16000, temperature: 0.4 },
  });
  let j, searched = !geminiSearch.blocked;
  if (searched) {
    onStatus('Researching news, DXY, yields & calendar with Google Search…');
    try { j = await ask(true); } catch (e) {
      if (!/free-tier limit/.test(e.message)) throw e;
      geminiSearch.blocked = true; searched = false;
    }
  }
  if (!j) {
    onStatus(news ? 'Google Search isn\'t in your free quota. Analysing with the economic calendar + gold headlines…' : 'Analysing (no live news available)…');
    j = await ask(false);
  }
  const c = j.candidates?.[0];
  if (!c) throw new Error('Gemini returned no answer' + (j.promptFeedback?.blockReason ? ` (blocked: ${j.promptFeedback.blockReason})` : '') + '.');
  const text = (c.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
  if (!text) throw new Error(`Gemini returned an empty answer (${c.finishReason || 'unknown reason'}). Try again or pick another model.`);
  const sources = [];
  for (const g of c.groundingMetadata?.groundingChunks || [])
    if (g.web?.uri && !sources.some(s => s.url === g.web.uri)) sources.push({ url: g.web.uri, title: g.web.title || g.web.uri });
  return { ...parseAnswer(text), sources: sources.slice(0, 8), at: Date.now(), model: j.modelVersion || models[0], provider: 'gemini',
    searched, newsFeed: !searched && !!news };
}

// ---------------- Anthropic Claude (paid API key from console.anthropic.com) ----------------
async function analyseClaude({ apiKey, model, snapshot, news, onStatus = () => {} }) {
  if (!apiKey) throw new Error('Add your Anthropic API key in Settings to enable the AI analyst.');
  onStatus('Loading AI engine…');
  const { default: Anthropic } = await import(SDK_URL);
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });

  const messages = [{ role: 'user', content: USER_PROMPT(snapshot, news) }];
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
  return { ...parseAnswer(text), sources: sources.slice(0, 8), at: Date.now(), model: response.model, provider: 'anthropic' };
}
