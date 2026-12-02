'use strict';
/* Paper Desk — front end.
 * Paper trading + mandatory decision log. State lives in localStorage.
 * Market data comes from our own /api/markets proxy (CoinGecko server-side).
 */

// ---------------- state ----------------
const START_CASH = 10_000;
const LS_KEY = 'paperdesk.v1';

const defaultState = () => ({
  cash: START_CASH,
  realized: 0,
  positions: [],   // {id, coinId, symbol, name, qty, entryPrice, openedAt, reason, exitPlan, flags:[]}
  log: [],         // {ts, type:'open'|'close', symbol, name, sizeUsd, price, reason, exitPlan, pnl, flags:[]}
  lastCloseByCoin: {}, // coinId -> {ts, pnl} for revenge-trade detection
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
const FOMO_WINDOW_MS = 10 * 60 * 1000;     // any new trade <10 min after the previous one
const FOMO_SURGE_PCT = 8;                  // buying a coin already up >8% in 24h

function computeOpenFlags(coin, now) {
  const flags = [];
  const lastClose = state.lastCloseByCoin[coin.id];
  if (lastClose && lastClose.pnl < 0 && now - lastClose.ts < REVENGE_WINDOW_MS) {
    flags.push('⚑ Possible revenge trade — you closed this token at a loss less than 30 minutes ago.');
  }
  if (state.lastTradeAt && now - state.lastTradeAt < FOMO_WINDOW_MS) {
    flags.push('⚑ Rapid re-entry — less than 10 minutes since your last trade. FOMO check: is this the plan, or the feeling?');
  }
  if ((coin.price_change_percentage_24h ?? 0) > FOMO_SURGE_PCT) {
    flags.push(`⚑ Chasing green — this token is already up ${fmtPct(coin.price_change_percentage_24h)} in 24h.`);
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
  const q = solanaOnly ? '?category=solana-ecosystem&per_page=250' : '?per_page=250';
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

function renderScreener() {
  const body = document.getElementById('screener-body');
  const visible = visibleMarkets();
  renderSearchCount(visible.length);
  if (!markets.length) {
    body.innerHTML = marketsError
      ? '<tr><td colspan="7" class="muted">Market data failed to load. Check your connection and hit <strong>Refresh prices</strong> above.</td></tr>'
      : '<tr><td colspan="7" class="muted">No tokens returned for this filter right now. Try the other view or Refresh prices.</td></tr>';
    return;
  }
  if (!visible.length) {
    body.innerHTML = '<tr><td colspan="7" class="muted">No tokens match your search. Clear the search to see the full list.</td></tr>';
    return;
  }
  body.innerHTML = visible.map((c) => `
    <tr>
      <td>${c.market_cap_rank ?? '—'}</td>
      <td><strong>${esc(c.name)}</strong> <span class="muted">${esc((c.symbol || '').toUpperCase())}</span></td>
      <td>${fmtPrice(c.current_price)}</td>
      <td class="${(c.price_change_percentage_24h ?? 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(c.price_change_percentage_24h)}</td>
      <td>${fmtBig(c.total_volume)}</td>
      <td>${fmtBig(c.market_cap)}</td>
      <td><button class="btn btn-small" data-trade="${esc(c.id)}" ${marketsStubbed ? 'disabled title="Stub data — trading disabled"' : ''}>Paper buy</button></td>
    </tr>`).join('');
  body.querySelectorAll('[data-trade]').forEach((btn) =>
    btn.addEventListener('click', () => openTradeModal(btn.dataset.trade)));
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
    body.innerHTML = '<tr><td colspan="6" class="muted">No open positions. Pick a token above and paper-trade it — with a reason.</td></tr>';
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

function renderLog() {
  const list = document.getElementById('log-list');
  document.getElementById('export-json-btn').disabled = !state.log.length;
  document.getElementById('export-csv-btn').disabled = !state.log.length;
  if (!state.log.length) { list.innerHTML = '<p class="muted">No trades yet.</p>'; return; }
  list.innerHTML = state.log.slice().reverse().map((e) => `
    <div class="log-entry">
      <div class="head">
        <span><strong>${e.type === 'open' ? 'OPEN' : 'CLOSE'} ${esc(e.symbol.toUpperCase())}</strong>
        ${(e.flags || []).map((f) => `<span class="flag" title="${esc(f)}">flag</span>`).join('')}</span>
        <span class="muted">${new Date(e.ts).toLocaleString()} · ${fmtUsd(e.sizeUsd, 0)} @ ${fmtPrice(e.price)}
        ${e.type === 'close' ? ` · P&amp;L <span class="${e.pnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(e.pnl)}</span>` : ''}</span>
      </div>
      <p><strong>Reason:</strong> ${esc(e.reason)}</p>
      <p><strong>Exit plan:</strong> ${esc(e.exitPlan)}</p>
      ${(e.flags || []).map((f) => `<p class="neg">${esc(f)}</p>`).join('')}
    </div>`).join('');
}

function showFlagBanner(flags) {
  const banner = document.getElementById('flag-banner');
  if (!flags.length) { banner.classList.add('hidden'); return; }
  banner.innerHTML = '<strong>Habit check before you trade:</strong><br>' + flags.map(esc).join('<br>');
  banner.classList.remove('hidden');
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
}

function openTradeModal(coinId) {
  const coin = markets.find((m) => m.id === coinId);
  if (!coin) return;
  form.reset();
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
  // Closing also goes through the log: reason + how the exit matched the plan.
  document.getElementById('f-coin-id').value = p.id; // position id in close mode
  document.getElementById('f-side').value = 'close';
  document.getElementById('f-coin-label').value = `${p.name} (${p.symbol.toUpperCase()}) @ ${fmtPrice(now)} · P&L ${fmtUsd(pnl)}`;
  document.getElementById('trade-title').textContent = `Close position — ${p.name}`;
  document.getElementById('trade-submit').textContent = 'Confirm close';
  document.getElementById('f-size-wrap').style.display = 'none';
  document.getElementById('f-size').value = Math.round(p.qty * p.entryPrice);
  form.querySelector('#f-reason').value = '';
  form.querySelector('#f-exit').value = '';
  updateSizeHint();
  showFlagBanner([]);
  modal.classList.remove('hidden');
}

form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const side = document.getElementById('f-side').value;
  const reason = document.getElementById('f-reason').value.trim();
  const exitPlan = document.getElementById('f-exit').value.trim();
  if (!reason || !exitPlan) return; // required by the form too — belt and suspenders
  const now = Date.now();

  if (side === 'open') {
    const coinId = document.getElementById('f-coin-id').value;
    const coin = markets.find((m) => m.id === coinId);
    const sizeUsd = parseFloat(document.getElementById('f-size').value);
    if (!coin || !(sizeUsd > 0)) return;
    if (sizeUsd > state.cash) { alert(`Not enough paper cash — you have ${fmtUsd(state.cash)}.`); return; }
    const flags = computeOpenFlags(coin, now);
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
    state.cash += proceeds;
    state.realized += pnl;
    state.lastCloseByCoin[p.coinId] = { ts: now, pnl };
    state.log.push({ ts: now, type: 'close', symbol: p.symbol, name: p.name, sizeUsd: proceeds, price: priceNow, reason, exitPlan, pnl, flags: [] });
    state.positions = state.positions.filter((x) => x.id !== p.id);
  }

  state.lastTradeAt = now;
  save();
  modal.classList.add('hidden');
  showFlagBanner([]);
  renderAccount(); renderPositions(); renderLog();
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
    const message = `Paper Desk login proof\nWallet: ${pubkey}\nTime: ${new Date().toISOString()}`;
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
