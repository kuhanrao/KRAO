// Gemini analyst: request shape, answer parsing, sources, model ranking and error messages — with a mocked fetch (no key needed).
import assert from 'node:assert/strict';
import { analyse, geminiModels, parseAnswer, geminiSearch } from '../js/ai.js';

const calls = [];
let reply;
globalThis.fetch = async (url, init = {}) => { calls.push({ url, init }); return reply(url, init); };
const ok = j => ({ ok: true, status: 200, json: async () => j });

// 1. model list: only text generateContent models, stable flash first, newest version first, multi-page
reply = url => ok(url.includes('pageToken')
  ? { models: [{ name: 'models/gemini-9.0-flash', supportedGenerationMethods: ['generateContent'], displayName: 'Gemini 9 Flash' }] }
  : { nextPageToken: 'p2', models: [
    { name: 'models/gemini-8.0-pro', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-8.0-flash-lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-9.0-flash-preview-05', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-8.0-flash-image', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/gemini-8.0-flash', supportedGenerationMethods: ['generateContent'] }] });
const ms = await geminiModels('KEY');
assert.deepEqual(ms.map(m => m.id), ['gemini-9.0-flash', 'gemini-8.0-flash', 'gemini-8.0-pro', 'gemini-8.0-flash-lite', 'gemini-9.0-flash-preview-05']);
assert.equal(calls[0].init.headers['x-goog-api-key'], 'KEY');
assert.ok(!calls[0].url.includes('KEY'), 'key must not be in the URL');

// 2. analysis: Google Search tool on, system prompt sent, plan + prose + sources parsed, thoughts ignored
calls.length = 0;
reply = () => ok({ modelVersion: 'gemini-9.0-flash-001', candidates: [{ finishReason: 'STOP',
  content: { parts: [{ text: 'thinking…', thought: true }, { text: 'Gold is firm on a weaker dollar.\n\n```json\n{"bias":0.4,"action":"BUY","entry":4000,"sl":3990,"tp1":4010,"tp2":4020,"tp3":4030,"confidence":62,"news_risk":"MEDIUM","drivers":["DXY down"],"events_next_24h":["US CPI"],"summary":"ok"}\n```' }] },
  groundingMetadata: { groundingChunks: [{ web: { uri: 'https://a.example', title: 'a.example' } }, { web: { uri: 'https://a.example', title: 'dup' } }, { web: { uri: 'https://b.example' } }] } }] });
const res = await analyse({ provider: 'gemini', apiKey: 'KEY', model: 'gemini-9.0-flash', snapshot: { price: 4000 } });
const body = JSON.parse(calls[0].init.body);
assert.ok(calls[0].url.endsWith('/models/gemini-9.0-flash:generateContent'));
assert.deepEqual(body.tools, [{ google_search: {} }]);
assert.ok(/XAUUSD/.test(body.systemInstruction.parts[0].text) && /"price": 4000/.test(body.contents[0].parts[0].text));
assert.equal(res.plan.action, 'BUY'); assert.equal(res.plan.bias, 0.4);
assert.equal(res.prose, 'Gold is firm on a weaker dollar.');
assert.deepEqual(res.sources.map(s => s.url), ['https://a.example', 'https://b.example']);
assert.equal(res.model, 'gemini-9.0-flash-001'); assert.equal(res.provider, 'gemini');

// 3. errors are readable
const fail = (status, message) => () => ({ ok: false, status, json: async () => ({ error: { message } }) });
const msg = async () => { try { await analyse({ provider: 'gemini', apiKey: 'K', model: 'm', snapshot: {} }); } catch (e) { return e.message; } };
reply = fail(400, 'API key not valid. Please pass a valid API key.'); assert.match(await msg(), /key rejected/);
reply = fail(429, 'Quota exceeded'); assert.match(await msg(), /free-tier limit/);
reply = () => ok({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'x', thought: true }] } }] }); assert.match(await msg(), /empty answer \(MAX_TOKENS\)/);
reply = () => { throw new TypeError('network'); }; assert.match(await msg(), /Could not reach Google/);
await assert.rejects(analyse({ provider: 'gemini', apiKey: '', model: 'm', snapshot: {} }), /free Gemini API key/);

// 3b. Google Search not in the free quota → retry WITHOUT search, using the bridge's calendar + headlines; remember it
geminiSearch.blocked = false; calls.length = 0;
const news = { calendar: [{ time_utc: '2026-12-04 13:30', country: 'USD', event: 'Non-Farm Employment Change', impact: 'High', done: false }], headlines: [{ title: 'Gold slips as dollar firms', published_utc: '2026-11-28 07:00' }] };
reply = (url, init) => JSON.parse(init.body).tools ? fail(429, 'You exceeded your current quota')() : ok({ candidates: [{ content: { parts: [{ text: 'Calendar-based read.\n```json\n{"bias":-0.2,"action":"WAIT"}\n```' }] } }] });
const fb = await analyse({ provider: 'gemini', apiKey: 'K', model: 'm', snapshot: {}, news });
assert.equal(calls.length, 2); assert.equal(fb.searched, false); assert.equal(fb.newsFeed, true); assert.equal(fb.plan.action, 'WAIT');
const b2 = JSON.parse(calls[1].init.body);
assert.ok(!b2.tools && /NOT available/.test(b2.systemInstruction.parts[0].text), 'fallback has no search tool and says so');
assert.ok(/Non-Farm Employment Change/.test(b2.contents[0].parts[0].text) && /Gold slips as dollar firms/.test(b2.contents[0].parts[0].text), 'news goes into the prompt');
calls.length = 0; await analyse({ provider: 'gemini', apiKey: 'K', model: 'm', snapshot: {}, news });
assert.equal(calls.length, 1, 'later runs skip the refused search request');
reply = fail(429, 'Quota exceeded'); assert.match(await msg(), /free-tier limit/); // plain requests also over quota → clear error
geminiSearch.blocked = false;

// 3c. a request that never answers is aborted with a clear message
{
  const { GEMINI_TIMEOUT_MS } = await import('../js/ai.js');
  GEMINI_TIMEOUT_MS.value = 50; geminiSearch.blocked = true;
  reply = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))));
  assert.match(await msg(), /took longer than 0.05s/);
  // a slow model is not retried: go straight to the backup (e.g. a Flash Lite model)
  calls.length = 0;
  const hang = reply;
  reply = (url, init) => url.includes('/models/lite:') ? ok({ candidates: [{ content: { parts: [{ text: 'fast\n```json\n{"action":"WAIT"}\n```' }] } }] }) : hang(url, init);
  const fast = await analyse({ provider: 'gemini', apiKey: 'K', model: 'big', alternates: ['lite'], snapshot: {} });
  assert.equal(fast.plan.action, 'WAIT'); assert.deepEqual(calls.map(c => c.url.match(/models\/(\w+):/)[1]), ['big', 'lite']);
  GEMINI_TIMEOUT_MS.value = 150_000; geminiSearch.blocked = false;
}

// 3d. 503 "high demand": retry the same model, then fall over to an alternate model
{
  const { GEMINI_RETRY_MS } = await import('../js/ai.js');
  GEMINI_RETRY_MS.value = [1, 1]; geminiSearch.blocked = true; calls.length = 0;
  reply = url => url.includes('/models/m1:') ? fail(503, 'This model is currently experiencing high demand.')() : ok({ candidates: [{ content: { parts: [{ text: 'ok\n```json\n{"action":"WAIT"}\n```' }] } }] });
  const r = await analyse({ provider: 'gemini', apiKey: 'K', model: 'm1', alternates: ['m2', 'm3'], snapshot: {} });
  assert.equal(r.plan.action, 'WAIT');
  assert.deepEqual(calls.map(c => c.url.match(/models\/(\w+):/)[1]), ['m1', 'm1', 'm1', 'm2']);
  reply = fail(503, 'high demand');
  assert.match(await (async () => { try { await analyse({ provider: 'gemini', apiKey: 'K', model: 'm1', alternates: ['m2'], snapshot: {} }); } catch (e) { return e.message; } })(), /tried m1, m2/);
  GEMINI_RETRY_MS.value = [3000, 8000]; geminiSearch.blocked = false;
}

// 4. shared parser tolerates a missing/invalid JSON block
assert.deepEqual(parseAnswer('just text'), { plan: null, prose: 'just text' });
assert.equal(parseAnswer('a\n```json\n{bad}\n```').plan, null);
console.log('ai tests passed');
