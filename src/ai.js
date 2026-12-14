// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 nathanjrt-dev (https://github.com/nathanjrt-dev). See LICENSE and TRADEMARKS.md.
// Our shelves — AI integrations.
// One provider (Claude, OpenAI or Gemini) is active at a time. Its API key is
// kept in your private Cloudflare database and is never sent back to the phones.

export const PROVIDERS = {
  claude: { name: 'Claude', model: 'claude-haiku-5-5', visionModel: 'claude-sonnet-5-5', keyHint: 'sk-ant-…', console: 'https://platform.claude.com/settings/keys' },
  openai: { name: 'OpenAI', model: 'gpt-5.5', visionModel: 'gpt-5.5', keyHint: 'sk-…', console: 'https://platform.openai.com/api-keys' },
  gemini: { name: 'Gemini', model: 'gemini-3.6-flash', visionModel: 'gemini-3.6-flash', keyHint: 'AIza…', console: 'https://aistudio.google.com/apikey' },
};

async function ensureTable(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
}

// Everything about the AI set-up. Keys are included, so this stays on the server.
export async function getAi(env) {
  await ensureTable(env);
  const { results } = await env.DB.prepare("SELECT k, v FROM config WHERE k = 'ai' OR k LIKE 'key_%'").all();
  const row = Object.fromEntries(results.map(r => [r.k, r.v]));
  let saved = {};
  try { saved = JSON.parse(row.ai || '{}'); } catch {}
  const keys = {
    claude: row.key_claude || env.ANTHROPIC_API_KEY || '',
    openai: row.key_openai || '',
    gemini: row.key_gemini || '',
  };
  const keySource = { claude: row.key_claude ? 'app' : env.ANTHROPIC_API_KEY ? 'setup' : '', openai: row.key_openai ? 'app' : '', gemini: row.key_gemini ? 'app' : '' };
  // Before this settings page existed, a Claude key from setup meant Claude was on.
  const provider = saved.provider !== undefined ? saved.provider : (keys.claude ? 'claude' : 'none');
  return {
    provider: PROVIDERS[provider] ? provider : 'none',
    auto: saved.auto !== false,
    models: saved.models || {},
    keys, keySource,
  };
}

export async function saveAi(env, patch) {
  const cur = await getAi(env);
  const next = { provider: cur.provider, auto: cur.auto, models: cur.models };
  if (patch.provider !== undefined) next.provider = PROVIDERS[patch.provider] ? patch.provider : 'none';
  if (patch.auto !== undefined) next.auto = !!patch.auto;
  if (patch.models && typeof patch.models === 'object') {
    for (const p of Object.keys(PROVIDERS)) {
      if (patch.models[p] === undefined) continue;
      const m = String(patch.models[p] || '').trim();
      if (m && !/^[A-Za-z0-9._:\/-]{2,80}$/.test(m)) throw new Error('That model name doesn’t look right.');
      if (m) next.models[p] = m; else delete next.models[p];
    }
  }
  await env.DB.prepare("INSERT INTO config (k, v) VALUES ('ai', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1").bind(JSON.stringify(next)).run();
}

export async function saveKey(env, provider, key) {
  if (!PROVIDERS[provider]) throw new Error('Unknown provider');
  await ensureTable(env);
  key = String(key || '').trim();
  if (!key) { await env.DB.prepare('DELETE FROM config WHERE k = ?1').bind('key_' + provider).run(); return; }
  if (key.length < 20 || key.length > 300 || /\s/.test(key)) throw new Error('That doesn’t look like an API key.');
  await env.DB.prepare('INSERT INTO config (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('key_' + provider, key).run();
}

// What the phones are allowed to see: which provider is on, and whether each has a key (never the key).
export function publicAi(cfg) {
  const out = { provider: cfg.provider, auto: cfg.auto, providers: {} };
  for (const [p, info] of Object.entries(PROVIDERS)) {
    const k = cfg.keys[p];
    out.providers[p] = {
      name: info.name, console: info.console, keyHint: info.keyHint,
      hasKey: !!k, keyEnd: k ? k.slice(-4) : '', keySource: cfg.keySource[p],
      model: cfg.models[p] || '', defaultModel: info.model,
    };
  }
  return out;
}

// The provider to use right now, or null if none is on (or it has no key).
export function activeAi(cfg, { forAuto = false } = {}) {
  if (!cfg || cfg.provider === 'none' || (forAuto && !cfg.auto)) return null;
  const key = cfg.keys[cfg.provider];
  if (!key) return null;
  const info = PROVIDERS[cfg.provider];
  return { provider: cfg.provider, name: info.name, key, model: cfg.models[cfg.provider] || info.model, visionModel: cfg.models[cfg.provider] || info.visionModel };
}

// Ask the active AI one question. images: base64 JPEGs. web: let it search the web.
export async function aiAsk(ai, { prompt, images = [], web = false, maxTokens = 1024, vision = false }) {
  if (!ai) throw new Error('No AI integration is switched on.');
  const model = vision ? ai.visionModel : ai.model;
  if (ai.provider === 'claude') return claude(ai.key, model, prompt, images, web, maxTokens);
  if (ai.provider === 'openai') return openai(ai.key, model, prompt, images, web, maxTokens);
  if (ai.provider === 'gemini') return gemini(ai.key, model, prompt, images, web, maxTokens);
  throw new Error('Unknown provider');
}

async function failed(r, who) {
  let detail = '';
  try { const e = await r.json(); detail = e?.error?.message || e?.error?.status || e?.message || ''; } catch {}
  return new Error(`${who} ${r.status} ${detail}`.trim().slice(0, 300));
}

async function claude(key, model, prompt, images, web, maxTokens) {
  const messages = [{ role: 'user', content: [
    ...images.map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })),
    { type: 'text', text: prompt },
  ] }];
  let text = '';
  // A long web search can be paused by the API; send it back to carry on (up to 3 times).
  for (let turn = 0; turn < 4; turn++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: maxTokens, messages, ...(web ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }] } : {}) }),
    });
    if (!r.ok) throw await failed(r, 'Claude');
    const out = await r.json();
    text += (out.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    if (out.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: out.content });
  }
  return text;
}

async function openai(key, model, prompt, images, web, maxTokens) {
  const r = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_output_tokens: Math.max(maxTokens, 2000), // reasoning models need room to think before answering
      input: [{ role: 'user', content: [
        ...images.map(data => ({ type: 'input_image', image_url: `data:image/jpeg;base64,${data}` })),
        { type: 'input_text', text: prompt },
      ] }],
      ...(web ? { tools: [{ type: 'web_search' }] } : {}),
    }),
  });
  if (!r.ok) throw await failed(r, 'OpenAI');
  const out = await r.json();
  if (typeof out.output_text === 'string' && out.output_text) return out.output_text;
  return (out.output || []).filter(o => o.type === 'message').flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
}

async function gemini(key, model, prompt, images, web, maxTokens) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [
        ...images.map(data => ({ inline_data: { mime_type: 'image/jpeg', data } })),
        { text: prompt },
      ] }],
      generationConfig: { maxOutputTokens: Math.max(maxTokens, 2000) },
      ...(web ? { tools: [{ google_search: {} }] } : {}),
    }),
  });
  if (!r.ok) throw await failed(r, 'Gemini');
  const out = await r.json();
  return (out.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
}
