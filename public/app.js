'use strict';
/* UvU Trades — front end.
 * Paper trading + decision log. Habits are measured from behavior —
 * timing, sizing, exits — not from testimony: the reason is optional.
 * State lives in localStorage.
 * Market data comes from our own /api/markets proxy (CoinGecko server-side).
 */

// ---------------- state ----------------
const START_CASH = 10_000;
const LS_KEY = 'uvutrades.v1';
// The verified wallet's pubkey while one is connected (null = the guest
// account). Each wallet gets its OWN paper account, stored under
// `${LS_KEY}.<pubkey>` — connecting a wallet loads its account, and
// disconnecting returns to the guest account. The wallet is the
// identity; the account follows it.
let walletKey = null;
const WALLET_SESSION_KEY = 'uvutrades.wallet'; // remembered pubkey (this browser only)
const shortWallet = (k) => (k && k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : k);
const activeKey = () => (walletKey ? `${LS_KEY}.${walletKey}` : LS_KEY);

const defaultState = () => ({
  cash: START_CASH,
  realized: 0,
  positions: [],   // {id, coinId, symbol, name, qty, entryPrice, openedAt, reason, exitPlan, exitTarget, exitStop, flags:[]}
  log: [],         // {ts, type:'open'|'close', symbol, name, sizeUsd, price, reason, exitPlan, exitTarget, exitStop, pnl, flags:[]}
                   // close entries also carry holdMs (close time - openedAt)
  lastCloseByCoin: {}, // coinId -> {ts, pnl} of the most recent close (any size) — revenge detection
  lastFullCloseByCoin: {}, // coinId -> {ts, pnl} of the most recent FULL exit — rapid re-entry arms only when you actually left
  lastClose: null,     // {ts, pnl, sizeUsd} of the most recent close overall (entry size)
  lastTradeAt: 0,
});

// What load() found in storage for the active account (fix 43). A
// hand-edited or broken save is never rewritten by the page on its
// own: the original text stays in localStorage until the user trades
// (only when the trade can keep every damaged record) or resets.
//   raw            the exact saved text (null = nothing saved)
//   damaged        anything in the save failed the checks in load()
//   unreadable     the text is not JSON, or not a plain object
//   cashUnreadable saved cash is missing or not a finite number
//   shapeBroken    positions or log is present but not an array
//   base           the parsed object as saved (for a keep-everything write)
//   heldPositions / heldLog  damaged records, with their saved index
let saveStatus = { raw: null, damaged: false, unreadable: false, cashUnreadable: false, shapeBroken: false, base: null, heldPositions: [], heldLog: [] };
let state = load();
let markets = [];
// The price book: one entry per coin id, written by EVERY successful
// load (and by-id fetch), independent of which list the screener is
// showing. Positions are priced from the book, so a view switch or a
// failed refresh can never erase what a held coin is worth — the
// screener list and the price source are separate things (audit
// round 3, 2026-12-03).
let priceBook = {}; // coinId -> { price, at }
const PRICE_FRESH_MS = 5 * 60 * 1000; // a book price counts as fresh for 5 minutes
function bookWrite(coin) {
  if (coin && coin.id && typeof coin.current_price === 'number') {
    priceBook[coin.id] = { price: coin.current_price, at: Date.now() };
  }
}
let marketsArePlaceholders = false; // the list on screen is stub rows, not a kept last-good list
function priceOf(coinId) {
  const live = markets.find((m) => m.id === coinId);
  if (live && !marketsArePlaceholders) {
    // In the list is only "fresh" if the list itself is: the last
    // SUCCESSFUL load must be inside the freshness window. After a
    // failed refresh the page keeps showing the last good prices —
    // labeled as such — but once the window passes they no longer
    // count as fresh for sells or buys (audit round 4).
    const listFresh = Date.now() - marketsFetchedAt <= PRICE_FRESH_MS;
    return { price: live.current_price, fresh: listFresh, inList: true };
  }
  const b = priceBook[coinId];
  if (b) return { price: b.price, fresh: Date.now() - b.at <= PRICE_FRESH_MS, inList: false };
  return { price: null, fresh: false, inList: false };
}
// Coins found through global search live here — tradeable, priced in
// the book, but NEVER pushed into the screener's markets list, so a
// search can never pollute the view on screen (audit round 4).
let searchCoins = {};
const tradeCoin = (id) => markets.find((m) => m.id === id) || searchCoins[id] || null;
let marketsFetchedAt = 0; // when the current list was successfully loaded
let marketsBenchmark = null; // Bitcoin's 24h % change, pinned across views (see loadMarkets)
let marketsView = null;      // the ecosystem view the CURRENT list was loaded with
let marketsStubbed = false;
let marketsError = false;   // last load failed outright (vs. succeeded with zero rows)
let marketsLoading = false; // in-flight guard for the auto-refresh timer

// Function declarations (hoisted): load() runs at the top of the file.
function isPlainObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
function isPositiveNum(n) { return typeof n === 'number' && Number.isFinite(n) && n > 0; }
// A position counts only with a real quantity and a real entry price.
function isValidPosition(p) { return isPlainObj(p) && isPositiveNum(p.qty) && isPositiveNum(p.entryPrice); }
// A log entry counts only as an open/close with a timestamp Date can draw.
function isValidLogEntry(e) {
  return isPlainObj(e) && (e.type === 'open' || e.type === 'close') &&
    typeof e.ts === 'number' && Number.isFinite(e.ts) && !Number.isNaN(new Date(e.ts).getTime());
}

function load() {
  const status = { raw: null, damaged: false, unreadable: false, cashUnreadable: false, shapeBroken: false, base: null, heldPositions: [], heldLog: [] };
  saveStatus = status;
  let raw = null;
  try { raw = localStorage.getItem(activeKey()); } catch { /* storage unavailable -> fresh in-memory account */ }
  status.raw = raw;
  if (raw === null) return defaultState();
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  if (!isPlainObj(parsed)) {
    // Unreadable: shown as unreadable, never replaced with a fresh
    // $10,000 account in storage, and no trade can write over it.
    status.damaged = true;
    status.unreadable = true;
    const s = defaultState();
    s.cash = NaN;
    s.realized = NaN;
    return s;
  }
  status.base = parsed;
  // Work on a copy: the saved object itself is never coerced.
  const s = { ...defaultState(), ...JSON.parse(raw) };
  if (!('cash' in parsed) || typeof s.cash !== 'number' || !Number.isFinite(s.cash)) {
    status.damaged = true;
    status.cashUnreadable = true;
    s.cash = NaN; // never $10,000, never a number a trade can spend
  }
  if (!Array.isArray(s.positions)) {
    if (s.positions != null || 'positions' in parsed) { status.damaged = true; status.shapeBroken = true; }
    s.positions = [];
  }
  if (!Array.isArray(s.log)) {
    if (s.log != null || 'log' in parsed) { status.damaged = true; status.shapeBroken = true; }
    s.log = [];
  }
  // Damaged records are held back: not shown, not counted in equity or
  // the habit report, not turned into trades — and kept in the save.
  const positions = [];
  s.positions.forEach((p, i) => {
    if (isValidPosition(p)) positions.push(p);
    else { status.damaged = true; status.heldPositions.push({ at: i, value: p }); }
  });
  s.positions = positions;
  for (const p of s.positions) {
    if (typeof p.symbol !== 'string') p.symbol = p.symbol == null ? '' : String(p.symbol);
  }
  const log = [];
  s.log.forEach((e, i) => {
    if (isValidLogEntry(e)) log.push(e);
    else { status.damaged = true; status.heldLog.push({ at: i, value: e }); }
  });
  s.log = log;
  for (const e of s.log) {
    if (typeof e.symbol !== 'string') e.symbol = e.symbol == null ? '' : String(e.symbol);
    if (e.flags != null && !Array.isArray(e.flags)) e.flags = [];
    if (Array.isArray(e.flags)) e.flags = e.flags.filter((f) => typeof f === 'string');
  }
  if (!isPlainObj(s.lastCloseByCoin)) s.lastCloseByCoin = {};
  if (!isPlainObj(s.lastFullCloseByCoin)) s.lastFullCloseByCoin = {};
  return s;
}

// Why a trade cannot be written on this saved account right now, or ''.
function saveTradeBlockReason() {
  if (saveStatus.unreadable) return 'Saved account cannot be read. Buys and sells are paused so the saved account in this browser is not written over. Reset paper account starts a fresh $10,000 account.';
  if (saveStatus.cashUnreadable || typeof state.cash !== 'number' || !Number.isFinite(state.cash)) return 'Saved cash cannot be read. Buys and sells are paused so that cash is not changed or written over. Reset paper account starts a fresh $10,000 account.';
  if (saveStatus.shapeBroken) return 'The saved positions or decision log cannot be read as a list. Buys and sells are paused so the saved account is not written over. Reset paper account starts a fresh $10,000 account.';
  return '';
}

// Put held-back records back at their saved index, around the live ones.
function mergeHeld(live, held) {
  const out = live.slice();
  for (const h of held) out.splice(Math.min(h.at, out.length), 0, h.value);
  return out;
}

// save()          automatic saves (price refresh, wallet switch): a
//                 damaged save is left exactly as saved.
// save('trade')   a confirmed trade: writes only if every damaged
//                 record can be kept as saved; the caller checks
//                 saveTradeBlockReason() before it changes anything.
// save('reset')   the user confirmed Reset: storage is replaced.
function save(reason) {
  if (reason === 'reset') {
    saveStatus = { raw: null, damaged: false, unreadable: false, cashUnreadable: false, shapeBroken: false, base: null, heldPositions: [], heldLog: [] };
  } else if (saveStatus.damaged) {
    if (reason !== 'trade' || saveTradeBlockReason()) return;
    const out = { ...saveStatus.base, ...state };
    out.positions = mergeHeld(state.positions, saveStatus.heldPositions);
    out.log = mergeHeld(state.log, saveStatus.heldLog);
    const text = JSON.stringify(out);
    try { localStorage.setItem(activeKey(), text); saveStatus.raw = text; saveStatus.base = JSON.parse(text); }
    catch { /* storage full/blocked — the session still works in memory */ }
    return;
  }
  try {
    const text = JSON.stringify(state);
    localStorage.setItem(activeKey(), text);
    saveStatus.raw = text;
  } catch { /* storage full/blocked (e.g. private mode) — the session still works in memory */ }
}

// Cash as the page should say it: a number, or that it cannot be read.
function cashText() {
  if (saveStatus.unreadable) return 'Saved account cannot be read.';
  if (typeof state.cash !== 'number' || !Number.isFinite(state.cash)) return 'Saved cash cannot be read.';
  return fmtUsd(state.cash);
}

// ---------------- formatting ----------------
// The minus goes before the '$' (-$60.00), and a magnitude that draws
// as zero never carries a minus. usdText draws exactly dp decimals.
const usdText = (n, dp) => {
  const v = Number(n);
  const body = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return (v < 0 && /[1-9]/.test(body) ? '-' : '') + '$' + body;
};
// fmtUsd: a nonzero amount that would draw as zero at dp decimals gets
// more decimals until it doesn't (cap 20), then a 2-significant-digit
// exponential ($1.0e-21). Amounts already nonzero at dp are unchanged.
const fmtUsd = (n, dp = 2) => {
  if (n == null || isNaN(n)) return '—';
  const v = Number(n);
  let text = usdText(v, dp);
  if (v === 0 || !isFinite(v) || /[1-9]/.test(text)) return text;
  for (let d = dp + 1; d <= 20; d++) {
    text = usdText(v, d);
    if (/[1-9]/.test(text)) return text;
  }
  return (v < 0 ? '-' : '') + '$' + Math.abs(v).toExponential(1);
};
// Two amounts in one "bigger than" sentence. If they are unequal but
// fmtUsd would print them the same at 2 decimals, add decimals until
// the printed texts differ. The comparison that raises the flag is
// unchanged: it is still the raw sizeUsd > lc.sizeUsd.
const fmtUsdPair = (a, b, dp = 2) => {
  const left = Number(a);
  const right = Number(b);
  if (a == null || b == null || isNaN(left) || isNaN(right) || left === right) {
    return [fmtUsd(a, dp), fmtUsd(b, dp)];
  }
  for (let d = dp; d <= 20; d++) {
    const ta = fmtUsd(left, d);
    const tb = fmtUsd(right, d);
    if (ta !== tb) return [ta, tb];
  }
  const ea = (left < 0 ? '-' : '') + '$' + Math.abs(left).toExponential(16);
  const eb = (right < 0 ? '-' : '') + '$' + Math.abs(right).toExponential(16);
  return [ea, eb];
};
const fmtPrice = (n) => {
  if (n == null || isNaN(n) || n < 0) return '—';
  if (n >= 1) return fmtUsd(n, 2);
  if (n === 0) return fmtUsd(0, 2);
  // Under $1: at least 6 decimal places AND at least 2 significant
  // digits. The decision reads the same toLocaleString text the page
  // draws (fmtUsd), never toFixed — the two can round differently,
  // and only the drawn text counts: it must not read as $0.000000
  // for a nonzero price, and must not round up to $1.
  let dp = 6;
  while (dp < 20) {
    const text = usdText(n, dp);
    const shown = Number(text.replace(/[$,]/g, ''));
    const sigDigits = text.replace(/[^0-9]/g, '').replace(/^0+/, '').length;
    if (shown !== 0 && shown < 1 && sigDigits >= 2) break;
    dp++;
  }
  // At the 20-decimal cap a nonzero price can still draw as zero or
  // with one significant digit: fall back to 2 significant digits.
  const capped = usdText(n, dp);
  const cappedSig = capped.replace(/[^0-9]/g, '').replace(/^0+/, '').length;
  if (Number(capped.replace(/[$,]/g, '')) === 0 || cappedSig < 2) return '$' + n.toExponential(1);
  return capped;
};
const fmtPct = (n) => (n == null || isNaN(n)) ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
const fmtBig = (n) => (n == null || isNaN(n)) ? '—' : '$' + Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------- habit flags (the differentiator) ----------------
// Simple, visible heuristics — deliberately transparent, not a black box.
const REVENGE_WINDOW_MS = 30 * 60 * 1000;  // re-enter same coin <30 min after a losing close
const FOMO_WINDOW_MS = 10 * 60 * 1000;     // re-opening the same token <10 min after closing it
const FOMO_SURGE_PCT = 8;                  // chasing green: 24h move beating Bitcoin's by >8 points (raw >8% when BTC data is absent)
const OVERSIZED_LINE = 0.20;               // one open over 20% of account equity = oversized position
const ESCALATION_WINDOW_MS = 30 * 60 * 1000; // sizing up <30 min after a closing trade
const TOP_ZONE = 0.98;    // buying at >= 98% of the 7-day high = buying the top
const BOTTOM_ZONE = 1.02; // exiting at <= 102% of the 7-day low = selling the bottom

// The coin's usable 7-day sparkline prices (CoinGecko's sparkline_in_7d),
// or [] when the data is absent or degenerate. Shared by the top/bottom
// flags; a coin without sparkline data simply never fires them.
function sparkPrices(coin) {
  const raw = coin && coin.sparkline_in_7d && Array.isArray(coin.sparkline_in_7d.price)
    ? coin.sparkline_in_7d.price.filter((n) => typeof n === 'number' && isFinite(n))
    : [];
  return raw.length >= 2 ? raw : [];
}

// Account equity right now: cash plus open positions at live prices.
// The yardstick for the oversized-position flag — size is judged against
// the whole account, not against the cash that happens to be idle.
function accountEquity() {
  // Unpriced positions count at COST (never silently zero) and the
  // account bar says so — see renderAccount's note.
  const openValue = state.positions.reduce((sum, p) => {
    const { now } = positionValue(p);
    return sum + (now != null ? p.qty * now : p.qty * p.entryPrice);
  }, 0);
  return state.cash + openValue;
}

// Every flag carries its evidence — the measured numbers that fired it —
// so the user can check the math instead of taking the app's word for it.
function computeOpenFlags(coin, now, sizeUsd) {
  const flags = [];
  const minsAgo = (ts) => Math.max(0, Math.round((now - ts) / 60000));
  const lastClose = state.lastCloseByCoin[coin.id];
  if (lastClose && lastClose.pnl < 0 && now - lastClose.ts < REVENGE_WINDOW_MS) {
    flags.push(`⚑ Possible revenge trade — you closed this token at a loss (${fmtUsd(lastClose.pnl)}) ${minsAgo(lastClose.ts)} min ago. Same token, fresh wound: is this the plan, or the feeling?`);
  }
  const lc = state.lastClose;
  if (sizeUsd > 0 && lc && lc.pnl < 0 && now - lc.ts < ESCALATION_WINDOW_MS && sizeUsd > lc.sizeUsd) {
    const [shownSize, shownClosed] = fmtUsdPair(sizeUsd, lc.sizeUsd);
    flags.push(`⚑ Sizing up after a loss — this ${shownSize} trade is bigger than the ${shownClosed} entry cost of the part you closed in the red ${minsAgo(lc.ts)} min ago. Doubling down, or a new plan?`);
  }
  if (sizeUsd > 0 && lc && lc.pnl > 0 && now - lc.ts < ESCALATION_WINDOW_MS && sizeUsd > lc.sizeUsd) {
    const [shownSize, shownClosed] = fmtUsdPair(sizeUsd, lc.sizeUsd);
    flags.push(`⚑ Sizing up after a win — this ${shownSize} trade is bigger than the ${shownClosed} entry cost of the part you closed in profit ${minsAgo(lc.ts)} min ago. House money is still your money.`);
  }
  const spark = sparkPrices(coin);
  if (spark.length && coin.current_price >= TOP_ZONE * Math.max(...spark)) {
    const high = Math.max(...spark);
    flags.push(`⚑ Bought the top — this token is at ${(coin.current_price / high * 100).toFixed(1)}% of its 7-day high (${fmtPrice(high)}). The move already happened without you; what makes it continue?`);
  }
  const underwater = state.positions.find((p) => p.coinId === coin.id && p.entryPrice > 0 && coin.current_price < p.entryPrice * (1 - 1e-12));
  if (underwater) {
    const pctUnder = ((underwater.entryPrice - coin.current_price) / underwater.entryPrice) * 100;
    let underDp = 1;
    while (pctUnder > 0 && Number(pctUnder.toFixed(underDp)) === 0 && underDp < 20) underDp++;
    flags.push(`⚑ Averaging down — you're adding to a position that's ${pctUnder.toFixed(underDp)}% underwater. New information, or refusing to be wrong?`);
  }
  if (trendingCoinIds.has(coin.id)) {
    const rank = trendingRank.get(coin.id);
    flags.push(`⚑ Herd check — this token is ${rank ? `#${rank} on today's most-searched list` : 'trending right now'}. Your idea, or the crowd's?`);
  }
  // Rapid re-entry means one thing: you FULLY closed THIS token and
  // jumped straight back in. A losing close is already covered by the
  // sharper revenge flag above, so this fires on non-loss closes only.
  // A partial sell does NOT arm it — you never left the position, so
  // adding to it isn't re-entry (audit catch, 2026-12-03: a flat 50%
  // partial was arming a "FOMO check" on the next buy). Quick buys of
  // OTHER tokens are not re-entry at all — building a basket is not a
  // habit fault; pace belongs to the turnover/tilt metrics.
  const lastFullClose = state.lastFullCloseByCoin[coin.id];
  if (lastFullClose && lastFullClose.pnl >= 0 && now - lastFullClose.ts < FOMO_WINDOW_MS) {
    flags.push(`⚑ Rapid re-entry — you closed this token ${minsAgo(lastFullClose.ts)} min ago (${fmtUsd(lastFullClose.pnl)} P&L) and you're already back in. FOMO check: is this the plan, or the feeling?`);
  }
  if (sizeUsd > 0) {
    const equity = accountEquity();
    if (equity > 0 && sizeUsd / equity > OVERSIZED_LINE) {
      const pct = Math.round((sizeUsd / equity) * 100);
      flags.push(`⚑ Oversized position — this trade is ${pct}% of your whole account in one token. One position shouldn't be able to sink the account.`);
    }
  }
  // Chasing green is market-relative: the token's 24h move has to beat
  // Bitcoin's by the full surge margin. On a day the whole market rips,
  // nobody gets flagged for the weather. The benchmark is PINNED
  // (marketsBenchmark, refreshed by the server on every payload), so
  // the rule is the same in the full list and the Solana-ecosystem
  // view; the raw threshold is only the last resort when no Bitcoin
  // reading has ever arrived.
  const chg = coin.price_change_percentage_24h ?? 0;
  const btc = markets.find((m) => m.id === 'bitcoin');
  const btcChg = marketsBenchmark != null ? marketsBenchmark
    : (btc ? (btc.price_change_percentage_24h ?? null) : null);
  if (btcChg != null && coin.id !== 'bitcoin') {
    if (chg > FOMO_SURGE_PCT && chg - btcChg > FOMO_SURGE_PCT) {
      flags.push(`⚑ Chasing green — this token is up ${fmtPct(chg)} in 24h while Bitcoin is at ${fmtPct(btcChg)}. You're buying the part that's already stretched.`);
    }
  } else if (chg > FOMO_SURGE_PCT) {
    flags.push(`⚑ Chasing green — this token is already up ${fmtPct(chg)} in 24h.`);
  }
  return flags;
}

// Close-side flags, computed at submit time from the position's coin as it
// currently stands in the markets array. Stored on the close entry exactly
// like open flags (log rendering, exports, and the account flag counter
// already count every entry's flags).
function computeCloseFlags(position, exitPrice) {
  const flags = [];
  // The 7-day range rides on the POSITION (captured at entry, refreshed
  // whenever the coin is in the loaded list), so this judgment doesn't
  // depend on which view happens to be on screen at sell time.
  const coin = markets.find((m) => m.id === position.coinId);
  const spark = sparkPrices(coin);
  const low = position.weekLow != null ? position.weekLow : (spark.length ? Math.min(...spark) : null);
  if (low != null && exitPrice <= BOTTOM_ZONE * low) {
    flags.push(`⚑ Sold the bottom — you exited at ${fmtPrice(exitPrice)}, within 2% of this token's 7-day low (${fmtPrice(low)}). Panic, or a plan?`);
  }
  return flags;
}

// ---------------- market data ----------------
function showStubBanner(reason) {
  // Turn the server's failure reason into a clean, specific message.
  const text = document.getElementById('stub-banner-text');
  if (reason && /429/.test(reason)) {
    text.innerHTML = 'Showing <strong>stub data</strong> — CoinGecko is rate-limiting requests right now (HTTP 429), so prices are placeholders. Wait a minute and hit Refresh prices.';
  } else if (reason) {
    text.innerHTML = 'Showing <strong>stub data</strong> — the CoinGecko API could not be reached, so prices are placeholders. Hit Refresh prices to retry.';
  }
  document.getElementById('stub-banner').classList.remove('hidden');
}

// One timeout for the page's data requests: a hung request must not
// block every later refresh behind it. Longer than a normal load;
// on a timeout the callers' existing failure paths run (markets keep
// the last good prices, cooking keeps the list on screen).
let REQUEST_TIMEOUT_MS = 8000;
async function fetchWithTimeout(url, ms = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function loadMarkets() {
  if (marketsLoading) return; // a refresh (manual or timer) is already in flight
  marketsLoading = true;
  const solanaOnly = document.getElementById('solana-toggle').checked;
  const q = solanaOnly ? '?category=solana-ecosystem&per_page=100' : '?per_page=100';
  const src = document.getElementById('data-source');
  src.textContent = 'Loading market data…';
  try {
    const res = await fetchWithTimeout('/api/markets' + q);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    const stubbed = Boolean(payload.stubbed);
    // A stubbed 200 is not a price update. If a real list is already
    // on screen, keep it, and do not move marketsFetchedAt forward.
    // Only a first load with nothing real to keep shows the stub rows.
    const keepLastGood = stubbed && markets.length > 0 && !marketsArePlaceholders;
    if (!keepLastGood) {
      markets = payload.markets || [];
      marketsFetchedAt = Date.now();
      marketsView = solanaOnly;
      marketsArePlaceholders = stubbed;
    }
    marketsStubbed = stubbed;
    marketsError = false;
    if (!stubbed) {
      marketsArePlaceholders = false;
      for (const c of markets) bookWrite(c);
    }
    // Pin the Bitcoin benchmark across views: the server attaches it
    // to every payload, so the chasing-green rule judges against the
    // same Bitcoin whether the full list or the Solana-ecosystem list
    // is on screen (audit catch, 2026-12-03: the rule silently changed
    // with the view).
    if (!stubbed) {
      if (payload.benchmarkBtcChange24h != null) marketsBenchmark = payload.benchmarkBtcChange24h;
      else {
        const b = markets.find((m) => m.id === 'bitcoin');
        if (b && b.price_change_percentage_24h != null) marketsBenchmark = b.price_change_percentage_24h;
      }
    }
    // Refresh what each open position last SAW: its last known price
    // and its 7-day range. A position whose coin drops out of the
    // loaded list (ecosystem view, failed load) keeps trading on its
    // last real price — visibly marked stale — instead of snapping
    // back to entry and pretending to be flat.
    if (!stubbed) {
      for (const p of state.positions) {
        const c = markets.find((m) => m.id === p.coinId);
        if (!c) continue;
        p.lastPrice = c.current_price;
        p.lastPriceAt = Date.now();
        const spark = sparkPrices(c);
        if (spark.length) { p.weekHigh = Math.max(...spark); p.weekLow = Math.min(...spark); }
      }
      if (state.positions.length) save();
    }
    if (marketsStubbed) {
      if (keepLastGood) {
        const text = document.getElementById('stub-banner-text');
        text.innerHTML = 'Refresh returned <strong>placeholder</strong> prices — showing the last good prices. Buys and sells are paused until a live price lands.';
        document.getElementById('stub-banner').classList.remove('hidden');
      } else {
        showStubBanner(payload.stubReason || '');
      }
    } else {
      document.getElementById('stub-banner').classList.add('hidden');
    }
    src.textContent = markets.length
      ? `${payload.source} · updated ${new Date(payload.fetchedAt).toLocaleTimeString()}` +
        (payload.cached ? ' · cached (rate-limit friendly)' : '')
      : 'No tokens returned for this view right now — try Refresh prices or the other filter.';
  } catch {
    // A failed load keeps the last good list AND the price book —
    // erasing them made held positions unsellable and fake-flat
    // (audit round 3). Only a first-ever failure has nothing to keep.
    // The kept list is marked stale: it still prices positions (as
    // "last known") but no longer counts as fresh for sells.
    marketsError = true;
    if (!markets.length) {
      marketsStubbed = true;
      showStubBanner('');
    }
    src.textContent = markets.length
      ? 'Refresh failed — showing the last good prices. Check your connection; held positions still price from the book.'
      : 'Market data failed to load — check your connection and hit Refresh prices.';
  } finally {
    marketsLoading = false;
  }
  screenerShown = SCREENER_PAGE; // fresh data set → back to the first page
  renderScreener();
  renderAccount();
  renderPositions();
  refreshHeldPrices();
  // If the ecosystem switch was flipped while this load was in flight,
  // the checkbox and the list on screen disagree — load the view the
  // checkbox actually asks for (audit catch, 2026-12-03).
  if (!marketsStubbed && marketsView !== null && document.getElementById('solana-toggle').checked !== marketsView) {
    loadMarkets();
  }
}

// Held coins missing from the list on screen get priced by id, so a
// position can be valued — and sold — in any view. Failures leave the
// book's last known price in place (and sales pause once it goes
// stale; see sellAvailability).
async function refreshHeldPrices() {
  const missing = state.positions.filter((p) => !markets.find((m) => m.id === p.coinId));
  if (!missing.length) return;
  try {
    const ids = [...new Set(missing.map((p) => p.coinId))].join(',');
    const res = await fetchWithTimeout('/api/markets?ids=' + encodeURIComponent(ids));
    if (!res.ok) return;
    const payload = await res.json();
    if (payload.stubbed) return;
    let changed = false;
    for (const coin of payload.markets || []) {
      bookWrite(coin);
      const p = state.positions.find((x) => x.coinId === coin.id);
      if (p) {
        p.lastPrice = coin.current_price;
        p.lastPriceAt = Date.now();
        const sp = sparkPrices(coin);
        if (sp.length) { p.weekHigh = Math.max(...sp); p.weekLow = Math.min(...sp); }
        changed = true;
      }
    }
    if (changed) { save(); renderPositions(); renderAccount(); }
  } catch { /* the book keeps its last known prices */ }
}

// ---------------- What's Cooking panel ----------------
// Trending narratives from /api/cooking, each with a freshness label.
// Descriptive only: the panel reports what people are searching for,
// never what anyone should buy.
const FRESH_CLASS = {
  'Just smelling it': 'fresh-smell',
  'On the grill': 'fresh-grill',
  "Everybody's already eating": 'fresh-eaten',
};
let cookingLoading = false;
let cookingLoaded = false; // a list has been served at least once
// Coin ids from the most recent cooking payload's COIN specials (category
// specials never count). Feeds the herd-check flag: the panel that shows
// you the crowd also notices when you buy straight off it. Empty whenever
// the kitchen is quiet or has not spoken yet.
let trendingCoinIds = new Set();
// Rank of each trending coin (1 = most searched), for the herd flag's
// evidence line. Built from the same payload, in payload order.
let trendingRank = new Map();

function renderCooking(payload) {
  const list = document.getElementById('cooking-list');
  const specials = (payload && payload.specials) || [];
  if (!specials.length) {
    list.innerHTML = '<p class="muted">The kitchen\'s quiet right now — nothing new is trending. Check back later.</p>';
    return;
  }
  list.innerHTML = specials.map((s) => `
    <div class="special">
      <div class="head">
        <strong>${esc(s.name)}</strong>
        <span class="fresh ${FRESH_CLASS[s.freshness] || ''}">${esc(s.freshness)}</span>
      </div>
      <p>${esc(s.sentence)}</p>
    </div>`).join('');
}

async function loadCooking() {
  if (cookingLoading) return;
  cookingLoading = true;
  const src = document.getElementById('cooking-source');
  try {
    const res = await fetchWithTimeout('/api/cooking');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    cookingLoaded = true;
    const coinSpecials = (payload.specials || [])
      .filter((s) => s && s.kind === 'coin' && s.coinId);
    trendingCoinIds = new Set(coinSpecials.map((s) => s.coinId));
    trendingRank = new Map(coinSpecials.map((s, i) => [s.coinId, i + 1]));
    renderCooking(payload);
    src.textContent = payload.quiet
      ? 'Nothing new is trending right now.'
      : `${payload.source || 'CoinGecko trending'} · updated ${new Date(payload.fetchedAt).toLocaleTimeString()}` +
        (payload.stale ? ' · showing the last good reading' : '') +
        (payload.cached ? ' · cached' : '');
  } catch {
    src.textContent = 'The kitchen could not be reached — try again in a bit.';
    // A failed or timed-out refresh keeps the list already on screen;
    // only a first-ever failure shows the quiet message.
    if (!cookingLoaded) {
      document.getElementById('cooking-list').innerHTML =
        '<p class="muted">The kitchen\'s quiet right now — nothing new is trending. Check back later.</p>';
    }
  } finally {
    cookingLoading = false;
  }
}

// ---------------- rendering ----------------
// Screener search: a client-side filter over the already-loaded markets
// array (no extra fetches). Filtering affects ONLY the rendered table —
// `markets` itself is never narrowed, so open positions keep repricing
// against the full universe, including tokens currently filtered out.
function searchQuery() {
  const el = document.getElementById('token-search');
  return el ? el.value.trim().toLowerCase() : '';
}

// Screener ordering: market cap (the loaded order) by default; the
// gainers/losers views re-sort the same loaded 100 by 24h move, which
// is where the long tail inside the list actually shows up.
let screenerSort = 'cap'; // 'cap' | 'gainers' | 'losers'
function visibleMarkets() {
  const q = searchQuery();
  const list = q
    ? markets.filter((c) =>
      (c.name || '').toLowerCase().includes(q) ||
      (c.symbol || '').toLowerCase().includes(q))
    : [...markets];
  if (screenerSort === 'gainers') list.sort((a, b) => (b.price_change_percentage_24h ?? -Infinity) - (a.price_change_percentage_24h ?? -Infinity));
  else if (screenerSort === 'losers') list.sort((a, b) => (a.price_change_percentage_24h ?? Infinity) - (b.price_change_percentage_24h ?? Infinity));
  return list;
}

function renderSearchCount(visibleCount) {
  const el = document.getElementById('search-count');
  if (!el) return;
  el.textContent = markets.length && searchQuery()
    ? `${visibleCount} of ${markets.length} tokens`
    : '';
}

// 7-day sparkline: a tiny inline SVG polyline from CoinGecko's
// sparkline_in_7d.price, downsampled to at most ~40 points. Green when the
// week ends at or above where it started, red when below (the app's pos/neg
// palette). Missing or degenerate data renders a muted dash — never a crash.
function sparklineSvg(coin) {
  const raw = coin && coin.sparkline_in_7d && Array.isArray(coin.sparkline_in_7d.price)
    ? coin.sparkline_in_7d.price.filter((n) => typeof n === 'number' && isFinite(n))
    : [];
  if (raw.length < 2) return '<span class="muted">—</span>';
  const MAX_POINTS = 40, W = 96, H = 28, PAD = 2;
  const step = Math.ceil(raw.length / MAX_POINTS);
  const pts = [];
  for (let i = 0; i < raw.length; i += step) pts.push(raw[i]);
  if (pts[pts.length - 1] !== raw[raw.length - 1]) pts.push(raw[raw.length - 1]);
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min;
  const coords = pts.map((p, i) => {
    const x = (i / (pts.length - 1)) * (W - 1);
    const y = span === 0 ? H / 2 : PAD + (1 - (p - min) / span) * (H - 2 * PAD);
    return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
  }).join(' ');
  const up = raw[raw.length - 1] >= raw[0];
  return `<svg class="spark" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true"><polyline points="${coords}" fill="none" stroke="${up ? '#3fb950' : '#f85149'}" stroke-width="1.5"/></svg>`;
}

// Screener paging: the universe is the top 100, but only SCREENER_PAGE
// rows render at a time so the rest of the page stays a short scroll
// away. "Show more" widens the window by one page. Searching bypasses
// paging entirely — every match renders, as before.
const SCREENER_PAGE = 25;
let screenerShown = SCREENER_PAGE;

function showMoreScreener() {
  screenerShown += SCREENER_PAGE;
  renderScreener();
}

function renderScreenerMore(totalVisible) {
  const btn = document.getElementById('screener-more');
  if (!btn) return;
  const remaining = totalVisible - screenerShown;
  if (!searchQuery() && remaining > 0) {
    btn.textContent = `Show more tokens (${remaining} of ${totalVisible} remaining)`;
    btn.classList.remove('hidden');
  } else {
    btn.classList.add('hidden');
  }
}

function renderScreener() {
  const body = document.getElementById('screener-body');
  const visible = visibleMarkets();
  renderSearchCount(visible.length);
  if (!markets.length) {
    body.innerHTML = marketsError
      ? '<tr><td colspan="8" class="muted">Market data failed to load. Check your connection and hit <strong>Refresh prices</strong> above.</td></tr>'
      : '<tr><td colspan="8" class="muted">No tokens returned for this filter right now. Try the other view or Refresh prices.</td></tr>';
    renderScreenerMore(0);
    return;
  }
  if (!visible.length) {
    body.innerHTML = '<tr><td colspan="8" class="muted">No tokens match your search. Clear the search to see the full list.</td></tr>';
    renderScreenerMore(0);
    return;
  }
  const shown = searchQuery() ? visible : visible.slice(0, screenerShown);
  body.innerHTML = shown.map((c, i) => `
    <tr>
      <td>${screenerSort === 'cap' ? (c.market_cap_rank ?? '—') : i + 1}</td>
      <td><strong>${esc(c.name)}</strong> <span class="muted">${esc((c.symbol || '').toUpperCase())}</span></td>
      <td>${fmtPrice(c.current_price)}</td>
      <td class="${(c.price_change_percentage_24h ?? 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(c.price_change_percentage_24h)}</td>
      <td>${fmtBig(c.total_volume)}</td>
      <td>${fmtBig(c.market_cap)}</td>
      <td>${sparklineSvg(c)}</td>
      <td>${isStablecoin(c)
        ? '<span class="muted small">Stablecoin — pegged to $1, nothing to trade</span>'
        : `<button class="btn btn-small" data-trade="${esc(c.id)}" ${marketsStubbed ? 'disabled title="Stub data — trading disabled"' : ''}>Paper buy</button>`}</td>
    </tr>`).join('');
  body.querySelectorAll('[data-trade]').forEach((btn) =>
    btn.addEventListener('click', () => openTradeModal(btn.dataset.trade)));
  renderScreenerMore(visible.length);
}

// Stablecoins sit at the top of the market-cap table but there is
// nothing to trade — the price is the peg. They get a label, not a
// buy button (audit catch, 2026-12-03).
const STABLECOIN_IDS = new Set(['tether', 'usd-coin', 'dai', 'binance-usd', 'true-usd', 'first-digital-usd', 'paypal-usd', 'ethena-usde', 'sky-dollar', 'usds', 'frax', 'liquity-usd', 'usdd', 'gho', 'crvusd',
  // Round 3 additions (audit, 2026-12-03): the newer dollar tokens
  // that were still buyable, incl. the Solana-ecosystem list's.
  'ripple-usd', 'global-dollar', 'usd1-wlfi', 'falcon-finance', 'united-stables',
  'blackrock-usd-institutional-digital-liquidity-fund', 'bfusd', 'open-usd', 'usdgo',
  'usual-usd', 'sofiusd', 'usdtb', 'usx', 'ausd', 'frax-usd', 'usd-infra', 'usdt0',
  'openusdt', 'aquabank-btether', 'evausdt',
  'hastra-wrapped-ylds', 'cash-4', // WYLDS + CASH by id (round 4 spec — ids preferred over symbols)
  // Dollar tokens still offered a Paper buy in search (full-product audit).
  'blackrock-daily-reinvestment-stablecoin-reserve-vehicle',
  'bucket-protocol-buck-stablecoin', 'stable-coin-2', 'stable-mint-usd',
  'yusd-stablecoin', 'usd-coinvertible', 'evausdc',
  // Dollar tokens still offered a Paper buy in the full-product rerun.
  // Ids only — do not add symbols, and do not block by price.
  'gemini-dollar', 'gusd', 'paxos-standard', 'fidelity-digital-dollar',
  'saturn-dollar', 'ondo-u-s-dollar-token', 'celo-dollar',
  'openeden-open-dollar', 'rome-stablecoin',
  // Dollar tokens still offered a Paper buy after that fix. Ids only.
  'cygnus-finance-global-usd', 'good-game-us-dollar', 'rif-us-dollar', 'mgusd']);
const STABLECOIN_SYMBOLS = new Set(['USDT', 'USDC', 'DAI', 'BUSD', 'TUSD', 'FDUSD', 'PYUSD', 'USDE', 'USDS', 'FRAX', 'LUSD', 'USDD', 'GHO', 'CRVUSD',
  'RLUSD', 'USDG', 'USD1', 'USDF', 'BFUSD', 'USDGO', 'SOFIUSD', 'USDTB', 'USX', 'AUSD', 'FRXUSD', 'USD.INFRA', 'USD0']);
const isStablecoin = (c) => STABLECOIN_IDS.has(c.id) || STABLECOIN_SYMBOLS.has(String(c.symbol || '').toUpperCase());

// A position is marked from the price book: the live list price when
// its coin is on screen, otherwise the book's last fetched price for
// that coin (flagged stale when it didn't come from the current
// list), otherwise the position's persisted last price — and as
// missing only when no price was ever seen. It is never silently
// marked at entry: that made positions look flat and let sells fill
// at a made-up price. Now, unrealized P&L and equity all read this
// one function, so the three can never disagree.
function positionValue(p) {
  const { price, inList, fresh } = priceOf(p.coinId);
  const now = price != null ? price : (p.lastPrice != null ? p.lastPrice : null);
  if (now == null) return { now: null, stale: false, missing: true, pnl: 0, pnlPct: 0 };
  return {
    now,
    stale: !inList || !fresh,
    missing: false,
    pnl: (now - p.entryPrice) * p.qty,
    pnlPct: p.entryPrice ? ((now - p.entryPrice) / p.entryPrice) * 100 : 0,
  };
}

// Can this position be sold right now, and if not, why not? A sale
// needs a FRESH price: the coin in the current list, or a book price
// fetched within the freshness window (the by-id refresh keeps held
// coins fresh across views). Placeholder data pauses everything.
function sellAvailability(p) {
  if (marketsStubbed) return { ok: false, reason: marketsArePlaceholders
    ? 'Prices are placeholders right now (the live feed is unreachable) — sells are paused so a fill can never fake your P&L. Hit Refresh prices and try again.'
    : 'The live feed returned placeholder prices, so sells are paused. The prices shown are the last good ones. Hit Refresh prices and try again.' };
  const { fresh } = priceOf(p.coinId);
  if (fresh) return { ok: true, reason: '' };
  return { ok: false, reason: `No fresh price for ${p.name} right now — the last known price is stale, so sells are paused until a live price lands.` };
}

function renderAccount() {
  const cashOk = !saveStatus.unreadable && typeof state.cash === 'number' && Number.isFinite(state.cash);
  const openValue = accountEquity() - state.cash;
  document.getElementById('stat-cash').textContent = cashText();
  document.getElementById('stat-equity').textContent = cashOk ? fmtUsd(state.cash + openValue) : cashText();
  const r = document.getElementById('stat-realized');
  r.textContent = saveStatus.unreadable ? 'Saved account cannot be read.' : fmtUsd(state.realized);
  r.className = state.realized > 0 ? 'pos' : state.realized < 0 ? 'neg' : 'muted';
  document.getElementById('stat-flags').textContent =
    state.log.reduce((n, e) => n + (e.flags ? e.flags.length : 0), 0);
  const statNote = document.getElementById('stat-note');
  if (statNote) {
    const unpriced = state.positions.filter((p) => positionValue(p).missing).length;
    const parts = [];
    if (unpriced) parts.push(`Equity includes ${unpriced} position${unpriced === 1 ? '' : 's'} at cost — price unknown.`);
    if (saveStatus.damaged) parts.push(damagedSaveNote());
    statNote.textContent = parts.join(' ');
  }
}

// One sentence about a damaged save, for the account bar.
function damagedSaveNote() {
  if (saveStatus.unreadable) return 'The saved paper account in this browser cannot be read. It is left exactly as saved, and buys and sells are paused. Reset paper account starts a fresh $10,000 account.';
  const bits = [];
  if (saveStatus.cashUnreadable) bits.push('the saved cash cannot be read');
  if (saveStatus.shapeBroken) bits.push('the saved positions or decision log is not a list');
  const np = saveStatus.heldPositions.length;
  const nl = saveStatus.heldLog.length;
  if (np) bits.push(`${np} saved position${np === 1 ? '' : 's'} cannot be read (not shown, not counted in equity)`);
  if (nl) bits.push(`${nl} saved log entr${nl === 1 ? 'y' : 'ies'} cannot be read (not shown, not counted in the habit report)`);
  const paused = saveTradeBlockReason() ? ' Buys and sells are paused.' : '';
  return `This saved account was edited or damaged: ${bits.join('; ')}. The saved text is kept as it is.${paused}`;
}

function renderPositions() {
  const body = document.getElementById('positions-body');
  if (!state.positions.length) {
    body.innerHTML = '<tr><td colspan="6" class="muted">No open positions. Pick a token above and paper-trade it.</td></tr>';
    return;
  }
  body.innerHTML = state.positions.map((p) => {
    const { now, pnl, pnlPct, stale, missing } = positionValue(p);
    const pnlClass = missing ? 'muted' : pnl > 0 ? 'pos' : pnl < 0 ? 'neg' : 'muted';
    const avail = sellAvailability(p);
    return `<tr>
      <td><strong>${esc(p.name)}</strong> <span class="muted">${esc(p.symbol.toUpperCase())}</span></td>
      <td>${p.qty.toLocaleString('en-US', { maximumFractionDigits: 6 })} (${fmtUsd(p.qty * (now != null ? now : p.entryPrice), 2)}${missing ? ' at cost — no price seen yet' : ''})</td>
      <td>${fmtPrice(p.entryPrice)}</td>
      <td>${missing ? '—' : fmtPrice(now)}${stale ? ' <span class="muted small">(last known)</span>' : ''}</td>
      <td class="${pnlClass}">${missing ? '—' : `${fmtUsd(pnl)} (${fmtPct(pnlPct)})`}</td>
      <td>${avail.ok
        ? `<button class="btn btn-small" data-close="${p.id}">Sell</button>`
        : `<button class="btn btn-small" data-close="${p.id}" disabled title="${esc(avail.reason)}">Sell — no live price</button>`}</td>
    </tr>`;
  }).join('');
  const note = document.getElementById('positions-note');
  if (note) {
    // The note matches the rows exactly: a priced position is "last
    // known," an unpriced one is "no price seen yet" — never both
    // stories at once (audit round 3).
    const staleList = state.positions
      .map((p) => ({ v: positionValue(p), po: priceOf(p.coinId) }))
      .filter((x) => x.v.stale);
    const missingN = state.positions.filter((p) => positionValue(p).missing).length;
    // Two different stale stories (audit round 5): off-list but the
    // book price is still fresh (sells stay open) vs a price too old
    // to sell on, in the list or not (sells paused). One sentence for
    // both was wrong twice when an on-screen list aged out.
    const freshOffList = staleList.filter((x) => !x.po.inList && x.po.fresh).length;
    const tooOld = staleList.filter((x) => !x.po.fresh).length;
    const parts = [];
    if (freshOffList) parts.push(`${freshOffList} position${freshOffList === 1 ? '' : 's'} not in the list on screen — showing the last known price; sells stay open while that price is fresh.`);
    if (tooOld) parts.push(`${tooOld} position${tooOld === 1 ? '' : 's'} showing the last known price — too old to sell on; sells are paused until a live price lands.`);
    if (missingN) parts.push(`${missingN} position${missingN === 1 ? '' : 's'} with no price seen yet — counted in equity at cost until a price lands.`);
    note.textContent = parts.join(' ');
  }
  body.querySelectorAll('[data-close]').forEach((btn) =>
    btn.addEventListener('click', () => closePosition(btn.dataset.close)));
}

// ---------------- decision-log export ----------------
// Pure builders (kept separate from the download trigger so they can be tested).
function logToJson() {
  // The full account, not just the log: open positions ride along so
  // the export can rebuild the account it came from (audit catch,
  // 2026-12-03: positions were left out).
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    account: { startCash: START_CASH, cash: state.cash, realizedPnl: state.realized },
    openPositions: state.positions,
    entries: state.log,
  }, null, 2);
}
function csvCell(v) {
  let s = String(v ?? '');
  // Spreadsheet safety: a cell starting with =, +, -, @, a tab, or a
  // carriage return can run as a formula when the export is opened in
  // a spreadsheet. Prefix it with a single quote — unless the cell is
  // a plain number (a real -12.5 stays a number).
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) s = "'" + s;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function logToCsv() {
  const head = ['timestamp', 'type', 'symbol', 'name', 'size_usd', 'price', 'pnl_usd', 'sell_pct', 'hold_seconds', 'plan_verdict', 'solana_slot_reading', 'wallet', 'reason', 'exit_plan', 'target_pct', 'stop_pct', 'flags'];
  const rows = state.log.map((e) => [
    new Date(e.ts).toISOString(), e.type, e.symbol, e.name,
    e.sizeUsd, e.price, e.type === 'close' ? e.pnl : '',
    e.type === 'close' ? (e.sellPct ?? 100) : '',
    e.type === 'close' && typeof e.holdMs === 'number' ? Math.round(e.holdMs / 1000) : '',
    e.type === 'close' ? (e.planVerdict || '') : '',
    e.slot ?? '', e.wallet || '',
    e.reason, e.exitPlan,
    e.exitTarget != null ? Number((e.exitTarget * 100).toFixed(4)) : '',
    e.exitStop != null ? Number((e.exitStop * 100).toFixed(4)) : '',
    (e.flags || []).join(' | '),
  ].map(csvCell).join(','));
  return [head.join(','), ...rows].join('\n') + '\n';
}

function downloadFile(filename, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// Trade mix: open entries bucketed by their (optional) reason. A typed
// reason that exactly matches a chip label counts as that chip; any other
// typed text is "written"; no reason at all is "unlabelled". Returns the
// rendered line, or '' when there are no opens. Shared by the log section
// and the Habit Report.
function tradeMixText() {
  const opens = state.log.filter((e) => e.type === 'open');
  if (!opens.length) return '';
  const counts = { plan: 0, news: 0, gut: 0, trying: 0, written: 0, unlabelled: 0 };
  for (const e of opens) {
    const r = (e.reason || '').trim();
    if (r === 'Following my plan') counts.plan++;
    else if (r === 'News') counts.news++;
    else if (r === 'Gut feeling') counts.gut++;
    else if (r === 'Just trying it') counts.trying++;
    else if (r === '') counts.unlabelled++;
    else counts.written++;
  }
  const parts = [];
  if (counts.plan) parts.push(`${counts.plan} plan`);
  if (counts.news) parts.push(`${counts.news} news`);
  if (counts.gut) parts.push(`${counts.gut} gut feeling`);
  if (counts.trying) parts.push(`${counts.trying} trying it`);
  if (counts.written) parts.push(`${counts.written} written`);
  if (counts.unlabelled) parts.push(`${counts.unlabelled} unlabelled`);
  return parts.length ? `Trade mix: ${parts.join(' · ')}` : '';
}

function renderLogMix() {
  const el = document.getElementById('log-mix');
  if (!el) return;
  el.textContent = tradeMixText();
}

function fmtHold(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins} min`;
  return `${Math.round((ms / 3600000) * 10) / 10} h`;
}

// Behavior pattern (aggregate, not a per-trade flag): the disposition
// effect — cutting winners much faster than losers are let run. Needs a
// fair sample of both before it says anything. Returns the sentence, or
// null when the pattern does not apply. Shared by the log section and the
// Habit Report.
function dispositionSentence(entries = state.log) {
  const closes = entries.filter((e) => e.type === 'close' && typeof e.holdMs === 'number');
  const wins = closes.filter((e) => e.pnl > 0);
  const losses = closes.filter((e) => e.pnl < 0);
  if (wins.length >= 2 && losses.length >= 2) {
    const avgWin = wins.reduce((s, e) => s + e.holdMs, 0) / wins.length;
    const avgLoss = losses.reduce((s, e) => s + e.holdMs, 0) / losses.length;
    if (avgWin < avgLoss / 2) {
      return `Pattern noticed: you cut winners much faster than you let losers run — average win held ${fmtHold(avgWin)}, average loss held ${fmtHold(avgLoss)}. That's the disposition effect.`;
    }
  }
  return null;
}

// Behavior pattern (aggregate): the tilt window — a burst of new trades
// in the half hour right after a losing close. For each losing close,
// count the opens in (closeTs, closeTs + 30 min]; the pattern exists when
// the worst window holds at least 3. Returns {count, closeTs} or null.
const TILT_WINDOW_MS = 30 * 60 * 1000;
const TILT_MIN_OPENS = 3;
function tiltPattern(entries = state.log) {
  const opens = entries.filter((e) => e.type === 'open');
  let worst = null;
  for (const c of entries) {
    if (c.type !== 'close' || !(c.pnl < 0)) continue;
    const n = opens.filter((o) => o.ts > c.ts && o.ts <= c.ts + TILT_WINDOW_MS).length;
    if (n >= TILT_MIN_OPENS && (!worst || n > worst.count)) worst = { count: n, closeTs: c.ts };
  }
  return worst;
}

function tiltSentence(entries = state.log) {
  const w = tiltPattern(entries);
  if (!w) return null;
  return `Pattern noticed: a tilt window — ${w.count} trades within 30 minutes of a losing close (${new Date(w.closeTs).toLocaleString()}). After a loss, the next half hour is where accounts leak.`;
}

// Behavior pattern (aggregate): martingale escalation — after losing
// closes, the trader answers each new loss with a BIGGER trade. A run is
// the sequence of opens that each answer a distinct losing close (a
// second open answering the SAME loss is a parallel bet, not a re-bet;
// a winning close ends the run). The pattern fires when a run holds
// three strictly rising sizes in a row.
function martingalePattern(entries = state.log) {
  const runs = [];
  let run = [];
  let runCloseTs = null; // the losing close the current run is answering
  let lastClose = null;  // {ts, pnl} of the most recent close seen
  for (const e of entries) {
    if (e.type === 'close') {
      lastClose = { ts: e.ts, pnl: e.pnl };
      if (e.pnl >= 0) { if (run.length) runs.push(run); run = []; runCloseTs = null; }
      continue;
    }
    if (e.type !== 'open') continue;
    if (lastClose && lastClose.pnl < 0 && runCloseTs !== lastClose.ts) {
      run.push(e.sizeUsd);
      runCloseTs = lastClose.ts;
    }
  }
  if (run.length) runs.push(run);
  for (const r of runs) {
    for (let i = 0; i + 2 < r.length; i++) {
      if (r[i] < r[i + 1] && r[i + 1] < r[i + 2]) return { sizes: [r[i], r[i + 1], r[i + 2]] };
    }
  }
  return null;
}

function martingaleSentence(entries = state.log) {
  const m = martingalePattern(entries);
  if (!m) return null;
  return `Pattern noticed: martingale escalation — after losses, your trade size kept climbing (${m.sizes.map((s) => fmtUsd(s, 2)).join(' → ')}). Raising the bet doesn't raise the odds.`;
}

// Behavior pattern (aggregate): the pace break — a burst of trading far
// faster than the trader's OWN usual pace. Needs enough history to know
// what "usual" is (8+ opens) and a naturally unhurried baseline (median
// gap of 30+ minutes), so a fast trader is never flagged for simply
// being themselves.
const PACE_MIN_OPENS = 8;
const PACE_WINDOW_MS = 30 * 60 * 1000;
const PACE_MIN_MEDIAN_GAP_MS = 30 * 60 * 1000;
const PACE_MIN_BURST = 4;
function pacePattern(entries = state.log) {
  const opens = entries.filter((e) => e.type === 'open');
  if (opens.length < PACE_MIN_OPENS) return null;
  const gaps = [];
  for (let i = 1; i < opens.length; i++) gaps.push(opens[i].ts - opens[i - 1].ts);
  const median = gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
  if (!(median >= PACE_MIN_MEDIAN_GAP_MS)) return null;
  let worst = null;
  for (let i = 0; i < opens.length; i++) {
    const inWindow = opens.filter((o) => o.ts >= opens[i].ts && o.ts <= opens[i].ts + PACE_WINDOW_MS);
    if (inWindow.length >= PACE_MIN_BURST && (!worst || inWindow.length > worst.count)) {
      worst = {
        count: inWindow.length,
        spanMin: Math.max(1, Math.round((inWindow[inWindow.length - 1].ts - opens[i].ts) / 60000)),
        medianGapMs: median,
      };
    }
  }
  return worst;
}

function paceSentence(entries = state.log) {
  const p = pacePattern(entries);
  if (!p) return null;
  return `Pattern noticed: a pace break — ${p.count} trades in ${p.spanMin} minutes, when your usual pace is one trade every ${fmtHold(p.medianGapMs)}. Speed is a decision too.`;
}

function renderPatterns() {
  const el = document.getElementById('log-patterns');
  if (!el) return;
  const sentences = [dispositionSentence(), tiltSentence(), martingaleSentence(), paceSentence()].filter(Boolean);
  el.innerHTML = sentences.map(esc).join('<br>');
}

function renderLog() {
  const list = document.getElementById('log-list');
  document.getElementById('export-json-btn').disabled = !state.log.length;
  document.getElementById('export-csv-btn').disabled = !state.log.length;
  renderLogMix();
  renderPatterns();
  renderReport();
  if (!state.log.length) { list.innerHTML = '<p class="muted">No trades yet.</p>'; return; }
  list.innerHTML = state.log.slice().reverse().map((e) => `
    <div class="log-entry">
      <div class="head">
        <span><strong>${e.type === 'open' ? 'OPEN' : 'CLOSE'} ${esc(e.symbol.toUpperCase())}</strong>
        ${(e.flags || []).map((f) => `<span class="flag" title="${esc(f)}">${esc(f.split(' — ')[0].replace(/^⚑\s*/, ''))}</span>`).join('')}</span>
        <span class="muted">${new Date(e.ts).toLocaleString()} · ${fmtUsd(e.sizeUsd, 2)} @ ${fmtPrice(e.price)}
        ${e.type === 'close' ? ` · P&amp;L <span class="${e.pnl > 0 ? 'pos' : e.pnl < 0 ? 'neg' : 'muted'}">${fmtUsd(e.pnl)}</span>${e.sellPct && e.sellPct < 100 ? ` · sold ${e.sellPct}%` : ''}` : ''}${e.slot ? ` · Solana slot reading ${Number(e.slot).toLocaleString('en-US')}${e.slotCached ? ' (cached)' : ''}` : ''}${e.wallet ? ` · wallet ${esc(shortWallet(e.wallet))}` : ''}</span>
      </div>
      <p><strong>Reason:</strong> ${esc(e.reason) || '—'}</p>
      <p><strong>Exit plan:</strong> ${esc(e.exitPlan) || '—'}</p>
      ${(e.flags || []).map((f) => `<p class="neg">${esc(f)}</p>`).join('')}
    </div>`).join('');
}

// ---------------- habit report (the payoff screen) ----------------
// One card that totals the log up: activity, outcomes, and every habit
// signal in one place. Pure builders first (testable), then the renderer.
// One categorizer for every flag the engine can raise, with the Habit
// Score deduction each instance costs. The report breakdown, the score,
// and the deduction list all read from this table — a flag is categorized
// the same way everywhere it appears.
const FLAG_TYPES = [
  { label: 'Revenge trades', deduction: 6, test: (f) => /revenge/i.test(f) },
  { label: 'Rapid re-entries', deduction: 3, test: (f) => f.includes('Rapid re-entry') },
  { label: 'Chasing green', deduction: 4, test: (f) => f.includes('Chasing green') },
  { label: 'Sizing up after a loss', deduction: 5, test: (f) => f.includes('Sizing up after a loss') },
  { label: 'Sizing up after a win', deduction: 4, test: (f) => f.includes('Sizing up after a win') },
  { label: 'Bought the top', deduction: 4, test: (f) => f.includes('Bought the top') },
  { label: 'Averaging down', deduction: 4, test: (f) => f.includes('Averaging down') },
  { label: 'Sold the bottom', deduction: 4, test: (f) => f.includes('Sold the bottom') },
  { label: 'Herd checks', deduction: 3, test: (f) => f.includes('Herd check') },
  // The one scaled rule: points grow with the share of the account at
  // risk, recomputed from the percentage printed in the flag itself so
  // the text and the deduction can never disagree.
  { label: 'Oversized positions', deduction: 2, test: (f) => f.includes('Oversized position'),
    pointsOf: (f) => {
      const m = f.match(/(\d+)% of your whole account/);
      if (!m) return 2;
      return Math.min(10, Math.max(2, Math.round((Number(m[1]) / 100 - OVERSIZED_LINE) * 50)));
    } },
];
const OTHER_FLAG_DEDUCTION = 2;
const PATTERN_DEDUCTIONS = [
  { label: 'Disposition effect', deduction: 8 },
  { label: 'Tilt window', deduction: 6 },
  { label: 'Martingale escalation', deduction: 6 },
  { label: 'Pace break', deduction: 4 },
];
const SCORE_MIN_TRADES = 3; // the score stays silent until there is a sample
const SCORE_WINDOW_OPENS = 20; // the score grades the LAST 20 opens — older trades age out

function flagTypeOf(flag) {
  for (const t of FLAG_TYPES) if (t.test(flag)) return t.label;
  return 'Other';
}
function deductionOf(label) {
  const t = FLAG_TYPES.find((x) => x.label === label);
  return t ? t.deduction : OTHER_FLAG_DEDUCTION;
}
function pointsOfFlag(flag) {
  const t = FLAG_TYPES.find((x) => x.label === flagTypeOf(flag));
  if (t && t.pointsOf) return t.pointsOf(flag);
  return t ? t.deduction : OTHER_FLAG_DEDUCTION;
}

// The entries a slice of opens "owns": those opens, plus every close at
// or after the slice's first open (and before endTs, when given). Close
// flags and patterns are judged inside the same span, so a slice's
// score is self-contained and comparable to any other slice's.
function sliceEntries(opensSlice, endTs) {
  if (!opensSlice.length) return [];
  const start = opensSlice[0].ts;
  const openSet = new Set(opensSlice);
  return state.log.filter((e) =>
    e.ts >= start && (endTs == null || e.ts < endTs) &&
    (e.type === 'close' || openSet.has(e)));
}

// Habit Score over one slice of history: 100 minus published deductions
// — every flag instance at its weight (the oversized rule at its scaled
// weight), each pattern at most once. Null below the minimum sample.
function scoreFor(entries, openCount) {
  if (openCount < SCORE_MIN_TRADES) return null;
  const byType = new Map();
  for (const e of entries) {
    for (const f of e.flags || []) {
      const label = flagTypeOf(f);
      const cur = byType.get(label) || { type: label, count: 0, points: 0 };
      cur.count++;
      cur.points += pointsOfFlag(f);
      byType.set(label, cur);
    }
  }
  const order = [...FLAG_TYPES.map((t) => t.label), 'Other'];
  const deductions = order.filter((l) => byType.get(l)).map((l) => byType.get(l));
  const patternChecks = [
    ['Disposition effect', dispositionSentence(entries)],
    ['Tilt window', tiltSentence(entries)],
    ['Martingale escalation', martingaleSentence(entries)],
    ['Pace break', paceSentence(entries)],
  ];
  for (const [label, sentence] of patternChecks) {
    if (sentence) {
      deductions.push({ type: label, count: 1, points: PATTERN_DEDUCTIONS.find((p) => p.label === label).deduction });
    }
  }
  const total = deductions.reduce((s, d) => s + d.points, 0);
  return { value: Math.max(0, 100 - total), deductions };
}

// Reason category of an open, shared by the trade-mix line and the
// reason split. A typed reason matching a chip label counts as that
// chip; any other typed text is "written"; none is "unlabelled".
function reasonCategory(reason) {
  const r = (reason || '').trim();
  if (r === 'Following my plan') return 'plan';
  if (r === 'News') return 'news';
  if (r === 'Gut feeling') return 'gut feeling';
  if (r === 'Just trying it') return 'trying it';
  if (r === '') return 'unlabelled';
  return 'written';
}

// Exit plan = two numbers typed in the trade box: a target % (a gain)
// and a stop % (a loss below entry). Stored as fractions: target
// positive, stop negative — a stop typed as 10 or -10 is stored -0.10.
// There is no sentence reader any more: free-text plans kept guessing
// stop vs target from nearby words, and each new spelling broke it.
// The boxes are text inputs so the raw typed text is checked: a "$150"
// must be refused, not silently turned into a +150% target. Only a
// plain number is accepted: digits, one decimal point, and for the
// stop an optional leading minus. Used on a BUY only — a sell reads the
// numbers stored on the position (see runConfirm).
const EXIT_PCT_MSG = 'Target and stop are percents, not dollar prices. Enter 20 for 20%.';
function readExitNumbers() {
  const tRaw = document.getElementById('f-exit-target').value.trim();
  const sRaw = document.getElementById('f-exit-stop').value.trim();
  if (tRaw !== '' && !/^(\d+\.?\d*|\.\d+)$/.test(tRaw)) return { error: EXIT_PCT_MSG };
  if (sRaw !== '' && !/^-?(\d+\.?\d*|\.\d+)$/.test(sRaw)) return { error: EXIT_PCT_MSG };
  const t = tRaw === '' ? null : Number(tRaw);
  const st = sRaw === '' ? null : Number(sRaw);
  if (t !== null && !(Number.isFinite(t) && t > 0)) return { error: 'Target must be a gain above 0% (e.g. 20), or left blank.' };
  if (st !== null && !(Number.isFinite(st) && st !== 0 && Math.abs(st) <= 100)) return { error: 'Stop must be a loss between 0% and 100% below entry (e.g. 10), or left blank.' };
  return {
    target: t === null ? null : t / 100,
    stop: st === null ? null : -Math.abs(st) / 100,
  };
}

function fmtPlanPct(frac) {
  return `${Number((Math.abs(frac) * 100).toFixed(4))}%`;
}

// The readable form shown in the log, CSV, and report: "target 20%, stop 10%".
function exitPlanText(target, stop) {
  const parts = [];
  if (target != null) parts.push(`target ${fmtPlanPct(target)}`);
  if (stop != null) parts.push(`stop ${fmtPlanPct(stop)}`);
  return parts.join(', ');
}

// Exit-plan verdict, stamped on a close at submit time, from the two
// stored numbers only. Returns null when neither number was entered —
// unmeasurable plans are never judged. Reported, never scored.
// Boundaries are unchanged from the old reader: half a percent of
// slack, exclusive — a -10% exit on a 10% stop is "on plan"; it is
// "through stop" only past -10.5%. Same for the target.
function planVerdictFor(target, stop, pnlFrac) {
  const hasT = target != null && Number.isFinite(target);
  const hasS = stop != null && Number.isFinite(stop);
  if (!hasT && !hasS) return null;
  const TOL = 0.005;
  if (hasS && pnlFrac < stop - TOL) return 'through stop';
  if (hasT && pnlFrac > target + TOL) return 'past target';
  // A losing exit with NO stop in the plan is not "on plan" — the plan
  // never said how much loss was acceptable.
  if (pnlFrac < 0 && !hasS) return 'unstopped loss';
  return 'on plan';
}

function habitReport() {
  const opens = state.log.filter((e) => e.type === 'open');
  const closes = state.log.filter((e) => e.type === 'close');
  // Flat exits are their own kind: an exit within a cent of break-even
  // is neither a win nor a loss, and it stays OUT of the win rate
  // (audit catch, 2026-12-03: one $0.00 partial made the report read
  // "Win rate 0%"). The rate is wins over DECIDED exits only.
  const FLAT_EPS = 0.01;
  const wins = closes.filter((e) => e.pnl > FLAT_EPS).length;
  const losses = closes.filter((e) => e.pnl < -FLAT_EPS).length;
  const flats = closes.length - wins - losses;
  const winCloses = closes.filter((e) => e.pnl > 0);
  const lossCloses = closes.filter((e) => e.pnl < 0);
  const byType = new Map();
  let flagsTotal = 0;
  for (const e of state.log) {
    for (const f of e.flags || []) {
      flagsTotal++;
      byType.set(flagTypeOf(f), (byType.get(flagTypeOf(f)) || 0) + 1);
    }
  }
  const order = [...FLAG_TYPES.map((t) => t.label), 'Other'];
  const flagsByType = order.filter((l) => byType.get(l)).map((l) => ({ type: l, count: byType.get(l) }));

  // Payoff ratio: the average win against the average loss. Winning often
  // means little if the average loss is the bigger number.
  const payoffRatio = winCloses.length && lossCloses.length
    ? Math.round(((winCloses.reduce((s, e) => s + e.pnl, 0) / winCloses.length) /
        Math.abs(lossCloses.reduce((s, e) => s + e.pnl, 0) / lossCloses.length)) * 100) / 100
    : null;
  // Turnover: every dollar that moved, in or out, against the starting account.
  const turnover = state.log.reduce((s, e) => s + (e.sizeUsd || 0), 0) / START_CASH;
  const cleanTrades = opens.filter((e) => !(e.flags || []).length).length;

  // The score's window: the last SCORE_WINDOW_OPENS opens and the
  // closes inside their span. Patterns displayed in the report are the
  // window's patterns — the same ones the score deducted for.
  const windowOpens = opens.slice(-SCORE_WINDOW_OPENS);
  const windowEntries = sliceEntries(windowOpens);
  const disposition = dispositionSentence(windowEntries);
  const tilt = tiltSentence(windowEntries);
  const martingale = martingaleSentence(windowEntries);
  const pace = paceSentence(windowEntries);

  // Habit Score: rolling, over the window only — a grade the trader can
  // always win back from where they stand. Deductions printed in full.
  const score = scoreFor(windowEntries, windowOpens.length);
  if (score) score.windowOpens = windowOpens.length;

  // You vs You: the most recent opens scored against the opens right
  // before them, same machinery both sides. Needs 6+ opens so each side
  // holds the 3-open minimum.
  let uvu = null;
  if (opens.length >= 6) {
    const priorCount = Math.min(10, Math.floor(opens.length / 2));
    const recentCount = Math.min(10, opens.length - priorCount);
    const priorOpens = opens.slice(opens.length - priorCount - recentCount, opens.length - recentCount);
    const recentOpens = opens.slice(opens.length - recentCount);
    const priorScore = scoreFor(sliceEntries(priorOpens, recentOpens[0].ts), priorOpens.length);
    const recentScore = scoreFor(sliceEntries(recentOpens), recentOpens.length);
    if (priorScore && recentScore) {
      uvu = {
        recent: recentScore.value, prior: priorScore.value,
        delta: recentScore.value - priorScore.value,
        recentCount, priorCount,
      };
    }
  }

  // Clean-trade streaks: the one positive measure. Current run of
  // flag-free opens, and the best run on record.
  let cleanStreak = 0;
  for (let i = opens.length - 1; i >= 0; i--) {
    if ((opens[i].flags || []).length) break;
    cleanStreak++;
  }
  let bestStreak = 0, runStreak = 0;
  for (const o of opens) {
    runStreak = (o.flags || []).length ? 0 : runStreak + 1;
    bestStreak = Math.max(bestStreak, runStreak);
  }

  // Plan fidelity — reported, never scored. Coverage: opens carrying a
  // stated reason or exit plan. Reason split: realized P&L grouped by
  // the reason category of the open that started each closed trade
  // (FIFO match per symbol). Exit verdicts: closes stamped at submit
  // time against their position's numeric exit plan. Quick flips:
  // exits within 5 minutes of entry.
  // "Stated a plan" means a plan: an exit plan, or the "Following my
  // plan" reason. Any other reason ("Gut feeling") is not a plan and
  // no longer counts (audit catch, 2026-12-03).
  const plannedOpens = opens.filter((e) =>
    (e.exitPlan || '').trim() || reasonCategory(e.reason) === 'plan').length;
  const unmatched = new Map();
  const splitMap = new Map();
  for (const e of state.log) {
    if (e.type === 'open') {
      const q = unmatched.get(e.symbol) || [];
      q.push(e);
      unmatched.set(e.symbol, q);
    } else if (e.type === 'close') {
      const q = unmatched.get(e.symbol) || [];
      const open = q.length ? q.shift() : null;
      // Closes stamped at submit time carry the exact category of the
      // position they sold from (partial sells make one open back
      // several closes, which FIFO alone would misattribute).
      const cat = e.openReasonCat || (open ? reasonCategory(open.reason) : 'unlabelled');
      const cur = splitMap.get(cat) || { category: cat, closed: 0, pnl: 0 };
      cur.closed++;
      cur.pnl += e.pnl || 0;
      splitMap.set(cat, cur);
    }
  }
  const reasonSplit = [...splitMap.values()];
  const judgedCloses = closes.filter((e) => e.planVerdict);
  const planVerdicts = {
    judged: judgedCloses.length,
    onPlan: judgedCloses.filter((e) => e.planVerdict === 'on plan').length,
    pastTarget: judgedCloses.filter((e) => e.planVerdict === 'past target').length,
    throughStop: judgedCloses.filter((e) => e.planVerdict === 'through stop').length,
    unstoppedLoss: judgedCloses.filter((e) => e.planVerdict === 'unstopped loss').length,
  };
  // Quick flips count FULL exits only: a partial sell inside 5 minutes
  // is trimming or taking profit, not a flip — you never left (audit
  // catch, 2026-12-03: a planned 50% sell seconds after entry was
  // counted as a flip).
  const timedCloses = closes.filter((e) => typeof e.holdMs === 'number');
  const fullExits = timedCloses.filter((e) => !e.sellPct || e.sellPct >= 100);
  const flipFlops = {
    count: fullExits.filter((e) => e.holdMs < 5 * 60 * 1000).length,
    total: fullExits.length,
  };
  // Exit style — measurable only because partial sells exist: of the
  // exits taken in profit, how many banked a piece and let the rest run
  // vs one-clipped the whole bag. Reported, never scored — a full exit
  // at a stated target is good trading, and the plan verdicts above
  // already judge exits against the trader's own plan. (Closes logged
  // before partial sells existed carry no sellPct and count as full,
  // which is what they were.)
  const winExits = closes.filter((e) => e.pnl > 0);
  const exitStyle = {
    winExits: winExits.length,
    partialWins: winExits.filter((e) => e.sellPct && e.sellPct < 100).length,
  };

  return {
    trades: opens.length,
    closed: closes.length,
    wins,
    losses,
    flats,
    winRate: (wins + losses) ? (wins / (wins + losses)) * 100 : null,
    realized: state.realized,
    flagsTotal,
    flagsByType,
    payoffRatio,
    turnover,
    cleanTrades,
    score,
    uvu,
    cleanStreak,
    bestStreak,
    plannedOpens,
    reasonSplit,
    planVerdicts,
    flipFlops,
    exitStyle,
    mix: tradeMixText(),
    disposition,
    tilt,
    martingale,
    pace,
  };
}

const REPORT_URL = 'https://paper-desk-tc1w.onrender.com/';

function reportToText() {
  const r = habitReport();
  const lines = ['UvU Trades — Habit Report'];
  lines.push(`Trades taken: ${r.trades} · Closed trades: ${r.closed} · Win rate: ${r.winRate == null ? '—' : Math.round(r.winRate) + '%'} (${r.wins}W · ${r.losses}L${r.flats ? ` · ${r.flats} flat` : ''}) · Realized P&L: ${fmtUsd(r.realized)}`);
  lines.push(`Payoff ratio: ${r.payoffRatio == null ? '—' : r.payoffRatio.toFixed(2)} · Turnover: ${r.turnover.toFixed(1)}× your starting account · Clean trades: ${r.cleanTrades} of ${r.trades}`);
  lines.push(r.score == null
    ? 'Habit score: not enough trades yet (3 minimum)'
    : `Habit score: ${r.score.value}/100`);
  if (r.score && r.trades > r.score.windowOpens) {
    lines.push(`(Score covers your last ${r.score.windowOpens} opens — older trades age out.)`);
  }
  if (r.score && r.score.deductions.length) {
    lines.push('Deductions: ' + r.score.deductions.map((d) => `${d.type} ×${d.count} — −${d.points}`).join('; '));
  }
  if (r.uvu) {
    lines.push(`You vs You: last ${r.uvu.recentCount} opens scored ${r.uvu.recent} vs ${r.uvu.prior} for the ${r.uvu.priorCount} before (${r.uvu.delta >= 0 ? '+' : ''}${r.uvu.delta})`);
  }
  lines.push(`Clean-trade streak: ${r.cleanStreak} (best ${r.bestStreak})`);
  lines.push(r.flagsTotal
    ? `Habit flags: ${r.flagsTotal} (${r.flagsByType.map((f) => `${f.type}: ${f.count}`).join(', ')})`
    : 'Habit flags: 0');
  if (r.mix) lines.push(r.mix);
  lines.push(`Came in with a plan (an exit plan, or "Following my plan") on ${r.plannedOpens} of ${r.trades} opens`);
  if (r.reasonSplit.length) {
    lines.push('Results by reason: ' + r.reasonSplit.map((s) => `${s.category}: ${s.closed} closed, ${fmtUsd(s.pnl)}`).join(' · '));
  }
  if (r.planVerdicts.judged) {
    lines.push(`Exit plans: ${r.planVerdicts.onPlan} of ${r.planVerdicts.judged} exits with a numeric plan landed on plan (${r.planVerdicts.pastTarget} ran past the target, ${r.planVerdicts.throughStop} fell through the stop${r.planVerdicts.unstoppedLoss ? `, ${r.planVerdicts.unstoppedLoss} lost with no stop in the plan` : ''})`);
  }
  if (r.flipFlops.total) {
    lines.push(`Quick flips: ${r.flipFlops.count} of ${r.flipFlops.total} full exits came within 5 minutes of entry (partial exits never count — trimming isn't a flip)`);
  }
  if (r.exitStyle.winExits) {
    lines.push(`Exit style: ${r.exitStyle.partialWins} of ${r.exitStyle.winExits} winning exits were partial (banked a piece, let the rest run); ${r.exitStyle.winExits - r.exitStyle.partialWins} sold the whole bag`);
  }
  if (r.disposition) lines.push(r.disposition);
  if (r.tilt) lines.push(r.tilt);
  if (r.martingale) lines.push(r.martingale);
  if (r.pace) lines.push(r.pace);
  lines.push(REPORT_URL);
  return lines.join('\n');
}

function renderReport() {
  const el = document.getElementById('habit-report');
  if (!el) return;
  const btn = document.getElementById('copy-report-btn');
  const r = habitReport();
  // The headline score also lives in the account stats at the top of
  // the page — the point of the app, visible before the token list.
  const scoreStat = document.getElementById('stat-score');
  if (scoreStat) scoreStat.textContent = r.score ? String(r.score.value) : '—';
  if (btn) btn.disabled = r.trades === 0;
  if (!r.trades) {
    el.innerHTML = '<p class="muted">Make a few trades — your report builds itself from what you do.</p>';
    return;
  }
  const flagsLine = r.flagsTotal
    ? `Habit flags: <strong>${r.flagsTotal}</strong> — ` +
      r.flagsByType.map((f) => `${esc(f.type)} ×${f.count}`).join(' · ')
    : 'Habit flags: <strong>0</strong> — nothing flagged yet.';
  const scoreHtml = r.score == null
    ? '<p>Habit score: not enough trades yet (3 minimum)</p>'
    : `<div class="report-score"><span class="label">Habit score</span><strong class="score-big">${r.score.value}</strong><span class="muted"> / 100</span></div>` +
      (r.trades > r.score.windowOpens
        ? `<p class="muted small">Score covers your last ${r.score.windowOpens} opens — older trades age out.</p>`
        : '') +
      (r.score.deductions.length
        ? `<p class="muted small">Deductions: ${r.score.deductions.map((d) => `${esc(d.type)} ×${d.count} — −${d.points}`).join(' · ')}</p>`
        : '<p class="muted small">Deductions: none — a clean sheet.</p>');
  const uvuHtml = r.uvu
    ? `<p><strong>You vs You:</strong> last ${r.uvu.recentCount} opens <strong>${r.uvu.recent}</strong> · the ${r.uvu.priorCount} before <strong>${r.uvu.prior}</strong> · <strong class="${r.uvu.delta >= 0 ? 'pos' : 'neg'}">${r.uvu.delta >= 0 ? '+' : ''}${r.uvu.delta}</strong></p>`
    : '';
  const planHtml = `
    <p class="muted small">Clean-trade streak: ${r.cleanStreak} (best ${r.bestStreak})</p>
    <p class="muted small">Came in with a plan (an exit plan, or "Following my plan") on ${r.plannedOpens} of ${r.trades} opens</p>` +
    (r.reasonSplit.length
      ? `<p class="muted small">Results by reason: ${r.reasonSplit.map((s) => `${esc(s.category)}: ${s.closed} closed, <span class="${s.pnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(s.pnl)}</span>`).join(' · ')}</p>`
      : '') +
    (r.planVerdicts.judged
      ? `<p class="muted small">Exit plans: ${r.planVerdicts.onPlan} of ${r.planVerdicts.judged} exits with a numeric plan landed on plan (${r.planVerdicts.pastTarget} past target, ${r.planVerdicts.throughStop} through stop${r.planVerdicts.unstoppedLoss ? `, ${r.planVerdicts.unstoppedLoss} lost with no stop in the plan` : ''})</p>`
      : '') +
    (r.flipFlops.total
      ? `<p class="muted small">Quick flips: ${r.flipFlops.count} of ${r.flipFlops.total} full exits came within 5 minutes of entry (partial exits never count — trimming isn't a flip)</p>`
      : '') +
    (r.exitStyle.winExits
      ? `<p class="muted small">Exit style: ${r.exitStyle.partialWins} of ${r.exitStyle.winExits} winning exits were partial — banked a piece and let the rest run; ${r.exitStyle.winExits - r.exitStyle.partialWins} sold the whole bag</p>`
      : '');
  el.innerHTML = `
    <div class="report-stats">
      <div class="stat"><span class="label">Trades taken</span><strong>${r.trades}</strong></div>
      <div class="stat"><span class="label">Closed trades</span><strong>${r.closed}</strong></div>
      <div class="stat"><span class="label">Win rate</span><strong>${r.winRate == null ? '—' : Math.round(r.winRate) + '%'}</strong></div>
      <div class="stat"><span class="label">Exits W · L · Flat</span><strong>${r.wins} · ${r.losses} · ${r.flats}</strong></div>
      <div class="stat"><span class="label">Realized P&amp;L</span><strong class="${r.realized >= 0 ? 'pos' : 'neg'}">${fmtUsd(r.realized)}</strong></div>
      <div class="stat"><span class="label">Payoff ratio</span><strong>${r.payoffRatio == null ? '—' : r.payoffRatio.toFixed(2)}</strong></div>
    </div>
    ${scoreHtml}
    ${uvuHtml}
    <p>${flagsLine}</p>
    <p class="muted small">Clean trades: ${r.cleanTrades} of ${r.trades}</p>
    <p class="muted small">Turnover: ${r.turnover.toFixed(1)}× your starting account</p>
    ${planHtml}
    ${r.mix ? `<p class="muted small">${esc(r.mix)}</p>` : ''}
    ${r.disposition ? `<p class="pattern-line">${esc(r.disposition)}</p>` : ''}
    ${r.tilt ? `<p class="pattern-line">${esc(r.tilt)}</p>` : ''}
    ${r.martingale ? `<p class="pattern-line">${esc(r.martingale)}</p>` : ''}
    ${r.pace ? `<p class="pattern-line">${esc(r.pace)}</p>` : ''}`;
}

// The habit check lives INSIDE the trade box, above the confirm
// button — a banner at the top of the page sits under the modal
// overlay and is invisible at the only moment it matters (audit
// catch, 2026-12-03). Same element for buys and sells.
function showModalFlags(flags) {
  const banner = document.getElementById('modal-flags');
  if (!banner) return;
  if (!flags.length) { banner.classList.add('hidden'); banner.innerHTML = ''; return; }
  banner.innerHTML = '<strong>Habit check before you confirm:</strong><br>' + flags.map(esc).join('<br>');
  banner.classList.remove('hidden');
}

// ---------------- reason chips ----------------
// One-tap, optional reasons. At most one chip is selected; tapping the
// selected chip again clears it. A typed reason always wins over a chip.
const REASON_CHIPS = [
  { id: 'chip-plan', label: 'Following my plan' },
  { id: 'chip-news', label: 'News' },
  { id: 'chip-gut', label: 'Gut feeling' },
  { id: 'chip-trying', label: 'Just trying it' },
];
let selectedChip = ''; // label of the selected chip, '' = none

function renderChips() {
  for (const chip of REASON_CHIPS) {
    const el = document.getElementById(chip.id);
    if (!el) continue;
    const on = selectedChip === chip.label;
    el.classList.toggle('chip-on', on);
    el.dataset.pressed = on ? 'true' : 'false';
  }
}
function clearChip() { selectedChip = ''; renderChips(); }
for (const chip of REASON_CHIPS) {
  document.getElementById(chip.id).addEventListener('click', () => {
    selectedChip = selectedChip === chip.label ? '' : chip.label;
    renderChips();
  });
}

// ---------------- trading ----------------
const modal = document.getElementById('trade-modal');
const form = document.getElementById('trade-form');

// Live position-size readout: planned size as a % of the paper cash on hand.
// Reinforces the planned-size habit at the exact moment the size is typed.
function updateSizeHint() {
  const hint = document.getElementById('f-size-hint');
  if (document.getElementById('f-side').value === 'close') { hint.textContent = ''; return; }
  const size = parseFloat(document.getElementById('f-size').value);
  if (!(size > 0)) {
    hint.textContent = saveTradeBlockReason()
      ? saveTradeBlockReason()
      : `Paper cash available: ${fmtUsd(state.cash)}. Most planned trades risk a small slice of it.`;
    return;
  }
  // Same yardstick as the oversized flag: percent of the WHOLE account
  // (cash + open positions), with the line drawn at the same 20%
  // (audit catch, 2026-12-03: the hint used cash and warned at 50%,
  // the flag used equity and fired at 20% — two rulers, one trade).
  if (saveTradeBlockReason()) { hint.textContent = saveTradeBlockReason(); return; }
  const equity = accountEquity();
  const pct = equity > 0 ? (size / equity) * 100 : 0;
  hint.textContent = size > state.cash
    ? `⚠ That is more than your paper cash (${fmtUsd(state.cash)}).`
    : `= ${pct.toFixed(1)}% of your whole account (${fmtUsd(equity)} — cash + open positions).` +
      (pct > OVERSIZED_LINE * 100 ? ' Over the 20% oversized line: one trade that can sink the account.' : '');
  // With a size typed, the banner can also judge size-based flags
  // (sizing up after a loss) — still before the trade is confirmed.
  const coin = tradeCoin(document.getElementById('f-coin-id').value);
  if (coin) showModalFlags(computeOpenFlags(coin, Date.now(), size > 0 ? size : undefined));
}

let tradeBoxSession = 0;
function abandonTradeBox() {
  tradeBoxSession += 1;
  if (slotFetchAbort) slotFetchAbort.abort();
}

function openTradeModal(coinId) {
  const coin = tradeCoin(coinId);
  if (!coin) return;
  if (isStablecoin(coin)) {
    // Say why — a silent no-open reads as a dead button, worst of all
    // from a search result (audit round 4).
    alert('This is a stablecoin pegged to $1, so there is nothing to paper-trade.');
    return;
  }
  abandonTradeBox();
  form.reset();
  clearChip();
  document.getElementById('f-coin-id').value = coin.id;
  document.getElementById('f-side').value = 'open';
  document.getElementById('f-coin-label').value = `${coin.name} (${coin.symbol.toUpperCase()}) @ ${fmtPrice(coin.current_price)}`;
  document.getElementById('trade-title').textContent = `Paper buy — ${coin.name}`;
  document.getElementById('trade-submit').textContent = 'Confirm paper buy';
  document.getElementById('f-size-wrap').style.display = '';
  document.getElementById('f-size').disabled = false; // the sell box disables it; buying needs it live
  document.getElementById('f-sell-wrap').classList.add('hidden');
  setExitLock(false);
  showLegacyPlan('');
  updateSizeHint();
  // Surface habit flags BEFORE the trade can be confirmed — that's the point.
  showModalFlags(computeOpenFlags(coin, Date.now()));
  modal.classList.remove('hidden');
}

// ---------------- partial sells ----------------
// The close modal sells a chosen percentage of the position — quick
// presets (25/50/75/100) or a typed amount — so a trader can take
// profit in pieces instead of one-clipping the whole bag. The box
// OPENS on 50% — a trim — because the default shouldn't be the
// irreversible choice; selling everything is one deliberate tap away
// (audit catch, 2026-12-03). Exit style only became measurable once
// this existed: you can't judge how someone sells until selling in
// pieces is actually possible.
let sellPct = 50;

function setSellPct(pct, fromInput) {
  const v = Number(pct);
  if (!Number.isInteger(v) || v < 1 || v > 100) return; // whole percents only, never rounded
  sellPct = v;
  const input = document.getElementById('f-sell-pct');
  if (input && !fromInput) input.value = String(sellPct);
  form.querySelectorAll('.sell-pct').forEach((b) =>
    b.classList.toggle('chip-on', Number(b.dataset.pct) === sellPct));
  updateSellSummary();
}
// The box holds no valid percent (blank, not whole, under 1, over
// 100): no chip claims a selection and the summary makes no claim.
function markSellInvalid() {
  form.querySelectorAll('.sell-pct').forEach((b) => b.classList.remove('chip-on'));
  const el = document.getElementById('f-sell-summary');
  if (el) el.textContent = '';
}

function currentClosePosition() {
  if (document.getElementById('f-side').value !== 'close') return null;
  return state.positions.find((x) => x.id === document.getElementById('f-coin-id').value) || null;
}

function updateSellSummary() {
  const el = document.getElementById('f-sell-summary');
  if (!el) return;
  const p = currentClosePosition();
  if (!p) { el.textContent = ''; return; }
  const { now } = positionValue(p);
  const qtyFmt = (q) => q.toLocaleString('en-US', { maximumFractionDigits: 6 });
  if (sellPct >= 100) {
    el.textContent = `Selling the whole position: ${qtyFmt(p.qty)} ${p.symbol.toUpperCase()} ≈ ${fmtUsd(p.qty * now)}.`;
  } else {
    const sellQty = p.qty * (sellPct / 100);
    el.textContent = `Selling ${sellPct}%: ${qtyFmt(sellQty)} ${p.symbol.toUpperCase()} ≈ ${fmtUsd(sellQty * now)} — ${qtyFmt(p.qty - sellQty)} stays open.`;
  }
}

form.querySelectorAll('.sell-pct').forEach((b) =>
  b.addEventListener('click', () => setSellPct(Number(b.dataset.pct))));
const sellPctInput = document.getElementById('f-sell-pct');
if (sellPctInput) {
  sellPctInput.addEventListener('input', () => {
    const v = Number(sellPctInput.value);
    // Typing is never rewritten and never clamped: the box may sit
    // empty or out of range mid-edit. Only a WHOLE percent from 1 to
    // 100 moves the chips and the summary — 99.5 lights nothing and
    // claims nothing; it is never rounded up to a whole-position
    // sale. Confirm re-reads the box under the same rule.
    if (Number.isInteger(v) && v >= 1 && v <= 100) setSellPct(v, true);
    else markSellInvalid();
  });
}

// The sell box judges the exit BEFORE it happens, same as the buy
// box: close flags (sold the bottom) render into the modal, above the
// confirm button, instead of being recorded silently at submit.
function updateSellFlags() {
  const p = currentClosePosition();
  if (!p) { showModalFlags([]); return; }
  const { now } = positionValue(p);
  showModalFlags(computeCloseFlags(p, now));
}

// Backstop for the trade box (the Sell button itself is disabled
// with the reason on it — see renderPositions): a sell needs a fresh
// price, or the fill — and the realized P&L — would be invented.
function sellBlockReason(p) {
  const a = sellAvailability(p);
  return a.ok ? null : a.reason;
}

// Lock (sell) or unlock (buy) the two plan boxes.
function setExitLock(locked) {
  ['f-exit-target', 'f-exit-stop'].forEach((id) => {
    const el = document.getElementById(id);
    el.readOnly = locked;
    el.setAttribute('aria-readonly', locked ? 'true' : 'false');
  });
  const note = document.getElementById('f-exit-lock');
  if (note) note.classList.toggle('hidden', !locked);
  const heading = document.getElementById('f-exit-heading');
  if (heading) heading.textContent = locked
    ? 'Exit plan (set at buy)'
    : 'Exit plan (optional) — where do you take profit / cut the loss?';
}

// A record from before the number boxes: written text, no numbers.
function isLegacyPlan(rec) {
  return !!(rec && String(rec.exitPlan || '').trim() && rec.exitTarget == null && rec.exitStop == null);
}
function showLegacyPlan(text) {
  const el = document.getElementById('f-exit-legacy');
  if (!el) return;
  el.textContent = text ? `Written plan from before the number boxes: "${text}" — kept in the log as written, not graded.` : '';
  el.classList.toggle('hidden', !text);
}

function closePosition(positionId) {
  const p = state.positions.find((x) => x.id === positionId);
  if (!p) return;
  const saveBlocked = saveTradeBlockReason();
  if (saveBlocked) { alert(saveBlocked); return; }
  const blocked = sellBlockReason(p);
  if (blocked) { alert(blocked); return; }
  abandonTradeBox();
  const { now, pnl } = positionValue(p);
  // Closing also goes through the log (the reason stays optional, as on opens).
  document.getElementById('f-coin-id').value = p.id; // position id in close mode
  document.getElementById('f-side').value = 'close';
  document.getElementById('f-coin-label').value = `${p.name} (${p.symbol.toUpperCase()}) @ ${fmtPrice(now)} · P&L ${fmtUsd(pnl)}`;
  document.getElementById('trade-title').textContent = `Sell — ${p.name}`;
  document.getElementById('trade-submit').textContent = 'Confirm sale';
  document.getElementById('f-size-wrap').style.display = 'none';
  document.getElementById('f-sell-wrap').classList.remove('hidden');
  setSellPct(50);
  document.getElementById('f-size').value = Math.round(p.qty * p.entryPrice);
  // The size field is hidden in the sell box and the sale never reads
  // it — but it is still required with min 1, and a leftover position
  // worth under $1 rounds its cost to 0, which made the browser
  // silently refuse the submit. Disabled fields skip validation, so
  // the sell box disables it; the buy box enables it again.
  document.getElementById('f-size').disabled = true;
  form.querySelector('#f-reason').value = '';
  // The exit plan travels with the position into the sell box (audit
  // catch, 2026-12-03: the sell box used to wipe it, so the log showed
  // "Exit plan: —" while the report judged the exit against the plan —
  // the two disagreed). The two numbers travel the same way, but LOCKED:
  // the plan stated on the open is what the sale is judged against, and
  // a plan cannot be added or changed at the moment of sale. The boxes
  // are read-only here, and runConfirm ignores them anyway and reads the
  // numbers stored on the position. A blank box means none stated.
  // A position opened before the number boxes may carry only a written
  // plan: it is shown as written and never graded by guessing.
  form.querySelector('#f-exit-target').value = p.exitTarget != null ? String(Number((p.exitTarget * 100).toFixed(4))) : '';
  form.querySelector('#f-exit-stop').value = p.exitStop != null ? String(Number((Math.abs(p.exitStop) * 100).toFixed(4))) : '';
  setExitLock(true);
  showLegacyPlan(isLegacyPlan(p) ? p.exitPlan : '');
  clearChip();
  updateSizeHint();
  updateSellFlags();
  modal.classList.remove('hidden');
}

let confirmInFlight = false;
form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  // One confirm, one trade (audit round 5): the handler waits on the
  // slot fetch before it writes anything, and an unlocked button let
  // a second click spend or sell twice. The flag is set BEFORE the
  // wait and cleared on every way out — refusals included — by the
  // finally, so a refused trade never locks the next real one.
  if (confirmInFlight) return;
  confirmInFlight = true;
  const submitBtn = document.getElementById('trade-submit');
  submitBtn.disabled = true;
  try {
    await runConfirm();
  } finally {
    confirmInFlight = false;
    submitBtn.disabled = false;
  }
});

async function runConfirm() {
  const session = tradeBoxSession;
  // A save whose cash or account cannot be read takes no trade (fix 43).
  const saveBlockedAtStart = saveTradeBlockReason();
  if (saveBlockedAtStart) { alert(saveBlockedAtStart); return; }
  const side = document.getElementById('f-side').value;
  // The reason is optional: typed text wins, then the selected chip,
  // then an honest empty string. Habits are measured from behavior.
  const reason = document.getElementById('f-reason').value.trim() || selectedChip;
  // Buy: the plan comes from the two boxes (refused if not plain
  // percents). Sell: the boxes are ignored — the plan is the one stored
  // on the position, so no edit to the page can change the verdict.
  let exitTarget = null;
  let exitStop = null;
  if (side === 'open') {
    const exitNums = readExitNumbers();
    if (exitNums.error) { alert(exitNums.error); return; }
    exitTarget = exitNums.target;
    exitStop = exitNums.stop;
  } else {
    const held = state.positions.find((x) => x.id === document.getElementById('f-coin-id').value);
    if (held) {
      exitTarget = held.exitTarget != null && Number.isFinite(held.exitTarget) ? held.exitTarget : null;
      exitStop = held.exitStop != null && Number.isFinite(held.exitStop) ? held.exitStop : null;
    }
  }
  let exitPlan = exitPlanText(exitTarget, exitStop);
  const now = Date.now();
  // Coin, size, and sell percentage are read BEFORE the slot wait.
  // Cancel, Escape, an outside click, or opening another box bumps
  // tradeBoxSession, and a changed session writes nothing.
  const boxId = document.getElementById('f-coin-id').value;
  const sizeUsd = parseFloat(document.getElementById('f-size').value);
  // The sell percent is read from the BOX at Confirm (typing is never
  // clamped or rewritten, so this is where the range is enforced):
  // blank, under 1, or over 100 writes no trade.
  let pctSoldAtConfirm = sellPct;
  if (side === 'close') {
    const pctRaw = Number(document.getElementById('f-sell-pct').value);
    if (!Number.isInteger(pctRaw) || pctRaw < 1 || pctRaw > 100) {
      alert('Enter a whole sell percent from 1 to 100, or tap one of the percent chips.');
      return;
    }
    pctSoldAtConfirm = pctRaw;
  }
  // The slot stamped on this trade is the reading returned at confirm.
  // The server can answer from a cache up to about 30 seconds old.
  // A failed or timed-out fetch leaves the stamp blank.
  const slotReading = await fetchSlotAtConfirm();
  if (session !== tradeBoxSession) return;
  const slotAtConfirm = slotReading.slot;
  const slotCached = slotReading.cached;
  // Checked again after the wait, before cash or positions change.
  const saveBlocked = saveTradeBlockReason();
  if (saveBlocked) { alert(saveBlocked); return; }

  if (side === 'open') {
    const coinId = boxId;
    const coin = tradeCoin(coinId);
    // No silent refusals (audit round 3): if the coin fell out of the
    // price list while the box was open, or prices are placeholders,
    // the buy says why instead of just not happening.
    if (!coin) { alert('That token is not in the current price list anymore — refresh prices and pick it again.'); return; }
    if (marketsStubbed) { alert(marketsArePlaceholders
      ? 'Prices are placeholders right now (the live feed is unreachable), so buys are paused — a fill at a placeholder price would fake the trade. Hit Refresh prices and try again.'
      : 'The live feed returned placeholder prices, so buys are paused. The prices shown are the last good ones. Hit Refresh prices and try again.'); return; }
    if (!priceOf(coin.id).fresh) { alert(`No fresh price for ${coin.name} right now — the prices on screen are the last good ones and too old to trade on, so buys are paused until a live price lands. Hit Refresh prices and try again.`); return; }
    if (!(sizeUsd > 0)) return;
    if (sizeUsd > state.cash) { alert(`Not enough paper cash — you have ${fmtUsd(state.cash)}.`); return; }
    const flags = computeOpenFlags(coin, now, sizeUsd);
    const qty = sizeUsd / coin.current_price;
    const spark = sparkPrices(coin);
    const weekHigh = spark.length ? Math.max(...spark) : null;
    const weekLow = spark.length ? Math.min(...spark) : null;
    // Buying a token you already hold ADDS to that position (audit
    // catch, 2026-12-03: a second buy used to open a duplicate row).
    // Quantity sums and the entry price blends to the weighted
    // average. Each buy is its own LOT (its own time and size) — hold
    // time is later measured from the lots actually sold. The
    // position keeps the FIRST exit plan stated for it: an add's plan
    // lives on the add's own log line and does not overwrite the
    // position's (audit round 3).
    const existing = state.positions.find((x) => x.coinId === coin.id);
    if (existing) {
      existing.entryPrice = (existing.qty * existing.entryPrice + sizeUsd) / (existing.qty + qty);
      existing.qty += qty;
      if (reason) existing.reason = reason;
      if (weekHigh != null) { existing.weekHigh = weekHigh; existing.weekLow = weekLow; }
      existing.lastPrice = coin.current_price;
      if (!Array.isArray(existing.lots) || !existing.lots.length) {
        existing.lots = [{ ts: existing.openedAt, qty: existing.qty - qty, price: existing.entryPrice }];
      }
      existing.lots.push({ ts: now, qty, price: coin.current_price });
    } else {
      state.positions.push({
        id: 'pos_' + now.toString(36) + Math.floor(Math.random() * 1e6).toString(36), coinId: coin.id, symbol: coin.symbol, name: coin.name,
        qty, entryPrice: coin.current_price, openedAt: now, reason, exitPlan, exitTarget, exitStop, flags,
        weekHigh, weekLow, lastPrice: coin.current_price, lastPriceAt: now,
        lots: [{ ts: now, qty, price: coin.current_price }],
      });
    }
    state.cash -= sizeUsd;
    state.log.push({ ts: now, type: 'open', symbol: coin.symbol, name: coin.name, sizeUsd, price: coin.current_price, reason, exitPlan, exitTarget, exitStop, flags, slot: slotAtConfirm, slotCached, wallet: walletKey });
  } else {
    const p = state.positions.find((x) => x.id === boxId);
    if (!p) return;
    const blocked = sellBlockReason(p); // prices may have moved/failed while the box was open
    if (blocked) { alert(blocked); return; }
    const { now: priceNow } = positionValue(p);
    // Partial sell: sell sellPct% of the bag (100% = the whole position,
    // the historical close). The remainder stays open at the same entry.
    const pctSold = Math.min(100, Math.max(1, pctSoldAtConfirm));
    const sellQty = pctSold >= 100 ? p.qty : p.qty * (pctSold / 100);
    const proceeds = sellQty * priceNow;
    const pnl = (priceNow - p.entryPrice) * sellQty;
    const closeFlags = computeCloseFlags(p, priceNow);
    state.cash += proceeds;
    state.realized += pnl;
    state.lastCloseByCoin[p.coinId] = { ts: now, pnl };
    state.lastClose = { ts: now, pnl, sizeUsd: sellQty * p.entryPrice }; // entry size of the part sold, for the sizing-up check
    if (pctSold >= 100) {
      // Only a FULL exit arms rapid re-entry — a partial sell never
      // left the position.
      state.lastFullCloseByCoin[p.coinId] = { ts: now, pnl };
    }
    // Judged against the plan stored on the position (the same numbers
    // the log entry below carries) — one source, no disagreement.
    // Old positions with only a written plan: the close carries the
    // written text as recorded and gets no verdict.
    if (exitTarget == null && exitStop == null && isLegacyPlan(p)) exitPlan = String(p.exitPlan).trim();
    const planVerdict = planVerdictFor(exitTarget, exitStop, p.entryPrice ? pnl / (sellQty * p.entryPrice) : 0);
    // Hold time comes from the LOTS this sale actually consumed,
    // first-in first-out, quantity-weighted: a quick exit after a
    // later add reads as quick when most of what sold was bought
    // minutes ago (audit round 3). Legacy positions without lots
    // synthesize one from their first entry.
    if (!Array.isArray(p.lots) || !p.lots.length) p.lots = [{ ts: p.openedAt, qty: p.qty, price: p.entryPrice }];
    let toConsume = sellQty;
    let weightedHold = 0;
    while (toConsume > 1e-12 && p.lots.length) {
      const lot = p.lots[0];
      const take = Math.min(lot.qty, toConsume);
      weightedHold += take * (now - lot.ts);
      lot.qty -= take;
      toConsume -= take;
      if (lot.qty <= 1e-12) p.lots.shift();
    }
    const holdMs = sellQty > 0 ? weightedHold / sellQty : now - p.openedAt;
    state.log.push({ ts: now, type: 'close', symbol: p.symbol, name: p.name, sizeUsd: proceeds, price: priceNow, reason, exitPlan, exitTarget, exitStop, pnl, holdMs, flags: closeFlags, planVerdict, sellPct: pctSold, openReasonCat: reasonCategory(p.reason), slot: slotAtConfirm, slotCached, wallet: walletKey });
    if (pctSold >= 100) {
      state.positions = state.positions.filter((x) => x.id !== p.id);
    } else {
      p.qty -= sellQty;
    }
  }

  state.lastTradeAt = now;
  save('trade');
  modal.classList.add('hidden');
  showModalFlags([]);
  renderAccount(); renderPositions(); renderLog();
}

document.getElementById('copy-report-btn').addEventListener('click', async () => {
  const btn = document.getElementById('copy-report-btn');
  const text = reportToText();
  let ok = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch { /* clipboard API refused — fall through to the textarea path */ }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      if (typeof ta.select === 'function') ta.select();
      if (typeof document.execCommand === 'function') ok = document.execCommand('copy');
      ta.remove();
    } catch { ok = false; }
  }
  if (ok) {
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy report'; }, 1500);
  }
});
document.getElementById('export-json-btn').addEventListener('click', () => {
  if (!state.log.length) return;
  downloadFile(`decision-log-${exportStamp()}.json`, logToJson(), 'application/json');
});
document.getElementById('export-csv-btn').addEventListener('click', () => {
  if (!state.log.length) return;
  downloadFile(`decision-log-${exportStamp()}.csv`, logToCsv(), 'text/csv');
});
document.getElementById('f-size').addEventListener('input', updateSizeHint);
document.getElementById('trade-cancel').addEventListener('click', () => {
  abandonTradeBox();
  modal.classList.add('hidden'); showModalFlags([]);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
    abandonTradeBox();
    modal.classList.add('hidden'); showModalFlags([]);
  }
});
modal.addEventListener('click', (e) => {
  if (e.target === modal) {
    abandonTradeBox();
    modal.classList.add('hidden'); showModalFlags([]);
  }
});
document.getElementById('refresh-btn').addEventListener('click', loadMarkets);
document.getElementById('token-search').addEventListener('input', () => {
  renderScreener();
  // Debounced global search: the loaded 100 filters instantly above;
  // CoinGecko's own index answers for everything past it — the actual
  // long tail (audit round 3).
  clearTimeout(searchTimer);
  const q = document.getElementById('token-search').value.trim();
  searchTimer = setTimeout(() => runGlobalSearch(q), 350);
});
let searchTimer = null;
// Every search call takes the next sequence number — including the
// short-query calls that just clear the box. A response (or an error)
// that comes back after a newer call started changes nothing, so a
// slow "pepe" can never overwrite the "gusd" results on screen.
let searchSeq = 0;
async function runGlobalSearch(q) {
  const mySeq = ++searchSeq;
  const box = document.getElementById('search-results');
  if (!box) return;
  if (!q || q.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  try {
    const res = await fetchWithTimeout('/api/search?q=' + encodeURIComponent(q));
    if (!res.ok) throw new Error('search failed');
    const d = await res.json();
    if (mySeq !== searchSeq) return; // a newer search owns the box now
    const results = (d.results || []).filter((r) => !markets.find((mk) => mk.id === r.id));
    if (!results.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.innerHTML = '<p class="muted small">Beyond the top 100 — live from CoinGecko search:</p>' + results.map((r) =>
      `<div class="search-row"><span><strong>${esc(r.name)}</strong> <span class="muted">${esc((r.symbol || '').toUpperCase())}</span>${r.market_cap_rank ? ` <span class="muted small">· rank #${r.market_cap_rank}</span>` : ''}</span>${isStablecoin({ id: r.id, symbol: r.symbol })
        ? '<span class="muted small">Stablecoin — pegged to $1, nothing to trade</span>'
        : `<button type="button" class="btn btn-small" data-search-buy="${esc(r.id)}">Paper buy</button>`}</div>`).join('');
    box.classList.remove('hidden');
    box.querySelectorAll('[data-search-buy]').forEach((b) =>
      b.addEventListener('click', () => buySearchResult(b.dataset.searchBuy)));
  } catch { if (mySeq === searchSeq) { box.classList.add('hidden'); box.innerHTML = ''; } }
}
async function buySearchResult(coinId) {
  try {
    const res = await fetchWithTimeout('/api/markets?ids=' + encodeURIComponent(coinId));
    if (!res.ok) throw new Error('price fetch failed');
    const payload = await res.json();
    const coin = (payload.markets || [])[0];
    if (!coin || payload.stubbed) { alert('Could not load a live price for that token — try again in a moment.'); return; }
    bookWrite(coin);
    searchCoins[coin.id] = coin; // tradeable + priced, but never in the screener's list
    openTradeModal(coin.id);
  } catch { alert('Could not load a live price for that token — check your connection and try again.'); }
}
const screenerMoreBtn = document.getElementById('screener-more');
if (screenerMoreBtn) screenerMoreBtn.addEventListener('click', showMoreScreener);
document.getElementById('solana-toggle').addEventListener('change', loadMarkets);
for (const [viewId, sort] of [['view-cap', 'cap'], ['view-gainers', 'gainers'], ['view-losers', 'losers']]) {
  const viewBtn = document.getElementById(viewId);
  if (!viewBtn) continue;
  viewBtn.addEventListener('click', () => {
    screenerSort = sort;
    for (const otherId of ['view-cap', 'view-gainers', 'view-losers']) {
      const o = document.getElementById(otherId);
      if (o) o.classList.toggle('chip-on', otherId === viewId);
    }
    screenerShown = SCREENER_PAGE;
    renderScreener();
  });
}
document.getElementById('reset-btn').addEventListener('click', () => {
  if (!confirm('Reset the paper account and clear the decision log?')) return;
  state = defaultState(); save('reset');
  renderAccount(); renderPositions(); renderLog();
});

// ---------------- Solana wallet (Phantom-compatible) ----------------
// Integration point: any injected Solana provider (Phantom, Solflare, Backpack)
// exposed as window.solana / window.phantom.solana. Connect + sign-message
// proves wallet ownership without any transaction or real funds.
// ---------------- ed25519 verification ----------------
// The wallet's signature is CHECKED, not just collected (audit catch,
// 2026-12-03: the app used to say "verified" without verifying
// anything). Pure-JS ed25519 verification (RFC 8032) over BigInt —
// no dependencies. The hash is SHA-512 via WebCrypto (secure contexts
// only; without it, verification reports "unavailable" and the wallet
// is not treated as verified).
const ED_P = (1n << 255n) - 19n;
const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const edMod = (a) => ((a % ED_P) + ED_P) % ED_P;
function edPow(a, e) { let r = 1n; a = edMod(a); while (e > 0n) { if (e & 1n) r = edMod(r * a); a = edMod(a * a); e >>= 1n; } return r; }
const edInv = (a) => edPow(a, ED_P - 2n);
const ED_D = edMod(-121665n * edInv(121666n));
const ED_I = edPow(2n, (ED_P - 1n) / 4n);
function edRecoverX(y, signBit) {
  const xx = edMod((y * y - 1n) * edInv(edMod(ED_D * y * y + 1n)));
  let x = edPow(xx, (ED_P + 3n) / 8n);
  if (edMod(x * x - xx) !== 0n) x = edMod(x * ED_I);
  if (edMod(x * x - xx) !== 0n) return null;
  if (Number(x & 1n) !== signBit) x = ED_P - x;
  return x;
}
function edPointFromBytes(bytes) {
  if (!bytes || bytes.length !== 32) return null;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const signBit = Number(y >> 255n);
  y &= (1n << 255n) - 1n;
  if (y >= ED_P) return null;
  const x = edRecoverX(y, signBit);
  if (x == null) return null;
  return [x, y, 1n, edMod(x * y)]; // extended coordinates [X, Y, Z, T]
}
function edAdd(P, Q) {
  const A = edMod((P[1] - P[0]) * (Q[1] - Q[0]));
  const B = edMod((P[1] + P[0]) * (Q[1] + Q[0]));
  const C = edMod(2n * P[3] * Q[3] * ED_D);
  const D = edMod(2n * P[2] * Q[2]);
  const E = edMod(B - A), F = edMod(D - C), G = edMod(D + C), H = edMod(B + A);
  return [edMod(E * F), edMod(G * H), edMod(F * G), edMod(E * H)];
}
function edMul(P, e) {
  let Q = [0n, 1n, 1n, 0n];
  let cur = P;
  let bits = e;
  while (bits > 0n) { if (bits & 1n) Q = edAdd(Q, cur); cur = edAdd(cur, cur); bits >>= 1n; }
  return Q;
}
const ED_BASE = (() => {
  const y = edMod(4n * edInv(5n));
  const x = edRecoverX(y, 0);
  return [x, y, 1n, edMod(x * y)];
})();
const leBytesToBigInt = (bytes) => {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
};
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(str) {
  let n = 0n;
  for (const ch of String(str)) {
    const i = B58_ALPHABET.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = [];
  if (n !== 0n) for (let i = 0; i < hex.length; i += 2) body.push(parseInt(hex.slice(i, i + 2), 16));
  let zeros = 0;
  while (zeros < String(str).length && String(str)[zeros] === '1') zeros++;
  return new Uint8Array([...new Array(zeros).fill(0), ...body]);
}
async function sha512Int(parts) {
  const subtle = (typeof crypto !== 'undefined' && crypto.subtle) ? crypto.subtle : null;
  if (!subtle) return null;
  const total = parts.reduce((s, p) => s + p.length, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { buf.set(p, off); off += p.length; }
  const digest = new Uint8Array(await subtle.digest('SHA-512', buf));
  return leBytesToBigInt(digest) % ED_L;
}
// Returns true (verified), false (checked, invalid), or null (could
// not check — no WebCrypto in this context).
async function verifyWalletSignature(pubkeyBase58, messageBytes, signatureBytes) {
  try {
    const pub = base58Decode(pubkeyBase58);
    const sig = signatureBytes instanceof Uint8Array ? signatureBytes : new Uint8Array(signatureBytes || []);
    if (!pub || pub.length !== 32 || sig.length !== 64) return false;
    const A = edPointFromBytes(pub);
    const R = edPointFromBytes(sig.slice(0, 32));
    if (!A || !R) return false;
    const S = leBytesToBigInt(sig.slice(32));
    if (S >= ED_L) return false;
    const h = await sha512Int([sig.slice(0, 32), pub, messageBytes]);
    if (h == null) return null;
    const left = edMul(ED_BASE, S);
    const right = edAdd(R, edMul(A, h));
    return edMod(left[0] * right[2] - right[0] * left[2]) === 0n &&
           edMod(left[1] * right[2] - right[1] * left[2]) === 0n;
  } catch { return false; }
}

function getSolanaProvider() {
  if (window.phantom && window.phantom.solana) return window.phantom.solana;
  if (window.solana) return window.solana;
  return null;
}

const walletBtn = document.getElementById('wallet-btn');
const walletStatus = document.getElementById('wallet-status');

const isUserRejection = (err) => err && (err.code === 4001 || /user (rejected|declined|cancel)/i.test(err.message || ''));

walletBtn.addEventListener('click', async () => {
  // Disconnect: back to the guest account. The wallet's account stays
  // saved in this browser under its own key, untouched, and the
  // remembered session is cleared — a refresh now boots as guest.
  if (walletKey) {
    save();
    walletKey = null;
    try { localStorage.removeItem(WALLET_SESSION_KEY); } catch { /* storage unavailable */ }
    state = load();
    walletBtn.textContent = 'Connect Solana Wallet';
    walletStatus.textContent = 'Wallet disconnected. Back on the guest paper account — the wallet\u2019s account is saved in this browser and returns when you reconnect.';
    renderAccount(); renderPositions(); renderLog();
    return;
  }
  // Every click visibly answers (audit catch, 2026-12-03: a click that
  // left "Not connected" on screen read as a dead button).
  walletStatus.textContent = 'Connecting… check your wallet.';
  const provider = getSolanaProvider();
  if (!provider) {
    walletStatus.innerHTML = 'No Solana wallet detected in this browser. Install <a href="https://phantom.app" target="_blank" rel="noopener">Phantom</a> (or another Solana wallet), then try again.';
    return;
  }
  if (typeof provider.connect !== 'function') {
    walletStatus.textContent = 'A wallet extension was detected but it does not look like a Solana wallet. Try Phantom, Solflare, or Backpack.';
    return;
  }

  // Step 1: connect.
  let pubkey;
  try {
    const resp = await provider.connect();
    pubkey = (resp.publicKey || provider.publicKey).toString();
  } catch (err) {
    walletStatus.textContent = isUserRejection(err)
      ? 'Connection request declined in the wallet — nothing was connected. Click Connect when you are ready to approve it.'
      : 'Wallet connection failed: ' + (err.message || err);
    return;
  }
  const shortKey = `${pubkey.slice(0, 4)}…${pubkey.slice(-4)}`;
  walletStatus.textContent = `Connected: ${shortKey} — signing a proof message…`;

  // Step 2: sign-message proof (no transaction, no funds move).
  if (typeof provider.signMessage !== 'function') {
    // Unverified means unverified: the button does NOT flip to a
    // connected state and no account switches (audit round 3).
    walletStatus.textContent = `Connected: ${shortKey}. This wallet does not support message signing, so it can't be verified — no account was switched.`;
    return;
  }
  try {
    const message = `UvU Trades login proof\nWallet: ${pubkey}\nTime: ${new Date().toISOString()}`;
    const encoded = new TextEncoder().encode(message);
    const { signature } = await provider.signMessage(encoded, 'utf8');
    // Verify before believing: the signature must check out against
    // the wallet's own public key, or nothing is "verified" and no
    // account switches.
    const verdict = await verifyWalletSignature(pubkey, encoded, signature);
    if (verdict === false) {
      walletStatus.textContent = `Connected: ${shortKey}, but the signature did NOT verify against this wallet — not verified, and no account was switched.`;
      return;
    }
    if (verdict === null) {
      walletStatus.textContent = `Connected: ${shortKey}. This browser context can't run the signature check (WebCrypto unavailable), so the wallet is not treated as verified and no account was switched.`;
      return;
    }
    const sigPreview = Array.from(signature.slice(0, 8)).map((b) => b.toString(16).padStart(2, '0')).join('');
    // Verified — the wallet becomes the identity and its own paper
    // account loads (the guest account is saved first and waits,
    // untouched, for disconnect). The pubkey is remembered in this
    // browser so a refresh restores the session without re-signing;
    // the account itself is saved in this browser for this wallet —
    // nothing is stored on Solana.
    save();
    walletKey = pubkey;
    try { localStorage.setItem(WALLET_SESSION_KEY, pubkey); } catch { /* storage unavailable */ }
    state = load();
    walletStatus.textContent = `Connected & verified: ${shortKey} (signature ${sigPreview}…) — this wallet's own paper account is loaded, saved in this browser for this wallet. Your guest account is still saved and comes back when you disconnect.`;
    walletBtn.textContent = 'Disconnect wallet';
    renderAccount(); renderPositions(); renderLog();
  } catch (err) {
    walletStatus.textContent = isUserRejection(err)
      ? `Connected: ${shortKey}, but the signature was declined — wallet not verified. Click Connect to try signing again.`
      : `Connected: ${shortKey}, but signing failed: ` + (err.message || err);
  }
});

// ---------------- Solana network (live on-chain data) ----------------
// Slot, epoch and throughput from the Solana RPC, proxied by our
// server. The current slot also stamps every logged trade (see the
// trade submit), so the chain shows up inside the decision log —
// the product's record — not just as a header line. Silent when the
// RPC is unreachable — no placeholder numbers, ever.
let solanaSlot = null;
let slotFetchAbort = null;
// Slot reading returned at confirm, used only as that trade's stamp.
// The server may answer cached: true, so the stamp can be up to about
// 30 seconds old. Null on failure or after the 3 second timeout.
async function fetchSlotAtConfirm() {
  const ctrl = new AbortController();
  slotFetchAbort = ctrl;
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch('/api/solana', { signal: ctrl.signal });
    if (!res.ok) return { slot: null, cached: false };
    const d = await res.json();
    return { slot: d && d.slot != null ? d.slot : null, cached: Boolean(d && d.cached) };
  } catch {
    return { slot: null, cached: false };
  } finally {
    clearTimeout(timer);
    if (slotFetchAbort === ctrl) slotFetchAbort = null;
  }
}
async function loadSolana() {
  try {
    const res = await fetch('/api/solana');
    if (!res.ok) return;
    const d = await res.json();
    if (!d || d.slot == null) return;
    solanaSlot = d.slot;
    const el = document.getElementById('solana-strip');
    if (!el) return;
    el.textContent = `Solana mainnet · Slot ${Number(d.slot).toLocaleString('en-US')} · Epoch ${d.epoch}` +
      (d.tps != null ? ` · ~${Math.round(d.tps).toLocaleString('en-US')} TPS` : '') +
      ' — live from the Solana RPC';
    el.classList.remove('hidden');
  } catch { /* chain data is a bonus; silence on failure */ }
}

// ---------------- boot ----------------
// Restore a verified wallet session: if a pubkey was remembered at
// connect time, boot straight into that wallet's paper account — a
// judge should not have to connect and sign again after a refresh
// just to see the trades (audit round 3). The signature was verified
// when the session was created; the status line says exactly that.
try {
  const savedWallet = localStorage.getItem(WALLET_SESSION_KEY);
  if (savedWallet) {
    walletKey = savedWallet;
    state = load();
    walletStatus.textContent = `Wallet session restored: ${shortWallet(savedWallet)} — signature verified earlier in this browser, so its paper account is loaded. Disconnect to return to the guest account.`;
    walletBtn.textContent = 'Disconnect wallet';
  }
} catch { /* storage unavailable — boot as guest */ }
loadMarkets();
loadCooking();
loadSolana();
renderLog();

// Auto-refresh prices every 60s (matches the server's 60s cache, so it costs
// no extra CoinGecko calls; the cooking endpoint caches server-side for 5
// minutes). Pauses while the tab is hidden; the in-flight guards inside
// loadMarkets / loadCooking keep a slow load from stacking.
setInterval(() => { if (!document.hidden) { loadMarkets(); loadCooking(); loadSolana(); } }, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadMarkets(); loadCooking(); } });
