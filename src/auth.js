// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 nathanjrt-dev (https://github.com/nathanjrt-dev). See LICENSE and TRADEMARKS.md.
// Our shelves — built-in sign-in for two readers, so the app can run anywhere
// without Cloudflare Access.
//
// • First run: whoever has the setup code creates the library and their password.
// • They send their partner an invite link; the partner picks their own password.
// • Each phone stays signed in (a signed cookie, about a year).
// • "Add a device" makes a one-time link to sign another phone in without a password.
// • Forgotten password: the other reader can send a reset link, or use the setup code.
//
// If TEAM_DOMAIN and POLICY_AUD are set, the app is behind Cloudflare Access instead
// and this module only reports that ("access" mode).

const COOKIE = 'os_sess';
const ONE_YEAR = 34_560_000; // seconds; browsers cap cookies at 400 days
const ITER = 100_000;        // PBKDF2 rounds (the maximum Cloudflare Workers allow)
const enc = new TextEncoder();

export const authMode = env =>
  env.DEV_NO_AUTH === '1' ? 'dev' : (env.TEAM_DOMAIN && env.POLICY_AUD ? 'access' : 'builtin');

// ---------- stored state (config table, never sent to phones) ----------
async function ensureConfig(env) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run(); }
async function load(env) {
  await ensureConfig(env);
  let a = {};
  try { a = JSON.parse((await env.DB.prepare("SELECT v FROM config WHERE k = 'auth'").first('v')) || '{}'); } catch {}
  a.readers = a.readers || {};
  a.tokens = a.tokens || {};
  a.fails = a.fails || {};
  if (!a.secret) { a.secret = b64(crypto.getRandomValues(new Uint8Array(32))); await save(env, a); }
  return a;
}
async function save(env, a) {
  // forget expired one-time links as we go
  const now = Date.now();
  for (const [k, t] of Object.entries(a.tokens || {})) if (t.exp < now) delete a.tokens[k];
  await env.DB.prepare("INSERT INTO config (k, v) VALUES ('auth', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1").bind(JSON.stringify(a)).run();
}

// ---------- small crypto helpers ----------
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', unb64(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(salt), iterations: ITER }, key, 256));
}
const sha = async s => b64(await crypto.subtle.digest('SHA-256', enc.encode(s)));
function same(a, b) { a = String(a); b = String(b); if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
const newToken = () => b64(crypto.getRandomValues(new Uint8Array(24)));

// ---------- sessions ----------
function readCookie(req) {
  const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)os_sess=([^;]+)/);
  return m ? m[1] : '';
}
async function makeCookie(a, r, req) {
  const body = b64(enc.encode(JSON.stringify({ r, v: a.readers[r]?.v || 1, t: Date.now() })));
  const val = body + '.' + await hmac(a.secret, body);
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ONE_YEAR}${secure}`;
}
const clearCookie = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

// Who is this request from? Returns 'a', 'b' or ''.
export async function sessionReader(req, env) {
  const c = readCookie(req);
  if (!c || !c.includes('.')) return '';
  const a = await load(env);
  const [body, sig] = c.split('.');
  if (!same(sig, await hmac(a.secret, body))) return '';
  try {
    const p = JSON.parse(new TextDecoder().decode(unb64(body)));
    const rd = a.readers[p.r];
    if (!rd || !rd.hash || (rd.v || 1) !== p.v) return '';
    return p.r;
  } catch { return ''; }
}

// ---------- the /api/auth/* routes ----------
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const bad = (msg, status = 400) => json({ error: msg }, status);

async function setNames(env, patch) {
  let cur = {};
  try { cur = JSON.parse((await env.DB.prepare("SELECT data FROM items WHERE kind = 'meta' AND id = 'readers'").first('data')) || '{}'); } catch {}
  const next = { ...cur, ...patch };
  await env.DB.batch([
    env.DB.prepare("INSERT INTO items (kind, id, data, updated_at) VALUES ('meta', 'readers', ?1, ?2) ON CONFLICT(kind, id) DO UPDATE SET data = ?1, updated_at = ?2").bind(JSON.stringify(next), Date.now()),
    env.DB.prepare("INSERT INTO rev (k, v) VALUES ('state', 2) ON CONFLICT(k) DO UPDATE SET v = v + 1"),
  ]);
}
function checkPw(pw) {
  pw = String(pw || '');
  if (pw.length < 8) return 'Choose a password of at least 8 characters.';
  if (pw.length > 200) return 'That password is too long.';
  return '';
}
const cleanName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40);

export async function authRoutes(req, env, path) {
  const mode = authMode(env);
  const m = req.method;
  const body = m === 'POST' ? await req.json().catch(() => ({})) : {};
  const origin = new URL(req.url).origin;

  if (path === 'status' && m === 'GET') {
    if (mode !== 'builtin') return json({ mode });
    const a = await load(env);
    let names = {};
    try { names = JSON.parse((await env.DB.prepare("SELECT data FROM items WHERE kind = 'meta' AND id = 'readers'").first('data')) || '{}'); } catch {}
    return json({
      mode, setup: !!a.readers.a?.hash, needsCode: !!env.SETUP_CODE,
      readers: { a: names.a || '', b: names.b || '' }, joined: { a: !!a.readers.a?.hash, b: !!a.readers.b?.hash },
      me: await sessionReader(req, env), library: names.lib || '',
    });
  }
  if (mode !== 'builtin') return bad('Sign-in is handled by Cloudflare Access on this library.', 404);
  const a = await load(env);

  // First run: create the library and the first reader.
  if (path === 'setup' && m === 'POST') {
    if (a.readers.a?.hash) return bad('This library is already set up. Sign in instead.', 409);
    if (env.SETUP_CODE && !same(String(body.code || '').trim(), String(env.SETUP_CODE).trim())) return bad('That setup code isn’t right. It’s the one you chose when you deployed the app.', 403);
    const name = cleanName(body.name), err = checkPw(body.password);
    if (!name) return bad('Tell us your name.');
    if (err) return bad(err);
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    a.readers.a = { salt, hash: await hashPw(body.password, salt), v: 1 };
    await save(env, a);
    await setNames(env, { a: name, b: cleanName(body.partner) || '', lib: String(body.library || '').trim().slice(0, 60) });
    return json({ ok: true, me: 'a' }, 200, { 'set-cookie': await makeCookie(a, 'a', req) });
  }

  // Signing in with a password.
  if (path === 'login' && m === 'POST') {
    const r = body.reader === 'b' ? 'b' : 'a', rd = a.readers[r];
    const f = a.fails[r] || { n: 0, until: 0 };
    if (f.until > Date.now()) return bad(`Too many wrong passwords. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} minutes.`, 429);
    if (!rd?.hash) return bad('That person hasn’t set a password yet. Use the invite link instead.', 403);
    if (!same(await hashPw(String(body.password || ''), rd.salt), rd.hash)) {
      f.n++; if (f.n >= 8) { f.until = Date.now() + 15 * 60000; f.n = 0; }
      a.fails[r] = f; await save(env, a);
      return bad('That password isn’t right.', 403);
    }
    delete a.fails[r]; await save(env, a);
    return json({ ok: true, me: r }, 200, { 'set-cookie': await makeCookie(a, r, req) });
  }

  // Recovery with the setup code (if one was set when deploying).
  if (path === 'recover' && m === 'POST') {
    if (!env.SETUP_CODE) return bad('No setup code was set for this library, so ask the other reader to send you a reset link.', 403);
    if (!same(String(body.code || '').trim(), String(env.SETUP_CODE).trim())) return bad('That setup code isn’t right.', 403);
    const r = body.reader === 'b' ? 'b' : 'a', err = checkPw(body.password);
    if (err) return bad(err);
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    a.readers[r] = { salt, hash: await hashPw(body.password, salt), v: (a.readers[r]?.v || 1) + 1 };
    delete a.fails[r]; await save(env, a);
    return json({ ok: true, me: r }, 200, { 'set-cookie': await makeCookie(a, r, req) });
  }

  // Using a one-time link: joining as the partner, resetting a password, or adding a device.
  if (path === 'link' && m === 'GET') {
    const t = a.tokens[await sha(String(new URL(req.url).searchParams.get('t') || ''))];
    if (!t || t.exp < Date.now()) return bad('This link has expired or already been used. Ask for a new one.', 404);
    let names = {}; try { names = JSON.parse((await env.DB.prepare("SELECT data FROM items WHERE kind = 'meta' AND id = 'readers'").first('data')) || '{}'); } catch {}
    return json({ kind: t.kind, reader: t.r, name: names[t.r] || '', from: names[t.r === 'a' ? 'b' : 'a'] || '', library: names.lib || '' });
  }
  if (path === 'use' && m === 'POST') {
    const key = await sha(String(body.token || '')), t = a.tokens[key];
    if (!t || t.exp < Date.now()) return bad('This link has expired or already been used. Ask for a new one.', 404);
    const r = t.r;
    if (t.kind === 'join' || t.kind === 'reset') {
      const err = checkPw(body.password); if (err) return bad(err);
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      a.readers[r] = { salt, hash: await hashPw(body.password, salt), v: (a.readers[r]?.v || 0) + 1 };
      if (t.kind === 'join' && cleanName(body.name)) await setNames(env, { [r]: cleanName(body.name) });
    } else if (t.kind !== 'pair') return bad('Unknown link');
    delete a.tokens[key]; delete a.fails[r];
    await save(env, a);
    return json({ ok: true, me: r }, 200, { 'set-cookie': await makeCookie(a, r, req) });
  }

  // Everything below needs to be signed in.
  const me = await sessionReader(req, env);
  if (!me) return bad('Please sign in.', 401);
  const other = me === 'a' ? 'b' : 'a';

  if (path === 'logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': clearCookie });

  // Make a one-time link: invite the partner, reset their password, or add one of your own devices.
  if (path === 'link' && m === 'POST') {
    const kind = body.kind;
    let r = me, life = 15 * 60000;
    if (kind === 'join') { if (a.readers[other]?.hash) return bad('They’ve already joined. Send a reset link if they’ve forgotten their password.'); r = other; life = 7 * 864e5; }
    else if (kind === 'reset') { if (!a.readers[other]?.hash) return bad('They haven’t joined yet. Send an invite instead.'); r = other; life = 2 * 864e5; }
    else if (kind !== 'pair') return bad('Unknown link type');
    // one live link of each kind at a time
    for (const [k, t] of Object.entries(a.tokens)) if (t.kind === kind && t.r === r) delete a.tokens[k];
    const tok = newToken();
    a.tokens[await sha(tok)] = { kind, r, exp: Date.now() + life };
    await save(env, a);
    return json({ url: `${origin}/#${kind}=${tok}`, expires: Date.now() + life });
  }

  if (path === 'password' && m === 'POST') {
    const rd = a.readers[me];
    if (!same(await hashPw(String(body.current || ''), rd.salt), rd.hash)) return bad('Your current password isn’t right.', 403);
    const err = checkPw(body.password); if (err) return bad(err);
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    a.readers[me] = { salt, hash: await hashPw(body.password, salt), v: (rd.v || 1) + 1 };
    await save(env, a);
    return json({ ok: true }, 200, { 'set-cookie': await makeCookie(a, me, req) });
  }

  // Sign out every other phone (keeps this one signed in).
  if (path === 'signout-all' && m === 'POST') {
    a.readers[me].v = (a.readers[me].v || 1) + 1;
    await save(env, a);
    return json({ ok: true }, 200, { 'set-cookie': await makeCookie(a, me, req) });
  }

  return bad('Not found', 404);
}
