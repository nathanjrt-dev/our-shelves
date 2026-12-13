# Our shelves

A private home library for two. Catalogue the books you both own by scanning barcodes or photographing a shelf, keep a reading journal and bookmarks, get "what to read next" picks that suit you both, keep wishlists and secret gift ideas, and turn an old Kindle into an e‑ink "Now reading" display on your bookshelf.

You run your own copy. Your books, notes and passwords live only on your own account or machine. Nobody else can see them, including whoever made the app.

\---

## Pick how to run it

||Cost|Effort|Good for|
|-|-|-|-|
|[**Cloudflare**](#1-cloudflare-free-recommended) (recommended)|Free|5 minutes, all in the browser|Most people|
|[**Render**](#2-render)|About $7 a month|5 minutes, all in the browser|If you'd rather not use Cloudflare|
|[**Docker**](#3-docker-home-server-nas-or-vps)|Free on your own hardware|10–20 minutes|Home servers, NAS boxes (Synology, Unraid, TrueNAS), a VPS|
|[**Command line**](#4-cloudflare-from-the-command-line)|Free|5 minutes|Developers who prefer a terminal|

Whichever you pick, you choose a **setup code** while deploying. It's a password for setting the library up: you type it once on your phone, then you choose your own password and send your partner an invite link. Keep it somewhere safe, because it's also how you get back in if you both forget your passwords.

### 1\. Cloudflare (free, recommended)

[!\[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/YOUR_GITHUB/our-shelves)

1. Click the button and sign in to Cloudflare (or make a free account).
2. When it asks for **SETUP\_CODE**, type something only you know, like three words and a number.
3. Click **Deploy**. After a minute or two you get an address ending in `workers.dev`.
4. Open that address on your phone and follow the steps.

Cloudflare's free plan comfortably covers two people: the database, the background lookups and the Kindle picture all fit well within it.

### 2\. Render

[!\[Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/YOUR_GITHUB/our-shelves)

1. Click the button and sign in to Render.
2. Fill in **SETUP\_CODE** when asked, then click **Apply**.
3. Open the `onrender.com` address it gives you on your phone.

It uses Render's Starter plan with a small disk to keep your library. The free plan can't keep files, so your library would vanish whenever it restarted.

**Railway, Fly.io and similar services** work too: deploy this repository with its `Dockerfile`, attach a volume at `/data`, and set `SETUP\_CODE`.

### 3\. Docker (home server, NAS or VPS)

You need Docker. Then:

```sh
git clone https://github.com/nathanjrt-dev/our-shelves.git
cd our-shelves
# edit docker-compose.yml and change SETUP\_CODE
docker compose up -d
```

Open `http://<your-server>:8080` and follow the steps. Your library is kept in the `data` folder next to `docker-compose.yml`; back that folder up.

No Docker? With Node.js 22 or newer: `SETUP\_CODE=your-code npm start`.

#### Reaching it from anywhere

On your home network it works straight away. Two things need a secure (`https://`) address:

* using the app when you're out of the house;
* the barcode scanner, because phones only allow camera access on `https://` pages.

Any of these will give you a secure address:

* **Tailscale** (easiest, free): install Tailscale on the server and both phones, then run `tailscale serve --bg 8080` on the server. You get an `https://…ts.net` address that only your own devices can reach.
* **Cloudflare Tunnel** (free, needs a domain on Cloudflare): `cloudflared tunnel --url http://localhost:8080`, or set up a named tunnel in the Cloudflare dashboard.
* **A reverse proxy** you already run (Caddy, Nginx Proxy Manager, Traefik, Synology's built-in one): point it at port 8080.

### 4\. Cloudflare from the command line

```sh
git clone https://github.com/nathanjrt-dev/our-shelves.git
cd our-shelves
npm install
npm run setup
```

It signs you in to Cloudflare, creates the database, puts the app online, and prints your address and a setup code. Running `npm run setup` again later updates the app to the latest version.

\---

## First time on your phone

1. Open your library's address. Enter the setup code, your names and a password.
2. Send your partner the invite link (or let them scan the QR code). They choose their own password.
3. In your phone's browser, use **Add to Home Screen** so it opens like an app.

Each phone stays signed in. To add a tablet, open **Settings → Sign-in and devices → Add another device**. If someone forgets their password, the other person can send them a reset link from the same place.

## Optional extras (in Settings)

* **AI integration**: reads titles from a photo of a whole shelf, and finds details for books that aren't in the free book databases. Add a key from Anthropic (Claude), OpenAI or Google (Gemini). You pay the provider directly: typically a few pence a month.
* **Book ratings**: add a free [Hardcover](https://hardcover.app) API key to show average star ratings.
* **Goodreads import**: export your Goodreads library as a CSV file and import it, each of you separately.
* **Shelf Kindle**: see below.

Keys are stored on your server only and never sent to the phones.

## The shelf Kindle

An old Kindle can sit on the shelf showing what you're each reading, your page, your goals and any new notes. It updates by itself.

1. Check your Kindle can be jailbroken and follow the guide at [kindlemodding.org](https://kindlemodding.org). Then install the hotfix, KUAL and MRPI from the same site.
2. In the app, switch on **Settings → Shelf Kindle**, then download the **Kindle kit** from the Kindle tab.
3. Unzip it, plug the Kindle into your computer, and copy the kit's `extensions` folder onto the Kindle, merging it with the one already there.
4. On the Kindle, open **KUAL → Our shelves → Start the shelf display**, and turn on start-up.

The kit contains your library's private picture address, so keep it to yourselves.

**Getting the normal Kindle back:** switch off **Settings → Shelf Kindle** in the app and the Kindle returns to normal within a few minutes. Or restart it twice in a row: hold the power button for about 20 seconds until it restarts, wait for it to finish starting up, then do it again. Either way, it starts the shelf display again on a later restart only if it's switched on in the app.

## Privacy and security

* Each of you signs in as yourself. Secret gift ideas and private notes are kept out of the other person's view by the server, not just hidden on the screen.
* Passwords are stored salted and hashed. Sign-in cookies can be revoked with **Sign out other devices**.
* Book lookups go to Open Library and Google Books, and to your AI provider if you add one. Only book titles and ISBNs are sent.

## Updating

* **Cloudflare button / Render**: the button made a copy of this repository on your GitHub account. Click **Sync fork** on it, and the new version deploys automatically.
* **Docker**: `git pull \&\& docker compose up -d --build`
* **Command line**: download the new version into the same folder and run `npm run setup`.

## For developers

* `src/app.js`: the server (a Cloudflare Worker); `src/auth.js` handles sign-in; `public/index.html` is the whole app.
* `server/node.mjs` runs the same server on Node.js with SQLite, for Docker and other hosts.
* `kindle/extensions/ourshelves`: the Kindle add-on. After changing it, run `npm run build:kindle` to rebuild the downloadable kit.
* Local development: put `SETUP\_CODE=anything` in `.dev.vars`, then run `npx wrangler dev` (or `npm start` for the Node version).

Licence: MIT.

