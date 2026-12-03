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

const defaultState = () => ({
  cash: START_CASH,
  realized: 0,
  positions: [],   // {id, coinId, symbol, name, qty, entryPrice, openedAt, reason, exitPlan, flags:[]}
  log: [],         // {ts, type:'open'|'close', symbol, name, sizeUsd, price, reason, exitPlan, pnl, flags:[]}
                   // close entries also carry holdMs (close time - openedAt)
  lastCloseByCoin: {}, // coinId -> {ts, pnl} for revenge-trade detection
  lastClose: null,     // {ts, pnl, sizeUsd} of the most recent close overall (entry size)
  lastTradeAt: 0,
});

let state = load();
let markets = [];
let marketsStubbed = false;
let marketsError = false;   // last load failed outright (vs. succeeded with zero rows)
let marketsLoading = false; // in-flight guard for the auto-refresh timer

function load() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) return { ...defaultState(), ...JSON.parse(raw) };
  } catch { /* corrupted storage -> fresh account */ }
  return defaultState();
}
function save() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(state)); }
  catch { /* storage full/blocked (e.g. private mode) — the session still works in memory */ }
}

// ---------------- formatting ----------------
const fmtUsd = (n, dp = 2) => (n == null || isNaN(n)) ? '—' :
  '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const fmtPrice = (n) => n >= 1 ? fmtUsd(n, 2) : fmtUsd(n, 6);
const fmtPct = (n) => (n == null || isNaN(n)) ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
const fmtBig = (n) => (n == null || isNaN(n)) ? '—' : '$' + Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------- habit flags (the differentiator) ----------------
// Simple, visible heuristics — deliberately transparent, not a black box.
const REVENGE_WINDOW_MS = 30 * 60 * 1000;  // re-enter same coin <30 min after a losing close
const FOMO_WINDOW_MS = 10 * 60 * 1000;     // re-opening the same token <10 min after closing it
const FOMO_SURGE_PCT = 8;                  // buying a coin already up >8% in 24h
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

// sizeUsd is optional: the pre-trade banner can only judge size once the
// trader has typed one; the submit path always passes it.
function computeOpenFlags(coin, now, sizeUsd) {
  const flags = [];
  const lastClose = state.lastCloseByCoin[coin.id];
  if (lastClose && lastClose.pnl < 0 && now - lastClose.ts < REVENGE_WINDOW_MS) {
    flags.push('⚑ Possible revenge trade — you closed this token at a loss less than 30 minutes ago.');
  }
  const lc = state.lastClose;
  if (sizeUsd > 0 && lc && lc.pnl < 0 && now - lc.ts < ESCALATION_WINDOW_MS && sizeUsd > lc.sizeUsd) {
    flags.push('⚑ Sizing up after a loss — this trade is bigger than the one you just closed in the red. Doubling down, or a new plan?');
  }
  if (sizeUsd > 0 && lc && lc.pnl > 0 && now - lc.ts < ESCALATION_WINDOW_MS && sizeUsd > lc.sizeUsd) {
    flags.push('⚑ Sizing up after a win — this trade is bigger than the one you just closed in profit. House money is still your money.');
  }
  const spark = sparkPrices(coin);
  if (spark.length && coin.current_price >= TOP_ZONE * Math.max(...spark)) {
    flags.push('⚑ Bought the top — this token is within 2% of its 7-day high. The move already happened without you; what makes it continue?');
  }
  if (state.positions.some((p) => p.coinId === coin.id && coin.current_price < p.entryPrice)) {
    flags.push("⚑ Averaging down — you're adding to a position that's already underwater. New information, or refusing to be wrong?");
  }
  if (trendingCoinIds.has(coin.id)) {
    flags.push("⚑ Herd check — this token is trending right now. Your idea, or the crowd's?");
  }
  // Rapid re-entry means one thing: you closed THIS token and jumped
  // straight back in. A losing close is already covered by the sharper
  // revenge flag above, so this fires on non-loss closes only. Quick
  // buys of OTHER tokens are not re-entry at all — building a basket is
  // not a habit fault; pace belongs to the turnover/tilt metrics.
  if (lastClose && lastClose.pnl >= 0 && now - lastClose.ts < FOMO_WINDOW_MS) {
    flags.push("⚑ Rapid re-entry — you closed this token less than 10 minutes ago and you're already back in. FOMO check: is this the plan, or the feeling?");
  }
  if ((coin.price_change_percentage_24h ?? 0) > FOMO_SURGE_PCT) {
    flags.push(`⚑ Chasing green — this token is already up ${fmtPct(coin.price_change_percentage_24h)} in 24h.`);
  }
  return flags;
}

// Close-side flags, computed at submit time from the position's coin as it
// currently stands in the markets array. Stored on the close entry exactly
// like open flags (log rendering, exports, and the account flag counter
// already count every entry's flags).
function computeCloseFlags(position, exitPrice) {
  const flags = [];
  const coin = markets.find((m) => m.id === position.coinId);
  const spark = sparkPrices(coin);
  if (spark.length && exitPrice <= BOTTOM_ZONE * Math.min(...spark)) {
    flags.push("⚑ Sold the bottom — you exited within 2% of this token's 7-day low. Panic, or a plan?");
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

async function loadMarkets() {
  if (marketsLoading) return; // a refresh (manual or timer) is already in flight
  marketsLoading = true;
  const solanaOnly = document.getElementById('solana-toggle').checked;
  const q = solanaOnly ? '?category=solana-ecosystem&per_page=100' : '?per_page=100';
  const src = document.getElementById('data-source');
  src.textContent = 'Loading market data…';
  try {
    const res = await fetch('/api/markets' + q);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    markets = payload.markets || [];
    marketsStubbed = Boolean(payload.stubbed);
    marketsError = false;
    if (marketsStubbed) {
      showStubBanner(payload.stubReason || '');
    } else {
      document.getElementById('stub-banner').classList.add('hidden');
    }
    src.textContent = markets.length
      ? `${payload.source} · updated ${new Date(payload.fetchedAt).toLocaleTimeString()}` +
        (payload.cached ? ' · cached (rate-limit friendly)' : '')
      : 'No tokens returned for this view right now — try Refresh prices or the other filter.';
  } catch {
    markets = [];
    marketsStubbed = true;
    marketsError = true;
    showStubBanner('');
    src.textContent = 'Market data failed to load — check your connection and hit Refresh prices.';
  } finally {
    marketsLoading = false;
  }
  screenerShown = SCREENER_PAGE; // fresh data set → back to the first page
  renderScreener();
  renderAccount();
  renderPositions();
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
// Coin ids from the most recent cooking payload's COIN specials (category
// specials never count). Feeds the herd-check flag: the panel that shows
// you the crowd also notices when you buy straight off it. Empty whenever
// the kitchen is quiet or has not spoken yet.
let trendingCoinIds = new Set();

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
    const res = await fetch('/api/cooking');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    trendingCoinIds = new Set((payload.specials || [])
      .filter((s) => s && s.kind === 'coin' && s.coinId)
      .map((s) => s.coinId));
    renderCooking(payload);
    src.textContent = payload.quiet
      ? 'Nothing new is trending right now.'
      : `${payload.source || 'CoinGecko trending'} · updated ${new Date(payload.fetchedAt).toLocaleTimeString()}` +
        (payload.stale ? ' · showing the last good reading' : '') +
        (payload.cached ? ' · cached' : '');
  } catch {
    src.textContent = 'The kitchen could not be reached — try again in a bit.';
    document.getElementById('cooking-list').innerHTML =
      '<p class="muted">The kitchen\'s quiet right now — nothing new is trending. Check back later.</p>';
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

function visibleMarkets() {
  const q = searchQuery();
  if (!q) return markets;
  return markets.filter((c) =>
    (c.name || '').toLowerCase().includes(q) ||
    (c.symbol || '').toLowerCase().includes(q));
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
  body.innerHTML = shown.map((c) => `
    <tr>
      <td>${c.market_cap_rank ?? '—'}</td>
      <td><strong>${esc(c.name)}</strong> <span class="muted">${esc((c.symbol || '').toUpperCase())}</span></td>
      <td>${fmtPrice(c.current_price)}</td>
      <td class="${(c.price_change_percentage_24h ?? 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(c.price_change_percentage_24h)}</td>
      <td>${fmtBig(c.total_volume)}</td>
      <td>${fmtBig(c.market_cap)}</td>
      <td>${sparklineSvg(c)}</td>
      <td><button class="btn btn-small" data-trade="${esc(c.id)}" ${marketsStubbed ? 'disabled title="Stub data — trading disabled"' : ''}>Paper buy</button></td>
    </tr>`).join('');
  body.querySelectorAll('[data-trade]').forEach((btn) =>
    btn.addEventListener('click', () => openTradeModal(btn.dataset.trade)));
  renderScreenerMore(visible.length);
}

function positionValue(p) {
  const coin = markets.find((m) => m.id === p.coinId);
  const now = coin ? coin.current_price : p.entryPrice;
  return { now, pnl: (now - p.entryPrice) * p.qty, pnlPct: p.entryPrice ? ((now - p.entryPrice) / p.entryPrice) * 100 : 0 };
}

function renderAccount() {
  const openValue = state.positions.reduce((sum, p) => {
    const coin = markets.find((m) => m.id === p.coinId);
    return sum + p.qty * (coin ? coin.current_price : p.entryPrice);
  }, 0);
  document.getElementById('stat-cash').textContent = fmtUsd(state.cash);
  document.getElementById('stat-equity').textContent = fmtUsd(state.cash + openValue);
  const r = document.getElementById('stat-realized');
  r.textContent = fmtUsd(state.realized);
  r.className = state.realized >= 0 ? 'pos' : 'neg';
  document.getElementById('stat-flags').textContent =
    state.log.reduce((n, e) => n + (e.flags ? e.flags.length : 0), 0);
}

function renderPositions() {
  const body = document.getElementById('positions-body');
  if (!state.positions.length) {
    body.innerHTML = '<tr><td colspan="6" class="muted">No open positions. Pick a token above and paper-trade it.</td></tr>';
    return;
  }
  body.innerHTML = state.positions.map((p) => {
    const { now, pnl, pnlPct } = positionValue(p);
    return `<tr>
      <td><strong>${esc(p.name)}</strong> <span class="muted">${esc(p.symbol.toUpperCase())}</span></td>
      <td>${p.qty.toLocaleString('en-US', { maximumFractionDigits: 6 })} (${fmtUsd(p.qty * p.entryPrice, 0)})</td>
      <td>${fmtPrice(p.entryPrice)}</td>
      <td>${fmtPrice(now)}</td>
      <td class="${pnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(pnl)} (${fmtPct(pnlPct)})</td>
      <td><button class="btn btn-small" data-close="${p.id}">Close</button></td>
    </tr>`;
  }).join('');
  body.querySelectorAll('[data-close]').forEach((btn) =>
    btn.addEventListener('click', () => closePosition(btn.dataset.close)));
}

// ---------------- decision-log export ----------------
// Pure builders (kept separate from the download trigger so they can be tested).
function logToJson() {
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    account: { startCash: START_CASH, cash: state.cash, realizedPnl: state.realized },
    entries: state.log,
  }, null, 2);
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function logToCsv() {
  const head = ['timestamp', 'type', 'symbol', 'name', 'size_usd', 'price', 'pnl_usd', 'reason', 'exit_plan', 'flags'];
  const rows = state.log.map((e) => [
    new Date(e.ts).toISOString(), e.type, e.symbol, e.name,
    e.sizeUsd, e.price, e.type === 'close' ? e.pnl : '',
    e.reason, e.exitPlan, (e.flags || []).join(' | '),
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
function dispositionSentence() {
  const closes = state.log.filter((e) => e.type === 'close' && typeof e.holdMs === 'number');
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
function tiltPattern() {
  const opens = state.log.filter((e) => e.type === 'open');
  let worst = null;
  for (const c of state.log) {
    if (c.type !== 'close' || !(c.pnl < 0)) continue;
    const n = opens.filter((o) => o.ts > c.ts && o.ts <= c.ts + TILT_WINDOW_MS).length;
    if (n >= TILT_MIN_OPENS && (!worst || n > worst.count)) worst = { count: n, closeTs: c.ts };
  }
  return worst;
}

function tiltSentence() {
  const w = tiltPattern();
  if (!w) return null;
  return `Pattern noticed: a tilt window — ${w.count} trades within 30 minutes of a losing close (${new Date(w.closeTs).toLocaleString()}). After a loss, the next half hour is where accounts leak.`;
}

function renderPatterns() {
  const el = document.getElementById('log-patterns');
  if (!el) return;
  const sentences = [dispositionSentence(), tiltSentence()].filter(Boolean);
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
        ${(e.flags || []).map((f) => `<span class="flag" title="${esc(f)}">flag</span>`).join('')}</span>
        <span class="muted">${new Date(e.ts).toLocaleString()} · ${fmtUsd(e.sizeUsd, 0)} @ ${fmtPrice(e.price)}
        ${e.type === 'close' ? ` · P&amp;L <span class="${e.pnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(e.pnl)}</span>` : ''}</span>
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
];
const OTHER_FLAG_DEDUCTION = 2;
const PATTERN_DEDUCTIONS = [
  { label: 'Disposition effect', deduction: 8 },
  { label: 'Tilt window', deduction: 6 },
];
const SCORE_MIN_TRADES = 3; // the score stays silent until there is a sample

function flagTypeOf(flag) {
  for (const t of FLAG_TYPES) if (t.test(flag)) return t.label;
  return 'Other';
}
function deductionOf(label) {
  const t = FLAG_TYPES.find((x) => x.label === label);
  return t ? t.deduction : OTHER_FLAG_DEDUCTION;
}

function habitReport() {
  const opens = state.log.filter((e) => e.type === 'open');
  const closes = state.log.filter((e) => e.type === 'close');
  const wins = closes.filter((e) => e.pnl > 0).length;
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

  const disposition = dispositionSentence();
  const tilt = tiltSentence();

  // Habit Score: 100 minus published deductions — every flag instance at
  // its table weight, each pattern at most once. Shown only with a real
  // sample (3+ opens); the deduction list is printed, never hidden.
  let score = null;
  if (opens.length >= SCORE_MIN_TRADES) {
    const deductions = flagsByType.map((f) => ({
      type: f.type, count: f.count, points: f.count * deductionOf(f.type),
    }));
    if (disposition) deductions.push({ type: 'Disposition effect', count: 1, points: PATTERN_DEDUCTIONS[0].deduction });
    if (tilt) deductions.push({ type: 'Tilt window', count: 1, points: PATTERN_DEDUCTIONS[1].deduction });
    const total = deductions.reduce((s, d) => s + d.points, 0);
    score = { value: Math.max(0, 100 - total), deductions };
  }

  return {
    trades: opens.length,
    closed: closes.length,
    wins,
    winRate: closes.length ? (wins / closes.length) * 100 : null,
    realized: state.realized,
    flagsTotal,
    flagsByType,
    payoffRatio,
    turnover,
    cleanTrades,
    score,
    mix: tradeMixText(),
    disposition,
    tilt,
  };
}

const REPORT_URL = 'https://paper-desk-tc1w.onrender.com/';

function reportToText() {
  const r = habitReport();
  const lines = ['UvU Trades — Habit Report'];
  lines.push(`Trades taken: ${r.trades} · Closed trades: ${r.closed} · Win rate: ${r.winRate == null ? '—' : Math.round(r.winRate) + '%'} · Realized P&L: ${fmtUsd(r.realized)}`);
  lines.push(`Payoff ratio: ${r.payoffRatio == null ? '—' : r.payoffRatio.toFixed(2)} · Turnover: ${r.turnover.toFixed(1)}× your starting account · Clean trades: ${r.cleanTrades} of ${r.trades}`);
  lines.push(r.score == null
    ? 'Habit score: not enough trades yet (3 minimum)'
    : `Habit score: ${r.score.value}/100`);
  if (r.score && r.score.deductions.length) {
    lines.push('Deductions: ' + r.score.deductions.map((d) => `${d.type} ×${d.count} — −${d.points}`).join('; '));
  }
  lines.push(r.flagsTotal
    ? `Habit flags: ${r.flagsTotal} (${r.flagsByType.map((f) => `${f.type}: ${f.count}`).join(', ')})`
    : 'Habit flags: 0');
  if (r.mix) lines.push(r.mix);
  if (r.disposition) lines.push(r.disposition);
  if (r.tilt) lines.push(r.tilt);
  lines.push(REPORT_URL);
  return lines.join('\n');
}

function renderReport() {
  const el = document.getElementById('habit-report');
  if (!el) return;
  const btn = document.getElementById('copy-report-btn');
  const r = habitReport();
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
      (r.score.deductions.length
        ? `<p class="muted small">Deductions: ${r.score.deductions.map((d) => `${esc(d.type)} ×${d.count} — −${d.points}`).join(' · ')}</p>`
        : '<p class="muted small">Deductions: none — a clean sheet.</p>');
  el.innerHTML = `
    <div class="report-stats">
      <div class="stat"><span class="label">Trades taken</span><strong>${r.trades}</strong></div>
      <div class="stat"><span class="label">Closed trades</span><strong>${r.closed}</strong></div>
      <div class="stat"><span class="label">Win rate</span><strong>${r.winRate == null ? '—' : Math.round(r.winRate) + '%'}</strong></div>
      <div class="stat"><span class="label">Realized P&amp;L</span><strong class="${r.realized >= 0 ? 'pos' : 'neg'}">${fmtUsd(r.realized)}</strong></div>
      <div class="stat"><span class="label">Payoff ratio</span><strong>${r.payoffRatio == null ? '—' : r.payoffRatio.toFixed(2)}</strong></div>
    </div>
    ${scoreHtml}
    <p>${flagsLine}</p>
    <p class="muted small">Clean trades: ${r.cleanTrades} of ${r.trades}</p>
    <p class="muted small">Turnover: ${r.turnover.toFixed(1)}× your starting account</p>
    ${r.mix ? `<p class="muted small">${esc(r.mix)}</p>` : ''}
    ${r.disposition ? `<p class="pattern-line">${esc(r.disposition)}</p>` : ''}
    ${r.tilt ? `<p class="pattern-line">${esc(r.tilt)}</p>` : ''}`;
}

function showFlagBanner(flags) {
  const banner = document.getElementById('flag-banner');
  if (!flags.length) { banner.classList.add('hidden'); return; }
  banner.innerHTML = '<strong>Habit check before you trade:</strong><br>' + flags.map(esc).join('<br>');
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
    hint.textContent = `Paper cash available: ${fmtUsd(state.cash)}. Most planned trades risk a small slice of it.`;
    return;
  }
  const pct = state.cash > 0 ? (size / state.cash) * 100 : 0;
  hint.textContent = size > state.cash
    ? `⚠ That is more than your paper cash (${fmtUsd(state.cash)}).`
    : `= ${pct.toFixed(1)}% of your paper cash (${fmtUsd(state.cash)} available).` +
      (pct > 50 ? ' Over half your cash in one trade — is that the plan?' : '');
  // With a size typed, the banner can also judge size-based flags
  // (sizing up after a loss) — still before the trade is confirmed.
  const coin = markets.find((m) => m.id === document.getElementById('f-coin-id').value);
  if (coin) showFlagBanner(computeOpenFlags(coin, Date.now(), size > 0 ? size : undefined));
}

function openTradeModal(coinId) {
  const coin = markets.find((m) => m.id === coinId);
  if (!coin) return;
  form.reset();
  clearChip();
  document.getElementById('f-coin-id').value = coin.id;
  document.getElementById('f-side').value = 'open';
  document.getElementById('f-coin-label').value = `${coin.name} (${coin.symbol.toUpperCase()}) @ ${fmtPrice(coin.current_price)}`;
  document.getElementById('trade-title').textContent = `Paper buy — ${coin.name}`;
  document.getElementById('trade-submit').textContent = 'Confirm paper buy';
  document.getElementById('f-size-wrap').style.display = '';
  updateSizeHint();
  // Surface habit flags BEFORE the trade can be confirmed — that's the point.
  showFlagBanner(computeOpenFlags(coin, Date.now()));
  modal.classList.remove('hidden');
}

function closePosition(positionId) {
  const p = state.positions.find((x) => x.id === positionId);
  if (!p) return;
  const { now, pnl } = positionValue(p);
  // Closing also goes through the log (the reason stays optional, as on opens).
  document.getElementById('f-coin-id').value = p.id; // position id in close mode
  document.getElementById('f-side').value = 'close';
  document.getElementById('f-coin-label').value = `${p.name} (${p.symbol.toUpperCase()}) @ ${fmtPrice(now)} · P&L ${fmtUsd(pnl)}`;
  document.getElementById('trade-title').textContent = `Close position — ${p.name}`;
  document.getElementById('trade-submit').textContent = 'Confirm close';
  document.getElementById('f-size-wrap').style.display = 'none';
  document.getElementById('f-size').value = Math.round(p.qty * p.entryPrice);
  form.querySelector('#f-reason').value = '';
  form.querySelector('#f-exit').value = '';
  clearChip();
  updateSizeHint();
  showFlagBanner([]);
  modal.classList.remove('hidden');
}

form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const side = document.getElementById('f-side').value;
  // The reason is optional: typed text wins, then the selected chip,
  // then an honest empty string. Habits are measured from behavior.
  const reason = document.getElementById('f-reason').value.trim() || selectedChip;
  const exitPlan = document.getElementById('f-exit').value.trim();
  const now = Date.now();

  if (side === 'open') {
    const coinId = document.getElementById('f-coin-id').value;
    const coin = markets.find((m) => m.id === coinId);
    const sizeUsd = parseFloat(document.getElementById('f-size').value);
    if (!coin || !(sizeUsd > 0)) return;
    if (sizeUsd > state.cash) { alert(`Not enough paper cash — you have ${fmtUsd(state.cash)}.`); return; }
    const flags = computeOpenFlags(coin, now, sizeUsd);
    const qty = sizeUsd / coin.current_price;
    state.positions.push({
      id: 'pos_' + now.toString(36), coinId: coin.id, symbol: coin.symbol, name: coin.name,
      qty, entryPrice: coin.current_price, openedAt: now, reason, exitPlan, flags,
    });
    state.cash -= sizeUsd;
    state.log.push({ ts: now, type: 'open', symbol: coin.symbol, name: coin.name, sizeUsd, price: coin.current_price, reason, exitPlan, flags });
  } else {
    const p = state.positions.find((x) => x.id === document.getElementById('f-coin-id').value);
    if (!p) return;
    const { now: priceNow, pnl } = positionValue(p);
    const proceeds = p.qty * priceNow;
    const closeFlags = computeCloseFlags(p, priceNow);
    state.cash += proceeds;
    state.realized += pnl;
    state.lastCloseByCoin[p.coinId] = { ts: now, pnl };
    state.lastClose = { ts: now, pnl, sizeUsd: p.qty * p.entryPrice }; // entry size, for the sizing-up check
    state.log.push({ ts: now, type: 'close', symbol: p.symbol, name: p.name, sizeUsd: proceeds, price: priceNow, reason, exitPlan, pnl, holdMs: now - p.openedAt, flags: closeFlags });
    state.positions = state.positions.filter((x) => x.id !== p.id);
  }

  state.lastTradeAt = now;
  save();
  modal.classList.add('hidden');
  showFlagBanner([]);
  renderAccount(); renderPositions(); renderLog();
});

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
  modal.classList.add('hidden'); showFlagBanner([]);
});
document.getElementById('refresh-btn').addEventListener('click', loadMarkets);
document.getElementById('token-search').addEventListener('input', renderScreener);
const screenerMoreBtn = document.getElementById('screener-more');
if (screenerMoreBtn) screenerMoreBtn.addEventListener('click', showMoreScreener);
document.getElementById('solana-toggle').addEventListener('change', loadMarkets);
document.getElementById('reset-btn').addEventListener('click', () => {
  if (!confirm('Reset the paper account and clear the decision log?')) return;
  state = defaultState(); save();
  renderAccount(); renderPositions(); renderLog();
});

// ---------------- Solana wallet (Phantom-compatible) ----------------
// Integration point: any injected Solana provider (Phantom, Solflare, Backpack)
// exposed as window.solana / window.phantom.solana. Connect + sign-message
// proves wallet ownership without any transaction or real funds.
function getSolanaProvider() {
  if (window.phantom && window.phantom.solana) return window.phantom.solana;
  if (window.solana) return window.solana;
  return null;
}

const walletBtn = document.getElementById('wallet-btn');
const walletStatus = document.getElementById('wallet-status');

const isUserRejection = (err) => err && (err.code === 4001 || /user (rejected|declined|cancel)/i.test(err.message || ''));

walletBtn.addEventListener('click', async () => {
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
    walletStatus.textContent = `Connected: ${shortKey}. This wallet does not support message signing, so ownership could not be verified — trading still works without it.`;
    walletBtn.textContent = 'Wallet connected ✓';
    return;
  }
  try {
    const message = `UvU Trades login proof\nWallet: ${pubkey}\nTime: ${new Date().toISOString()}`;
    const encoded = new TextEncoder().encode(message);
    const { signature } = await provider.signMessage(encoded, 'utf8');
    const sigPreview = Array.from(signature.slice(0, 8)).map((b) => b.toString(16).padStart(2, '0')).join('');
    walletStatus.textContent = `Connected & verified: ${shortKey} (signature ${sigPreview}…)`;
    walletBtn.textContent = 'Wallet connected ✓';
  } catch (err) {
    walletStatus.textContent = isUserRejection(err)
      ? `Connected: ${shortKey}, but the signature was declined — wallet not verified. Click Connect to try signing again.`
      : `Connected: ${shortKey}, but signing failed: ` + (err.message || err);
  }
});

// ---------------- boot ----------------
loadMarkets();
loadCooking();
renderLog();

// Auto-refresh prices every 60s (matches the server's 60s cache, so it costs
// no extra CoinGecko calls; the cooking endpoint caches server-side for 5
// minutes). Pauses while the tab is hidden; the in-flight guards inside
// loadMarkets / loadCooking keep a slow load from stacking.
setInterval(() => { if (!document.hidden) { loadMarkets(); loadCooking(); } }, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadMarkets(); loadCooking(); } });
