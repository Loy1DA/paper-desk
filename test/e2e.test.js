'use strict';
/**
 * End-to-end test for the Paper Desk front end (public/app.js).
 *
 * Runs app.js in a Node `vm` context with a minimal fake DOM, localStorage,
 * and fetch, then drives the real user flow:
 *   screener load → open (decision log + habit flags) → auto-refresh reprice
 *   → close at a loss → revenge-trade flag → log export builders
 *   → wallet connect/sign paths (verified, declined, absent, unsupported)
 *   → API failure / empty-result error states.
 *
 * Zero dependencies. Run:  npm test
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
function check(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed += 1;
  console.log(`  ok — ${name}`);
}
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// ---------------- fake DOM ----------------
function makeElement(id, registry) {
  const el = {
    id,
    value: '', checked: false, disabled: false, textContent: '', innerHTML: '', className: '',
    dataset: {}, style: {}, children: [],
    _handlers: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) { if (force === undefined) force = !this._set.has(c); force ? this._set.add(c) : this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    addEventListener(type, fn) { this._handlers[type] = fn; },
    querySelector(sel) { return registry.get(sel.replace(/^#/, '')); },
    querySelectorAll() { return []; },
    appendChild() {}, remove() {}, click() {}, reset() {},
  };
  // Like a real browser, setting innerHTML also determines textContent.
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (v) => { html = String(v); el.textContent = html.replace(/<[^>]*>/g, ''); },
  });
  return el;
}

function buildContext() {
  const registry = new Map();
  const getEl = (id) => {
    if (!registry.has(id)) registry.set(id, makeElement(id, registry));
    return registry.get(id);
  };
  const storage = new Map();

  let payload = { stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [] };
  let fetchImpl = async () => ({ ok: true, json: async () => payload });

  let timer = null;
  const sandbox = {
    console,
    TextEncoder, URL, Blob, setTimeout,
    setInterval: (fn, ms) => { timer = { fn, ms }; return 1; },
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    fetch: (url) => fetchImpl(url),
    alert: () => {},
    confirm: () => true,
    document: {
      hidden: false,
      body: makeElement('body', registry),
      getElementById: getEl,
      createElement: () => makeElement('created', registry),
      addEventListener: () => {},
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, sandbox, { filename: 'app.js' });

  return {
    sandbox, getEl,
    run: (code) => vm.runInContext(code, sandbox),
    setPayload: (p) => { payload = p; },
    setFetch: (fn) => { fetchImpl = fn; },
    getTimer: () => timer,
  };
}

const coin = (id, name, symbol, price, chg) => ({
  id, name, symbol, current_price: price, price_change_percentage_24h: chg,
  total_volume: 1_000_000, market_cap: 10_000_000, market_cap_rank: 1, image: '',
});

(async () => {
  console.log('Paper Desk E2E');
  const t = buildContext();
  const { getEl, run } = t;

  // ---- boot + screener on live-shaped data ----
  t.setPayload({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('surge-token', 'Surge Token', 'srg', 100, 12), coin('steady-token', 'Steady Token', 'std', 50, 1)],
  });
  await tick();
  // boot load ran before payload was set (empty) — refresh via the timer path:
  check('auto-refresh timer registered at 60s', t.getTimer() && t.getTimer().ms === 60_000);
  t.getTimer().fn();
  await tick();
  check('screener renders live rows', getEl('screener-body').innerHTML.includes('Surge Token'));
  check('account starts at $10,000 cash', run('state.cash') === 10_000);

  // ---- open #1: chasing-green flag + size hint + decision log enforced ----
  run("openTradeModal('surge-token')");
  check('chasing-green flag shown before confirming', getEl('flag-banner').innerHTML.includes('Chasing green'));
  getEl('f-size').value = '2500';
  run('updateSizeHint()');
  check('size hint shows % of paper cash', getEl('f-size-hint').textContent.includes('25.0%'));
  getEl('f-reason').value = 'Breakout over resistance with volume.';
  getEl('f-exit').value = 'Take profit +20%, cut at -10%.';
  getEl('trade-form')._handlers.submit({ preventDefault() {} });
  check('position opened', run('state.positions.length') === 1);
  check('cash reduced by size', run('state.cash') === 7_500);
  check('log entry written with flag attached', run('state.log.length') === 1 && run('state.log[0].flags.length') === 1);

  // ---- open #2 immediately: rapid re-entry (FOMO) flag ----
  run("openTradeModal('steady-token')");
  check('rapid re-entry flag shown', getEl('flag-banner').innerHTML.includes('Rapid re-entry'));
  getEl('f-size').value = '1000';
  getEl('f-reason').value = 'Second planned position.';
  getEl('f-exit').value = 'Exit at +15% or -8%.';
  getEl('trade-form')._handlers.submit({ preventDefault() {} });
  check('second position opened', run('state.positions.length') === 2 && run('state.cash') === 6_500);

  // ---- price drop + auto-refresh repricing ----
  t.setPayload({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('surge-token', 'Surge Token', 'srg', 80, 12), coin('steady-token', 'Steady Token', 'std', 50, 1)],
  });
  t.getTimer().fn();
  await tick();
  const pv = run("positionValue(state.positions.find(p => p.coinId === 'surge-token'))");
  check('position repriced after refresh (P&L -$500)', pv.now === 80 && pv.pnl === -500);

  // ---- close at a loss through the decision log ----
  const posId = run("state.positions.find(p => p.coinId === 'surge-token').id");
  run(`closePosition('${posId}')`);
  getEl('f-reason').value = 'Thesis broke; cutting per plan.';
  getEl('f-exit').value = 'Exited fully at market.';
  getEl('trade-form')._handlers.submit({ preventDefault() {} });
  check('realized P&L booked at -$500', run('state.realized') === -500);
  check('cash after close is $8,500', run('state.cash') === 8_500);
  check('close recorded for revenge detection', run("state.lastCloseByCoin['surge-token'].pnl") === -500);

  // ---- re-enter the loser immediately: revenge-trade flag ----
  run("openTradeModal('surge-token')");
  check('revenge-trade flag shown', getEl('flag-banner').innerHTML.includes('revenge trade'));
  getEl('trade-cancel')._handlers.click();
  check('cancel leaves account untouched', run('state.positions.length') === 1 && run('state.cash') === 8_500);

  // ---- decision-log export builders ----
  const csv = run('logToCsv()');
  check('CSV export has header + one row per entry', csv.startsWith('timestamp,type,symbol') && csv.trim().split('\n').length === run('state.log.length') + 1);
  check('CSV export carries reasons and flags', csv.includes('Breakout over resistance') && csv.includes('Chasing green'));
  const json = JSON.parse(run('logToJson()'));
  check('JSON export parses with all entries', json.entries.length === run('state.log.length') && json.account.realizedPnl === -500);

  // ---- wallet paths ----
  const status = getEl('wallet-status');
  const clickWallet = () => getEl('wallet-btn')._handlers.click();

  t.sandbox.phantom = undefined; t.sandbox.solana = undefined;
  await clickWallet();
  check('no wallet → clean install message', status.textContent.includes('No Solana wallet detected'));

  let signedMessage = null;
  const pubkeyStr = 'FakePubkey1111111111111111111111111111111';
  t.sandbox.phantom = { solana: {
    isPhantom: true,
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
    signMessage: async (msg, enc) => { signedMessage = { msg, enc }; return { signature: new Uint8Array(64).fill(7) }; },
  } };
  await clickWallet();
  check('connect + sign verifies', status.textContent.includes('Connected & verified'));
  check('sign-message is the human-readable proof', signedMessage && signedMessage.enc === 'utf8' &&
    new TextDecoder().decode(signedMessage.msg).includes('Paper Desk login proof') &&
    new TextDecoder().decode(signedMessage.msg).includes(pubkeyStr));

  t.sandbox.phantom = { solana: {
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
    signMessage: async () => { const e = new Error('User rejected the request.'); e.code = 4001; throw e; },
  } };
  await clickWallet();
  check('declined signature → clean message', status.textContent.includes('signature was declined'));

  t.sandbox.phantom = { solana: {
    connect: async () => { const e = new Error('User rejected the request.'); e.code = 4001; throw e; },
  } };
  await clickWallet();
  check('declined connect → clean message', status.textContent.includes('Connection request declined'));

  t.sandbox.phantom = { solana: {
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
  } };
  await clickWallet();
  check('wallet without signMessage → connected, unverified note', status.textContent.includes('does not support message signing'));

  // ---- market-data error states ----
  t.setFetch(async () => { throw new Error('network down'); });
  await run('loadMarkets()');
  check('API failure → clean screener error', getEl('screener-body').innerHTML.includes('failed to load'));
  check('API failure → stub banner visible', !getEl('stub-banner').classList.contains('hidden'));

  t.setFetch(async () => ({ ok: true, json: async () => ({ stubbed: true, stubReason: 'CoinGecko responded 429', source: 'STUB', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 0, 0)] }) }));
  await run('loadMarkets()');
  check('429 stub → rate-limit message in banner', getEl('stub-banner-text').innerHTML.includes('429'));
  check('stub data disables nothing in render (rows still listed)', getEl('screener-body').innerHTML.includes('Solana'));

  t.setFetch(async () => ({ ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [] }) }));
  await run('loadMarkets()');
  check('empty result → clean empty-state message', getEl('screener-body').innerHTML.includes('No tokens returned'));

  // ---- What's Cooking panel ----
  const cookingPayload = {
    stubbed: false, quiet: false, source: 'CoinGecko trending (test)', fetchedAt: new Date().toISOString(),
    specials: [
      { kind: 'category', name: 'The Test Narrative Special', sentence: 'A shelf of test coins everyone is searching for.', freshness: 'On the grill', change24hPct: 4.2 },
      { kind: 'coin', name: 'The Fresh Token Plate', sentence: 'Fresh Token appeared on the most-searched list for the first time.', freshness: 'Just smelling it', change24hPct: 2.1 },
    ],
  };
  const routeFetch = (cooking) => async (url) => url.includes('/api/cooking')
    ? { ok: true, json: async () => cooking }
    : { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [] }) };
  t.setFetch(routeFetch(cookingPayload));
  await run('loadCooking()');
  check("What's Cooking renders specials", getEl('cooking-list').innerHTML.includes('The Test Narrative Special'));
  check("What's Cooking shows freshness labels", getEl('cooking-list').innerHTML.includes('On the grill') && getEl('cooking-list').innerHTML.includes('Just smelling it'));
  check("What's Cooking shows the descriptive sentence", getEl('cooking-list').innerHTML.includes('most-searched list for the first time'));

  t.setFetch(routeFetch({ stubbed: false, quiet: true, source: 'CoinGecko trending (test)', fetchedAt: new Date().toISOString(), specials: [] }));
  await run('loadCooking()');
  check("What's Cooking quiet state renders cleanly", getEl('cooking-list').innerHTML.includes("kitchen's quiet"));

  t.setFetch(async () => { throw new Error('network down'); });
  await run('loadCooking()');
  check("What's Cooking fetch failure → clean quiet state, no crash", getEl('cooking-list').innerHTML.includes("kitchen's quiet") && getEl('cooking-source').textContent.includes('could not be reached'));

  // ---- top-250 universe + token search ----
  let surgePrice = 100;
  let lastMarketUrl = '';
  const widePayload = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [
      coin('surge-token', 'Surge Token', 'srg', surgePrice, 12),
      coin('steady-token', 'Steady Token', 'std', 50, 1),
      coin('quiet-token', 'Quiet Token', 'qtt', 10, 0),
    ],
  });
  t.setFetch(async (url) => {
    if (url.includes('/api/markets')) {
      lastMarketUrl = url;
      return { ok: true, json: async () => widePayload() };
    }
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await run('loadMarkets()');
  check('app requests per_page=250', lastMarketUrl.includes('per_page=250'));
  getEl('solana-toggle').checked = true;
  await run('loadMarkets()');
  check('Solana view also requests per_page=250', lastMarketUrl.includes('category=solana-ecosystem') && lastMarketUrl.includes('per_page=250'));
  getEl('solana-toggle').checked = false;
  await run('loadMarkets()');

  const searchBox = getEl('token-search');
  const typeSearch = (v) => { searchBox.value = v; searchBox._handlers.input(); };
  check('no search → all rows shown', ['Surge Token', 'Steady Token', 'Quiet Token'].every((n) => getEl('screener-body').innerHTML.includes(n)));

  typeSearch('quiet');
  check('search filters rows by name', getEl('screener-body').innerHTML.includes('Quiet Token') && !getEl('screener-body').innerHTML.includes('Surge Token'));
  check('search shows result count', getEl('search-count').textContent.includes('1 of 3'));
  typeSearch('SRG');
  check('search filters rows by symbol (case-insensitive)', getEl('screener-body').innerHTML.includes('Surge Token') && !getEl('screener-body').innerHTML.includes('Steady Token'));
  typeSearch('zzz-no-match');
  check('search with no matches → clean empty-search row', getEl('screener-body').innerHTML.includes('No tokens match your search'));
  typeSearch('');
  check('clearing search restores all rows', ['Surge Token', 'Steady Token', 'Quiet Token'].every((n) => getEl('screener-body').innerHTML.includes(n)) && getEl('search-count').textContent === '');

  // A position in a token that is filtered OUT of the screener view must
  // still reprice after a refresh — positions read the full markets array.
  run("openTradeModal('surge-token')");
  getEl('f-size').value = '1000';
  getEl('f-reason').value = 'Search-section position.';
  getEl('f-exit').value = 'Exit at +25% or -10%.';
  getEl('trade-form')._handlers.submit({ preventDefault() {} });
  typeSearch('quiet'); // surge-token now hidden from the table
  surgePrice = 130;
  await run('loadMarkets()'); // refresh re-applies the filter, keeps the text
  check('refresh preserves the search filter', !getEl('screener-body').innerHTML.includes('Surge Token') && getEl('screener-body').innerHTML.includes('Quiet Token'));
  const pv2 = run("positionValue(state.positions.find(p => p.coinId === 'surge-token'))");
  check('filtered-out position still reprices from full markets (P&L +$300)', pv2.now === 130 && pv2.pnl === 300);
  typeSearch('');

  console.log(`\nAll ${passed} checks passed.`);
})().catch((err) => { console.error(err.message || err); process.exit(1); });
