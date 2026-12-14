#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 nathanjrt-dev (https://github.com/nathanjrt-dev). See LICENSE and TRADEMARKS.md.
// Our shelves — the original setup that locks the app with Cloudflare Access (the original install).
// npm run setup runs this automatically when settings.json already has an Access team domain.
// Safe to run again: it remembers what it has done in settings.json.

import { execSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

process.noDeprecation = true;
const SETTINGS = 'settings.json';
const DB_NAME = 'our-shelves';
const COMPAT = '2026-11-01';
const s = existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, 'utf8')) : {};
const save = () => writeFileSync(SETTINGS, JSON.stringify(s, null, 2));
const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q, def = '') => ((await rl.question(def ? `${q} [${def}]: ` : `${q}: `)).trim() || def);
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
  if (r.status !== 0 && !show) { console.error(out); throw new Error(`wrangler ${args.join(' ')} failed`); }
  if (r.status !== 0) throw new Error(`wrangler ${args.join(' ')} failed`);
  return out;
}

function writeConfigs() {
  const d1 = [{ binding: 'DB', database_name: DB_NAME, database_id: s.databaseId || 'REPLACE_ME' }];
  writeFileSync('wrangler.jsonc', JSON.stringify({
    $schema: './node_modules/wrangler/config-schema.json',
    name: 'our-shelves',
    main: 'src/app.js',
    compatibility_date: COMPAT,
    assets: { directory: './public', binding: 'ASSETS', run_worker_first: true },
    d1_databases: d1,
    observability: { enabled: true },
    // Fill in missing book details every 15 minutes, a few books at a time.
    triggers: { crons: ['*/15 * * * *'] },
    vars: {
      TEAM_DOMAIN: s.teamDomain || '',
      POLICY_AUD: s.policyAud || '',
      ALLOWED_EMAILS: (s.emails || []).join(','),
    },
  }, null, 2));
  writeFileSync('wrangler.kindle.jsonc', JSON.stringify({
    $schema: './node_modules/wrangler/config-schema.json',
    name: 'our-shelves-kindle',
    main: 'src/kindle.js',
    compatibility_date: COMPAT,
    d1_databases: d1,
    observability: { enabled: true },
  }, null, 2));
}

function writeKindleConfig() {
  const dir = 'kindle/extensions/ourshelves';
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/config.sh`, `# Written by setup. The secret address of your shelf picture.\nIMAGE_URL="${s.kindleUrl}"\n# How often to check for a new picture, in minutes.\nCHECK_MINUTES=5\n`);
}

const urlFrom = out => (out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i) || [])[0];

try {
  console.log('\n\x1b[1mOur shelves — setup\x1b[0m\nThis puts your library online at a private address only the two of you can open.');

  step('Signing in to Cloudflare');
  const who = spawnSync(npx, ['wrangler', 'whoami'], { encoding: 'utf8', shell: isWin });
  if (/not authenticated|You are not logged in/i.test((who.stdout || '') + (who.stderr || ''))) {
    console.log('  A browser window will open. Sign in to Cloudflare and click Allow.');
    run(['login'], { show: true });
  }
  ok('Signed in');

  step('Creating the database');
  if (!s.databaseId) {
    let out = '';
    try { out = run(['d1', 'create', DB_NAME]); } catch { /* may already exist */ }
    let id = (out.match(/"?database_id"?\s*[:=]\s*"([0-9a-f-]{36})"/) || [])[1];
    if (!id) {
      const list = JSON.parse(run(['d1', 'list', '--json']));
      id = (list.find(d => d.name === DB_NAME) || {}).uuid;
    }
    if (!id) throw new Error('Could not create or find the database.');
    s.databaseId = id; save();
  }
  writeConfigs();
  run(['d1', 'execute', DB_NAME, '--remote', '--file=schema.sql', '-y']);
  ok('Database ready');

  step('Setting up the Kindle feed');
  if (!s.kindleToken) { s.kindleToken = randomBytes(24).toString('hex'); save(); }
  const kOut = run(['deploy', '-c', 'wrangler.kindle.jsonc']);
  const kUrl = urlFrom(kOut) || s.kindleBase;
  if (!kUrl) throw new Error('Could not find the Kindle feed address in the deploy output.');
  s.kindleBase = kUrl;
  run(['secret', 'put', 'KINDLE_TOKEN', '-c', 'wrangler.kindle.jsonc'], { input: s.kindleToken });
  s.kindleUrl = `${kUrl}/${s.kindleToken}.png`; save();
  writeKindleConfig();
  ok('Kindle feed is live (its address is secret and saved in kindle/extensions/ourshelves/config.sh)');

  step('Who can open the library?');
  const askEmail = async q => { for (;;) { const e = (await ask(q)).trim().toLowerCase(); if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return e; console.log('  That doesn’t look like an email address — try again.'); } };
  if (!s.emails || s.emails.length < 2) {
    const a = await askEmail('  Your email address');
    const b = await askEmail('  Your partner’s email address');
    s.emails = [...new Set([a, b])]; save();
  }
  ok('Only ' + s.emails.join(' and ') + ' will be let in');

  step('Putting the app online');
  writeConfigs();
  const aOut = run(['deploy']);
  s.appUrl = urlFrom(aOut) || s.appUrl; save();
  run(['secret', 'put', 'KINDLE_URL'], { input: s.kindleUrl });
  if (s.photoKey === undefined) {
    const k = await ask('  Optional: paste a Claude API key to read titles from shelf photos (or press Enter to skip)');
    s.photoKey = !!k; save();
    if (k) run(['secret', 'put', 'ANTHROPIC_API_KEY'], { input: k });
  }
  ok('App uploaded to ' + s.appUrl);

  step('Locking the front door (Cloudflare Access)');
  if (!s.teamDomain || !s.policyAud) {
    console.log(`
  Do this in your web browser (about 3 minutes):

   1. Open https://dash.cloudflare.com → Workers & Pages → our-shelves
      → Settings → Domains & Routes.
   2. Next to workers.dev, click "Enable Cloudflare Access".
      (If Cloudflare asks you to set up Zero Trust first, pick any team
      name and the Free plan.)
   3. Click "Manage Cloudflare Access". In the policy, set the rule to
      Emails: ${s.emails.join(', ')}
      and remove any other rule.
      For login methods: if "One-time PIN" isn't offered, add it under
      Zero Trust → Settings → Authentication → Login methods → Add new,
      then tick it on the application.
   4. Still on that Access application, set Session duration to 1 month,
      so you rarely have to type a code.
   5. On the application's page, copy the "Application Audience (AUD) Tag".
   6. In Zero Trust → Settings, find your team domain
      (it looks like https://something.cloudflareaccess.com).
`);
    s.teamDomain = (await ask('  Paste your team domain')).replace(/\/$/, '');
    if (!/^https:\/\//.test(s.teamDomain)) s.teamDomain = 'https://' + s.teamDomain;
    s.policyAud = await ask('  Paste the AUD tag');
    save();
    writeConfigs();
    run(['deploy']);
  }
  ok('Library locked to the two of you');

  console.log(`
\x1b[1m\x1b[32mAll done.\x1b[0m

  Your library:  ${s.appUrl}

  On each phone: open that address, type your email, type the code that
  arrives, then use "Add to Home Screen".

  For the Kindle: copy the folder  kindle/extensions/ourshelves  into the
  Kindle's  extensions  folder (see the README).
`);
} catch (e) {
  console.error('\n\x1b[31mSetup stopped:\x1b[0m ' + e.message + '\nFix the problem above and run  npm run setup  again — it picks up where it left off.');
  process.exitCode = 1;
} finally {
  rl.close();
}
