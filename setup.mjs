#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 nathanjrt-dev (https://github.com/nathanjrt-dev). See LICENSE and TRADEMARKS.md.
// Our shelves — put your own copy online with Cloudflare (free).   Run:  npm run setup
// Safe to run again: it remembers what it has done in settings.json, and re-running it
// is also how you update to a new version.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

process.noDeprecation = true;
const SETTINGS = 'settings.json';
const s = existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, 'utf8')) : {};

// Installs made with the earlier Cloudflare Access setup keep using it.
if (s.teamDomain) { await import('./scripts/setup-access.mjs'); process.exit(); }

const DB_NAME = 'our-shelves';
const save = () => writeFileSync(SETTINGS, JSON.stringify(s, null, 2));
const rl = createInterface({ input: process.stdin, output: process.stdout });
const step = t => console.log(`\n\x1b[1m\x1b[35m▸ ${t}\x1b[0m`);
const ok = t => console.log(`  \x1b[32m✓\x1b[0m ${t}`);
const isWin = process.platform === 'win32';
const npx = isWin ? 'npx.cmd' : 'npx';

function run(args, { input, show = false } = {}) {
  const r = spawnSync(npx, ['wrangler', ...args], { encoding: 'utf8', input, stdio: [input ? 'pipe' : 'inherit', show ? 'inherit' : 'pipe', show ? 'inherit' : 'pipe'], shell: isWin });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status !== 0 && /register a workers\.dev subdomain/i.test(out)) {
    const link = (out.match(/https:\/\/dash\.cloudflare\.com\/\S+onboarding/) || ['https://dash.cloudflare.com → Workers & Pages'])[0];
    throw new Error(`Your Cloudflare account needs a workers.dev name first.\n  Open ${link}\n  pick a short name (it becomes part of your web address), save it,\n  wait a minute, then run  npm run setup  again.`);
  }
  if (r.status !== 0) { if (!show) console.error(out); throw new Error(`wrangler ${args.join(' ')} failed`); }
  return out;
}

// A setup code that's easy to read out and type: e.g. "maple-7284-otter"
const WORDS = 'amber,birch,cedar,daisy,ember,fern,hazel,iris,juniper,koala,lark,maple,nutmeg,otter,pebble,quill,robin,sorrel,thistle,umber,violet,willow,yarrow,zephyr'.split(',');
const newCode = () => `${WORDS[randomInt(WORDS.length)]}-${randomInt(1000, 10000)}-${WORDS[randomInt(WORDS.length)]}`;

function writeConfig() {
  const cfg = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  cfg.d1_databases = [{ binding: 'DB', database_name: DB_NAME, database_id: s.databaseId }];
  writeFileSync('wrangler.jsonc', JSON.stringify(cfg, null, 2) + '\n');
}

try {
  console.log('\n\x1b[1mOur shelves — setup\x1b[0m\nThis puts your own private library online, on your own free Cloudflare account.');

  step('Signing in to Cloudflare');
  const who = spawnSync(npx, ['wrangler', 'whoami'], { encoding: 'utf8', shell: isWin });
  if (/not authenticated|not logged in/i.test((who.stdout || '') + (who.stderr || ''))) {
    console.log('  A browser window will open. Sign in to Cloudflare (or make a free account) and click Allow.');
    run(['login'], { show: true });
  }
  ok('Signed in');

  step('Creating the database');
  if (!s.databaseId) {
    let out = '';
    try { out = run(['d1', 'create', DB_NAME]); } catch { /* may already exist */ }
    let id = (out.match(/"?database_id"?\s*[:=]\s*"([0-9a-f-]{36})"/) || [])[1];
    if (!id) id = (JSON.parse(run(['d1', 'list', '--json'])).find(d => d.name === DB_NAME) || {}).uuid;
    if (!id) throw new Error('Could not create or find the database.');
    s.databaseId = id; save();
  }
  writeConfig();
  ok('Database ready');

  step('Putting the app online');
  const out = run(['deploy']);
  s.appUrl = (out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i) || [])[0] || s.appUrl; save();
  if (!s.setupCode) {
    s.setupCode = newCode();
    run(['secret', 'put', 'SETUP_CODE'], { input: s.setupCode });
    save();
  }
  ok('Online at ' + s.appUrl);

  console.log(`
\x1b[1m\x1b[32mAll done.\x1b[0m

  Your library:   ${s.appUrl}
  Setup code:     \x1b[1m${s.setupCode}\x1b[0m

  Open the address on your phone. It asks for the setup code once, then you
  choose your password and get a link to send your partner.
  Keep the setup code somewhere safe: it's also how you get back in if you
  both forget your passwords. (It's saved in settings.json too.)

  Tip: in your phone's browser, use "Add to Home Screen" so it opens like an app.
  To update later: download the new version into this folder and run  npm run setup  again.
`);
} catch (e) {
  console.error('\n\x1b[31mSetup stopped:\x1b[0m ' + e.message + '\nFix the problem above and run  npm run setup  again. It picks up where it left off.');
  process.exitCode = 1;
} finally {
  rl.close();
}
