'use strict';
/**
 * Long Tail hackathon entry — tiny zero-dependency server.
 *
 * - Serves the static single-page app from ./public
 * - Proxies CoinGecko market data at /api/markets so the API key stays
 *   server-side (never shipped to the browser, never committed).
 * - Serves the What's Cooking trending panel at /api/cooking (trending
 *   narratives with freshness labels, snapshot-diffed; degrades to a
 *   quiet state when the API is unreachable).
 * - If the CoinGecko API is unreachable or rate-limited, /api/markets
 *   returns clearly-marked STUB data (stubbed: true) so the app still runs.
 *
 * Run:  node server.js        (or: npm start)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// ---------- tiny .env loader (no dependencies) ----------
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.COINGECKO_API_KEY || '';
const API_PLAN = (process.env.COINGECKO_API_PLAN || 'demo').toLowerCase();
const CG_BASE = API_PLAN === 'pro'
  ? 'https://pro-api.coingecko.com/api/v3'
  : 'https://api.coingecko.com/api/v3';

// ---------- stub data (used ONLY when the live API fails) ----------
const STUB_MARKETS = [
  { id: 'solana', symbol: 'sol', name: 'Solana', current_price: 0, market_cap: 0, total_volume: 0, price_change_percentage_24h: 0 },
  { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 0, market_cap: 0, total_volume: 0, price_change_percentage_24h: 0 },
  { id: 'ethereum', symbol: 'eth', name: 'Ethereum', current_price: 0, market_cap: 0, total_volume: 0, price_change_percentage_24h: 0 },
].map((c, i) => ({ ...c, market_cap_rank: i + 1, image: '' }));

// ---------- CoinGecko fetch with a short in-memory cache ----------
let cache = { at: 0, key: '', payload: null };
const CACHE_MS = 60_000; // respect public rate limits
const CG_PAGE_SIZE = 100; // CoinGecko's /coins/markets per-page maximum
const MAX_MARKETS = 100;  // widest universe /api/markets will serve (top 100 = one CoinGecko page)

async function fetchMarketsPage({ category, page, pageSize, ids }) {
  const params = new URLSearchParams({
    vs_currency: 'usd',
    order: 'market_cap_desc',
    per_page: String(pageSize),
    page: String(page),
    sparkline: 'true',
    price_change_percentage: '24h',
  });
  if (category) params.set('category', category); // e.g. "solana-ecosystem"
  if (ids) params.set('ids', ids); // specific coins, e.g. held positions / search picks

  const headers = { accept: 'application/json' };
  if (API_KEY) {
    headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
  }

  const res = await fetch(`${CG_BASE}/coins/markets?${params}`, { headers });
  if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('Unexpected CoinGecko payload');
  return data;
}

async function fetchMarkets({ category, perPage, ids }) {
  // By-id lookups (held coins missing from the list on screen, search
  // picks) bypass the list cache and ask CoinGecko for exactly those
  // coins, so a position can be priced — and sold — even when the
  // screener isn't showing it.
  if (ids && ids.length) {
    const rows = await fetchMarketsPage({ ids: ids.join(','), page: 1, pageSize: Math.max(ids.length, 1) });
    return {
      stubbed: false,
      source: API_KEY ? `CoinGecko API (${API_PLAN} key)` : 'CoinGecko API (keyless public)',
      fetchedAt: new Date().toISOString(),
      markets: rows,
      benchmarkBtcChange24h: await btcBenchmark(rows),
    };
  }
  const cacheKey = `${category}|${perPage}`;
  if (cache.payload && cache.key === cacheKey && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.payload, cached: true };
  }

  // CoinGecko returns at most 100 rows per page, so a wider universe is
  // fetched as parallel pages and merged. Every page comes back in
  // market-cap order, so concatenating the pages in order preserves the
  // global order.
  const pageCount = Math.ceil(perPage / CG_PAGE_SIZE);
  const pages = await Promise.all(
    Array.from({ length: pageCount }, (_, i) =>
      fetchMarketsPage({
        category,
        page: i + 1,
        // Always a full-size page: CoinGecko paginates by the requested
        // page size, so a short last page would re-read earlier rows
        // instead of the tail. The merged slice trims the excess.
        pageSize: CG_PAGE_SIZE,
      }).then((rows) => ({ ok: true, rows }), (err) => ({ ok: false, err })),
    ),
  );
  // Page 1 is the spine: if it failed, the whole request failed and the
  // route degrades to stub data exactly as before. A later page failing
  // just truncates the universe at the rows already gathered.
  if (!pages[0].ok) throw pages[0].err;
  const merged = [];
  for (const p of pages) {
    if (!p.ok) break;
    merged.push(...p.rows);
    if (p.rows.length < CG_PAGE_SIZE) break; // upstream ran out of rows
  }

  const payload = {
    stubbed: false,
    source: API_KEY ? `CoinGecko API (${API_PLAN} key)` : 'CoinGecko API (keyless public)',
    fetchedAt: new Date().toISOString(),
    markets: merged.slice(0, perPage),
    // The Bitcoin benchmark rides every payload so the client's
    // market-relative rules judge against the same Bitcoin in every
    // view — including the Solana-ecosystem list, which has no BTC.
    benchmarkBtcChange24h: await btcBenchmark(merged),
  };
  cache = { at: Date.now(), key: cacheKey, payload };
  return payload;
}

// Bitcoin's 24h change, tracked across fetches: learned free whenever
// a fetched list contains BTC; otherwise fetched directly (one row),
// cached for five minutes.
let btcBenchmarkCache = { at: 0, value: null };
async function btcBenchmark(merged) {
  const row = (merged || []).find((m) => m.id === 'bitcoin');
  if (row && row.price_change_percentage_24h != null) {
    btcBenchmarkCache = { at: Date.now(), value: row.price_change_percentage_24h };
    return btcBenchmarkCache.value;
  }
  if (btcBenchmarkCache.value != null && Date.now() - btcBenchmarkCache.at < 5 * 60 * 1000) {
    return btcBenchmarkCache.value;
  }
  try {
    const params = new URLSearchParams({ vs_currency: 'usd', ids: 'bitcoin', price_change_percentage: '24h' });
    const headers = { accept: 'application/json' };
    if (API_KEY) headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
    const res = await fetch(`${CG_BASE}/coins/markets?${params}`, { headers });
    if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
    const rows = await res.json();
    const v = Array.isArray(rows) && rows[0] ? rows[0].price_change_percentage_24h : null;
    if (v != null) btcBenchmarkCache = { at: Date.now(), value: v };
  } catch { /* keep the last known benchmark (or null) */ }
  return btcBenchmarkCache.value;
}

// ---------- CoinGecko search (the long tail past the top 100) ----------
let searchCache = { at: 0, key: '', payload: null };
async function fetchSearch(q) {
  if (searchCache.payload && searchCache.key === q && Date.now() - searchCache.at < CACHE_MS) {
    return { ...searchCache.payload, cached: true };
  }
  const headers = { accept: 'application/json' };
  if (API_KEY) headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
  const res = await fetch(`${CG_BASE}/search?query=${encodeURIComponent(q)}`, { headers });
  if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
  const j = await res.json();
  const results = (Array.isArray(j.coins) ? j.coins : []).slice(0, 10).map((c) => ({
    id: c.id, name: c.name, symbol: c.symbol, market_cap_rank: c.market_cap_rank ?? null,
  }));
  const payload = { results };
  searchCache = { at: Date.now(), key: q, payload };
  return payload;
}

// ---------- Solana network: live on-chain data ----------
let solanaCache = { at: 0, payload: null };
const SOLANA_RPC = 'https://api.mainnet-beta.solana.com';
async function rpcCall(method, params) {
  const res = await fetch(SOLANA_RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`Solana RPC responded ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || 'Solana RPC error');
  return j.result;
}
async function fetchSolana() {
  if (solanaCache.payload && Date.now() - solanaCache.at < 30_000) {
    return { ...solanaCache.payload, cached: true };
  }
  const [slot, epochInfo, perf] = await Promise.all([
    rpcCall('getSlot'),
    rpcCall('getEpochInfo'),
    rpcCall('getRecentPerformanceSamples', [1]).catch(() => null),
  ]);
  let tps = null;
  if (Array.isArray(perf) && perf[0] && perf[0].samplePeriodSecs > 0) {
    tps = perf[0].numTransactions / perf[0].samplePeriodSecs;
  }
  const payload = { slot, epoch: epochInfo && epochInfo.epoch, tps, fetchedAt: new Date().toISOString() };
  solanaCache = { at: Date.now(), payload };
  return payload;
}

// ---------- What's Cooking: trending narratives with freshness labels ----------
// Port of the standalone scanner's approach: pull CoinGecko's trending
// surface, keep a dated snapshot of what trended, and diff against the
// previous snapshot to label how fresh each narrative is.
// Snapshots live in ./data (gitignored) — one JSON file per UTC day:
//   { day, coins: { <coinId>: <consecutive-day streak> },
//         categories: { <category name>: <streak> } }
// Freshness rule (deterministic; also documented in the README):
//   - the move already happened (24h change >= +50% for a coin, >= +15%
//     market-cap change for a category), OR a streak of >= 3 days
//       -> "Everybody's already eating"
//   - first appearance in our snapshots
//       -> "Just smelling it"
//   - otherwise (seen before, still building)
//       -> "On the grill"
// Everything served here is descriptive only — what people are searching
// for, never a recommendation.
const DATA_DIR = path.join(__dirname, 'data');
let cookingCache = { at: 0, payload: null };
const COOKING_CACHE_MS = 5 * 60_000; // trending moves slowly; be gentle on rate limits
const COIN_SATURATE_PCT = 50;
const CATEGORY_SATURATE_PCT = 15;

async function cgFetchJson(pathname) {
  const headers = { accept: 'application/json' };
  if (API_KEY) {
    headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
  }
  const res = await fetch(`${CG_BASE}${pathname}`, { headers });
  if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
  return res.json();
}

function utcDay(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function readSnapshot(day) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, `snapshot-${day}.json`), 'utf8'));
  } catch { return null; }
}

function previousSnapshot(today) {
  try {
    const days = fs.readdirSync(DATA_DIR)
      .map((fn) => { const m = /^snapshot-(\d{4}-\d{2}-\d{2})\.json$/.exec(fn); return m ? m[1] : null; })
      .filter((d) => d && d < today)
      .sort();
    return days.length ? readSnapshot(days[days.length - 1]) : null;
  } catch { return null; }
}

function writeSnapshot(snap) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, `snapshot-${snap.day}.json`), JSON.stringify(snap, null, 2));
  } catch (err) {
    console.warn(`[cooking] snapshot write failed (${err.message}) — labels continue without history`);
  }
}

function freshnessLabel({ seenBefore, streak, changePct, saturatePct }) {
  if (changePct != null && changePct >= saturatePct) return "Everybody's already eating";
  if (!seenBefore) return 'Just smelling it';
  if (streak >= 3) return "Everybody's already eating";
  return 'On the grill';
}

function moveText(changePct) {
  if (changePct == null || isNaN(changePct)) return null;
  return `${changePct >= 0 ? 'up' : 'down'} ${Math.abs(changePct).toFixed(1)}% in the last day`;
}

function buildSpecials(trending, gainersById, prev, streaks) {
  const cats = (Array.isArray(trending.categories) ? trending.categories : [])
    .filter((c) => c && c.name);
  const catSpecials = cats.map((c) => {
    const data = (c.data && typeof c.data === 'object') ? c.data : {};
    const mcChange = (data.market_cap_change_percentage_24h && typeof data.market_cap_change_percentage_24h === 'object')
      ? data.market_cap_change_percentage_24h.usd : null;
    const change = mcChange != null ? mcChange
      : (typeof c.market_cap_1h_change === 'number' ? c.market_cap_1h_change : null);
    const streak = streaks.categories[c.name] || 1;
    const seenBefore = Boolean(prev && prev.categories && c.name in prev.categories);
    const freshness = freshnessLabel({ seenBefore, streak, changePct: change, saturatePct: CATEGORY_SATURATE_PCT });
    const move = moveText(change);
    const tail = freshness === 'Just smelling it'
      ? ' It only just appeared among the trending groups.'
      : freshness === "Everybody's already eating"
        ? ' By now it is the headline, not the rumour.'
        : ` It has been trending ${streak} day${streak === 1 ? '' : 's'} running.`;
    const count = c.coins_count != null ? c.coins_count : 'several';
    // The lead must agree with the freshness label: a first sighting is
    // a new shelf, not a crowded one. (Audit catch, 2026-12-03: the old
    // text called every shelf "getting crowded", then contradicted
    // itself with "it only just appeared" on first sightings.)
    const lead = freshness === 'Just smelling it'
      ? `${c.name} is a new shelf on the board: ${count} coins in this group are showing up in searches`
      : freshness === "Everybody's already eating"
        ? `${c.name} is the shelf getting crowded: ${count} coins in this group keep showing up in searches`
        : `${c.name} is filling up: ${count} coins in this group keep showing up in searches`;
    return {
      kind: 'category',
      name: `The ${c.name} Special`,
      sentence: `${lead}${move ? `, and the group as a whole is ${move}` : ''}.${tail}`,
      freshness,
      change24hPct: change != null ? change : null,
      _abs: Math.abs(change || 0),
    };
  }).sort((a, b) => b._abs - a._abs).slice(0, 2);

  const coins = (Array.isArray(trending.coins) ? trending.coins : [])
    .filter((e) => e && e.item && e.item.id && e.item.name);
  const coinSpecials = coins.slice(0, 6).map((entry) => {
    const item = entry.item;
    const fromTrending = (item.data && item.data.price_change_percentage_24h)
      ? item.data.price_change_percentage_24h.usd : null;
    const change = fromTrending != null ? fromTrending : (gainersById.get(item.id) != null ? gainersById.get(item.id) : null);
    const streak = streaks.coins[item.id] || 1;
    const seenBefore = Boolean(prev && prev.coins && item.id in prev.coins);
    const freshness = freshnessLabel({ seenBefore, streak, changePct: change, saturatePct: COIN_SATURATE_PCT });
    const move = moveText(change);
    const label = `${item.name} (${String(item.symbol || '').toUpperCase()})`;
    let sentence;
    if (freshness === 'Just smelling it') {
      sentence = `${label} appeared on the most-searched list for the first time in our snapshots${move ? `, and it is ${move}` : ''}. A first sighting is where narratives show up earliest — this is a sighting, not a story yet.`;
    } else if (freshness === "Everybody's already eating") {
      sentence = streak >= 2
        ? `${label} has been on the most-searched list ${streak} days running${move ? ` and is already ${move}` : ''}. Whatever the story is, it is already on every front page — the crowd is seated.`
        : `${label} is all over the most-searched list${move ? ` and is already ${move}` : ''}. The move happened fast and in public — the crowd is seated.`;
    } else {
      sentence = `${label} has been on the most-searched list ${streak} day${streak === 1 ? '' : 's'} in a row${move ? ` and is ${move}` : ''}. The attention is sticking around instead of passing through.`;
    }
    return {
      kind: 'coin',
      coinId: item.id,
      name: `The ${item.name} Plate`,
      sentence,
      freshness,
      change24hPct: change != null ? change : null,
    };
  });

  return [...catSpecials, ...coinSpecials].slice(0, 4)
    .map((s) => { const { _abs, ...rest } = s; return rest; });
}

async function fetchCooking() {
  if (cookingCache.payload && Date.now() - cookingCache.at < COOKING_CACHE_MS) {
    return { ...cookingCache.payload, cached: true };
  }
  const trending = await cgFetchJson('/search/trending');
  if (!trending || typeof trending !== 'object') throw new Error('Unexpected CoinGecko payload');

  // Top gainers (from the markets list, sorted by 24h change) corroborate
  // the 24h move when a trending entry does not carry one.
  let gainersById = new Map();
  try {
    const markets = await cgFetchJson('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&sparkline=false&price_change_percentage=24h');
    if (Array.isArray(markets)) {
      gainersById = new Map(markets
        .filter((c) => c.price_change_percentage_24h != null)
        .sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h)
        .slice(0, 25)
        .map((c) => [c.id, c.price_change_percentage_24h]));
    }
  } catch { /* gainers are corroboration only — trending alone still serves */ }

  const today = utcDay();
  const prev = previousSnapshot(today);
  let todaySnap = readSnapshot(today);
  if (!todaySnap) {
    const cont = prev && prev.day === utcDay(-1) ? prev : null;
    todaySnap = { day: today, coins: {}, categories: {} };
    for (const entry of trending.coins || []) {
      const id = entry && entry.item && entry.item.id;
      if (id) todaySnap.coins[id] = cont && cont.coins[id] ? cont.coins[id] + 1 : 1;
    }
    for (const c of trending.categories || []) {
      if (c && c.name) todaySnap.categories[c.name] = cont && cont.categories[c.name] ? cont.categories[c.name] + 1 : 1;
    }
    writeSnapshot(todaySnap);
  }
  const streaks = { coins: todaySnap.coins || {}, categories: todaySnap.categories || {} };

  const specials = buildSpecials(trending, gainersById, prev, streaks);
  const payload = {
    stubbed: false,
    quiet: specials.length === 0,
    source: API_KEY ? `CoinGecko trending (${API_PLAN} key)` : 'CoinGecko trending (keyless public)',
    fetchedAt: new Date().toISOString(),
    specials,
  };
  cookingCache = { at: Date.now(), payload };
  return payload;
}

// ---------- static file serving ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const PUBLIC_DIR = path.join(__dirname, 'public');

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, apiKeyConfigured: Boolean(API_KEY), plan: API_PLAN }));
  }

  if (url.pathname === '/api/solana') {
    // Live on-chain data (slot, epoch, throughput) from the public
    // Solana RPC — the chain as product data, not just a login button.
    try {
      const payload = await fetchSolana();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      console.warn(`[api] Solana RPC failed (${err.message})`);
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Solana RPC unreachable' }));
    }
  }

  if (url.pathname === '/api/search') {
    // CoinGecko's own search — how the screener reaches past the
    // loaded top 100 into the actual long tail.
    const q = (url.searchParams.get('q') || '').trim().slice(0, 64);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (q.length < 2) return res.end(JSON.stringify({ results: [] }));
    try {
      const payload = await fetchSearch(q);
      return res.end(JSON.stringify(payload));
    } catch (err) {
      console.warn(`[api] CoinGecko search failed (${err.message})`);
      return res.end(JSON.stringify({ results: [] }));
    }
  }

  if (url.pathname === '/api/markets') {
    const category = url.searchParams.get('category') || '';
    const idsParam = (url.searchParams.get('ids') || '')
      .split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9-]+$/.test(s)).slice(0, 25);
    const perPage = Math.min(Math.max(parseInt(url.searchParams.get('per_page') || '50', 10) || 50, 1), MAX_MARKETS);
    try {
      const payload = await fetchMarkets({ category, perPage, ids: idsParam.length ? idsParam : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      // Graceful degradation: clearly-marked stub data so the demo never hard-fails.
      // stubReason carries the failure (e.g. "CoinGecko responded 429") so the UI
      // can show a clean, specific message instead of a generic error.
      console.warn(`[api] CoinGecko fetch failed (${err.message}); serving STUB data`);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        stubbed: true,
        stubReason: err.message,
        source: 'STUB DATA — CoinGecko API unreachable, prices are placeholders',
        fetchedAt: new Date().toISOString(),
        markets: STUB_MARKETS,
      }));
    }
  }

  if (url.pathname === '/api/cooking') {
    try {
      const payload = await fetchCooking();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      // Graceful degradation: serve the last good reading if we have one,
      // otherwise a clean "kitchen's quiet" state — never crash the app.
      console.warn(`[cooking] trending fetch failed (${err.message})`);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (cookingCache.payload) {
        return res.end(JSON.stringify({ ...cookingCache.payload, stale: true }));
      }
      return res.end(JSON.stringify({
        stubbed: false,
        quiet: true,
        source: 'CoinGecko trending unreachable — the kitchen is quiet right now',
        fetchedAt: new Date().toISOString(),
        specials: [],
      }));
    }
  }

  return serveStatic(req, res, url.pathname);
});

server.listen(PORT, () => {
  console.log(`Long Tail entry listening on port ${PORT}`);
  console.log(`CoinGecko: ${API_KEY ? `${API_PLAN} key configured` : 'keyless public access (rate-limited)'}`);
});

// Clean shutdown on hosted platforms (they send SIGTERM on redeploy/scale-down).
process.on('SIGTERM', () => server.close(() => process.exit(0)));
