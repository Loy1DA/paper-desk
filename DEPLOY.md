# Deploy — UvU Trades (Long Tail entry)

**RENAME NOTE (2026-12-03):** the product was renamed Paper Desk → **UvU Trades**
(Eric's ruling). The local code/content sweep is done and tests pass 128/128.
Still pending account-side: GitHub repo rename (Loy1DA/paper-desk →
Loy1DA/uvutrades), re-upload of the changed files, and the Render service
rename — until that last step, the live URL stays
https://paper-desk-tc1w.onrender.com/ and `REPORT_URL` in public/app.js keeps
pointing at it (one-string swap once the new URL exists).

**Status: NOT deployed.** This file is preparation only. Picking a host, signing
up, and deploying are the project owner's calls. Nothing here has been run
against any hosting service.

## What every host needs to know about this app

- **Runtime:** Node ≥ 18, **zero dependencies**, no build step.
- **Start command:** `npm start` (runs `node server.js`).
- **Port:** the app listens on `process.env.PORT` (default 3000) — every host
  below sets `PORT` automatically; nothing is hard-coded to localhost.
- **Environment variables (optional):**
  - `COINGECKO_API_KEY` — leave unset for keyless public access (rate-limited);
    set it once the hackathon Analyst key arrives. Never commit it — set it in
    the host's dashboard/CLI only.
  - `COINGECKO_API_PLAN` — `demo` (default) or `pro`, matching the key type.
- **State:** all paper-trading state lives in the visitor's browser
  (localStorage), so the server is stateless — no database, no volumes, and
  free-tier sleep/restart loses nothing.

## Option A — Render (free tier, simplest)

1. Push this folder to a GitHub repo (owner's step).
2. Render dashboard → **New → Web Service** → connect the repo.
3. Runtime: Node · Build command: `npm install` (no-op, no deps) ·
   Start command: `npm start`.
4. (Optional) Environment → add `COINGECKO_API_KEY`.
5. Create — Render assigns an `https://<name>.onrender.com` URL.

Needs from the user: a Render account (GitHub sign-in is enough; no card for
the free tier). Caveat: free services sleep after ~15 min idle and take up to
a minute to wake — fine for a judged demo link, and the app says so nowhere
because the first load just takes a moment.

## Option B — Railway

1. Push to GitHub, or install the Railway CLI.
2. Dashboard → **New Project → Deploy from GitHub repo** (or `railway up`
   from this folder). Railway detects Node and uses `npm start`.
3. Variables tab → add `COINGECKO_API_KEY` (optional). Railway sets `PORT`.

Needs from the user: a Railway account. Pricing note: a one-time trial credit,
then usage-based billing (small Node services land on the ~$5/mo Hobby tier);
a payment method is needed once the trial ends.

## Option C — Fly.io

1. Install `flyctl` locally and sign up (`fly auth signup`).
2. From this folder: `fly launch` (detects the Node app, generates
   `fly.toml`/Dockerfile — review before accepting), then `fly deploy`.
3. `fly secrets set COINGECKO_API_KEY=...` (optional).

Needs from the user: a Fly.io account and the CLI on their machine. Fly asks
for a card on file for account verification even for tiny apps.

## Option D — any VPS / Node host

```bash
git clone https://github.com/Loy1DA/uvutrades && cd uvutrades
PORT=8080 npm start          # or under pm2/systemd, behind a reverse proxy
```

## After deploying (owner's checklist)

- [ ] Open the live URL: screener shows real prices (not the stub banner).
- [ ] The live URL https://paper-desk-tc1w.onrender.com/ is already in `README.md`. Put it in the
      Superteam Earn submission.
- [ ] If the Analyst key has arrived, set `COINGECKO_API_KEY` in the host's
      env settings and confirm `/api/health` reports `apiKeyConfigured: true`.
