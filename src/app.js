// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 nathanjrt-dev (https://github.com/nathanjrt-dev). See LICENSE and TRADEMARKS.md.
import { getAi, saveAi, saveKey, publicAi, activeAi, aiAsk } from './ai.js';
import { authMode, authRoutes, sessionReader } from './auth.js';
import { kindleKitZip } from './kindlekit.js';
import { VERSION } from './version.js';

// Our shelves — the app's server. It runs on Cloudflare Workers, or on any machine
// with Node.js (see server/node.mjs), with the same code.
//
// Sign-in is built in (src/auth.js). Alternatively the app can sit behind Cloudflare
// Access: set TEAM_DOMAIN and POLICY_AUD and the Worker checks Access's signed token
// itself, so if Access were ever switched off by mistake the library stays locked.

// books, reading journal, bookmarks, settings, wishlist, secret gift ideas, page-pinned notes
const KINDS = new Set(['books', 'journal', 'current', 'meta', 'wish', 'gift', 'note']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ITEM = 20_000;      // bytes per saved item
const MAX_PNG = 600_000;      // bytes for the Kindle image

const json = (data, init = {}) =>
  new Response(JSON.stringify(data), { ...init, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(init.headers || {}) } });
const text = (msg, status) => new Response(msg, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    await ensureSchema(env);

    // ---------- 0. Open to everyone: the Kindle's picture (secret address) and sign-in ----------
    if (url.pathname.startsWith('/kindle/')) return kindleFeed(request, env, url);
    if (url.pathname.startsWith('/api/auth/')) {
      try { return await authRoutes(request, env, url.pathname.slice('/api/auth/'.length)); }
      catch (e) { console.error(e); return json({ error: 'Something went wrong on the server.' }, { status: 500 }); }
    }

    // ---------- 1. Who is this? ----------
    let who;
    if (authMode(env) === 'builtin') {
      // The app's page itself holds no data, so it loads for anyone; every /api/ call needs a signed-in phone.
      if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
      const reader = await sessionReader(request, env);
      if (!reader) return json({ error: 'Please sign in.', signin: true }, { status: 401 });
      who = { ok: true, reader, email: '' };
    } else {
      who = await checkAccess(request, env);
      if (!who.ok) return text(who.msg, who.status);
    }

    // ---------- 2. API ----------
    if (url.pathname.startsWith('/api/')) {
      try {
        return await api(request, env, url, who, ctx);
      } catch (e) {
        console.error(e);
        return json({ error: 'Something went wrong on the server.' }, { status: 500 });
      }
    }

    // ---------- 3. The app itself ----------
    return env.ASSETS.fetch(request);
  },

  // Runs on a timer (see "triggers" in wrangler.jsonc): fill in missing details a few books at a time.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runEnrich(env, 0, ctx).catch(e => console.error('enrich', e)));
  },
};

async function api(request, env, url, who, ctx) {
  const p = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const m = request.method;

  // Which reader this phone belongs to, from the email it signed in with.
  const readers = await getReaders(env);
  const reader = who.reader || readerFor(readers, who.email);

  if (p[1] === 'config' && m === 'GET') {
    return json({
      email: who.email || '',
      reader,
      emailsSet: !!(readers.email_a && readers.email_b),
      identify: !!activeAi(await getAi(env)),
      kindleUrl: env.KINDLE_URL || `${url.origin}/kindle/${await kindleToken(env)}.png`,
      mode: authMode(env),
      version: VERSION,
      // Where people using this copy can get its source code (AGPL-3.0 section 13). Set SOURCE_URL if you've changed the code.
      source: /^https:\/\//.test(env.SOURCE_URL || '') ? env.SOURCE_URL : '',
      country: String(request.cf?.country || request.headers.get('cf-ipcountry') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2),
    });
  }

  if (p[1] === 'state' && m === 'GET') {
    const rev = await getRev(env);
    const me = (who.email || '').toLowerCase();
    const tag = `"r${rev}-${reader || me.length + '' + (me.charCodeAt(0) || 0)}"`;
    if ((request.headers.get('if-none-match') || '').replace(/^W\//, '') === tag) return new Response(null, { status: 304, headers: { etag: tag } });
    const { results } = await env.DB.prepare('SELECT kind, id, data FROM items').all();
    const out = { rev, books: {}, journal: {}, current: {}, meta: {}, wish: {}, gift: {}, note: {} };
    for (const r of results) { try { out[r.kind][r.id] = JSON.parse(r.data); } catch {} }
    // Secret gift ideas: only the person who wrote them gets them, so they never reach the other phone.
    // Secret gift ideas: only the person who wrote them gets them, so they never reach the other phone.
    const rd = out.meta.readers || {};
    const mine = r => reader ? r === reader : (!rd['email_' + r] || rd['email_' + r].toLowerCase() === me);
    for (const [id, g] of Object.entries(out.gift)) if (!(g.by === 'a' || g.by === 'b') || !mine(g.by)) delete out.gift[id];
    return json(out, { headers: { etag: tag } });
  }

  // ---------- Backup and restore ----------
  // A backup holds everything in the library, plus photos of your own covers, so one file is enough
  // to move servers. The other person's secret gift ideas are included too, but sealed (encoded, not
  // readable at a glance) so opening the file doesn't spoil a surprise. This is not encryption.
  // Sign-in details are never included; AI and Hardcover keys only if asked for.
  if (p[1] === 'backup' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT kind, id, data FROM items').all();
    const items = { books: {}, journal: {}, current: {}, meta: {}, wish: {}, gift: {}, note: {} };
    for (const r of results) { try { items[r.kind][r.id] = JSON.parse(r.data); } catch {} }
    const rd = items.meta.readers || {}, me = (who.email || '').toLowerCase();
    const mine = r => reader ? r === reader : (!rd['email_' + r] || rd['email_' + r].toLowerCase() === me);
    const sealed = {};
    for (const [id, g] of Object.entries(items.gift)) if (!(g.by === 'a' || g.by === 'b')) delete items.gift[id]; else if (!mine(g.by)) { sealed[id] = g; delete items.gift[id]; }
    const sealedGifts = Object.keys(sealed).length ? btoa(unescape(encodeURIComponent(JSON.stringify(sealed)))).split('').reverse().join('') : '';
    const blobs = [];
    const { results: br } = await env.DB.prepare("SELECT name, data, etag FROM blobs WHERE name LIKE 'cover:%'").all();
    for (const b of br) { const u8 = new Uint8Array(b.data); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); blobs.push({ name: b.name, type: b.etag, data: btoa(s) }); }
    const config = {};
    if (url.searchParams.get('keys') === '1') {
      const { results: cr } = await env.DB.prepare("SELECT k, v FROM config WHERE k = 'ai' OR k LIKE 'key_%'").all();
      for (const c of cr) config[c.k] = c.v;
    }
    const body = { format: 'our-shelves-backup', formatVersion: 1, appVersion: VERSION, exportedAt: new Date().toISOString(), exportedBy: reader || '', items, sealedGifts, sealedGiftCount: Object.keys(sealed).length, blobs, config };
    const day = new Date().toISOString().slice(0, 10);
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="our-shelves-backup-${day}.json"`, 'cache-control': 'no-store' } });
  }
  if (p[1] === 'restore' && m === 'POST') {
    let body; try { body = await request.json(); } catch { return json({ error: 'That isn’t an Our Shelves backup file.' }, { status: 400 }); }
    if (!body || body.format !== 'our-shelves-backup' || !body.items) return json({ error: 'That isn’t an Our Shelves backup file.' }, { status: 400 });
    const now = Date.now(), stmts = [], counts = {};
    if (typeof body.sealedGifts === 'string' && body.sealedGifts) {
      try { const g = JSON.parse(decodeURIComponent(escape(atob(body.sealedGifts.split('').reverse().join(''))))); body.items.gift = { ...(body.items.gift || {}), ...g }; } catch { return json({ error: 'Part of that backup file is damaged.' }, { status: 400 }); }
    }
    for (const kind of KINDS) {
      for (const [id, data] of Object.entries(body.items[kind] || {})) {
        if (!ID_RE.test(id) || !data || typeof data !== 'object' || Array.isArray(data)) continue;
        if (kind === 'meta' && id === 'readers') continue; // this copy keeps its own names and sign-in
        if (kind === 'gift' && !(data.by === 'a' || data.by === 'b')) continue;
        const text = JSON.stringify(data); if (text.length > MAX_ITEM) continue;
        stmts.push(env.DB.prepare('INSERT INTO items (kind, id, data, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(kind, id) DO UPDATE SET data = ?3, updated_at = ?4').bind(kind, id, text, now));
        counts[kind] = (counts[kind] || 0) + 1;
      }
    }
    for (const b of Array.isArray(body.blobs) ? body.blobs : []) {
      if (!/^cover:[A-Za-z0-9_-]{1,64}$/.test(b?.name || '') || typeof b.data !== 'string') continue;
      let bin; try { bin = Uint8Array.from(atob(b.data), c => c.charCodeAt(0)); } catch { continue; }
      if (bin.length > 600_000) continue;
      stmts.push(env.DB.prepare('INSERT INTO blobs (name, data, etag, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(name) DO UPDATE SET data = ?2, etag = ?3, updated_at = ?4').bind(b.name, bin.buffer, String(b.type || 'image/jpeg').slice(0, 40), now));
      counts.photos = (counts.photos || 0) + 1;
    }
    for (const [k, v] of Object.entries(body.config || {})) {
      if ((k === 'ai' || /^key_[a-z]{2,20}$/.test(k)) && typeof v === 'string' && v.length < 5000) { stmts.push(env.DB.prepare('INSERT INTO config (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind(k, v)); counts.keys = (counts.keys || 0) + 1; }
    }
    if (!stmts.length) return json({ error: 'There was nothing to restore in that file.' }, { status: 400 });
    stmts.push(bumpRev(env));
    for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));
    return json({ ok: true, counts });
  }

  // ---------- Merging two records of the same edition ----------
  // Everything that pointed at the dropped records (journal entries, notes, what you're reading)
  // is moved to the one that's kept. Done here because the phone may not edit the other person's notes.
  if (p[1] === 'merge' && m === 'POST') {
    let q; try { q = await request.json(); } catch { return json({ error: 'Not JSON' }, { status: 400 }); }
    const keep = String(q.keep || ''), drop = (Array.isArray(q.drop) ? q.drop : []).map(String).filter(id => ID_RE.test(id) && id !== keep).slice(0, 10);
    if (!ID_RE.test(keep) || !drop.length) return json({ error: 'Nothing to merge' }, { status: 400 });
    const get = async (kind, id) => { const r = await env.DB.prepare('SELECT data FROM items WHERE kind = ?1 AND id = ?2').bind(kind, id).first(); return r ? JSON.parse(r.data) : null; };
    const k = await get('books', keep); if (!k) return json({ error: 'That book has gone' }, { status: 404 });
    let copies = Math.max(1, parseInt(k.copies) || 1);
    const stmts = [], now = Date.now(), put = (kind, id, d) => stmts.push(env.DB.prepare('INSERT INTO items (kind, id, data, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(kind, id) DO UPDATE SET data = ?3, updated_at = ?4').bind(kind, id, JSON.stringify(d), now));
    for (const id of drop) {
      const d = await get('books', id); if (!d) continue;
      copies += Math.max(1, parseInt(d.copies) || 1);
      for (const f of ['pages', 'isbn', 'isbnGuess', 'cover', 'coverIsbn', 'coverOl', 'coverG', 'coverX', 'blurb', 'blurbSrc', 'rating', 'loc', 'owner', 'from', 'moods', 'pace', 'work']) if (k[f] == null && d[f] != null) k[f] = d[f];
      k.tags = [...new Set([...(k.tags || []), ...(d.tags || [])])].slice(0, 6);
      k.readBy = { a: !!(k.readBy?.a || d.readBy?.a), b: !!(k.readBy?.b || d.readBy?.b) };
      if (d.dnf) k.dnf = { ...(d.dnf || {}), ...(k.dnf || {}) };
      if (d.addedAt && (!k.addedAt || d.addedAt < k.addedAt)) k.addedAt = d.addedAt;
      stmts.push(env.DB.prepare("DELETE FROM items WHERE kind = 'books' AND id = ?1").bind(id));
    }
    k.copies = copies > 1 ? Math.min(20, copies) : undefined;
    put('books', keep, k);
    const { results } = await env.DB.prepare("SELECT kind, id, data FROM items WHERE kind IN ('journal','note','current','meta')").all();
    for (const r of results) {
      let d; try { d = JSON.parse(r.data); } catch { continue; }
      if ((r.kind === 'journal' || r.kind === 'note' || r.kind === 'current') && drop.includes(d.bookId)) { d.bookId = keep; put(r.kind, r.id, d); }
      else if (r.kind === 'meta' && /^prefs_[ab]$/.test(r.id)) {
        let ch = false;
        for (const f of ['wants', 'snoozed']) for (const id of drop) if (d[f] && id in d[f]) { d[f][keep] = d[f][keep] || d[f][id]; delete d[f][id]; ch = true; }
        if (ch) put('meta', r.id, d);
      }
    }
    stmts.push(bumpRev(env));
    await env.DB.batch(stmts);
    return json({ ok: true, copies });
  }

  // Many items at once (used by the Goodreads import).
  if (p[1] === 'bulk' && m === 'PUT') {
    let body; try { body = await request.json(); } catch { return json({ error: 'Not JSON' }, { status: 400 }); }
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 200) return json({ error: 'Send 1–200 items' }, { status: 400 });
    const now = Date.now(), stmts = [];
    for (const it of items) {
      if ((it.kind === 'gift' || it.kind === 'note' || (it.kind === 'meta' && it.id === 'readers')) ) return json({ error: 'Not allowed in bulk' }, { status: 400 });
      const text = JSON.stringify(it.data || null);
      if (!KINDS.has(it.kind) || !ID_RE.test(String(it.id)) || !it.data || typeof it.data !== 'object' || text.length > MAX_ITEM) return json({ error: 'Bad item ' + it.id }, { status: 400 });
      stmts.push(env.DB.prepare('INSERT INTO items (kind, id, data, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(kind, id) DO UPDATE SET data = ?3, updated_at = ?4').bind(it.kind, String(it.id), text, now));
    }
    stmts.push(bumpRev(env));
    await env.DB.batch(stmts);
    return json({ ok: true, saved: items.length });
  }

  // Book suggestions to buy, from the reader's tastes (the active AI, no web search).
  if (p[1] === 'suggest' && m === 'POST') {
    const ai = activeAi(await getAi(env));
    if (!ai) return json({ error: 'Switch on an AI integration in Settings to get suggestions.' }, { status: 400 });
    let body; try { body = await request.json(); } catch { body = {}; }
    try { return json({ books: await suggestBooks(body, ai, env) }); }
    catch (e) { return json({ error: e.message }, { status: 502 }); }
  }

  if (p[1] === 'item' && p.length === 4) {
    const [, , kind, id] = p;
    if (!KINDS.has(kind) || !ID_RE.test(id)) return json({ error: 'Bad item path' }, { status: 400 });
    if (m === 'PUT') {
      const body = await request.text();
      if (body.length > MAX_ITEM) return json({ error: 'Too large' }, { status: 413 });
      let data; try { data = JSON.parse(body); } catch { return json({ error: 'Not JSON' }, { status: 400 }); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return json({ error: 'Expected an object' }, { status: 400 });
      const guarded = await guardWrite(env, kind, id, data, reader, readers);
      if (guarded.error) return json({ error: guarded.error }, { status: 403 });
      data = guarded.data;
      await env.DB.batch([
        env.DB.prepare('INSERT INTO items (kind, id, data, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(kind, id) DO UPDATE SET data = ?3, updated_at = ?4').bind(kind, id, JSON.stringify(data), Date.now()),
        bumpRev(env),
      ]);
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      if ((kind === 'gift' || kind === 'note') && reader) {
        const row = await env.DB.prepare('SELECT data FROM items WHERE kind = ?1 AND id = ?2').bind(kind, id).first();
        if (row) { try { if (JSON.parse(row.data).by !== reader) return json({ error: 'Only the person who wrote this can delete it.' }, { status: 403 }); } catch {} }
      }
      await env.DB.batch([env.DB.prepare('DELETE FROM items WHERE kind = ?1 AND id = ?2').bind(kind, id), bumpRev(env)]);
      return json({ ok: true });
    }
  }

  // The phone uploads the freshly drawn Kindle picture here.
  if (p[1] === 'kindle' && m === 'PUT') {
    const buf = new Uint8Array(await request.arrayBuffer());
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (buf.length > MAX_PNG || buf.length < 8 || sig.some((b, i) => buf[i] !== b)) return json({ error: 'Expected a PNG image' }, { status: 400 });
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-1', buf))].map(b => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT INTO blobs (name, data, etag, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(name) DO UPDATE SET data = ?2, etag = ?3, updated_at = ?4')
      .bind('kindle', buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), hash, Date.now()).run();
    return json({ ok: true, etag: hash });
  }

  // Look a book up by its ISBN (from a scanned barcode).
  if (p[1] === 'isbn' && p[2] && m === 'GET') {
    const isbn = p[2].replace(/[^0-9Xx]/g, '');
    if (!/^(\d{9}[\dXx]|\d{13})$/.test(isbn)) return json({ error: 'Not an ISBN' }, { status: 400 });
    const res = await lookupWithExtras(isbn, env, activeAi(await getAi(env)));
    if (res.found) { try { res.rating = await findRating({ isbn: res.isbn, title: res.title, author: res.author }, env, await getConfig(env, 'key_hardcover')); } catch {} }
    return json(res);
  }

  // Is there a newer version on GitHub? Checked at most twice a day; only the version number is fetched.
  if (p[1] === 'latest' && m === 'GET') {
    let cache = {};
    try { cache = JSON.parse(await getConfig(env, 'latest_version') || '{}'); } catch {}
    if (!cache.at || Date.now() - cache.at > 12 * 3600e3) {
      try {
        const r = await fetch('https://raw.githubusercontent.com/nathanjrt-dev/our-shelves/main/src/version.js', { headers: { 'user-agent': 'OurShelves/' + VERSION }, signal: AbortSignal.timeout(8000) });
        const v = r.ok && (await r.text()).match(/VERSION\s*=\s*'(\d+\.\d+\.\d+)'/);
        cache = { v: v ? v[1] : cache.v || '', at: Date.now() };
        await setConfig(env, 'latest_version', JSON.stringify(cache));
      } catch (e) { console.log('version check', e.message); }
    }
    return json({ current: VERSION, latest: cache.v || '', newer: !!cache.v && newerVersion(cache.v, VERSION) });
  }

  // A book's blurb, from the free book databases (and Hardcover, if a key is set). Never uses AI credit.
  // Saved here on the server, merged into the book as it is now, so it never overwrites
  // anything else that changed meanwhile (like a cover that was just found).
  if (p[1] === 'blurb' && m === 'POST') {
    const q = await request.json().catch(() => ({}));
    const id = String(q.id || '');
    const row = ID_RE.test(id) ? await env.DB.prepare("SELECT data FROM items WHERE kind = 'books' AND id = ?1").bind(id).first() : null;
    const b = row ? JSON.parse(row.data) : q;
    if (!b || !String(b.title || '').trim()) return json({ error: 'Need a title' }, { status: 400 });
    let res = { found: false };
    try { res = await findBlurb(b, env, await getConfig(env, 'key_hardcover')); } catch (e) { console.log('blurb', e.message); }
    if (row && !res.failed) {
      const cur = JSON.parse((await env.DB.prepare("SELECT data FROM items WHERE kind = 'books' AND id = ?1").bind(id).first())?.data || row.data);
      if (!cur.blurb) {
        if (res.found) { cur.blurb = res.text; cur.blurbSrc = res.src; }
        cur.blurbTried = Date.now();
        await env.DB.batch([env.DB.prepare("UPDATE items SET data = ?1, updated_at = ?2 WHERE kind = 'books' AND id = ?3").bind(JSON.stringify(cur), Date.now(), id), bumpRev(env)]);
      }
    }
    return json(res);
  }

  // A photo of your own copy, used when the databases have no cover.
  if (p[1] === 'bookcover' && p[2] && ID_RE.test(p[2])) {
    const name = 'cover:' + p[2];
    if (m === 'PUT') {
      const buf = new Uint8Array(await request.arrayBuffer());
      const jpg = buf[0] === 0xff && buf[1] === 0xd8, png = buf[0] === 137 && buf[1] === 80;
      if (buf.length > 400_000 || !(jpg || png)) return json({ error: 'Expected a small JPEG or PNG' }, { status: 400 });
      await env.DB.prepare('INSERT INTO blobs (name, data, etag, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(name) DO UPDATE SET data = ?2, etag = ?3, updated_at = ?4')
        .bind(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), jpg ? 'image/jpeg' : 'image/png', Date.now()).run();
      return json({ ok: true });
    }
    if (m === 'DELETE') { await env.DB.prepare('DELETE FROM blobs WHERE name = ?1').bind(name).run(); return json({ ok: true }); }
    if (m === 'GET') {
      const row = await env.DB.prepare('SELECT data, etag FROM blobs WHERE name = ?1').bind(name).first();
      if (!row) return text('No cover', 404);
      return new Response(row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data), { headers: { 'content-type': row.etag, 'cache-control': 'private, max-age=31536000, immutable' } });
    }
  }

  // AI integrations (Settings page). Keys go in, but never come back out.
  if (p[1] === 'ai') {
    try {
      if (!p[2] && m === 'GET') return json(publicAi(await getAi(env)));
      if (!p[2] && m === 'PUT') { await saveAi(env, await request.json()); return json(publicAi(await getAi(env))); }
      if (p[2] === 'key' && p[3] && m === 'PUT') { await saveKey(env, p[3], (await request.json()).key); return json(publicAi(await getAi(env))); }
      if (p[2] === 'key' && p[3] && m === 'DELETE') { await saveKey(env, p[3], ''); return json(publicAi(await getAi(env))); }
      if (p[2] === 'test' && p[3] && m === 'POST') {
        const cfg = await getAi(env);
        const ai = activeAi({ ...cfg, provider: p[3] });
        if (!ai) return json({ ok: false, error: 'Add a key first.' });
        try {
          const t = await aiAsk(ai, { prompt: 'Reply with the single word OK.', maxTokens: 20 });
          return json({ ok: /ok/i.test(t), model: ai.model, error: /ok/i.test(t) ? '' : 'Unexpected reply: ' + t.slice(0, 80) });
        } catch (e) { return json({ ok: false, model: ai.model, error: e.message }); }
      }
    } catch (e) { return json({ error: e.message }, { status: 400 }); }
  }

  // The Kindle add-on, ready to copy onto a jailbroken Kindle, with this library's picture address inside.
  if (p[1] === 'kindle-kit' && m === 'GET') {
    const kindleUrl = env.KINDLE_URL || `${url.origin}/kindle/${await kindleToken(env)}.png`;
    return new Response(kindleKitZip(kindleUrl), { headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="ourshelves-kindle.zip"', 'cache-control': 'no-store' } });
  }

  // Book ratings (Hardcover). The key goes in but never comes back out.
  if (p[1] === 'ratings') {
    if (!p[2] && m === 'GET') return json(await ratingsStatus(env));
    if (p[2] === 'key' && m === 'PUT') {
      let key = ''; try { key = String((await request.json()).key || '').trim().replace(/^bearer\s+/i, ''); } catch {}
      if (key.length < 20 || key.length > 4000 || /\s/.test(key)) return json({ error: 'That doesn’t look like a Hardcover API key.' }, { status: 400 });
      await setConfig(env, 'key_hardcover', key);
      return json(await ratingsStatus(env));
    }
    if (p[2] === 'key' && m === 'DELETE') { await setConfig(env, 'key_hardcover', ''); return json(await ratingsStatus(env)); }
    if (p[2] === 'test' && m === 'POST') {
      const key = await getConfig(env, 'key_hardcover');
      if (!key) return json({ ok: false, error: 'Add a key first.' });
      try { const r = await hcSearch(key, 'Wolf Hall Mantel', 1); return json({ ok: true, sample: r[0] ? `${r[0].title}: ★ ${(+r[0].rating).toFixed(2)} from ${r[0].ratings_count} ratings` : 'Connected' }); }
      catch (e) { return json({ ok: false, error: e.message }); }
    }
  }

  // Fill in missing details now (the phone calls this repeatedly, a batch at a time).
  if (p[1] === 'enrich' && m === 'POST') {
    const since = +url.searchParams.get('since') || 0; // "Try again now": retry books last tried before this moment
    return json(await runEnrich(env, since, ctx));
  }

  // Google Books covers by volume id (another edition's cover, for books without one of their own).
  if (p[1] === 'gcover' && /^[A-Za-z0-9_-]{6,20}$/.test(p[2] || '') && m === 'GET') {
    const cache = caches.default, key = new Request(`https://cover-cache.internal/g/${p[2]}`);
    const hit = await cache.match(key);
    if (hit) return hit;
    let r = null; try { r = await fetch(googleCoverUrl(p[2])); } catch {}
    const ok = !!r && r.ok && (r.headers.get('content-type') || '').startsWith('image/');
    const res = ok ? new Response(await r.arrayBuffer(), { headers: { 'content-type': r.headers.get('content-type'), 'cache-control': 'private, max-age=2592000' } }) : text('No cover', 404);
    if (ok) ctx.waitUntil(cache.put(key, new Response(res.clone().body, { headers: { 'content-type': res.headers.get('content-type'), 'cache-control': 'public, max-age=2592000' } })));
    return res;
  }

  // Covers found on Hardcover, Apple Books or Wikipedia, fetched through here so phones
  // (and the Kindle picture) can use them. Only those three sites are allowed.
  if (p[1] === 'xcover' && m === 'GET') {
    const u = url.searchParams.get('u') || '';
    if (!coverHostOk(u)) return text('Not allowed', 400);
    const cache = caches.default, key = new Request('https://cover-cache.internal/x/' + encodeURIComponent(u));
    const hit = await cache.match(key);
    if (hit) return hit;
    let r = null; try { r = await fetch(u, { headers: { 'user-agent': 'OurShelves/1.0 (personal home library)' } }); } catch {}
    const ok = !!r && r.ok && (r.headers.get('content-type') || '').startsWith('image/');
    const res = ok ? new Response(await r.arrayBuffer(), { headers: { 'content-type': r.headers.get('content-type'), 'cache-control': 'private, max-age=2592000' } }) : text('No cover', 404);
    if (ok) ctx.waitUntil(cache.put(key, new Response(res.clone().body, { headers: { 'content-type': res.headers.get('content-type'), 'cache-control': 'public, max-age=2592000' } })));
    return res;
  }

  // Look for a cover for one book now (the "Look for a cover" button).
  if (p[1] === 'findcover' && ID_RE.test(p[2] || '') && m === 'POST') {
    const row = await env.DB.prepare("SELECT data FROM items WHERE kind = 'books' AND id = ?1").bind(p[2]).first();
    if (!row) return json({ error: 'No such book' }, { status: 404 });
    let found = {};
    try { found = await findCover(JSON.parse(row.data), env, ctx, await getConfig(env, 'key_hardcover')); } catch (e) { console.log('findcover', e.message); }
    const cur = JSON.parse((await env.DB.prepare("SELECT data FROM items WHERE kind = 'books' AND id = ?1").bind(p[2]).first())?.data || row.data);
    const k = COVER_KEYS.find(k => found[k]);
    cur.coverHunt = { v: COVER_V, tries: (cur.coverHunt?.v === COVER_V ? cur.coverHunt.tries || 0 : 0) + 1, last: Date.now() };
    if (k && enrichNeeds(cur).cover) cur[k] = found[k];
    await env.DB.batch([env.DB.prepare("UPDATE items SET data = ?1, updated_at = ?2 WHERE kind = 'books' AND id = ?3").bind(JSON.stringify(cur), Date.now(), p[2]), bumpRev(env)]);
    return json({ found: !!k, source: found.coverX?.s || (found.coverOl ? 'openlibrary' : found.coverG ? 'google' : found.coverIsbn ? 'isbn' : '') });
  }

  // Open Library covers by their own id (used for books added without an ISBN).
  if (p[1] === 'olcover' && /^\d{1,12}$/.test(p[2] || '') && m === 'GET') {
    const cache = caches.default, key = new Request(`https://cover-cache.internal/ol/${p[2]}`);
    const hit = await cache.match(key);
    if (hit) return hit;
    let r = null; try { r = await fetch(`https://covers.openlibrary.org/b/id/${p[2]}-L.jpg?default=false`); } catch {}
    const ok = !!r && r.ok && (r.headers.get('content-type') || '').startsWith('image/');
    const res = ok ? new Response(await r.arrayBuffer(), { headers: { 'content-type': r.headers.get('content-type'), 'cache-control': 'private, max-age=2592000' } }) : text('No cover', 404);
    if (ok) ctx.waitUntil(cache.put(key, new Response(res.clone().body, { headers: { 'content-type': res.headers.get('content-type'), 'cache-control': 'public, max-age=2592000' } })));
    return res;
  }

  if (p[1] === 'cover' && p[2] && m === 'GET') {
    const isbn = p[2].replace(/[^0-9Xx]/g, '');
    if (!/^(\d{9}[\dXx]|\d{13})$/.test(isbn)) return text('Not an ISBN', 400);
    return cover(isbn, env, ctx);
  }

  // Optional: read titles from a photo of covers or spines (needs an Anthropic API key).
  if (p[1] === 'identify' && m === 'POST') {
    const ai = activeAi(await getAi(env));
    if (!ai) return json({ error: 'No AI integration is switched on.' }, { status: 404 });
    const body = await request.text();
    if (body.length > 9_000_000) return json({ error: 'Photo too large' }, { status: 413 });
    let parts; try { parts = JSON.parse(body).images; } catch { return json({ error: 'Bad request' }, { status: 400 }); }
    if (!Array.isArray(parts) || !parts.length || parts.length > 4) return json({ error: 'Bad request' }, { status: 400 });
    const images = parts.map(x => String(x).replace(/^data:image\/jpeg;base64,/, '')).filter(x => /^[A-Za-z0-9+/=]+$/.test(x));
    try { return json(await identify(images, ai)); }
    catch (e) { return json({ books: [], error: e.message }, { status: 502 }); }
  }

  return json({ error: 'Not found' }, { status: 404 });
}

// ---------- Database tables (created on first use, so a fresh install needs no setup step) ----------
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS items (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (kind, id))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS blobs (name TEXT PRIMARY KEY, data BLOB NOT NULL, etag TEXT NOT NULL, updated_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS rev (k TEXT PRIMARY KEY, v INTEGER NOT NULL)'),
    env.DB.prepare("INSERT OR IGNORE INTO rev (k, v) VALUES ('state', 1)"),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
  ]);
  schemaReady = true;
}

// ---------- The Kindle's picture, at a long secret address ----------
async function kindleToken(env) {
  let t = await env.DB.prepare("SELECT v FROM config WHERE k = 'kindle_token'").first('v');
  if (!t) {
    t = [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare("INSERT OR IGNORE INTO config (k, v) VALUES ('kindle_token', ?1)").bind(t).run();
    t = await env.DB.prepare("SELECT v FROM config WHERE k = 'kindle_token'").first('v');
  }
  return t;
}
async function kindleFeed(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return text('Not found', 404);
  const m = url.pathname.match(/^\/kindle\/([a-f0-9]{48})\.(png|txt)$/);
  const want = await env.DB.prepare("SELECT v FROM config WHERE k = 'kindle_token'").first('v');
  if (!m || !want || m[1].length !== want.length || !m[1].split('').every((c, i) => c === want[i])) return text('Not found', 404);
  if (m[2] === 'txt') return kindleSwitch(env);
  const row = await env.DB.prepare("SELECT data, etag, updated_at FROM blobs WHERE name = 'kindle'").first();
  if (!row) return text('No picture yet. Update a bookmark in the app.', 404);
  const tag = `"${row.etag}"`;
  const headers = { etag: tag, 'cache-control': 'no-cache', 'last-modified': new Date(row.updated_at).toUTCString() };
  if (request.headers.get('if-none-match') === tag) return new Response(null, { status: 304, headers });
  const body = row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data);
  return new Response(request.method === 'HEAD' ? null : body, { headers: { ...headers, 'content-type': 'image/png' } });
}

// Tells the Kindle whether the shelf display is switched on in Settings ("on" or "off").
// When it's off, the Kindle hands itself back to the normal Kindle interface.
async function kindleSwitch(env) {
  let on = true;
  try { const row = await env.DB.prepare("SELECT data FROM items WHERE kind = 'meta' AND id = 'display'").first(); if (row) on = JSON.parse(row.data).kindle !== false; } catch {}
  return new Response(on ? 'on' : 'off', { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
}

// ---------- Who's who ----------
async function getReaders(env) {
  try { const row = await env.DB.prepare("SELECT data FROM items WHERE kind = 'meta' AND id = 'readers'").first(); return row ? JSON.parse(row.data) : {}; } catch { return {}; }
}
function readerFor(readers, email) {
  const e = String(email || '').toLowerCase();
  if (!e) return '';
  for (const r of ['a', 'b']) if (String(readers['email_' + r] || '').toLowerCase() === e) return r;
  return '';
}
// Secret gift ideas and notes always belong to the phone that wrote them, and each
// person's sign-in email can only be changed by that person (or set if it's empty).
async function guardWrite(env, kind, id, data, reader, readers) {
  if (kind === 'meta' && id === 'readers') {
    for (const r of ['a', 'b']) {
      const old = String(readers['email_' + r] || '').toLowerCase(), neu = String(data['email_' + r] || '').toLowerCase();
      if (old && neu !== old && reader !== r) return { error: 'Only ' + (readers[r] || 'that person') + ' can change their own sign-in email.' };
    }
    if (data.email_a && data.email_b && String(data.email_a).toLowerCase() === String(data.email_b).toLowerCase()) return { error: 'The two readers need different emails.' };
    return { data };
  }
  if ((kind === 'gift' || kind === 'note') && reader) {
    const row = await env.DB.prepare('SELECT data FROM items WHERE kind = ?1 AND id = ?2').bind(kind, id).first();
    let old = null; try { old = row ? JSON.parse(row.data) : null; } catch {}
    if (old && old.by && old.by !== reader) {
      if (kind === 'gift') return { error: 'That gift idea belongs to someone else.' };
      // the other reader may only mark a note as seen
      return { data: { ...old, seen: { ...(old.seen || {}), [reader]: Date.now() } } };
    }
    return { data: { ...data, by: reader } };
  }
  return { data };
}

const getRev = async env => (await env.DB.prepare("SELECT v FROM rev WHERE k = 'state'").first('v')) || 1;
const bumpRev = env => env.DB.prepare("INSERT INTO rev (k, v) VALUES ('state', 2) ON CONFLICT(k) DO UPDATE SET v = v + 1");

// ---------- ISBN lookup: several free sources, first good answer wins ----------
const UA = { headers: { 'user-agent': 'OurShelves/1.0 (personal home library)', accept: 'application/json' } };

function toIsbn13(isbn) {
  isbn = String(isbn).replace(/[^0-9Xx]/g, '').toUpperCase();
  if (isbn.length === 13) return isbn;
  if (isbn.length !== 10) return isbn;
  const core = '978' + isbn.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += +core[i] * (i % 2 ? 3 : 1);
  return core + ((10 - (sum % 10)) % 10);
}
function toIsbn10(isbn13) {
  if (!/^978\d{10}$/.test(isbn13)) return '';
  const core = isbn13.slice(3, 12);
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += +core[i] * (10 - i);
  const c = (11 - (sum % 11)) % 11;
  return core + (c === 10 ? 'X' : String(c));
}
async function getJson(url) {
  const r = await fetch(url, UA);
  if (!r.ok) { console.log('lookup', r.status, url); return null; }
  return r.json();
}

async function lookupIsbn(raw, env, known = [], ai = null) {
  const isbn = toIsbn13(raw), isbn10 = toIsbn10(isbn);
  const tries = [];
  const done = (src, d) => ({ found: true, isbn, source: src, title: clean(d.title), author: clean(d.author), pages: +d.pages || null, genres: (d.genres || []).map(clean).filter(Boolean).slice(0, 3) });

  // 1. Open Library edition record
  try {
    const e = await getJson(`https://openlibrary.org/isbn/${isbn}.json`);
    if (e && e.title) {
      let author = '';
      const keys = (e.authors || []).map(a => a.key).filter(Boolean).slice(0, 3);
      if (!keys.length && e.works && e.works[0]) {
        const w = await getJson(`https://openlibrary.org${e.works[0].key}.json`);
        (w?.authors || []).forEach(a => a.author?.key && keys.push(a.author.key));
      }
      const names = await Promise.all(keys.slice(0, 3).map(k => getJson(`https://openlibrary.org${k}.json`).then(a => a?.name || '').catch(() => '')));
      author = names.filter(Boolean).join(', ') || (e.by_statement || '').replace(/^by\s+/i, '').replace(/[.;]\s*$/, '');
      return done('openlibrary', { title: e.subtitle && e.title.length < 25 ? `${e.title}: ${e.subtitle}` : e.title, author, pages: e.number_of_pages });
    }
    tries.push('openlibrary: none');
  } catch (e) { tries.push('openlibrary: ' + e.message); }

  // 2. Open Library search (often finds other editions of the same book)
  try {
    const d = await getJson(`https://openlibrary.org/search.json?isbn=${isbn}&fields=title,author_name,number_of_pages_median&limit=1`);
    const doc = d?.docs?.[0];
    if (doc?.title) return done('openlibrary-search', { title: doc.title, author: (doc.author_name || []).slice(0, 3).join(', '), pages: doc.number_of_pages_median });
    tries.push('openlibrary-search: none');
  } catch (e) { tries.push('openlibrary-search: ' + e.message); }

  // 3. Google Books (an optional GOOGLE_BOOKS_KEY avoids shared rate limits)
  try {
    for (const q of [isbn, isbn10].filter(Boolean)) {
      const key = env.GOOGLE_BOOKS_KEY ? `&key=${env.GOOGLE_BOOKS_KEY}` : '';
      const d = await getJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${q}${key}`);
      const v = d?.items?.[0]?.volumeInfo;
      if (v?.title) return done('google', { title: v.subtitle && v.title.length < 25 ? `${v.title}: ${v.subtitle}` : v.title, author: (v.authors || []).slice(0, 3).join(', '), pages: v.pageCount, genres: googleGenres(v.categories) });
    }
    tries.push('google: none');
  } catch (e) { tries.push('google: ' + e.message); }

  // 4. Brand-new or unusual editions: ask the active AI to search the web
  if (ai) {
    try {
      const d = await aiIsbn(isbn, ai, known);
      if (d && d.title) return done('ai-web', d);
      tries.push('ai-web: none');
    } catch (e) { tries.push('ai-web: ' + e.message); }
  }

  console.log('isbn not found', isbn, tries.join(' | '));
  return { found: false, isbn, tried: tries };
}
// Fill in missing page counts and genres, matching the tags you already use.
async function lookupWithExtras(isbn, env, ai = null) {
  const known = await existingTags(env);
  const res = await lookupIsbn(isbn, env, known, ai);
  if (!res.found) return res;
  // Google often has page counts and categories even when Open Library found the book.
  if ((!res.pages || !res.genres.length) && res.source !== 'google' && res.source !== 'ai-web') {
    try {
      const key = env.GOOGLE_BOOKS_KEY ? `&key=${env.GOOGLE_BOOKS_KEY}` : '';
      const v = (await getJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${res.isbn}${key}`))?.items?.[0]?.volumeInfo;
      if (v) { res.pages = res.pages || +v.pageCount || null; if (!res.genres.length) res.genres = googleGenres(v.categories); }
    } catch {}
  }
  // Still missing something? Ask Claude to check bookshop listings.
  if ((!res.pages || !res.genres.length) && res.source !== 'ai-web' && ai) {
    try {
      const d = await aiIsbn(res.isbn, ai, known, res);
      if (d) { res.pages = res.pages || +d.pages || null; if (!res.genres.length) res.genres = (d.genres || []).map(clean).filter(Boolean); }
    } catch (e) { console.log('extras', e.message); }
  }
  res.genres = matchTags(res.genres, known);
  return res;
}
async function existingTags(env) {
  try {
    const { results } = await env.DB.prepare("SELECT data FROM items WHERE kind = 'books'").all();
    const count = new Map();
    for (const r of results) { try { for (const t of JSON.parse(r.data).tags || []) count.set(t, (count.get(t) || 0) + 1); } catch {} }
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]).slice(0, 40);
  } catch { return []; }
}
function googleGenres(cats) {
  const out = [];
  for (const c of cats || []) {
    const parts = String(c).split('/').map(x => x.trim()).filter(x => x && !/^(general|fiction|nonfiction|juvenile fiction|young adult fiction)$/i.test(x));
    const g = parts.pop() || (/fiction/i.test(c) ? 'fiction' : '');
    if (g) out.push(g.toLowerCase());
  }
  return [...new Set(out)].slice(0, 2);
}
function matchTags(genres, known) {
  const byLower = new Map(known.map(t => [t.toLowerCase(), t]));
  return [...new Set((genres || []).map(g => byLower.get(String(g).toLowerCase()) || String(g).toLowerCase()))].slice(0, 2);
}

// ---------- Filling in missing details ----------
// For each book missing a page count, a genre tag or a cover, try the free sources
// first and Claude's web search last. Only empty fields are ever filled in; nothing
// you've typed is changed. Each book is tried at most 3 times, a week apart.
const ENRICH_BATCH = 5, ENRICH_CLAUDE_MAX = 3, WEEK = 7 * 864e5;

function enrichNeeds(b) {
  return {
    pages: !b.pages,
    tags: !(Array.isArray(b.tags) && b.tags.length),
    cover: !b.cover && !b.coverIsbn && !b.coverOl && !b.coverG && !b.coverX, // a cover we've actually checked exists
  };
}
// Covers get their own retries: when new cover sources are added (COVER_V goes up),
// every book still without one is searched again, even if it was given up on before.
const COVER_V = 2, COVER_KEYS = ['coverIsbn', 'coverOl', 'coverG', 'coverX'];
function coverHuntDue(b, now = Date.now()) {
  const h = b.coverHunt || {};
  if ((h.v || 0) < COVER_V) return true;
  return (h.tries || 0) < 3 && !(h.last && now - h.last < WEEK);
}
function enrichWanted(b, now = Date.now()) {
  const n = enrichNeeds(b);
  if (!b.title || !(n.pages || n.tags || n.cover)) return false;
  if (n.cover && coverHuntDue(b, now)) return true;
  const e = b.enrich || {};
  if ((e.tries || 0) >= 3) return false;
  if (e.last && now - e.last < WEEK) return false;
  return true;
}

async function runEnrich(env, since = 0, ctx = null) {
  const { results } = await env.DB.prepare("SELECT id, data FROM items WHERE kind = 'books'").all();
  const now = Date.now();
  const todo = [];
  for (const r of results) { try { const b = JSON.parse(r.data); const n = enrichNeeds(b); if (since ? (b.title && (n.pages || n.tags || n.cover) && (b.enrich?.last || 0) < since) : enrichWanted(b, now)) todo.push({ id: r.id, b }); } catch {} }
  todo.sort((x, y) => (x.b.enrich?.tries || 0) - (y.b.enrich?.tries || 0) || (y.b.addedAt || 0) - (x.b.addedAt || 0));
  const known = await existingTags(env);
  // The "Use AI for automatic lookups" switch: when off, the job only uses the free sources.
  const ai = activeAi(await getAi(env), { forAuto: true });
  const budget = { ai: ai ? ENRICH_CLAUDE_MAX : 0 };
  const hcKey = await getConfig(env, 'key_hardcover');
  let filled = 0;
  // Cloudflare's free plan allows about 50 outside requests per run; cover hunting uses the most.
  const batch = [];
  let cost = 0;
  for (const t of todo) {
    const nn = enrichNeeds(t.b), hunt = nn.cover && (since || coverHuntDue(t.b, now));
    const c = (hunt ? 18 : 0) + (nn.pages || nn.tags ? 7 : 0);
    if (batch.length && cost + c > 45) break;
    batch.push(t); cost += c;
    if (batch.length >= ENRICH_BATCH) break;
  }
  for (const { id, b } of batch) {
    let found = {};
    const need = enrichNeeds(b), hunt = need.cover && (since || coverHuntDue(b, now));
    const other = (need.pages || need.tags) && (since || ((b.enrich?.tries || 0) < 3 && !(b.enrich?.last && now - b.enrich.last < WEEK)));
    if (other) { try { found = await enrichOne(b, env, known, budget, ai); } catch (e) { console.log('enrich one', id, e.message); } }
    if (hunt) { try { Object.assign(found, await findCover({ ...b, isbnGuess: b.isbnGuess || found.isbnGuess }, env, ctx, hcKey)); } catch (e) { console.log('enrich cover', id, e.message); } }
    // Re-read just before writing, so a change made on a phone meanwhile isn't lost.
    const row = await env.DB.prepare("SELECT data FROM items WHERE kind = 'books' AND id = ?1").bind(id).first();
    if (!row) continue;
    const cur = JSON.parse(row.data), n = enrichNeeds(cur);
    let changed = false;
    if (n.pages && found.pages) { cur.pages = found.pages; changed = true; }
    if (n.tags && found.genres?.length) { cur.tags = matchTags(found.genres, known); changed = true; }
    if (!cur.isbn && !cur.isbnGuess && found.isbnGuess) cur.isbnGuess = found.isbnGuess;
    if (n.cover) for (const k of COVER_KEYS) if (found[k]) { cur[k] = found[k]; changed = true; break; }
    if (hunt) cur.coverHunt = { v: COVER_V, tries: (cur.coverHunt?.v === COVER_V ? cur.coverHunt.tries || 0 : 0) + 1, last: Date.now() };
    if (changed) filled++;
    if (!changed && found.waitingForAi && !since) continue; // over this run's budget: try again next run, don't count it
    if (other) cur.enrich = { tries: (cur.enrich?.tries || 0) + 1, last: Date.now() };
    await env.DB.batch([
      env.DB.prepare("UPDATE items SET data = ?1, updated_at = ?2 WHERE kind = 'books' AND id = ?3").bind(JSON.stringify(cur), Date.now(), id),
      bumpRev(env),
    ]);
  }
  // Mood tags for Read next: one cheap AI call covers up to 40 books (no web search).
  // Ratings use whatever is left of this run's allowance of outside requests.
  let rate = { done: 0, left: 0 };
  try { rate = await refreshRatings(env, Math.max(0, Math.floor((46 - cost) / 3))); } catch (e) { console.log('ratings', e.message); }
  let mood = { tagged: 0, failed: 0, left: 0 }, moodError = '';
  if (ai && (!since || todo.length === batch.length)) { try { mood = await tagMoods(env, ai); } catch (e) { moodError = e.message; console.log('moods', e.message); } }
  return { checked: batch.length, filled, ratings: rate.done, ratingsLeft: rate.left, moods: mood.tagged, moodsFailed: mood.failed, moodsLeft: mood.left, moodError, remaining: Math.max(0, todo.length - batch.length) };
}

async function enrichOne(b, env, known, budget, ai) {
  const need = enrichNeeds(b), out = {};
  const useAi = () => ai && budget.ai > 0;

  // Books with an ISBN: the normal lookup (free sources first).
  if (b.isbn) {
    const allow = useAi();
    const r = await lookupWithExtras(b.isbn, env, allow ? ai : null);
    if (allow && (r.source === 'ai-web' || !r.pages || !r.genres?.length)) budget.ai--;
    return { pages: r.pages, genres: r.genres };
  }

  // Books without an ISBN (e.g. from a shelf photo): search by title and author.
  const title = String(b.title || '').trim(), author = String(b.author || '').trim();
  const surname = author && !/^various$/i.test(author) ? author.split(',')[0].trim().split(/\s+/).pop() : '';

  try {
    const q = `title=${encodeURIComponent(title)}${surname ? `&author=${encodeURIComponent(surname)}` : ''}&fields=title,author_name,number_of_pages_median,cover_i,isbn&limit=5`;
    const d = await getJson(`https://openlibrary.org/search.json?${q}`);
    const doc = (d?.docs || []).find(x => sameBook(x.title, (x.author_name || []).join(' '), title, surname));
    if (doc) {
      out.pages = doc.number_of_pages_median || null;
      if (doc.cover_i) out.coverOl = String(doc.cover_i);
      out.isbnGuess = (doc.isbn || []).find(i => /^97[89]\d{10}$/.test(i)) || '';
    }
  } catch (e) { console.log('enrich ol', e.message); }

  if ((need.pages && !out.pages) || need.tags || (need.cover && !out.coverOl && !out.isbnGuess)) {
    try {
      const key = env.GOOGLE_BOOKS_KEY ? `&key=${env.GOOGLE_BOOKS_KEY}` : '';
      const q = `intitle:${encodeURIComponent(title)}${surname ? `+inauthor:${encodeURIComponent(surname)}` : ''}`;
      const d = await getJson(`https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=5${key}`);
      const v = (d?.items || []).map(i => i.volumeInfo).find(v => v && sameBook(v.title, (v.authors || []).join(' '), title, surname));
      if (v) {
        out.pages = out.pages || +v.pageCount || null;
        out.genres = googleGenres(v.categories);
        if (!out.isbnGuess) out.isbnGuess = ((v.industryIdentifiers || []).find(x => x.type === 'ISBN_13') || {}).identifier || '';
      }
    } catch (e) { console.log('enrich google', e.message); }
  }

  if (((need.pages && !out.pages) || (need.tags && !out.genres?.length)) && ai && !useAi()) out.waitingForAi = true;
  if (((need.pages && !out.pages) || (need.tags && !out.genres?.length)) && useAi() && surname) {
    budget.ai--;
    try {
      const d = await aiBook(title, author, ai, known);
      if (d) { out.pages = out.pages || +d.pages || null; if (!out.genres?.length) out.genres = d.genres; }
    } catch (e) { console.log('enrich ai', e.message); }
  }
  return out;
}

// Find a cover that actually exists: the book's own ISBN first, then covers of
// other editions of the same book (Open Library, Google Books, Blackwell's).
// Where covers come from, in order. Free sources first; Hardcover only if you've added a key.
// Photographing your own copy is the last resort, and only ever done by you.
async function findCover(b, env, ctx, hcKey = '') {
  const has = async i => { try { return (await cover(i, env, ctx || { waitUntil() {} })).ok; } catch { return false; } };
  // 1. The book's own ISBN: Open Library, Google Books and Blackwell's.
  for (const i of [b.isbn, b.isbnGuess].filter(x => x && /^[0-9Xx]{10,13}$/.test(x))) if (await has(i)) return { coverIsbn: toIsbn13(i) };

  const title = String(b.title || '').trim(), author = String(b.author || '').trim();
  if (!title) return {};
  const surname = author && !/^various$/i.test(author) ? author.split(',')[0].trim().split(/\s+/).pop() : '';
  const editions = [];
  const viaUrl = async (s, u) => (coverHostOk(u) && await imageOk(u)) ? { coverX: { s, u } } : null;
  let r;

  // 2. Open Library, by title and author, then a looser search (catches "Kafka on the Shore" filed with a subtitle).
  for (const q of [`title=${encodeURIComponent(title)}${surname ? `&author=${encodeURIComponent(surname)}` : ''}`, `q=${encodeURIComponent(`${title} ${surname}`.trim())}`]) {
    try {
      const d = await getJson(`https://openlibrary.org/search.json?${q}&fields=title,author_name,cover_i,isbn&limit=8`);
      let any = false;
      for (const doc of d?.docs || []) {
        if (!sameBook(doc.title, (doc.author_name || []).join(' '), title, surname)) continue;
        any = true;
        if (doc.cover_i) return { coverOl: String(doc.cover_i) };
        for (const i of doc.isbn || []) if (/^97[89]\d{10}$/.test(i)) editions.push(i);
      }
      if (any) break;
    } catch (e) { console.log('cover ol search', e.message); }
  }

  // 3. Hardcover, if you've added a key: good covers for most mainstream books.
  if (hcKey) {
    try {
      const hits = (await hcSearch(hcKey, `${title} ${surname}`.trim(), 5)).filter(h => sameBook(h.title, (h.author_names || []).join(' '), title, surname));
      for (const h of hits) {
        const u = typeof h.image === 'string' ? h.image : h.image?.url;
        if (u && (r = await viaUrl('hardcover', u))) return r;
        for (const i of h.isbns || []) if (/^97[89]\d{10}$/.test(i)) editions.push(i);
      }
    } catch (e) { console.log('cover hardcover', e.message); }
  }

  // 4. Apple Books: almost every mainstream book is there as an ebook, with a large cover.
  for (const country of ['gb', 'us']) {
    try {
      const d = await getJson(`https://itunes.apple.com/search?media=ebook&entity=ebook&limit=8&country=${country}&term=${encodeURIComponent(`${title} ${surname}`.trim())}`);
      const hit = (d?.results || []).find(x => x.artworkUrl100 && sameBook(x.trackName, x.artistName, title, surname));
      if (hit && (r = await viaUrl('apple', hit.artworkUrl100.replace(/\/\d+x\d+(bb)?\.(jpg|png)$/, '/600x600bb.jpg')))) return r;
      if (hit) break;
    } catch (e) { console.log('cover apple', e.message); }
  }

  // 5. Google Books, by title and author.
  try {
    const key = env.GOOGLE_BOOKS_KEY ? `&key=${env.GOOGLE_BOOKS_KEY}` : '';
    const q = `intitle:${encodeURIComponent(title)}${surname ? `+inauthor:${encodeURIComponent(surname)}` : ''}`;
    const d = await getJson(`https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=10${key}`);
    for (const it of d?.items || []) {
      const v = it.volumeInfo;
      if (!v || !sameBook(v.title, (v.authors || []).join(' '), title, surname)) continue;
      if (v.imageLinks && /^[A-Za-z0-9_-]{6,20}$/.test(it.id) && await googleCoverOk(it.id)) return { coverG: it.id };
      for (const x of v.industryIdentifiers || []) if (x.type === 'ISBN_13') editions.push(x.identifier);
    }
  } catch (e) { console.log('cover google search', e.message); }

  // 6. Other editions' ISBNs found above, at Open Library and Blackwell's.
  for (const i of [...new Set(editions)].filter(i => i !== b.isbn && i !== b.isbnGuess).slice(0, 3)) {
    try {
      const o = await fetch(`https://covers.openlibrary.org/b/isbn/${i}-L.jpg?default=false`, { headers: UA.headers });
      if (o.ok && (o.headers.get('content-type') || '').startsWith('image/') && (await o.arrayBuffer()).byteLength > 1500) return { coverIsbn: i };
      const bw = await fetch(`https://blackwells.co.uk/jacket/500x500/${i}.jpg`, { headers: { 'user-agent': 'Mozilla/5.0 (OurShelves personal library)' } });
      if (bw.ok && (bw.headers.get('content-type') || '').startsWith('image/') && (await bw.arrayBuffer()).byteLength > 3000) return { coverIsbn: i };
    } catch {}
  }

  // 7. Wikipedia: well-known books usually have a cover on their article (often the first edition).
  try {
    const d = await getJson(`https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(`${title} ${author} book`)}&limit=5`);
    for (const pg of d?.pages || []) {
      const desc = String(pg.description || '');
      if (!pg.thumbnail?.url || !sameBook(pg.title, desc, title, surname) || !/novel|book|memoir|collection|non-fiction|nonfiction|stories|poetry|biography/i.test(desc)) continue;
      const u = ('https:' + pg.thumbnail.url.replace(/^https?:/, '')).replace(/\/(\d+)px-/, '/400px-');
      if ((r = await viaUrl('wikipedia', u))) return r;
    }
  } catch (e) { console.log('cover wikipedia', e.message); }
  return {};
}
function coverHostOk(u) {
  try { const h = new URL(u); return h.protocol === 'https:' && /(^|\.)(assets\.hardcover\.app|mzstatic\.com|upload\.wikimedia\.org|hardcover-production\.s3\.amazonaws\.com)$/.test(h.hostname); } catch { return false; }
}
async function imageOk(u) {
  try {
    const r = await fetch(u, { headers: { 'user-agent': 'OurShelves/1.0 (personal home library)' } });
    return r.ok && (r.headers.get('content-type') || '').startsWith('image/') && (await r.arrayBuffer()).byteLength > 3000;
  } catch { return false; }
}
const googleCoverUrl = id => `https://books.google.com/books/content?id=${id}&printsec=frontcover&img=1&zoom=1`;
async function googleCoverOk(id) {
  try {
    const r = await fetch(googleCoverUrl(id));
    return r.ok && (r.headers.get('content-type') || '').startsWith('image/jpeg') && (await r.arrayBuffer()).byteLength > 3000;
  } catch { return false; }
}

// True when version a (e.g. "1.10.0") is later than version b.
function newerVersion(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// ---------- Blurbs ----------
// Turns a database description into plain text: no HTML, no "([source][1])" links, sensible length.
function blurbText(raw) {
  let t = typeof raw === 'object' && raw ? raw.value : raw;
  t = String(t || '')
    .replace(/<\s*br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\[([^\]]+)\]\[\d+\]/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')   // markdown links
    .replace(/\n\s*-{3,}[\s\S]*$/, '')            // Open Library "----------" + "Also contained in" lists
    .replace(/\(\s*(source|from)\s*:?[^)]*\)\s*$/i, '')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length < 40) return '';
  if (t.length > 2500) t = t.slice(0, 2500).replace(/\s+\S*$/, '') + '…';
  return t;
}
async function findBlurb(b, env, hcKey) {
  const title = String(b.title || '').trim(), author = String(b.author || '').trim();
  const surname = author && !/^various$/i.test(author) ? author.split(',')[0].trim().split(/\s+/).pop() : '';
  const isbn = String(b.isbn || b.coverIsbn || b.isbnGuess || '').replace(/[^0-9Xx]/g, '');
  const key = env.GOOGLE_BOOKS_KEY ? `&key=${env.GOOGLE_BOOKS_KEY}` : '';
  const found = (text, src) => (text = blurbText(text)) ? { found: true, text, src } : null;
  let r, tried = 0, failed = 0;
  // 1. Google Books, by ISBN and then by title and author: usually the publisher's own blurb.
  tried++;
  try {
    if (/^\d{10,13}$/.test(isbn)) {
      const v = (await getJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}${key}`))?.items?.[0]?.volumeInfo;
      if ((r = found(v?.description, 'google'))) return r;
    }
    const q = encodeURIComponent(`intitle:${title}${surname ? ' inauthor:' + surname : ''}`);
    const d = await getJson(`https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=5${key}`);
    for (const it of d?.items || []) {
      const v = it.volumeInfo || {};
      if (sameBook(v.title, (v.authors || []).join(' '), title, surname) && (r = found(v.description, 'google'))) return r;
    }
  } catch (e) { failed++; console.log('blurb google', e.message); }
  // 2. Open Library: the work's description.
  tried++;
  try {
    let work = '';
    if (/^\d{10,13}$/.test(isbn)) work = (await getJson(`https://openlibrary.org/isbn/${isbn}.json`))?.works?.[0]?.key || '';
    if (!work) {
      const d = await getJson(`https://openlibrary.org/search.json?title=${encodeURIComponent(title)}${surname ? `&author=${encodeURIComponent(surname)}` : ''}&fields=key,title,author_name&limit=5`);
      work = (d?.docs || []).find(x => sameBook(x.title, (x.author_name || []).join(' '), title, surname))?.key || '';
    }
    if (work && (r = found((await getJson(`https://openlibrary.org${work}.json`))?.description, 'openlibrary'))) return r;
  } catch (e) { failed++; console.log('blurb openlibrary', e.message); }
  // 3. Hardcover, if you've added a key.
  if (hcKey) {
    tried++;
    try {
      const hits = (await hcSearch(hcKey, `${title} ${surname}`.trim(), 5)).filter(h => sameBook(h.title, (h.author_names || []).join(' '), title, surname));
      for (const h of hits) if ((r = found(h.description, 'hardcover'))) return r;
    } catch (e) { failed++; console.log('blurb hardcover', e.message); }
  }
  // "failed" means nothing could be reached, so it's worth trying again later.
  return { found: false, failed: failed === tried };
}

// ---------- Ratings: Hardcover first, Open Library to fill gaps ----------
const RATING_MAX_AGE = 60 * 864e5; // refresh ratings every couple of months

async function getConfig(env, k) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
  return (await env.DB.prepare('SELECT v FROM config WHERE k = ?1').bind(k).first('v')) || '';
}
async function setConfig(env, k, v) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
  if (!v) await env.DB.prepare('DELETE FROM config WHERE k = ?1').bind(k).run();
  else await env.DB.prepare('INSERT INTO config (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind(k, v).run();
}
async function ratingsStatus(env) {
  const key = await getConfig(env, 'key_hardcover');
  const { results } = await env.DB.prepare("SELECT data FROM items WHERE kind = 'books'").all();
  let rated = 0, total = 0;
  for (const r of results) { try { const b = JSON.parse(r.data); total++; if (b.rating && b.rating.count) rated++; } catch {} }
  return { hasKey: !!key, keyEnd: key ? key.slice(-4) : '', rated, total };
}

async function hcSearch(key, query, perPage = 5) {
  const r = await fetch('https://api.hardcover.app/v1/graphql', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'user-agent': 'OurShelves/1.0 (private home library)' },
    body: JSON.stringify({ query: 'query Find($q: String!, $n: Int!) { search(query: $q, query_type: "Book", per_page: $n, page: 1) { results } }', variables: { q: query, n: perPage } }),
  });
  if (r.status === 401) throw new Error('Hardcover didn’t accept the key. It may have expired: make a new one at hardcover.app/account/api.');
  if (r.status === 429) throw new Error('Hardcover’s hourly limit was reached. It will carry on later.');
  if (!r.ok) throw new Error('Hardcover ' + r.status);
  const d = await r.json();
  if (d.errors?.length) throw new Error('Hardcover: ' + String(d.errors[0].message || 'error').slice(0, 120));
  const res = d?.data?.search?.results;
  const hits = Array.isArray(res?.hits) ? res.hits.map(h => h.document || h) : Array.isArray(res) ? res : [];
  return hits.filter(Boolean);
}

// One book's rating: by ISBN, then by title and author. Returns {avg, count, src, at} or null.
async function findRating(b, env, hcKey) {
  const title = String(b.title || '').trim(), author = String(b.author || '').trim();
  const surname = author && !/^various$/i.test(author) ? author.split(',')[0].trim().split(/\s+/).pop() : '';
  const isbn = b.isbn || b.coverIsbn || b.isbnGuess || '';
  const ok = (avg, count, src) => (+avg > 0 && +count > 0) ? { avg: Math.round(+avg * 100) / 100, count: +count, src, at: Date.now() } : null;
  if (hcKey) {
    let hits = [];
    if (/^\d{10,13}$/.test(isbn)) { hits = await hcSearch(hcKey, isbn, 3); hits = hits.filter(h => (h.isbns || []).includes(isbn)); }
    if (!hits.length && title) hits = (await hcSearch(hcKey, `${title} ${surname}`.trim(), 5)).filter(h => sameBook(h.title, (h.author_names || []).join(' '), title, surname));
    const h = hits.sort((x, y) => (y.ratings_count || 0) - (x.ratings_count || 0))[0];
    const r = h && ok(h.rating, h.ratings_count, 'hardcover');
    if (r) return r;
  }
  if (title) {
    const q = `title=${encodeURIComponent(title)}${surname ? `&author=${encodeURIComponent(surname)}` : ''}&fields=title,author_name,ratings_average,ratings_count&limit=5`;
    const d = await getJson(`https://openlibrary.org/search.json?${q}`);
    const doc = (d?.docs || []).filter(x => sameBook(x.title, (x.author_names || x.author_name || []).join(' '), title, surname)).sort((x, y) => (y.ratings_count || 0) - (x.ratings_count || 0))[0];
    const r = doc && ok(doc.ratings_average, doc.ratings_count, 'openlibrary');
    if (r) return r;
  }
  return null;
}

async function refreshRatings(env, limit) {
  if (limit < 1) return { done: 0, left: 0 };
  const hcKey = await getConfig(env, 'key_hardcover');
  const { results } = await env.DB.prepare("SELECT id, data FROM items WHERE kind = 'books'").all();
  const now = Date.now(), todo = [];
  for (const r of results) {
    try {
      const b = JSON.parse(r.data);
      if (!b.title) continue;
      const last = b.rating?.at || b.ratingTry || 0;
      // never looked up, or due a refresh; books with no rating anywhere are retried weekly
      if (!last || now - last > (b.rating ? RATING_MAX_AGE : 7 * 864e5)) todo.push({ id: r.id, b });
    } catch {}
  }
  todo.sort((x, y) => (x.b.rating ? 1 : 0) - (y.b.rating ? 1 : 0));
  const batch = todo.slice(0, limit), stmts = [];
  let done = 0;
  for (const { id, b } of batch) {
    let r = null;
    try { r = await findRating(b, env, hcKey); } catch (e) { if (/limit|key/i.test(e.message)) { console.log('ratings stop', e.message); break; } }
    const row = await env.DB.prepare("SELECT data FROM items WHERE kind = 'books' AND id = ?1").bind(id).first();
    if (!row) continue;
    const cur = JSON.parse(row.data);
    if (r) { cur.rating = r; delete cur.ratingTry; done++; } else cur.ratingTry = now;
    stmts.push(env.DB.prepare("UPDATE items SET data = ?1, updated_at = ?2 WHERE kind = 'books' AND id = ?3").bind(JSON.stringify(cur), Date.now(), id));
  }
  if (stmts.length) { stmts.push(bumpRev(env)); await env.DB.batch(stmts); }
  return { done, left: todo.length - batch.length };
}

// ---------- Moods and suggestions ----------
const MOODS = ['cosy', 'dark', 'funny', 'gripping', 'thoughtful', 'adventurous', 'romantic', 'informative', 'emotional', 'mysterious'];

// Words the AI might use instead of ours ("cozy", "suspenseful"…), mapped onto the app's moods.
const MOOD_SYN = {
  cozy: 'cosy', comforting: 'cosy', heartwarming: 'cosy', 'feel-good': 'cosy', 'feel good': 'cosy', gentle: 'cosy', lighthearted: 'funny', 'light-hearted': 'funny',
  scary: 'dark', creepy: 'dark', bleak: 'dark', haunting: 'dark', unsettling: 'dark', tense: 'gripping', suspenseful: 'gripping', 'fast-paced': 'gripping', thrilling: 'gripping', exciting: 'gripping',
  humorous: 'funny', humourous: 'funny', witty: 'funny', comic: 'funny', reflective: 'thoughtful', philosophical: 'thoughtful', challenging: 'thoughtful', literary: 'thoughtful',
  adventure: 'adventurous', epic: 'adventurous', romance: 'romantic', educational: 'informative', 'non-fiction': 'informative', factual: 'informative',
  sad: 'emotional', moving: 'emotional', 'emotionally intense': 'emotional', mystery: 'mysterious', intriguing: 'mysterious', eerie: 'mysterious',
};
const moodWord = v => { const w = String(v || '').toLowerCase().trim(); return MOODS.includes(w) ? w : MOOD_SYN[w] || ''; };
const moodsDone = b => (Array.isArray(b.moods) && b.moods.length) || b.moodsManual;

async function tagMoods(env, ai) {
  const { results } = await env.DB.prepare("SELECT id, data FROM items WHERE kind = 'books'").all();
  const todo = [];
  for (const r of results) { try { const b = JSON.parse(r.data); if (b.title && !moodsDone(b) && (b.moodTry || 0) < 2) todo.push({ id: r.id, b }); } catch {} }
  if (!todo.length) return { tagged: 0, failed: 0, left: 0 };
  const batch = todo.slice(0, 40);
  const list = batch.map((t, i) => `${i + 1}. "${t.b.title}" by ${t.b.author || 'unknown'}${t.b.tags?.length ? ` [${t.b.tags.join(', ')}]` : ''}`).join('\n');
  const t = await aiAsk(ai, { maxTokens: 4000, prompt: `For each numbered book below, give the reading moods it suits and its pace.\nMoods: pick 1 to 3, using ONLY these exact words: ${MOODS.join(', ')}.\nPace: one of slow, medium, fast.\nIf you don't know a book, judge from its title, author and genre tags. Include every number.\n\n${list}\n\nReply with JSON only, no other text and no code fences: {"books":[{"n":1,"moods":["dark","gripping"],"pace":"fast"}]}` });
  const s0 = String(t || ''), i0 = s0.indexOf('{'), i1 = s0.lastIndexOf('}');
  let d = {}; try { d = JSON.parse(i0 >= 0 ? s0.slice(i0, i1 + 1) : s0); } catch {}
  const got = new Map((Array.isArray(d.books) ? d.books : []).map(x => [+x.n, x]));
  if (!got.size) console.log('moods: unreadable reply', s0.slice(0, 300));
  const stmts = [];
  let tagged = 0, failed = 0;
  for (let i = 0; i < batch.length; i++) {
    const row = await env.DB.prepare("SELECT data FROM items WHERE kind = 'books' AND id = ?1").bind(batch[i].id).first();
    if (!row) continue;
    const cur = JSON.parse(row.data), x = got.get(i + 1);
    if (moodsDone(cur)) continue;
    const ms = x && Array.isArray(x.moods) ? [...new Set(x.moods.map(moodWord).filter(Boolean))].slice(0, 3) : [];
    if (ms.length) {
      cur.moods = ms; delete cur.moodTry; tagged++;
      const pace = String(x.pace || '').toLowerCase();
      if (['slow', 'medium', 'fast'].includes(pace)) cur.pace = pace;
    } else { cur.moodTry = (cur.moodTry || 0) + 1; failed++; }
    stmts.push(env.DB.prepare("UPDATE items SET data = ?1, updated_at = ?2 WHERE kind = 'books' AND id = ?3").bind(JSON.stringify(cur), Date.now(), batch[i].id));
  }
  if (stmts.length) { stmts.push(bumpRev(env)); await env.DB.batch(stmts); }
  return { tagged, failed, left: todo.length - batch.length };
}

// Suggest books the reader doesn't own yet, then check each one is a real book (Open Library).
async function suggestBooks(body, ai, env) {
  const clip = (v, n) => String(v || '').slice(0, n);
  const prefs = body.prefs || {};
  const loved = (body.loved || []).slice(0, 25).map(x => `"${clip(x.title, 120)}" by ${clip(x.author, 80)}${x.rating ? ` (${+x.rating}/5)` : ''}`).join('; ');
  const disliked = (body.disliked || []).slice(0, 15).map(x => `"${clip(x.title, 120)}"`).join('; ');
  const avoid = (body.avoid || []).slice(0, 400).map(x => clip(x, 120)).join(' | ');
  const prompt = `Suggest 8 real, published books for one reader to buy, based on their tastes.
Genres they like: ${(prefs.genres || []).map(g => clip(g, 40)).join(', ') || 'not given'}.
Genres they'd rather avoid: ${(prefs.avoid || []).map(g => clip(g, 40)).join(', ') || 'none'}.
Moods they enjoy: ${(prefs.moods || []).map(g => clip(g, 30)).join(', ') || 'not given'}.
Favourite books or authors they named: ${clip(prefs.favourites, 400) || 'none'}.
Books they rated highly: ${loved || 'none yet'}.
Books they didn't finish or disliked: ${disliked || 'none'}.
${body.focus ? `Right now they're in the mood for: ${clip(body.focus, 60)}.` : ''}
Do NOT suggest any of these, which they already own, have read or turned down: ${avoid || 'none'}.
Mix well-known and lesser-known titles. Reply with JSON only, no other text: {"books":[{"title":string,"author":string,"why":string}]} where "why" is one short sentence (under 20 words) linking it to their tastes.`;
  const t = await aiAsk(ai, { prompt, maxTokens: 2500 });
  const m = t.match(/\{[\s\S]*\}/);
  let d = {}; try { d = JSON.parse(m ? m[0] : t); } catch {}
  const out = [], hcKey = await getConfig(env, 'key_hardcover');
  for (const x of (d.books || []).slice(0, 8)) {
    if (!x || !x.title) continue;
    const title = clean(x.title), author = clean(x.author);
    const surname = author.split(',')[0].trim().split(/\s+/).pop();
    let found = null;
    try {
      const r = await getJson(`https://openlibrary.org/search.json?title=${encodeURIComponent(title)}&author=${encodeURIComponent(surname)}&fields=title,author_name,number_of_pages_median,cover_i,isbn&limit=5`);
      found = (r?.docs || []).find(doc => sameBook(doc.title, (doc.author_name || []).join(' '), title, surname));
    } catch {}
    let rating = null;
    try { rating = await findRating({ isbn: (found?.isbn || []).find(i => /^97[89]\d{10}$/.test(i)) || '', title, author }, env, hcKey); } catch {}
    out.push({
      title, author, why: clean(x.why).slice(0, 160), rating,
      verified: !!found,
      pages: found?.number_of_pages_median || null,
      coverOl: found?.cover_i ? String(found.cover_i) : '',
      isbn: (found?.isbn || []).find(i => /^97[89]\d{10}$/.test(i)) || '',
    });
  }
  return out;
}

// Loose match: the titles agree once series names are set aside ("Doctor Who: The Stone Rose",
// "Nemesis (Resident Evil, #5)" and "Resident Evil: Nemesis" all match), and the author's surname appears.
function titleVariants(t) {
  const n = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^(the|a|an) /, '');
  const raw = String(t || '');
  const noParen = raw.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  const out = new Set([n(raw), n(noParen)]);
  // the part after a series name ("Doctor Who: The Stone Rose" → "stone rose"), never the series name on its own
  const parts = noParen.split(/\s*[:–—]\s+|\s+-\s+/);
  if (parts.length > 1) out.add(n(parts[parts.length - 1]));
  out.delete('');
  return [...out].filter(v => v.length > 2);
}
function sameBook(t1, a1, title, surname) {
  const n = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const A = titleVariants(t1), B = titleVariants(title);
  const titleOk = A.some(x => B.some(y => x === y || x.startsWith(y + ' ') || y.startsWith(x + ' ')));
  return titleOk && (!surname || n(a1).includes(n(surname)));
}

const jsonIn = (t, key) => { const m = String(t || '').match(new RegExp('\\{[^{}]*"' + key + '"[^{}]*(?:\\[[^\\]]*\\][^{}]*)?\\}')); return m ? JSON.parse(m[0]) : null; };

async function aiBook(title, author, ai, known) {
  const tagHint = known.length ? ` Reuse one of these existing tags when it fits: ${known.join(', ')}.` : '';
  const t = await aiAsk(ai, { web: true, maxTokens: 800, prompt: `For the book "${title}" by ${author}, search the web for the page count of its usual UK paperback edition (bookshop listings show it) and give one or two short, broad genre tags in lowercase, e.g. "horror", "historical fiction", "history", "thriller".${tagHint} Reply with JSON only, no other text: {"pages":number|null,"genres":[string]}. If you can't identify the book, reply {"pages":null,"genres":[]}.` });
  const d = jsonIn(t, 'pages');
  if (!d) return null;
  return { pages: +d.pages || null, genres: Array.isArray(d.genres) ? d.genres.map(clean).filter(Boolean).slice(0, 2) : [] };
}

async function aiIsbn(isbn, ai, known = [], found = null) {
  const tagHint = known.length ? ` For genres, reuse one of these existing tags when it fits: ${known.join(', ')}.` : '';
  const what = found ? `the book with ISBN ${isbn} ("${found.title}" by ${found.author || 'unknown'})` : `the book with ISBN ${isbn}`;
  const t = await aiAsk(ai, { web: true, maxTokens: 1024, prompt: `Find ${what}. Search the web for that exact ISBN; bookshop listings (Waterstones, Blackwell's, Foyles, Hive, publisher pages) usually give the page count. Only accept a result that lists this exact ISBN. Reply with JSON only, no other text: {"title":string,"author":string,"pages":number|null,"genres":[string]}. "pages" is the printed page count for this edition as listed by a bookshop. "genres" is one or two short, broad genre tags in lowercase, e.g. "horror", "classics", "literary fiction", "fantasy", "history".${tagHint} For an anthology with no single author use "Various". If you can't confirm a book with this exact ISBN, reply {"title":null}.` });
  const d = jsonIn(t, 'title');
  if (!d) throw new Error('no answer: ' + String(t).slice(-200));
  return d && d.title ? { title: d.title, author: d.author || '', pages: d.pages, genres: Array.isArray(d.genres) ? d.genres : [] } : null;
}
const clean = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300);

// ---------- Covers: fetched once from Open Library or Google, then cached ----------
async function cover(raw, env, ctx) {
  const isbn = toIsbn13(raw);
  const cache = caches.default;
  const key = new Request(`https://cover-cache.internal/v2/${isbn}`);
  const hit = await cache.match(key);
  if (hit) return hit;

  let img = null;
  try {
    const r = await fetch(`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`, { redirect: 'follow', headers: UA.headers });
    if (r.ok && (r.headers.get('content-type') || '').startsWith('image/')) {
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 1500) img = { buf, type: r.headers.get('content-type') };
    }
  } catch (e) { console.log('cover ol', e.message); }
  if (!img) {
    try {
      const key2 = env.GOOGLE_BOOKS_KEY ? `&key=${env.GOOGLE_BOOKS_KEY}` : '';
      const d = await getJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}${key2}`);
      const links = d?.items?.[0]?.volumeInfo?.imageLinks;
      let u = links?.thumbnail || links?.smallThumbnail;
      if (u) {
        u = u.replace(/^http:/, 'https:').replace('&edge=curl', '').replace(/zoom=\d/, 'zoom=1');
        const r = await fetch(u);
        if (r.ok) { const buf = await r.arrayBuffer(); if (buf.byteLength > 1500) img = { buf, type: r.headers.get('content-type') || 'image/jpeg' }; }
      }
    } catch (e) { console.log('cover google', e.message); }
  }

  // UK bookshop jackets: Blackwell's keeps covers at an address made from the ISBN,
  // which catches new UK releases the free databases haven't added yet.
  if (!img) {
    for (const u of [`https://blackwells.co.uk/jacket/l/${isbn}.webp`, `https://blackwells.co.uk/jacket/500x500/${isbn}.jpg`]) {
      try {
        const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (OurShelves personal library)' } });
        const type = r.headers.get('content-type') || '';
        if (r.ok && type.startsWith('image/')) {
          const buf = await r.arrayBuffer();
          if (buf.byteLength > 3000) { img = { buf, type }; break; }
        }
      } catch (e) { console.log('cover bw', e.message); }
    }
  }

  const res = img
    ? new Response(img.buf, { headers: { 'content-type': img.type, 'cache-control': 'private, max-age=2592000' } })
    : new Response('No cover', { status: 404, headers: { 'cache-control': 'private, max-age=86400' } });
  const forCache = new Response(res.clone().body, { status: res.status, headers: { 'content-type': res.headers.get('content-type'), 'cache-control': img ? 'public, max-age=2592000' : 'public, max-age=86400' } });
  ctx.waitUntil(cache.put(key, forCache));
  return res;
}

// ---------- Photo → titles, via the active AI ----------
// images: one photo, or the same photo split into overlapping tiles so small spines stay readable
async function identify(images, ai) {
  const many = images.length > 1;
  const prompt = (many ? `These ${images.length} images are overlapping tiles cut from ONE photo, in reading order (left to right, then top to bottom), so small spines stay sharp. Treat them as a single photo: number shelves across the whole photo from the top, list books left to right across the whole shelf, and list each book only once even if it appears in two tiles.\n\n` : '')
    + 'This is a photo of bookshelves. List the books on them, shelf by shelf, top to bottom, left to right. Rules: number the shelves 1, 2, 3… from the top, counting only shelves where you can see spines. Only list a book if its title is actually readable in the photo; if a spine is cut off by the edge of the photo, blurred, hidden or too small to read, skip it rather than guessing. Ignore anything that is not a book spine or cover (screens, e-readers, jars, ornaments, labels). For each book set "sure" to true only if you can read both the title and enough of the author to be confident; otherwise false. Use the usual published title and the author\'s full name. For pages, give the page count of a common paperback edition only if you are fairly sure, otherwise null. Reply with JSON only, no other text: {"books":[{"shelf":number,"title":string,"author":string,"pages":number|null,"sure":boolean}],"skipped":number} where "skipped" is roughly how many spines you could see but not read. If none are readable, return {"books":[],"skipped":0}.';
  const t = await aiAsk(ai, { prompt, images, vision: true, maxTokens: 6000 });
  const m = t.match(/\{[\s\S]*\}/);
  try { const d = JSON.parse(m ? m[0] : t); return { books: Array.isArray(d.books) ? d.books.slice(0, 120) : [], skipped: +d.skipped || 0 }; }
  catch { return { books: [] }; }
}

// ---------- Cloudflare Access token check ----------
let certCache = { at: 0, keys: null };

async function checkAccess(request, env) {
  if (env.DEV_NO_AUTH === '1' && new URL(request.url).hostname === 'localhost') return { ok: true, email: 'dev@localhost' };
  const team = (env.TEAM_DOMAIN || '').replace(/\/$/, '');
  if (!team || !env.POLICY_AUD) return { ok: false, status: 503, msg: 'This library is not set up yet: TEAM_DOMAIN and POLICY_AUD are missing. See the README.' };

  const token = request.headers.get('cf-access-jwt-assertion') || cookie(request, 'CF_Authorization');
  if (!token) return { ok: false, status: 403, msg: 'Please sign in.' };

  try {
    const [h64, p64, s64] = token.split('.');
    const header = JSON.parse(b64text(h64));
    const payload = JSON.parse(b64text(p64));
    const now = Math.floor(Date.now() / 1000);
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.POLICY_AUD)) throw new Error('aud');
    if (payload.iss !== team) throw new Error('iss');
    if (!payload.exp || payload.exp < now) throw new Error('exp');

    const keys = await getCerts(team);
    let jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) { certCache.at = 0; jwk = (await getCerts(team)).find(k => k.kid === header.kid); }
    if (!jwk) throw new Error('kid');
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64bytes(s64), new TextEncoder().encode(`${h64}.${p64}`));
    if (!ok) throw new Error('sig');

    const email = String(payload.email || '').toLowerCase();
    const allowed = (env.ALLOWED_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(email)) return { ok: false, status: 403, msg: 'This library is private.' };
    return { ok: true, email };
  } catch (e) {
    return { ok: false, status: 403, msg: 'Please sign in again.' };
  }
}

async function getCerts(team) {
  if (certCache.keys && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const r = await fetch(`${team}/cdn-cgi/access/certs`);
  const d = await r.json();
  certCache = { at: Date.now(), keys: d.keys || [] };
  return certCache.keys;
}

function cookie(req, name) {
  const c = req.headers.get('cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
const b64norm = s => s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
const b64bytes = s => Uint8Array.from(atob(b64norm(s)), c => c.charCodeAt(0));
const b64text = s => new TextDecoder().decode(b64bytes(s));
