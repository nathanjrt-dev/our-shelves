// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 nathanjrt-dev (https://github.com/nathanjrt-dev). See LICENSE and TRADEMARKS.md.
// Our shelves — run the app on any machine with Node.js 22+ (or in Docker).
// It's the same server code as the Cloudflare version (src/app.js); this file just
// supplies what Cloudflare would: a database (SQLite file), a cover cache, a timer
// for background lookups, and the app's static files.
//
//   node server/node.mjs            (listens on PORT, default 8080; data in DATA_DIR, default ./data)
//
// Settings come from environment variables, all optional:
//   PORT, DATA_DIR, SETUP_CODE, GOOGLE_BOOKS_KEY, ANTHROPIC_API_KEY (or add AI keys in the app's Settings)

import http from 'node:http';
import { readFile, stat, mkdir } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/app.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(here, '..', 'public');
const PORT = +process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || join(here, '..', 'data');
await mkdir(DATA_DIR, { recursive: true });

// ---------- SQLite, wearing the same interface as Cloudflare D1 ----------
const sqlite = new DatabaseSync(join(DATA_DIR, 'our-shelves.db'));
sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
const toSql = v => (v instanceof ArrayBuffer ? new Uint8Array(v) : v === undefined ? null : v);
function stmt(sql, args = []) {
  return {
    sql, args,
    bind: (...a) => stmt(sql, a.map(toSql)),
    async first(col) { const row = sqlite.prepare(sql).get(...args); return row ? (col ? row[col] : { ...row }) : null; },
    async all() { return { results: sqlite.prepare(sql).all(...args).map(r => ({ ...r })) }; },
    async run() { const r = sqlite.prepare(sql).run(...args); return { success: true, meta: { changes: r.changes } }; },
    _run() { return sqlite.prepare(sql).run(...args); },
  };
}
const DB = {
  prepare: sql => stmt(sql),
  async batch(list) {
    sqlite.exec('BEGIN');
    try { for (const s of list) s._run(); sqlite.exec('COMMIT'); }
    catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    return list.map(() => ({ success: true }));
  },
};

// ---------- A small in-memory cache standing in for Cloudflare's (book covers) ----------
const mem = new Map();
globalThis.caches = globalThis.caches || {
  default: {
    async match(req) {
      const e = mem.get(typeof req === 'string' ? req : req.url);
      if (!e || e.exp < Date.now()) return undefined;
      return new Response(e.body, { status: e.status, headers: e.headers });
    },
    async put(req, res) {
      const maxAge = +((res.headers.get('cache-control') || '').match(/max-age=(\d+)/) || [])[1] || 3600;
      const body = await res.arrayBuffer();
      mem.set(typeof req === 'string' ? req : req.url, { body, status: res.status, headers: [...res.headers], exp: Date.now() + maxAge * 1000 });
      if (mem.size > 2000) mem.delete(mem.keys().next().value);
    },
  },
};

// ---------- The app's own files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const ASSETS = {
  async fetch(req) {
    let path = decodeURIComponent(new URL(req.url).pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(PUBLIC, path));
    if (!file.startsWith(PUBLIC)) return new Response('Not found', { status: 404 });
    try {
      const st = await stat(file);
      if (!st.isFile()) throw new Error();
      const type = TYPES[extname(file)] || 'application/octet-stream';
      return new Response(await readFile(file), { headers: { 'content-type': type, 'cache-control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=3600' } });
    } catch {
      // unknown paths get the app (it routes on #hash)
      return new Response(await readFile(join(PUBLIC, 'index.html')), { headers: { 'content-type': TYPES['.html'], 'cache-control': 'no-cache' } });
    }
  },
};

const env = { ...process.env, DB, ASSETS };
const ctx = { waitUntil: p => Promise.resolve(p).catch(e => console.error(e)), passThroughOnException() {} };

// ---------- HTTP server ----------
const server = http.createServer(async (req, res) => {
  try {
    // Behind a reverse proxy / tunnel, trust its idea of the original scheme and host.
    const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
    const host = (req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
    const url = `${proto}://${host}${req.url}`;
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > (req.url.startsWith('/api/restore') ? 90_000_000 : 12_000_000)) { res.writeHead(413).end('Too large'); return; } chunks.push(c); }
    const body = chunks.length && !['GET', 'HEAD'].includes(req.method) ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const response = await worker.fetch(new Request(url, { method: req.method, headers, body }), env, ctx);
    const out = {};
    response.headers.forEach((v, k) => { out[k] = k === 'set-cookie' ? response.headers.getSetCookie?.() || v : v; });
    res.writeHead(response.status, out);
    if (req.method === 'HEAD' || !response.body) return res.end();
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Something went wrong.');
  }
});
server.listen(PORT, () => console.log(`Our shelves is running on http://localhost:${PORT}  (data in ${DATA_DIR})`));

// ---------- Background lookups every 15 minutes (Cloudflare's cron, here) ----------
const tick = () => worker.scheduled({ cron: '*/15 * * * *' }, env, ctx);
setTimeout(tick, 60_000);
setInterval(tick, 15 * 60_000);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); try { sqlite.close(); } catch {} process.exit(0); });
