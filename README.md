# UvU Trades — Paper-Trading Screener + Decision Log

A paper-trading web app built for the **Long Tail** hackathon (CoinGecko API ×
Superteam, on Solana), **Trading & Financial Markets** track.

Pick tokens from a live CoinGecko-powered screener and open paper positions
with a paper balance. Positions can be trimmed as well as closed: sell
25/50/75/100% from quick presets or type a whole percent from 1 to 100, take profit in
pieces and let the rest run — every partial exit is logged and measured
like any other trade, and the report tracks exit style (partial exits
vs whole-bag exits on winning trades) now that selling in pieces is
actually possible. Every trade lands in a decision log — but **your habits
are measured from what you do, not what you say**. The log watches your
behavior — timing, sizing, and how long you hold winners versus losers — and
pushes back in plain sight, before you confirm. Nine flags are computed
from behavior alone: revenge trades (re-entering a token right after a
losing exit), rapid re-entries (buying back a token minutes after
closing it), chasing green (buying a token whose 24h move beats
Bitcoin's by >8 points — the excess over the market, not the weather),
sizing up after a close — in the red (doubling down) or in profit
(house money is still your money) — buying the top (within 2% of the
token's 7-day high), averaging down into an underwater position, herd
buys (purchasing a token that is trending right now), selling the
bottom (exiting within 2% of the 7-day low), and oversized positions
(one trade over 20% of the whole account, the one scaled deduction).
Every flag prints the numbers that fired it. Four aggregate patterns
watch the whole history: the disposition effect (winners cut much
faster than losers are let run), the tilt window (a burst of trades in
the half hour after a losing close), martingale escalation (each loss
answered with a bigger trade), and the pace break (a burst far faster
than your own usual pace). The Habit Report (below) totals it into a
**Habit Score** out of 100 over your **last 20 opens** — older trades
age out, so the grade can always be won back — with every deduction
printed next to it, plus a **You vs You** delta: your recent opens
scored against the ones right before them. P&L is displayed in full —
win rate, realized P&L, payoff ratio — and never scored: the grade
judges decisions, not outcomes. The report also measures plan fidelity
(how often you stated a plan, your results split by stated reason, and
whether exits landed inside the exit plan — two numbers, a target
percent and a stop percent) — printed, never
scored. A reason is welcome — one tap on a chip, or a sentence of your
own — but it is never required, and no flag ever depends on it.

No real funds, no real trades — the discipline is the product.

At the bottom of the page, collapsed, sits a **What's Cooking** panel: the narratives people are
searching for right now, each served as a "special" — a dish-style name, one
plain descriptive sentence, and a freshness label. It describes attention,
never direction: no buy calls, no predictions. See
[What's Cooking — how freshness is decided](#whats-cooking--how-freshness-is-decided).

- **Live demo:** https://paper-desk-tc1w.onrender.com/
- **Demo video (≤3 min):** https://www.youtube.com/watch?v=AAoIg2LChG8

![The screener — top 100 tokens with 7-day sparklines](docs/screener-top.png)
![The Habit Report — score, flags, and plan fidelity](docs/habit-report.png)
![The trade box catching a revenge trade and a sizing-up before confirm](docs/trade-flags.png)

## Setup

Requirements: Node.js 18+ (no dependencies to install).

```bash
git clone https://github.com/Loy1DA/uvutrades
cd uvutrades
cp .env.example .env      # optional — the app also runs keyless, see below
npm start                 # -> http://localhost:3000
```

### Environment (`.env`)

| Variable | Meaning |
| --- | --- |
| `COINGECKO_API_KEY` | Your CoinGecko API key. **Optional:** with no key, the app uses the keyless public API (rate-limited). Hackathon builders can claim the complimentary Analyst-plan key via the Long Tail access form. |
| `COINGECKO_API_PLAN` | `demo` (default) or `pro` — selects the API host and key header. |
| `PORT` | Local server port (default `3000`). |

The API key is used **only server-side** by the tiny proxy in `server.js` —
it is never sent to the browser and never committed (`.env` is gitignored).
If the CoinGecko API is unreachable, the app degrades to clearly-labelled
**stub data** instead of breaking, and trading is disabled on stub prices.

## How CoinGecko API is used

CoinGecko data is the core of the product — the screener and every paper
price come from it:

- **Endpoint:** `GET /coins/markets` (vs_currency=usd, order=market_cap_desc,
  24h price-change percentage), proxied through `server.js` at `/api/markets`.
  The screener universe is the **top 100** tokens by market cap (a single
  CoinGecko page), rendered 25 rows at a time with a "Show more" button so
  the rest of the page stays a short scroll away; the screener's search
  box filters that loaded set client-side by name or symbol — and also
  queries CoinGecko's own `GET /search` index (proxied at `/api/search`),
  so tokens **past the top 100** can be found and paper-bought; their
  prices load by id through the same `/api/markets` proxy (`ids=`).
- **Price book:** every successful load writes its prices into a
  per-coin price book, separate from whichever list the screener is
  showing. Held coins missing from the current view are re-priced by id
  after each load, so a position keeps a fresh, sellable price in any
  view — and a failed refresh keeps the last good list instead of
  erasing it. Positions are valued from the book (Now, unrealized P&L
  and equity all read it), and a sale pauses only when a position's
  price goes stale with no live price reachable.
- **Solana focus:** the "Solana ecosystem only" toggle re-queries the same
  endpoint with `category=solana-ecosystem`.
- **What it drives:** the screener table (price, 24h change, 24h volume,
  market cap, rank, and a **7-day sparkline** in every row, drawn from the
  `sparkline_in_7d` price series the markets request now returns),
  paper-position valuation and unrealized P&L (re-priced
  from the latest screener data), the "chasing green" habit flag
  (buying a token already up >8% in 24h), and the bought-the-top /
  sold-the-bottom flags, which read the same `sparkline_in_7d` series to
  judge an entry or exit against the token's 7-day high and low.
- **Trending surface:** `GET /search/trending` (most-searched coins and
  categories), proxied at `/api/cooking`, powers the What's Cooking panel;
  the markets list doubles as the top-gainers source that corroborates a
  trending coin's 24h move. The trending data also feeds the habit engine:
  coin specials carry their CoinGecko id, and buying a coin that is
  trending at that moment raises the herd-check flag — the panel that
  shows you the crowd also notices when you buy straight off it.
- **Rate-limit respect:** responses are cached server-side for 60 seconds;
  the UI labels cached responses.
- **Attribution:** "Market data provided by CoinGecko API" is shown next to
  the screener and in the footer, per the CoinGecko attribution guide.

## What's Cooking — how freshness is decided

The panel is a port of a standalone narrative scanner into this app. The
server fetches CoinGecko's trending surface (`/search/trending`) and keeps a
dated snapshot of what trended — one JSON file per UTC day under `data/`
(gitignored, written at runtime) recording each trending coin id and
category name with its consecutive-day streak. Every reading is diffed
against the most recent earlier snapshot, and each special gets exactly one
freshness label by a deterministic rule:

1. **"Everybody's already eating"** — the move already happened: 24h change
   ≥ +50% for a coin (≥ +15% market-cap change for a category), *or* the
   coin/category has trended for 3+ consecutive days.
2. **"Just smelling it"** — first appearance in our snapshots (and rule 1
   does not apply).
3. **"On the grill"** — everything else: seen before, streak under 3 days,
   move not yet made. Attention is building, not finished.

Up to four specials are served: the two trending categories with the
largest moves first, then trending coins in search order. If CoinGecko is
unreachable or rate-limited, the endpoint serves the last good reading
(marked stale) or a clean "kitchen's quiet" state — it never errors the
page. Responses are cached server-side for 5 minutes.

The panel is descriptive only. A special says what people are searching
for and how fresh that attention is — never that anything is worth buying.

## How Solana is used

- **Wallet connect:** the "Connect Solana Wallet" button detects an injected
  Solana provider (`window.phantom.solana` / `window.solana` — Phantom and
  other Phantom-compatible wallets).
- **Sign-message proof:** after connecting, the app asks the wallet to sign a
  human-readable login-proof message (wallet address + timestamp). No
  transaction is sent and no funds move — and the signature is actually
  **verified in the browser** against the wallet's public key (ed25519,
  RFC 8032, implemented dependency-free). A signature that doesn't check
  out is not treated as verified, and no account switches.
- **Live on-chain data:** the header carries a Solana mainnet strip —
  current slot, epoch, and throughput from the Solana RPC (proxied and
  cached by the server at `/api/solana`). It goes silent rather than
  showing placeholder numbers when the RPC is unreachable. The current
  slot also **stamps every logged trade** (with the verified wallet when
  one is connected), in the on-screen log and in both exports — the chain
  and the wallet live inside the decision log, not just the header. The
  slot is the network's height at trade time — a reading that anchors
  the entry in time, not a transaction; paper trades never touch the
  chain, and the app says so in the log's intro.
- **The wallet is the identity:** once verified, the wallet's own paper
  account loads — each wallet gets its own account, saved in this
  browser for this wallet (nothing is stored on Solana). Disconnecting
  returns to the guest account, untouched. The pubkey is remembered in
  the browser, so a refresh restores the session without re-signing.
  Connecting visibly does something: your account follows your wallet.
- **Roadmap:** the verified wallet becomes the identity for a future
  on-chain-attested decision log (log hashes anchored on Solana) and for
  linking paper-season results to a wallet.

## What was built from 1 Dec onwards

This entry was built entirely during the hackathon window (from 1 Dec):

- The UvU Trades web app itself (this repo): CoinGecko-powered screener,
  paper-position engine, decision-log trade flow, and the behavior-measured
  habit engine — nine per-trade flags (revenge trade, rapid re-entry,
  chasing green, sizing up after a win or a loss, bought the top,
  averaging down, herd check, sold the bottom, oversized position) plus
  four aggregate patterns (the disposition effect, the tilt window,
  martingale escalation, the pace break) — none of which existed before
  1 Dec.
- The **Habit Report**: a payoff card above the screener that totals the
  whole history — trades, win rate, realized P&L, habit flags by type, the
  payoff ratio (average win over average loss), turnover against the
  starting account, clean (flag-free) trades and the current clean-trade
  streak, the trade mix, plan-fidelity lines (plan coverage, results by
  stated reason, exit-plan verdicts, quick flips), all four patterns, and
  a **Habit Score** out of 100 over the last 20 opens, built from published
  per-flag deductions and printed with its full deduction list, plus the
  You vs You delta against the previous opens — with a one-click copyable
  plain-text summary.
- The What's Cooking panel: CoinGecko trending narratives with
  snapshot-diffed freshness labels, folded into the same app.

## Project layout

```
server.js          zero-dependency Node server: static hosting + CoinGecko proxy + /api/cooking
public/index.html  single-page app shell
public/app.js      screener, What's Cooking panel, paper account (localStorage), decision log, wallet connect
public/styles.css  styling
test/e2e.test.js   zero-dependency end-to-end suite (npm test)
.env.example       environment template (copy to .env)
BUILD-PLAN.md      what remains to reach the demo deadline
data/              runtime snapshots for What's Cooking (gitignored, created by the server)
```

## Notes

- Paper trading only. This is an educational tool, not financial advice.
- Never commit a real API key. `.env` is gitignored; share `.env.example` only.
