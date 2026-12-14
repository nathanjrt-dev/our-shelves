// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 nathanjrt-dev (https://github.com/nathanjrt-dev). See LICENSE and TRADEMARKS.md.
// Our shelves — Kindle feed. A tiny public Worker that hands the Kindle the
// current "Now reading" picture, and nothing else. It only answers at a long
// secret address, so the image can't be found by guessing.

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Not found', { status: 404 });
    const path = new URL(request.url).pathname;
    const base = `/${env.KINDLE_TOKEN || ''}`;
    if (!env.KINDLE_TOKEN || env.KINDLE_TOKEN.length < 24) return new Response('Not found', { status: 404 });
    // "<token>.txt" says whether the display is switched on in the app's Settings.
    if (same(path, base + '.txt')) {
      let on = true;
      try { const r = await env.DB.prepare("SELECT data FROM items WHERE kind = 'meta' AND id = 'display'").first(); if (r) on = JSON.parse(r.data).kindle !== false; } catch {}
      return new Response(on ? 'on' : 'off', { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
    }
    if (!same(path, base + '.png')) return new Response('Not found', { status: 404 });

    const row = await env.DB.prepare("SELECT data, etag, updated_at FROM blobs WHERE name = 'kindle'").first();
    if (!row) return new Response('No picture yet. Update a bookmark in the app.', { status: 404 });
    const tag = `"${row.etag}"`;
    const headers = { etag: tag, 'cache-control': 'no-cache', 'last-modified': new Date(row.updated_at).toUTCString() };
    if (request.headers.get('if-none-match') === tag) return new Response(null, { status: 304, headers });
    const body = row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data);
    return new Response(request.method === 'HEAD' ? null : body, { headers: { ...headers, 'content-type': 'image/png' } });
  },
};

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
