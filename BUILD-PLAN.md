# Build Plan — Long Tail Entry

**Hard deadline:** submission Dec 15, 2026, 23:59 UTC (Superteam Earn, Trading & Financial Markets track).
**Internal gate:** demo-able by **Dec 12** — if it isn't demo-able by Dec 12, the entry drops and only the free API key is kept.

## Done (scaffold, Dec 1)

- [x] Zero-dependency Node server + static SPA, runs with `npm start`
- [x] CoinGecko `/coins/markets` proxy (server-side key, 60s cache, keyless fallback, stub-data degradation)
- [x] Screener table with Solana-ecosystem toggle + CoinGecko attribution
- [x] Paper account (localStorage): cash, positions, realized/unrealized P&L, reset
- [x] Decision-log trade modal (reason optional; exit plan optional, two percent boxes, open and close)
- [x] Habit flags v1: revenge trade, rapid re-entry (FOMO), chasing green — shown before confirming
- [x] Solana wallet connect + sign-message proof (Phantom-compatible provider check)
- [x] README in hackathon shape; `.env.example`; no secrets anywhere

## Remaining, in order

### P0 — must have for a credible demo
1. **Claim the hackathon Analyst API key** (access form closes Dec 12, 23:59 UTC) and put it in `.env` locally; confirm live (non-stub) data end-to-end.
2. **Deploy a live demo** — deployed at https://paper-desk-tc1w.onrender.com/ and linked in the README.
3. **End-to-end test pass**: buy → flag fires on rapid re-entry → close at a loss → revenge flag fires on re-entry; wallet connect + sign on a real Phantom install.
4. **Demo video ≤3 min** (YouTube/Loom/X, viewable by link): screener → reasoned trade → flag moment → wallet verify. Add link to README.
5. **Screenshots/GIFs (2–4)** into `docs/` and linked in the README (screener, trade modal, flag banner, positions).

### P1 — polish that helps judging
6. [x] Price auto-refresh — 60s timer wired (pauses in hidden tabs, in-flight guard), matching the server cache. *(Dec 1)*
7. [x] Decision-log export — JSON + CSV download buttons in the log header (disabled when the log is empty). *(Dec 1)*
8. [x] Position sizing hint in the modal — live "% of paper cash" readout as the size is typed, with an over-50% caution. *(Dec 1)*
9. [x] Empty/error states sweep — no-wallet install prompt, declined connect/signature messages, wallet-without-signMessage note, API-failure and empty-result screener states, specific HTTP 429 stub banner (server now passes `stubReason`). *(Dec 1)*

### Also done Dec 1 (toward P0 #3)
- [x] Programmatic E2E pass — `npm test` (test/e2e.test.js, zero-dependency): full flow open → flags → refresh reprice → close at a loss → revenge flag, export builders, all wallet paths, error states. 30 checks passing. Still outstanding from P0 #3: the click-test on a **real Phantom install** (needs the owner's browser).
- [x] Deploy prep — app is host-ready (PORT env, `npm start`, stateless); see `DEPLOY.md` for the one-step options. **Deployed at https://paper-desk-tc1w.onrender.com/.**

### P2 — only if time remains after Dec 12 gate
10. Log-hash anchoring sketch on Solana devnet (memo transaction with the decision-log hash) to deepen the Solana story.
11. Share-card: render a trade + its log entry as an image for X.

## Submission checklist (Dec 15)
- [ ] Live demo link in README and in the Earn submission
- [ ] Public GitHub repo (this folder) — re-scan for keys/personal data before making public
- [ ] Demo video ≤3 min, public-by-link
- [ ] README complete: setup, "How CoinGecko API is used", "How Solana is used", "built from 1 Dec" note, screenshots
- [ ] CoinGecko attribution visible wherever data is shown
- [ ] One project, one track: Trading & Financial Markets only
