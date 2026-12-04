'use strict';
/**
 * End-to-end test for the UvU Trades front end (public/app.js).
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

// ---------------- controlled clock ----------------
// Why this exists: every trade in this suite is submitted in a tight
// loop, and the app stamps each log entry with Date.now(). Two trades
// can land in the same millisecond. The report code orders and windows
// history by those stamps (a close and the opens "after" it; the opens
// before a slice boundary), so a tie silently moves an entry across a
// boundary and the same scenario scores differently from run to run
// (You vs You delta +12 vs +8; tilt window 3 vs 2 opens). A real person
// cannot confirm two trades inside one millisecond, so the test must
// not either. Inside the app's sandbox, Date.now() is the real clock
// but never returns a value it already returned: a tie is bumped by 1 ms.
// Same-millisecond timing is thereby ruled out; nothing else about time changes
// (hold-time, freshness and 30-minute-window checks all still run on
// real, monotonic milliseconds).
let lastClockMs = 0;
const strictClock = () => {
  const real = Date.now();
  lastClockMs = real > lastClockMs ? real : lastClockMs + 1;
  return lastClockMs;
};
const installStrictClock = (context) => {
  context.__strictClock = strictClock;
  vm.runInContext(`(() => {
    const RealDate = Date;
    const clock = globalThis.__strictClock;
    delete globalThis.__strictClock;
    class StrictDate extends RealDate {
      constructor(...args) { if (args.length === 0) super(clock()); else super(...args); }
      static now() { return clock(); }
    }
    globalThis.Date = StrictDate;
  })()`, context);
};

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
    _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; },
    removeAttribute(k) { delete this._attrs[k]; },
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

function buildContext(seed) {
  const registry = new Map();
  const getEl = (id) => {
    if (!registry.has(id)) registry.set(id, makeElement(id, registry));
    return registry.get(id);
  };
  const storage = new Map(Object.entries(seed || {}));

  let payload = { stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [] };
  let fetchImpl = async () => ({ ok: true, json: async () => payload });

  let timer = null;
  const sandbox = {
    console,
    TextEncoder, URL, Blob, setTimeout, clearTimeout, AbortController,
    setInterval: (fn, ms) => { timer = { fn, ms }; return 1; },
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    fetch: (url, opts) => fetchImpl(url, opts),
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
  installStrictClock(sandbox);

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
// Same fixture with a 7-day sparkline series attached (drives the
// bought-the-top / sold-the-bottom flags).
const coinS = (id, name, symbol, price, chg, spark) => ({
  ...coin(id, name, symbol, price, chg), sparkline_in_7d: { price: spark },
});

(async () => {
  console.log('UvU Trades E2E');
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

  // ---- open #1: chasing-green flag + size hint + decision log entry ----
  run("openTradeModal('surge-token')");
  check('chasing-green flag shown before confirming', getEl('modal-flags').innerHTML.includes('Chasing green'));
  getEl('f-size').value = '2500';
  run('updateSizeHint()');
  check('size hint shows % of paper cash', getEl('f-size-hint').textContent.includes('25.0%'));
  getEl('f-reason').value = 'Breakout over resistance with volume.';
  getEl('f-exit-target').value = '20'; getEl('f-exit-stop').value = '10';
  await getEl('trade-form')._handlers.submit({ preventDefault() {} })
  check('position opened', run('state.positions.length') === 1);
  check('cash reduced by size', run('state.cash') === 7_500);
  check('log entry written with flags attached', run('state.log.length') === 1 && run('state.log[0].flags.length') === 2); // chasing green + oversized ($2,500 = 25% of the account)

  // ---- open #2 immediately, a DIFFERENT token never closed: NOT rapid
  // re-entry (Eric's catch, 2026-12-03 — re-entry needs an exit first) ----
  run("openTradeModal('steady-token')");
  check('no rapid re-entry flag on a first buy of a different token', !getEl('modal-flags').innerHTML.includes('Rapid re-entry'));
  getEl('f-size').value = '1000';
  getEl('f-reason').value = 'Second planned position.';
  getEl('f-exit-target').value = '15'; getEl('f-exit-stop').value = '8';
  await getEl('trade-form')._handlers.submit({ preventDefault() {} })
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
  run('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  getEl('f-reason').value = 'Thesis broke; cutting per plan.';
  await getEl('trade-form')._handlers.submit({ preventDefault() {} })
  check('realized P&L booked at -$500', run('state.realized') === -500);
  check('cash after close is $8,500', run('state.cash') === 8_500);
  check('close recorded for revenge detection', run("state.lastCloseByCoin['surge-token'].pnl") === -500);

  // ---- re-enter the loser immediately: revenge-trade flag ----
  run("openTradeModal('surge-token')");
  check('revenge-trade flag shown', getEl('modal-flags').innerHTML.includes('revenge trade'));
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

  // A REAL ed25519 keypair: the app verifies the signature against the
  // wallet's public key (RFC 8032), so the stub must actually sign.
  const { generateKeyPairSync, sign: edSign, webcrypto } = require('node:crypto');
  t.sandbox.crypto = webcrypto;
  const kp = generateKeyPairSync('ed25519');
  const pubRaw = Buffer.from(kp.publicKey.export({ format: 'jwk' }).x, 'base64url');
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const b58encode = (buf) => {
    let n = BigInt('0x' + buf.toString('hex'));
    let out = '';
    while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
    for (const b of buf) { if (b === 0) out = '1' + out; else break; }
    return out || '1';
  };
  const pubkeyStr = b58encode(pubRaw);
  let signedMessage = null;
  t.sandbox.phantom = { solana: {
    isPhantom: true,
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
    signMessage: async (msg, enc) => { signedMessage = { msg, enc }; return { signature: edSign(null, Buffer.from(msg), kp.privateKey) }; },
  } };
  await clickWallet();
  check('connect + sign verifies (a real ed25519 signature)', status.textContent.includes('Connected & verified'));
  check('sign-message is the human-readable proof', signedMessage && signedMessage.enc === 'utf8' &&
    new TextDecoder().decode(signedMessage.msg).includes('UvU Trades login proof') &&
    new TextDecoder().decode(signedMessage.msg).includes(pubkeyStr));
  check('verified connect loads the wallet its own fresh paper account',
    run('state.log.length') === 0 && run('state.cash') === 10000);
  check('guest account is preserved untouched under its own key',
    run("JSON.parse(localStorage.getItem('uvutrades.v1')).realized") === -500);
  await clickWallet(); // the button is now Disconnect
  check('disconnect returns to the guest account, history intact',
    run('state.realized') === -500 && run('state.log.length') > 0 && status.textContent.includes('guest paper account'));

  // A garbage signature must NOT verify, and must not switch accounts.
  t.sandbox.phantom = { solana: {
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
    signMessage: async () => ({ signature: new Uint8Array(64).fill(7) }),
  } };
  await clickWallet();
  check('invalid signature → not verified, no account switch',
    status.textContent.includes('did NOT verify') && run('state.realized') === -500);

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
  // A failed refresh with a good list on screen KEEPS the list and
  // says the refresh failed (round 3) — it no longer empties the app.
  t.setFetch(async () => { throw new Error('network down'); });
  await run('loadMarkets()');
  check('failed refresh keeps the last good list and says so',
    getEl('data-source').textContent.includes('Refresh failed') && getEl('screener-body').innerHTML.includes('Surge Token'));
  // A first-ever failure (nothing to keep) shows the clean error row.
  const tErr = buildContext();
  await tick(); // let the boot load (empty list) finish first
  tErr.setFetch(async () => { throw new Error('network down'); });
  await tErr.run('loadMarkets()');
  check('first-load failure → clean screener error', tErr.getEl('screener-body').innerHTML.includes('failed to load'));
  check('first-load failure → stub banner visible', !tErr.getEl('stub-banner').classList.contains('hidden'));

  t.setFetch(async () => ({ ok: true, json: async () => ({ stubbed: true, stubReason: 'CoinGecko responded 429', source: 'STUB', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 0, 0)] }) }));
  await run('loadMarkets()');
  check('429 stub with a good list on screen → last good list kept, banner says so (full-product audit)',
    getEl('stub-banner-text').innerHTML.includes('last good prices') && getEl('screener-body').innerHTML.includes('Surge Token'));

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

  // ---- top-100 universe + token search ----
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
  check('app requests per_page=100', lastMarketUrl.includes('per_page=100'));
  getEl('solana-toggle').checked = true;
  await run('loadMarkets()');
  check('Solana view also requests per_page=100', lastMarketUrl.includes('category=solana-ecosystem') && lastMarketUrl.includes('per_page=100'));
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

  // ---- screener paging: 25 rows at a time, Show more widens the window ----
  const manyMarkets = Array.from({ length: 30 }, (_, i) =>
    coin(`tok-${i}`, `Token ${i}`, `tk${i}`, 10 + i, 0));
  t.setFetch(async (url) => {
    if (url.includes('/api/markets')) {
      return { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: manyMarkets }) };
    }
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await run('loadMarkets()');
  const rowCount = () => (getEl('screener-body').innerHTML.match(/data-trade=/g) || []).length;
  check('screener renders only the first page of 25 rows', rowCount() === 25);
  check('Show more button offers the remaining rows', !getEl('screener-more').classList.contains('hidden') && getEl('screener-more').textContent.includes('5 of 30'));
  await run('showMoreScreener()');
  check('Show more renders all 30 rows', rowCount() === 30);
  check('Show more button hides once the list is exhausted', getEl('screener-more').classList.contains('hidden'));
  // Restore the 3-token universe for the position tests below.
  t.setFetch(async (url) => {
    if (url.includes('/api/markets')) {
      lastMarketUrl = url;
      return { ok: true, json: async () => widePayload() };
    }
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await run('loadMarkets()');

  // A position in a token that is filtered OUT of the screener view must
  // still reprice after a refresh — positions read the full markets array.
  run("openTradeModal('surge-token')");
  getEl('f-size').value = '1000';
  getEl('f-reason').value = 'Search-section position.';
  getEl('f-exit-target').value = '25'; getEl('f-exit-stop').value = '10';
  await getEl('trade-form')._handlers.submit({ preventDefault() {} })
  typeSearch('quiet'); // surge-token now hidden from the table
  surgePrice = 130;
  await run('loadMarkets()'); // refresh re-applies the filter, keeps the text
  check('refresh preserves the search filter', !getEl('screener-body').innerHTML.includes('Surge Token') && getEl('screener-body').innerHTML.includes('Quiet Token'));
  const pv2 = run("positionValue(state.positions.find(p => p.coinId === 'surge-token'))");
  check('filtered-out position still reprices from full markets (P&L +$300)', pv2.now === 130 && pv2.pnl === 300);
  typeSearch('');

  // ---- optional reason: chips + trade mix (fresh account) ----
  const t2 = buildContext();
  const g2 = t2.getEl, run2 = t2.run;
  t2.setPayload({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('alpha', 'Alpha', 'alp', 100, 0), coin('beta', 'Beta', 'bet', 50, 0)],
  });
  t2.getTimer().fn();
  await tick();
  check('trade mix hidden while there are no opens', g2('log-mix').textContent === '');
  check('pattern line hidden while there are no closes', g2('log-patterns').textContent === '');

  const submit2 = () => g2('trade-form')._handlers.submit({ preventDefault() {} });
  const lastEntry2 = () => run2('state.log[state.log.length - 1]');

  // (a) no reason, no exit plan, no chip → the trade goes through, logged empty
  run2("openTradeModal('alpha')");
  g2('f-size').value = '1000';
  g2('f-reason').value = '';
  g2('f-exit').value = '';
  await submit2();
  check('trade with no reason and no exit plan goes through', run2('state.positions.length') === 1);
  check('no-reason entry stores empty strings', lastEntry2().reason === '' && lastEntry2().exitPlan === '');
  check('empty reason renders gracefully in the log', g2('log-list').innerHTML.includes('Reason:</strong> —'));

  // chip toggle: tapping the selected chip again deselects it
  run2("openTradeModal('beta')");
  g2('chip-plan')._handlers.click();
  check('chip click selects it', g2('chip-plan').classList.contains('chip-on'));
  g2('chip-plan')._handlers.click();
  check('clicking the selected chip again deselects it', !g2('chip-plan').classList.contains('chip-on'));
  g2('trade-cancel')._handlers.click();

  // (b) a selected chip becomes the stored reason
  run2("openTradeModal('beta')");
  g2('chip-gut')._handlers.click();
  g2('f-size').value = '500';
  g2('f-reason').value = '';
  g2('f-exit').value = '';
  await submit2();
  check('selected chip stored as the reason', lastEntry2().reason === 'Gut feeling');

  // (c) typed text overrides the chip
  run2("openTradeModal('alpha')");
  g2('chip-news')._handlers.click();
  g2('f-size').value = '400';
  g2('f-reason').value = 'Typed thesis wins.';
  g2('f-exit').value = '';
  await submit2();
  check('typed reason overrides the chip', lastEntry2().reason === 'Typed thesis wins.');

  // one plan-chip open completes the mix
  run2("openTradeModal('beta')");
  g2('chip-plan')._handlers.click();
  g2('f-size').value = '300';
  g2('f-reason').value = '';
  g2('f-exit').value = '';
  await submit2();
  check('chip selection resets when the modal reopens', run2("openTradeModal('alpha')") === undefined && !g2('chip-plan').classList.contains('chip-on'));
  g2('trade-cancel')._handlers.click();

  // (f) trade mix counts buckets (plan / gut feeling / written / unlabelled)
  check('trade mix counts buckets correctly',
    g2('log-mix').textContent === 'Trade mix: 1 plan · 1 gut feeling · 1 written · 1 unlabelled');

  // ---- size escalation after a loss (fresh account) ----
  const t3 = buildContext();
  const g3 = t3.getEl, run3 = t3.run;
  let gammaPrice = 100;
  const gammaPayload = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('gamma', 'Gamma', 'gam', gammaPrice, 0)],
  });
  t3.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => gammaPayload() }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run3('loadMarkets()');
  const submit3 = () => g3('trade-form')._handlers.submit({ preventDefault() {} });
  const openGamma = async (size) => {
    run3("openTradeModal('gamma')");
    g3('f-size').value = String(size);
    g3('f-reason').value = '';
    g3('f-exit').value = '';
    await submit3();
  };
  const closeGamma = async () => {
    const id = run3('state.positions[0].id');
    run3(`closePosition('${id}')`);
    run3('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit3();
  };
  const lastFlags3 = () => run3("state.log[state.log.length - 1].flags.join(' ')");

  await openGamma(1000);              // 10 GAM @ 100
  gammaPrice = 50;
  await run3('loadMarkets()');
  await closeGamma();                 // losing close, entry size 1000
  check('last close recorded with entry size', run3('state.lastClose.pnl') === -500 && run3('state.lastClose.sizeUsd') === 1000);
  await openGamma(2000);              // bigger, within 30 min of the red close
  check('sizing-up flag fires on a bigger re-open after a loss', lastFlags3().includes('Sizing up after a loss'));

  gammaPrice = 25;
  await run3('loadMarkets()');
  await closeGamma();                 // losing close, entry size 2000
  await openGamma(500);               // smaller this time
  check('no sizing-up flag when the new trade is smaller', !lastFlags3().includes('Sizing up after a loss'));

  gammaPrice = 100;
  await run3('loadMarkets()');
  await closeGamma();                 // winning close (entry size 500)
  check('winning close recorded as last close', run3('state.lastClose.pnl') > 0);
  await openGamma(2000);              // bigger, but the last close was a win
  check('no sizing-up flag after a winning close', !lastFlags3().includes('Sizing up after a loss'));

  // ---- disposition effect pattern (fresh account) ----
  const t4 = buildContext();
  const g4 = t4.getEl, run4 = t4.run;
  let deltaPrice = 100;
  t4.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('delta', 'Delta', 'del', deltaPrice, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run4('loadMarkets()');
  const submit4 = () => g4('trade-form')._handlers.submit({ preventDefault() {} });
  // Open at the current price, backdate the position's openedAt, move the
  // price, and close — producing a close with a controlled holdMs and P&L sign.
  const roundTrip4 = async (holdMin, exitPrice) => {
    run4("openTradeModal('delta')");
    g4('f-size').value = '1000';
    g4('f-reason').value = '';
    g4('f-exit').value = '';
    await submit4();
    run4(`state.positions[state.positions.length - 1].openedAt = Date.now() - ${holdMin * 60000}`);
    run4(`state.positions[state.positions.length - 1].lots.forEach(l => { l.ts = Date.now() - ${holdMin * 60000}; })`); // hold time is measured from the lots
    deltaPrice = exitPrice;
    await run4('loadMarkets()');
    const id = run4('state.positions[0].id');
    run4(`closePosition('${id}')`);
    run4('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit4();
    deltaPrice = 100;
    await run4('loadMarkets()');
  };

  await roundTrip4(10, 110);   // winner, held ~10 min
  await roundTrip4(20, 110);   // winner, held ~20 min
  check('close entries carry holdMs', run4("state.log.filter(e => e.type === 'close').every(e => typeof e.holdMs === 'number')"));
  check('pattern hidden with winners only', g4('log-patterns').textContent === '');
  await roundTrip4(300, 90);   // loser, held ~5 h
  check('pattern hidden with only 1 losing close', g4('log-patterns').textContent === '');
  await roundTrip4(360, 90);   // loser, held ~6 h
  check('disposition pattern appears (2 fast winners, 2 slow losers)',
    g4('log-patterns').textContent.includes('Pattern noticed') && g4('log-patterns').textContent.includes('disposition effect'));
  check('pattern line quotes both average holds',
    g4('log-patterns').textContent.includes('average win held 15 min') && g4('log-patterns').textContent.includes('average loss held 5.5 h'));

  // ---- 7d sparklines + colspan 8 + habit report (fresh account) ----
  const t5 = buildContext();
  const g5 = t5.getEl, run5 = t5.run;
  let riserPrice = 100;
  // A rising week. The floor (80) stays below this scenario's exit prices
  // (90/120) so the sold-the-bottom flag stays out of a history that was
  // scripted for other flags.
  const sparkUp = Array.from({ length: 50 }, (_, i) => 80 + i);
  const t5Markets = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [
      { ...coin('riser', 'Riser', 'ris', riserPrice, 12), sparkline_in_7d: { price: sparkUp } },
      coin('calm', 'Calm', 'clm', 50, 0), // no sparkline data at all
    ],
  });
  const t5Fetch = async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => t5Markets() }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  t5.setFetch(t5Fetch);
  await tick(); // let the boot load settle before reloading with the new fetch
  await run5('loadMarkets()');

  // (a) sparkline renders as inline SVG; missing data degrades to a dash
  check('screener renders an SVG sparkline when data is present',
    g5('screener-body').innerHTML.includes('<svg') && g5('screener-body').innerHTML.includes('<polyline'));
  check('rising week draws in the green of the pos palette', g5('screener-body').innerHTML.includes('#3fb950'));
  check('token without sparkline data renders a dash, no crash',
    g5('screener-body').innerHTML.includes('Calm') && g5('screener-body').innerHTML.includes('—'));

  // (b) every screener empty-state row spans the new 8 columns
  t5.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await run5('loadMarkets()');
  check('no-data row uses colspan 8', g5('screener-body').innerHTML.includes('colspan="8"') && g5('screener-body').innerHTML.includes('No tokens returned'));
  t5.setFetch(async () => { throw new Error('network down'); });
  await run5('loadMarkets()');
  check('error row uses colspan 8', g5('screener-body').innerHTML.includes('colspan="8"') && g5('screener-body').innerHTML.includes('failed to load'));
  t5.setFetch(t5Fetch);
  await run5('loadMarkets()');
  const search5 = g5('token-search');
  search5.value = 'zzz-no-match'; search5._handlers.input();
  check('empty-search row uses colspan 8', g5('screener-body').innerHTML.includes('colspan="8"') && g5('screener-body').innerHTML.includes('No tokens match your search'));
  search5.value = ''; search5._handlers.input();

  // (d) habit report empty state on a fresh account
  check('report shows its empty state before any trades', g5('habit-report').textContent.includes('Make a few trades'));
  check('copy button disabled before any trades', g5('copy-report-btn').disabled === true);

  // (c) a scripted history: 3 opens, 2 closes (1 win, 1 loss), 3 flags of 2 types
  const submit5 = () => g5('trade-form')._handlers.submit({ preventDefault() {} });
  run5("openTradeModal('riser')");           // up 12% on the day → chasing green
  g5('chip-plan')._handlers.click();
  g5('f-size').value = '1000';
  g5('f-reason').value = '';
  g5('f-exit').value = '';
  await submit5();
  run5("openTradeModal('calm')");            // different token, never closed → no flag
  g5('f-size').value = '1000';
  g5('f-reason').value = '';
  g5('f-exit').value = '';
  await submit5();
  riserPrice = 120;
  await run5('loadMarkets()');
  run5(`closePosition('${run5("state.positions.find(p => p.coinId === 'riser').id")}')`);
  run5('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit5();                                  // winning close, +$200
  run5("openTradeModal('riser')");           // rapid re-entry + chasing green again
  g5('f-size').value = '500';
  g5('f-reason').value = '';
  g5('f-exit').value = '';
  await submit5();
  riserPrice = 90;
  await run5('loadMarkets()');
  run5(`closePosition('${run5("state.positions.find(p => p.coinId === 'riser').id")}')`);
  run5('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit5();                                  // losing close, ≈ -$125

  const rep5 = run5('habitReport()');
  check('report counts trades taken and closed trades', rep5.trades === 3 && rep5.closed === 2);
  check('report win rate is 50%', rep5.winRate === 50);
  check('report realized P&L is ≈ +$75', Math.abs(rep5.realized - 75) < 0.01);
  check('report flags total is 3', rep5.flagsTotal === 3);
  check('report breaks flags down by type',
    JSON.stringify(rep5.flagsByType) === JSON.stringify([
      { type: 'Rapid re-entries', count: 1 },
      { type: 'Chasing green', count: 2 },
    ]));
  check('report reuses the trade-mix line', rep5.mix === 'Trade mix: 1 plan · 2 unlabelled');
  check('report card renders the headline stats',
    g5('habit-report').innerHTML.includes('Trades taken') && g5('habit-report').innerHTML.includes('50%'));
  check('report card renders the flag breakdown',
    g5('habit-report').innerHTML.includes('Chasing green ×2') && g5('habit-report').innerHTML.includes('Rapid re-entries ×1'));
  check('copy button enabled once there are trades', g5('copy-report-btn').disabled === false);

  // (e) the copyable plain-text report
  const reportText5 = run5('reportToText()');
  check('report text carries title, win rate and a flag type',
    reportText5.startsWith('UvU Trades — Habit Report') &&
    reportText5.includes('Win rate: 50%') && reportText5.includes('Chasing green: 2'));
  check('report text ends with the live demo URL',
    reportText5.trimEnd().endsWith('https://paper-desk-tc1w.onrender.com/'));
  let copiedText = null;
  t5.sandbox.navigator = { clipboard: { writeText: async (txt) => { copiedText = txt; } } };
  await g5('copy-report-btn')._handlers.click();
  await tick();
  check('copy button writes the report via the clipboard API', copiedText === reportText5);
  check('copy button confirms with Copied!', g5('copy-report-btn').textContent === 'Copied!');

  // ---- (f) disposition sentence inside the habit report (fresh account) ----
  const t6 = buildContext();
  const g6 = t6.getEl, run6 = t6.run;
  let delta2Price = 100;
  t6.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('delta', 'Delta', 'del', delta2Price, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run6('loadMarkets()');
  const submit6 = () => g6('trade-form')._handlers.submit({ preventDefault() {} });
  const roundTrip6 = async (holdMin, exitPrice) => {
    run6("openTradeModal('delta')");
    g6('f-size').value = '1000';
    g6('f-reason').value = '';
    g6('f-exit').value = '';
    await submit6();
    run6(`state.positions[state.positions.length - 1].openedAt = Date.now() - ${holdMin * 60000}`);
    run6(`state.positions[state.positions.length - 1].lots.forEach(l => { l.ts = Date.now() - ${holdMin * 60000}; })`); // hold time is measured from the lots
    delta2Price = exitPrice;
    await run6('loadMarkets()');
    const id = run6('state.positions[0].id');
    run6(`closePosition('${id}')`);
    run6('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit6();
    delta2Price = 100;
    await run6('loadMarkets()');
  };
  await roundTrip6(10, 110);   // winner, held ~10 min
  await roundTrip6(20, 110);   // winner, held ~20 min
  await roundTrip6(300, 90);   // loser, held ~5 h
  await roundTrip6(360, 90);   // loser, held ~6 h
  check('report builder carries the disposition sentence',
    (run6('habitReport().disposition') || '').includes('disposition effect'));
  check('report card renders the disposition sentence',
    g6('habit-report').innerHTML.includes('Pattern noticed') && g6('habit-report').innerHTML.includes('disposition effect'));
  check('report text carries the disposition sentence',
    run6('reportToText()').includes('average win held 15 min'));

  // ---- full habit engine: new per-trade flags (fresh account) ----
  const t7 = buildContext();
  const g7 = t7.getEl, run7 = t7.run;
  let toppyPrice = 99, sinkerPrice = 100, bottomyPrice = 100;
  let cooking7 = { stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] };
  const markets7 = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [
      coinS('toppy', 'Toppy', 'top', toppyPrice, 0, [50, 100, 80]),     // 7d high 100, low 50
      coinS('sinker', 'Sinker', 'snk', sinkerPrice, 0, [10, 500]),     // wide range: top/bottom inert
      coinS('bottomy', 'Bottomy', 'bot', bottomyPrice, 0, [50, 100, 60]), // 7d low 50
      coinS('herd-coin', 'Herd Coin', 'hrd', 20, 0, [10, 500]),
      coinS('plain', 'Plain', 'pln', 30, 0, [10, 500]),
    ],
  });
  t7.setFetch(async (url) => url.includes('/api/cooking')
    ? { ok: true, json: async () => cooking7 }
    : { ok: true, json: async () => markets7() });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run7('loadMarkets()');
  await run7('loadCooking()');
  const submit7 = () => g7('trade-form')._handlers.submit({ preventDefault() {} });
  const open7 = async (id, size) => {
    run7(`openTradeModal('${id}')`);
    g7('f-size').value = String(size);
    g7('f-reason').value = '';
    g7('f-exit').value = '';
    await submit7();
    return run7('state.log[state.log.length - 1]');
  };
  const close7 = async (coinId) => {
    const id = run7(`state.positions.find(p => p.coinId === '${coinId}').id`);
    run7(`closePosition('${id}')`);
    run7('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit7();
    return run7('state.log[state.log.length - 1]');
  };

  // Bought the top: price 99 is within 2% of the 7-day high (100)
  run7("openTradeModal('toppy')");
  check('bought-the-top flag shown in the pre-confirm banner', g7('modal-flags').innerHTML.includes('Bought the top'));
  g7('trade-cancel')._handlers.click();
  const topEntry = await open7('toppy', 500);
  check('bought-the-top flag fires at 99% of the 7-day high', topEntry.flags.join(' ').includes('Bought the top'));
  // Boundary: 97 is outside the 2% zone — no flag (averaging down fires instead)
  toppyPrice = 97;
  await run7('loadMarkets()');
  const belowTop = await open7('toppy', 500);
  check('no bought-the-top flag just below 98% of the high', !belowTop.flags.join(' ').includes('Bought the top'));
  check('averaging-down flag fires when adding below the entry price', belowTop.flags.join(' ').includes('Averaging down'));

  // Averaging down on a clean coin: fires below entry, silent above it
  await open7('sinker', 1000);                       // entry 100
  sinkerPrice = 80;
  await run7('loadMarkets()');
  const avgDown = await open7('sinker', 500);
  check('averaging-down flag fires on a second underwater buy', avgDown.flags.join(' ').includes('Averaging down'));
  sinkerPrice = 120;
  await run7('loadMarkets()');
  const avgUp = await open7('sinker', 500);
  check('no averaging-down flag when adding above every entry', !avgUp.flags.join(' ').includes('Averaging down'));

  // Herding: only while the coin is a trending COIN special
  cooking7 = {
    stubbed: false, quiet: false, source: 'CoinGecko trending (test)', fetchedAt: new Date().toISOString(),
    specials: [
      { kind: 'category', name: 'The Crowd Special', sentence: 'A trending group.', freshness: 'On the grill', change24hPct: 5 },
      { kind: 'coin', coinId: 'herd-coin', name: 'The Herd Coin Plate', sentence: 'Herd Coin is being searched.', freshness: 'On the grill', change24hPct: 3 },
    ],
  };
  await run7('loadCooking()');
  const herdEntry = await open7('herd-coin', 300);
  check('herd-check flag fires for a currently-trending coin', herdEntry.flags.join(' ').includes('Herd check'));
  const plainEntry = await open7('plain', 300);
  check('no herd-check flag for a non-trending coin', !plainEntry.flags.join(' ').includes('Herd check'));
  cooking7 = { stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] };
  await run7('loadCooking()');
  const herdQuiet = await open7('herd-coin', 300);
  check('no herd-check flag when the kitchen is quiet', !herdQuiet.flags.join(' ').includes('Herd check'));

  // Sold the bottom: a close within 2% of the 7-day low (50) flags the CLOSE entry
  const botOpen = await open7('bottomy', 1000);      // entry 100
  bottomyPrice = 50;
  await run7('loadMarkets()');
  const botClose = await close7('bottomy');
  check('sold-the-bottom flag fires on a close at the 7-day low', botClose.type === 'close' && botClose.flags.join(' ').includes('Sold the bottom'));
  check('account flag counter includes close-entry flags',
    Number(g7('stat-flags').textContent) === run7('state.log.reduce((n, e) => n + (e.flags ? e.flags.length : 0), 0)'));
  bottomyPrice = 100;
  await run7('loadMarkets()');
  await open7('bottomy', 1000);
  bottomyPrice = 75;
  await run7('loadMarkets()');
  const midClose = await close7('bottomy');
  check('no sold-the-bottom flag on a mid-range close', !midClose.flags.join(' ').includes('Sold the bottom'));

  // ---- house-money sizing + tilt window (fresh account) ----
  const t8 = buildContext();
  const g8 = t8.getEl, run8 = t8.run;
  let tiltyPrice = 100;
  t8.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('tilty', 'Tilty', 'tlt', tiltyPrice, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run8('loadMarkets()');
  const submit8 = () => g8('trade-form')._handlers.submit({ preventDefault() {} });
  const open8 = async (size) => {
    run8("openTradeModal('tilty')");
    g8('f-size').value = String(size);
    g8('f-reason').value = '';
    g8('f-exit').value = '';
    await submit8();
    return run8('state.log[state.log.length - 1]');
  };
  const close8 = async () => {
    const id = run8('state.positions[0].id');
    run8(`closePosition('${id}')`);
    run8('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit8();
  };

  await open8(1000);                                 // entry size 1000 @ 100
  tiltyPrice = 110;
  await run8('loadMarkets()');
  await close8();                                    // winning close, entry size 1000
  const smallAfterWin = await open8(500);
  check('no house-money flag when the post-win trade is smaller', !smallAfterWin.flags.join(' ').includes('Sizing up after a win'));
  tiltyPrice = 120;
  await run8('loadMarkets()');
  await close8();                                    // winning close again, entry size 500
  const bigAfterWin = await open8(2000);
  check('house-money flag fires when sizing up after a win', bigAfterWin.flags.join(' ').includes('Sizing up after a win'));
  check('house-money entry does not carry the after-a-loss flag', !bigAfterWin.flags.join(' ').includes('Sizing up after a loss'));
  await close8();                                    // flat-ish close to clear the position

  // Tilt: a red close followed by 3 opens inside 30 minutes
  tiltyPrice = 100;
  await run8('loadMarkets()');
  await open8(1000);
  tiltyPrice = 90;
  await run8('loadMarkets()');
  await close8();                                    // losing close
  await open8(100); await open8(100); await open8(100);          // three opens in the window
  check('tilt pattern appears with 3 opens after a losing close',
    (run8('tiltSentence()') || '').includes('tilt window') && (run8('tiltSentence()') || '').includes('3 trades'));
  check('tilt sentence renders in the log patterns area', g8('log-patterns').textContent.includes('tilt window'));
  check('habit report carries the tilt pattern', (run8('habitReport().tilt') || '').includes('tilt window'));
  check('report card renders the tilt pattern', g8('habit-report').innerHTML.includes('tilt window'));

  // ---- tilt stays hidden with only 2 opens in the window (fresh account) ----
  const t9 = buildContext();
  const g9 = t9.getEl, run9 = t9.run;
  let tilty2Price = 100;
  t9.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('tilty', 'Tilty', 'tlt', tilty2Price, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run9('loadMarkets()');
  const submit9 = () => g9('trade-form')._handlers.submit({ preventDefault() {} });
  const open9 = async (size) => {
    run9("openTradeModal('tilty')");
    g9('f-size').value = String(size);
    g9('f-reason').value = '';
    g9('f-exit').value = '';
    await submit9();
  };
  await open9(1000);
  tilty2Price = 90;
  await run9('loadMarkets()');
  const posId9 = run9('state.positions[0].id');
  run9(`closePosition('${posId9}')`);
  run9('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit9();                                   // losing close
  await open9(100); await open9(100);                      // only two opens in the window
  check('tilt pattern stays hidden with only 2 opens after a losing close', run9('tiltSentence()') === null);
  check('log patterns area shows no tilt with 2 opens', !g9('log-patterns').textContent.includes('tilt'));

  // ---- report math: payoff ratio, turnover, clean trades, Habit Score ----
  // Hand-computed history (sparklines are wide, so top/bottom stay inert;
  // rapid re-entry can only fire on a same-token rebuy after a non-loss
  // close, and every size stays under the 20% oversized line, so both
  // stay out of this measurement by construction):
  //   1. open A $1000 @100            flags: none (clean)
  //   2. close A @80                  P&L -200 (proceeds 800)
  //   3. open A $1500 @80             flags: revenge (-6), sizing up after a loss (-5)
  //   4. close A @100                 P&L +375 (proceeds 1875)
  //   5. open B $1600 @50             flags: sizing up after a win (-4)
  //   => score 100 - 15 = 85; payoff (375) / (200) = 1.88;
  //      turnover (4100 opens + 2675 closes) / 10000 = 0.6775; clean 1 of 3.
  const t10 = buildContext();
  const g10 = t10.getEl, run10 = t10.run;
  let aPrice = 100;
  t10.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('sc-a', 'Score A', 'sca', aPrice, 0, [10, 500]), coinS('sc-b', 'Score B', 'scb', 50, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run10('loadMarkets()');
  const submit10 = () => g10('trade-form')._handlers.submit({ preventDefault() {} });
  const open10 = async (id, size) => {
    run10(`openTradeModal('${id}')`);
    g10('f-size').value = String(size);
    g10('f-reason').value = '';
    g10('f-exit').value = '';
    await submit10();
    return run10('state.log[state.log.length - 1]');
  };
  const close10 = async (coinId) => {
    const id = run10(`state.positions.find(p => p.coinId === '${coinId}').id`);
    run10(`closePosition('${id}')`);
    run10('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit10();
  };

  const cleanOpen = await open10('sc-a', 1000);
  check('scripted clean open carries no flags', cleanOpen.flags.length === 0);
  check('habit score hidden below 3 opens', run10('habitReport().score') === null);
  check('report says the score needs 3 trades', g10('habit-report').innerHTML.includes('Habit score: not enough trades yet (3 minimum)'));
  aPrice = 80;
  await run10('loadMarkets()');
  await close10('sc-a');
  check('scripted losing close books -$200', run10('state.realized') === -200);
  run10('state.lastTradeAt = 0'); // keep rapid re-entry out of this measurement
  const revengeOpen = await open10('sc-a', 1500);
  check('scripted re-entry carries exactly revenge + sizing-up-after-a-loss',
    revengeOpen.flags.length === 2 &&
    revengeOpen.flags.join(' ').includes('revenge trade') &&
    revengeOpen.flags.join(' ').includes('Sizing up after a loss'));
  check('habit score still hidden at 2 opens', run10('habitReport().score') === null);
  aPrice = 100;
  await run10('loadMarkets()');
  await close10('sc-a');
  check('scripted winning close books +$375', run10('state.realized') === 175);
  run10('state.lastTradeAt = 0');
  const houseOpen = await open10('sc-b', 1600);
  check('scripted third open carries exactly the house-money flag',
    houseOpen.flags.length === 1 && houseOpen.flags.join(' ').includes('Sizing up after a win'));

  const rep10 = run10('habitReport()');
  check('payoff ratio is avg win over avg loss (375 / 200 = 1.88)', rep10.payoffRatio === 1.88);
  check('turnover counts opens + closes against the starting account', Math.abs(rep10.turnover - 0.6775) < 0.001);
  check('clean trades counts flag-free opens', rep10.cleanTrades === 1 && rep10.trades === 3);
  check('habit score math is exact (100 - 6 - 5 - 4 = 85)', rep10.score && rep10.score.value === 85);
  check('deduction list is grouped by type with points',
    JSON.stringify(rep10.score.deductions) === JSON.stringify([
      { type: 'Revenge trades', count: 1, points: 6 },
      { type: 'Sizing up after a loss', count: 1, points: 5 },
      { type: 'Sizing up after a win', count: 1, points: 4 },
    ]));
  check('report card renders the big score and its deductions',
    g10('habit-report').innerHTML.includes('score-big') &&
    g10('habit-report').innerHTML.includes('Revenge trades ×1 — −6') &&
    g10('habit-report').innerHTML.includes('Sizing up after a win ×1 — −4'));
  check('report card renders payoff ratio, turnover and clean trades',
    g10('habit-report').innerHTML.includes('1.88') &&
    g10('habit-report').innerHTML.includes('Turnover: 0.7× your starting account') &&
    g10('habit-report').innerHTML.includes('Clean trades: 1 of 3'));
  const text10 = run10('reportToText()');
  check('report text contains the score line and deductions',
    text10.includes('Habit score: 85/100') && text10.includes('Deductions: Revenge trades ×1 — −6'));
  check('report text contains payoff ratio, turnover and clean trades',
    text10.includes('Payoff ratio: 1.88') && text10.includes('Turnover: 0.7× your starting account') && text10.includes('Clean trades: 1 of 3'));

  // ---- measurement redesign (Eric, 2026-12-03): oversized, market-relative
  // chasing, martingale, pace break, You vs You delta, plan fidelity ----
  const t11 = buildContext();
  const g11 = t11.getEl, run11 = t11.run;
  t11.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('big', 'Big', 'big', 100, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11('loadMarkets()');
  const submit11 = () => g11('trade-form')._handlers.submit({ preventDefault() {} });
  run11("openTradeModal('big')");
  g11('f-size').value = '3000';
  await submit11();
  check('oversized flag fires over 20% of account, with the percentage printed',
    run11("state.log[0].flags.join(' ')").includes('Oversized position') && run11("state.log[0].flags.join(' ')").includes('30%'));
  check('oversized points scale with the share at risk (30% → 5)',
    run11("pointsOfFlag(state.log[0].flags.find(f => f.includes('Oversized')))") === 5);

  // Market-relative chasing: the token must beat BITCOIN by >8 points.
  const t11b = buildContext();
  const g11b = t11b.getEl, run11b = t11b.run;
  t11b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, 10), coin('hot', 'Hot', 'hot', 50, 15), coin('hotter', 'Hotter', 'htr', 50, 20)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11b('loadMarkets()');
  run11b("openTradeModal('hot')");
  check('no chasing flag when the token only matches the market weather (+15 vs BTC +10)',
    !g11b('modal-flags').innerHTML.includes('Chasing green'));
  run11b("openTradeModal('hotter')");
  check('chasing flag fires on the excess move, citing Bitcoin',
    g11b('modal-flags').innerHTML.includes('Chasing green') && g11b('modal-flags').innerHTML.includes('Bitcoin'));

  // You vs You delta: 3 flagged opens, then 3 clean ones → +12.
  const t11c = buildContext();
  const g11c = t11c.getEl, run11c = t11c.run;
  t11c.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('up', 'Up', 'up', 50, 12), coin('flat', 'Flat', 'flt', 50, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11c('loadMarkets()');
  const submit11c = () => g11c('trade-form')._handlers.submit({ preventDefault() {} });
  const open11c = async (id) => { run11c(`openTradeModal('${id}')`); g11c('f-size').value = '100'; await submit11c(); };
  await open11c('up'); await open11c('up'); await open11c('up');
  await open11c('flat'); await open11c('flat'); await open11c('flat');
  const uvu11 = run11c('habitReport().uvu');
  check('You vs You delta compares the recent opens with the ones before (+12)',
    uvu11 && uvu11.prior === 88 && uvu11.recent === 100 && uvu11.delta === 12);
  check('report card renders the You vs You line', g11c('habit-report').innerHTML.includes('You vs You'));

  // Martingale: each new loss answered with a bigger trade.
  const t11d = buildContext();
  const g11d = t11d.getEl, run11d = t11d.run;
  let martPrice = 100;
  t11d.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('mart', 'Mart', 'mrt', martPrice, 0, [1, 1000])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11d('loadMarkets()');
  const submit11d = () => g11d('trade-form')._handlers.submit({ preventDefault() {} });
  const roundTrip11d = async (size, dropTo) => {
    run11d("openTradeModal('mart')");
    g11d('f-size').value = String(size);
    await submit11d();
    martPrice = dropTo;
    await run11d('loadMarkets()');
    run11d(`closePosition('${run11d('state.positions[0].id')}')`);
    run11d('setSellPct(100)'); // full exit intended (the box opens on a 50% trim)
    await submit11d();
  };
  await roundTrip11d(100, 90);   // loss
  await roundTrip11d(200, 80);   // loss, answered bigger
  await roundTrip11d(300, 70);   // loss, answered bigger again
  run11d("openTradeModal('mart')");
  g11d('f-size').value = '400';
  await submit11d();                    // third rising answer → the pattern completes
  check('martingale pattern fires on three rising post-loss sizes',
    (run11d('martingaleSentence()') || '').includes('martingale escalation'));

  // Plan fidelity: numeric exit plans judged at the close; reason split.
  const t11e = buildContext();
  const g11e = t11e.getEl, run11e = t11e.run;
  let planPrice = 100;
  t11e.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('plany', 'Plany', 'pln', planPrice, 0, [1, 1000])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11e('loadMarkets()');
  const submit11e = () => g11e('trade-form')._handlers.submit({ preventDefault() {} });
  const plannedTrip = async (exitTo) => {
    run11e("openTradeModal('plany')");
    g11e('chip-plan')._handlers.click();
    g11e('f-size').value = '1000';
    g11e('f-exit-target').value = '20'; g11e('f-exit-stop').value = '10';
    await submit11e();
    planPrice = exitTo;
    await run11e('loadMarkets()');
    run11e(`closePosition('${run11e('state.positions[0].id')}')`);
    run11e('setSellPct(100)'); // full exit intended (the box opens on a 50% trim)
    await submit11e();
    planPrice = 100;
    await run11e('loadMarkets()');
  };
  await plannedTrip(125);  // +25% → past target
  await plannedTrip(105);  // +5% → on plan
  await plannedTrip(85);   // -15% → through stop
  const verdicts11 = run11e('habitReport().planVerdicts');
  check('exit-plan verdicts judge all three exits against the stated plan',
    verdicts11.judged === 3 && verdicts11.onPlan === 1 && verdicts11.pastTarget === 1 && verdicts11.throughStop === 1);
  const split11 = run11e('habitReport().reasonSplit');
  check('reason split groups realized P&L by the opening reason (plan: +$150 over 3 closes)',
    split11.length === 1 && split11[0].category === 'plan' && split11[0].closed === 3 && Math.abs(split11[0].pnl - 150) < 0.01);
  check('plan coverage counts opens carrying a plan',
    run11e('habitReport().plannedOpens') === 3);

  // Pace break: a slow trader's burst is measured against their own pace.
  const t12 = buildContext();
  const g12 = t12.getEl, run12 = t12.run;
  t12.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('pacey', 'Pacey', 'pac', 10, 0, [1, 100])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run12('loadMarkets()');
  const submit12 = () => g12('trade-form')._handlers.submit({ preventDefault() {} });
  for (let i = 0; i < 12; i++) {
    run12("openTradeModal('pacey')");
    g12('f-size').value = '50';
    await submit12();
  }
  run12(`(() => {
    const base = Date.now() - 20 * 3600000;
    state.log.forEach((e, i) => {
      e.ts = i < 8 ? base + i * 3600000 : base + 8 * 3600000 + (i - 8) * 5 * 60000;
    });
  })()`);
  check('pace break fires when a slow trader bursts (4 in 15 min vs hourly pace)',
    (run12('paceSentence()') || '').includes('pace break'));
  check('pace break stays silent without the burst history',
    run12('pacePattern(state.log.slice(0, 4))') === null);

  // ---- partial sells (Eric, 2026-12-03): presets + custom %, take profit
  // in pieces; exit style becomes measurable only once this exists ----
  const t13 = buildContext();
  const g13 = t13.getEl, run13 = t13.run;
  let bagPrice = 100;
  t13.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('bag', 'Bag', 'bag', bagPrice, 0, [1, 1000])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run13('loadMarkets()');
  const submit13 = () => g13('trade-form')._handlers.submit({ preventDefault() {} });
  run13("openTradeModal('bag')");
  g13('f-size').value = '1000';
  await submit13();                                   // 10 BAG @ $100
  bagPrice = 120;
  await run13('loadMarkets()');
  const posId13 = run13('state.positions[0].id');
  run13(`closePosition('${posId13}')`);
  check('sell panel shows in close mode, opening on a 50% trim (not the whole bag)',
    !g13('f-sell-wrap').classList.contains('hidden') && run13('sellPct') === 50);
  run13('setSellPct(50)');
  check('preset updates the percentage and the custom field',
    run13('sellPct') === 50 && g13('f-sell-pct').value === '50');
  check('sell summary shows the split (half out, half stays open)',
    g13('f-sell-summary').textContent.includes('Selling 50%') && g13('f-sell-summary').textContent.includes('stays open'));
  await submit13();
  check('partial sell keeps the position open with half the quantity',
    run13('state.positions.length') === 1 && Math.abs(run13('state.positions[0].qty') - 5) < 1e-9);
  check('partial sell banks half the profit and proceeds',
    run13('state.realized') === 100 && run13('state.cash') === 9600);
  const partialEntry = run13('state.log[state.log.length - 1]');
  check('partial close is logged with its percentage',
    partialEntry.type === 'close' && partialEntry.sellPct === 50 && partialEntry.pnl === 100 && partialEntry.sizeUsd === 600);
  run13(`closePosition('${posId13}')`);
  check('reopening the sell panel resets to the 50% trim default', run13('sellPct') === 50);
  run13('setSellPct(25)');
  await submit13();                                   // sells 25% of the remaining 5 → 1.25
  check('a second partial sells a percentage of what remains',
    Math.abs(run13('state.positions[0].qty') - 3.75) < 1e-9 && run13('state.realized') === 125);
  run13(`closePosition('${posId13}')`);
  run13('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit13();                                   // default 100% → gone
  check('selling 100% removes the position and completes the round trip (+$200)',
    run13('state.positions.length') === 0 && run13('state.realized') === 200);
  const style13 = run13('habitReport().exitStyle');
  check('exit style counts partial vs whole-bag winning exits (2 partial, 1 full)',
    style13.winExits === 3 && style13.partialWins === 2);
  check('log renders the sold percentage on partial closes',
    g13('log-list').innerHTML.includes('sold 50%'));

  // ---- audit fixes (Grok's pass, relayed by Eric, 2026-12-03): the coach
  // inside the trade box, the plan kept at sell time, flat exits, partial
  // sells arming nothing, adds merging, stablecoins untradeable ----
  const t14 = buildContext();
  const g14 = t14.getEl, run14 = t14.run;
  let auditPrice = 100;
  t14.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [
        coinS('solx', 'SolX', 'slx', auditPrice, 0, [50, 150]),
        coin('tether', 'Tether', 'usdt', 1, 0),
      ] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run14('loadMarkets()');
  const submit14 = () => g14('trade-form')._handlers.submit({ preventDefault() {} });
  check('stablecoin row carries no Paper buy button',
    !g14('screener-body').innerHTML.includes('data-trade="tether"') && g14('screener-body').innerHTML.includes('Stablecoin'));
  run14("openTradeModal('tether')");
  check('stablecoin cannot be opened for trading',
    g14('f-coin-id').value !== 'tether' && !g14('trade-title').textContent.includes('Tether'));
  run14("openTradeModal('solx')");
  g14('f-size').value = '500';
  g14('f-exit-stop').value = '10';
  await submit14();
  const pid14 = run14('state.positions[0].id');
  auditPrice = 51; // within 2% of the 7-day low (50)
  await run14('loadMarkets()');
  run14(`closePosition('${pid14}')`);
  run14('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  check('sell box keeps the exit stop from the buy', g14('f-exit-stop').value === '10');
  check('sell box warns about selling the bottom BEFORE confirm',
    g14('modal-flags').innerHTML.includes('Sold the bottom'));
  auditPrice = 100;
  await run14('loadMarkets()');
  run14('setSellPct(50)');
  await submit14(); // flat partial sell, seconds after entry — Eric's exact case
  const flatRep = run14('habitReport()');
  check('flat exit is counted flat, not as a loss (win rate stays unset)',
    flatRep.flats === 1 && flatRep.wins === 0 && flatRep.losses === 0 && flatRep.winRate === null);
  check('a partial sell seconds after entry is not a quick flip',
    flatRep.flipFlops.count === 0 && flatRep.flipFlops.total === 0);
  check('close log carries the plan that was sold under',
    run14('state.log[state.log.length - 1].exitPlan') === 'stop 10%');
  run14("openTradeModal('solx')");
  check('no rapid re-entry after a partial sell (you never left)',
    !g14('modal-flags').innerHTML.includes('Rapid re-entry'));
  g14('f-size').value = '500';
  await submit14();
  check('buying a held token adds to the position instead of a second row',
    run14('state.positions.length') === 1 && Math.abs(run14('state.positions[0].qty') - 7.5) < 1e-9);
  run14(`closePosition('${pid14}')`);
  run14('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit14(); // default 100% at the entry price → flat FULL exit
  run14("openTradeModal('solx')");
  check('rapid re-entry arms after a FULL exit', g14('modal-flags').innerHTML.includes('Rapid re-entry'));
  check('header stats carry the Habit Score once it exists',
    g14('stat-score').textContent !== '—' || run14('habitReport().score') === null);

  // ---- audit round 2 (Grok, 2026-12-03): price integrity, pinned
  // benchmark, honest plan verdicts, complete exports, Solana strip ----
  const t15 = buildContext();
  const g15 = t15.getEl, run15 = t15.run;
  let p15 = 100;
  let includeHeld = true;
  t15.setFetch(async (url) => {
    if (url.includes('/api/solana')) return { ok: true, json: async () => ({ slot: 123456, epoch: 800, tps: 3000 }) };
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), benchmarkBtcChange24h: 10, markets: includeHeld ? [coinS('held', 'Held', 'hld', p15, 0, [50, 150])] : [] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick();
  await run15('loadMarkets()');
  await run15('loadSolana()');
  check('Solana strip shows live chain data (slot, epoch, TPS)',
    g15('solana-strip').textContent.includes('Slot 123,456') && g15('solana-strip').textContent.includes('Epoch 800'));
  const submit15 = () => g15('trade-form')._handlers.submit({ preventDefault() {} });
  run15("openTradeModal('held')");
  g15('f-size').value = '500';
  await submit15(); // 5 HLD @ $100
  p15 = 130;
  await run15('loadMarkets()'); // held present at 130 → last known price updates
  includeHeld = false;
  await run15('loadMarkets()'); // held drops out of the list (ecosystem view / failed page)
  const staleVal = run15('positionValue(state.positions[0])');
  check('a position whose coin leaves the list keeps its last real price, marked stale — never fake-flat',
    staleVal.stale === true && staleVal.now === 130 && staleVal.pnl === 150);
  check('positions table labels the stale price as last known',
    g15('positions-body').innerHTML.includes('last known'));
  const pid15 = run15('state.positions[0].id');
  run15(`closePosition('${pid15}')`);
  check('with a FRESH book price the sell box opens even off-list (priced by id, not by the screener)',
    !g15('trade-modal').classList.contains('hidden'));
  g15('trade-cancel')._handlers.click();
  // Age the book price past the freshness window; the by-id refresh
  // still finds nothing (includeHeld stays false) → sells pause.
  run15('priceBook.held.at = Date.now() - 10 * 60 * 1000');
  run15('renderPositions()');
  check('once the book price goes stale, the Sell button itself is disabled and says why',
    g15('positions-body').innerHTML.includes('disabled') && g15('positions-body').innerHTML.includes('Sell — no live price'));
  run15(`closePosition('${pid15}')`);
  check('and the sell is refused outright, position untouched',
    run15('state.positions.length') === 1 && run15("state.log.filter(e => e.type === 'close').length") === 0);
  includeHeld = true;
  await run15('loadMarkets()');
  run15(`closePosition('${pid15}')`);
  run15('setSellPct(100)');
  await submit15();
  check('with the live price back, the sell fills at the real price (+$150)',
    run15('state.positions.length') === 0 && run15('state.realized') === 150);
  check('JSON export can rebuild the account (positions + entries + cash)',
    Array.isArray(JSON.parse(run15('logToJson()')).openPositions) &&
    JSON.parse(run15('logToJson()')).account.cash === run15('state.cash'));
  const csv15 = run15('logToCsv()');
  check('CSV carries sell %, hold time and the plan verdict',
    csv15.split('\n')[0].includes('sell_pct') && csv15.split('\n')[0].includes('plan_verdict') && csv15.split('\n')[0].includes('hold_seconds'));

  // Plan verdicts judge the two stored numbers only (the sentence
  // reader was retired in the full-product audit build).
  check('a loss under a target-only plan is an unstopped loss, not "on plan"',
    run15("planVerdictFor(0.20, null, -0.05)") === 'unstopped loss');
  check('a loss inside a stated stop is on plan',
    run15("planVerdictFor(null, -0.10, -0.05)") === 'on plan');
  check('an exit past the target is past target',
    run15("planVerdictFor(0.20, -0.10, 0.25)") === 'past target');
  check('an exit through the stop is through stop',
    run15("planVerdictFor(0.20, -0.10, -0.15)") === 'through stop');

  // The Bitcoin benchmark is pinned by the payload, not by the view:
  // no BTC in the list, benchmark +10 → +15% is weather, +20% is chasing.
  const t15b = buildContext();
  const g15b = t15b.getEl, run15b = t15b.run;
  let chg15 = 15;
  t15b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), benchmarkBtcChange24h: 10, markets: [coin('solo', 'Solo', 'slo', 50, chg15)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run15b('loadMarkets()');
  run15b("openTradeModal('solo')");
  check('with the benchmark pinned, +15% against BTC +10% is weather, not chasing',
    !g15b('modal-flags').innerHTML.includes('Chasing green'));
  chg15 = 20;
  await run15b('loadMarkets()');
  run15b("openTradeModal('solo')");
  check('…but +20% against the same benchmark is chasing, in any view',
    g15b('modal-flags').innerHTML.includes('Chasing green'));

  // ---- the full-product audit build: price book, wallet session,
  // lots, numeric exit plans, long-tail search, slot stamps ----
  // (a) verdicts come from the two stored numbers, never from words
  const t16 = buildContext();
  const run16 = t16.run, g16 = t16.getEl;
  check('a stop is judged from its number alone',
    run16("planVerdictFor(null, -0.10, -0.12)") === 'through stop');
  check('no numbers, no verdict — a written plan is never graded by guessing',
    run16("planVerdictFor(null, null, -0.05)") === null &&
    run16("planVerdictFor(null, null, 0.6)") === null);
  check('an exit exactly on the stop is on plan; only past the slack is through',
    run16("planVerdictFor(null, -0.10, -0.10)") === 'on plan' &&
    run16("planVerdictFor(null, -0.10, -0.11)") === 'through stop');
  check('an exit exactly on the target is on plan; only past the slack is past',
    run16("planVerdictFor(0.20, null, 0.20)") === 'on plan' &&
    run16("planVerdictFor(0.20, null, 0.21)") === 'past target');
  check('the round-3 stablecoins are blocked too (id and symbol)',
    run16("isStablecoin({ id: 'ripple-usd', symbol: 'rlusd' })") === true &&
    run16("isStablecoin({ id: 'whatever', symbol: 'usdtb' })") === true &&
    run16("isStablecoin({ id: 'usual', symbol: 'usual' })") === false);

  // (b) lots: a quick exit after a later add reads as quick
  let lotPrice = 100;
  t16.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('lotc', 'LotCoin', 'lot', lotPrice, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run16('loadMarkets()');
  const submit16 = () => g16('trade-form')._handlers.submit({ preventDefault() {} });
  run16("openTradeModal('lotc')");
  g16('f-size').value = '50'; // small first lot: 0.5 LOT @ $100
  g16('f-reason').value = ''; g16('f-exit').value = '';
  await submit16();
  run16('state.positions[0].lots.forEach(l => { l.ts = Date.now() - 60 * 60000; })'); // first lot is an hour old
  run16("openTradeModal('lotc')");
  g16('f-size').value = '950'; // big add a moment ago: +9.5 LOT
  g16('f-reason').value = ''; g16('f-exit-target').value = '5';
  await submit16();
  check('the add keeps the position\u2019s first exit plan (the add\u2019s plan lives on its log line)',
    run16('state.positions[0].exitPlan') === '' &&
    run16("state.log.filter(e => e.type === 'open')[1].exitPlan") === 'target 5%');
  check('the position now holds two lots', run16('state.positions[0].lots.length') === 2);
  run16(`closePosition('${run16('state.positions[0].id')}')`);
  run16('setSellPct(100)');
  await submit16();
  const lotClose = run16("state.log.filter(e => e.type === 'close')[0]");
  check('full-exit hold time is the lots\u2019 weighted average (mostly the fresh lot → minutes, not an hour)',
    lotClose.holdMs < 10 * 60000);
  check('…so the exit counts as a quick flip even though the first lot was old',
    run16('habitReport().flipFlops.count') === 1 && run16('habitReport().flipFlops.total') === 1);

  // (c) trades are stamped with the Solana slot + the verified wallet
  await run16('loadSolana()'); // t16 fetch has no /api/solana route → quiet; set one:
  check('log entries carry a slot field (null until the chain answers)',
    'slot' in lotClose && 'wallet' in lotClose);

  // (d) long-tail search: beyond the top 100, by name
  const t17 = buildContext();
  const g17 = t17.getEl, run17 = t17.run;
  t17.setFetch(async (url) => {
    if (url.includes('/api/search')) return { ok: true, json: async () => ({ results: [{ id: 'obscure-token', name: 'Obscure Token', symbol: 'obsc', market_cap_rank: 812 }] }) };
    if (url.includes('ids=obscure-token')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('obscure-token', 'Obscure Token', 'obsc', 2.5, 3)] }) };
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick();
  await run17('loadMarkets()');
  await run17("runGlobalSearch('obscure')");
  check('global search surfaces tokens beyond the loaded 100',
    g17('search-results').innerHTML.includes('Obscure Token') && g17('search-results').innerHTML.includes('rank #812'));
  await run17("buySearchResult('obscure-token')");
  check('buying a search result loads its price by id and opens the trade box',
    run17('document.getElementById("f-coin-id").value') === 'obscure-token' &&
    !g17('trade-modal').classList.contains('hidden'));
  check('…without polluting the screener list (the coin is tradeable, not listed)',
    run17('markets.length') === 1 && run17("tradeCoin('obscure-token').name") === 'Obscure Token');

  // ---- the number boxes: validation, readable text, legacy plans ----
  g16('f-exit-target').value = '20'; g16('f-exit-stop').value = '10';
  check('the number boxes read as fractions (target +20%, stop −10%)',
    run16('readExitNumbers().target') === 0.2 && run16('readExitNumbers().stop') === -0.1);
  g16('f-exit-stop').value = '-10';
  check('a stop typed with its minus sign stores the same −10%',
    run16('readExitNumbers().stop') === -0.1);
  g16('f-exit-target').value = ''; g16('f-exit-stop').value = '';
  check('blank boxes mean no plan numbers at all',
    run16('readExitNumbers().target') === null && run16('readExitNumbers().stop') === null);
  g16('f-exit-target').value = '0';
  check('a target of 0% is refused with the reason',
    String(run16('readExitNumbers().error') || '').includes('Target must be a gain'));
  g16('f-exit-target').value = ''; g16('f-exit-stop').value = '150';
  check('a stop past 100% is refused with the reason',
    String(run16('readExitNumbers().error') || '').includes('Stop must be a loss'));
  g16('f-exit-stop').value = '';
  check('the stored numbers read back as one line of plan text',
    run16('exitPlanText(0.2, -0.1)') === 'target 20%, stop 10%' &&
    run16('exitPlanText(null, -0.1)') === 'stop 10%' &&
    run16('exitPlanText(null, null)') === '');
  check('a written plan with no numbers is legacy — shown as written, never graded',
    run16("isLegacyPlan({ exitPlan: 'Sell if -10%', exitTarget: null, exitStop: null })") === true &&
    run16("isLegacyPlan({ exitPlan: 'target 20%, stop 10%', exitTarget: 0.2, exitStop: -0.1 })") === false &&
    run16("isLegacyPlan({ exitPlan: '', exitTarget: null, exitStop: null })") === false);
  check('the round-10 optional stablecoins are blocked by id',
    run16("isStablecoin({ id: 'openusdt', symbol: 'usdt' })") === true &&
    run16("isStablecoin({ id: 'aquabank-btether', symbol: 'busdt' })") === true &&
    run16("isStablecoin({ id: 'evausdt', symbol: 'evausdt' })") === true);
  check('WYLDS and CASH are blocked by their CoinGecko ids',
    run16("isStablecoin({ id: 'hastra-wrapped-ylds', symbol: 'wylds' })") === true &&
    run16("isStablecoin({ id: 'cash-4', symbol: 'cash' })") === true);
  check('USDT0 is blocked by id',
    run16("isStablecoin({ id: 'usdt0', symbol: 'usdt0' })") === true);
  // A failed refresh marks the kept list stale: positions still price
  // (last known), but sells pause until a refresh succeeds again.
  const t19 = buildContext();
  const g19 = t19.getEl, run19 = t19.run;
  let p19 = 100;
  const fetch19 = async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('stal', 'StaleCoin', 'stl', p19, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  t19.setFetch(fetch19);
  await tick();
  await run19('loadMarkets()');
  const submit19 = () => g19('trade-form')._handlers.submit({ preventDefault() {} });
  run19("openTradeModal('stal')");
  g19('f-size').value = '500'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  p19 = 110;
  t19.setFetch(async () => { throw new Error('network down'); });
  await run19('loadMarkets()');
  check('after a failed refresh the position still prices from the kept list',
    run19('positionValue(state.positions[0]).now') === 100);
  check('…and inside the freshness window the kept list still counts as fresh',
    run19('sellAvailability(state.positions[0]).ok') === true);
  run19('marketsFetchedAt = Date.now() - 10 * 60 * 1000'); // the last good load ages past 5 minutes
  run19('renderPositions()');
  check('once the window passes, the position is marked stale and Sell pauses',
    run19('positionValue(state.positions[0]).stale') === true &&
    run19('sellAvailability(state.positions[0]).ok') === false &&
    g19('positions-body').innerHTML.includes('Sell — no live price'));
  check('…and the positions note tells the too-old story, not the off-list one',
    g19('positions-note').textContent.includes('too old to sell on') &&
    !g19('positions-note').textContent.includes('not in the list on screen'));
  run19("openTradeModal('stal')");
  g19('f-size').value = '100'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  check('…and buys pause too, with the trade refused',
    run19('state.positions.length') === 1 && run19("state.log.filter(e => e.type === 'open').length") === 1);
  t19.setFetch(fetch19);
  await run19('loadMarkets()');
  check('a successful refresh makes the position sellable again',
    run19('sellAvailability(state.positions[0]).ok') === true &&
    run19('positionValue(state.positions[0]).now') === 110);
  // The slot stamp is fetched at confirm: with /api/solana answering,
  // the trade carries that exact slot, labeled "observed".
  t19.setFetch(async (url) => url.includes('/api/solana')
    ? { ok: true, json: async () => ({ slot: 424242, epoch: 1, tps: 2000 }) }
    : fetch19(url));
  run19("openTradeModal('stal')");
  g19('f-size').value = '100'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  check('the trade is stamped with the slot fetched at confirm',
    run19("state.log.filter(e => e.type === 'open').slice(-1)[0].slot") === 424242);
  check('…and the log labels it "Solana slot reading"',
    g19('log-list').innerHTML.includes('Solana slot reading'));
  t19.setFetch(fetch19); // /api/solana quiet again → next stamp is blank, never reused
  run19("openTradeModal('stal')");
  g19('f-size').value = '100'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  check('when the slot fetch fails, the stamp is blank — not the old slot reused',
    run19("state.log.filter(e => e.type === 'open').slice(-1)[0].slot") === null);

  // ---- audit round 5 (Grok, 2026-12-03): one confirm, one trade ----
  const t20 = buildContext();
  const g20 = t20.getEl, run20 = t20.run;
  let releaseSlot = null;
  t20.setFetch(async (url) => {
    if (url.includes('/api/solana')) return new Promise((res) => { releaseSlot = () => res({ ok: true, json: async () => ({ slot: 777, epoch: 1, tps: 2000 }) }); });
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('duo', 'Duo', 'duo', 10, 0)] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick();
  await run20('loadMarkets()');
  run20("openTradeModal('duo')");
  g20('f-size').value = '500'; g20('f-reason').value = ''; g20('f-exit').value = '';
  const click1 = g20('trade-form')._handlers.submit({ preventDefault() {} });
  const click2 = g20('trade-form')._handlers.submit({ preventDefault() {} }); // second click while the slot fetch is in flight
  check('the submit button is disabled while a confirm is in flight', g20('trade-submit').disabled === true);
  releaseSlot();
  await click1; await click2;
  check('two clicks during the slot fetch record exactly one trade',
    run20("state.log.filter(e => e.type === 'open').length") === 1 && run20('state.positions.length') === 1 && run20('state.cash') === 9500);
  check('the button is re-enabled afterwards', g20('trade-submit').disabled === false);
  run20("openTradeModal('duo')");
  g20('f-size').value = '100'; g20('f-reason').value = ''; g20('f-exit').value = '';
  const click3 = g20('trade-form')._handlers.submit({ preventDefault() {} });
  releaseSlot();
  await click3;
  check('a later confirm still works (the lock is not left set)',
    run20("state.log.filter(e => e.type === 'open').length") === 2);

  // ---- audit round 6: the no-price note prints once ----
  const t21 = buildContext();
  const g21 = t21.getEl, run21 = t21.run;
  let listHasGhost = true;
  t21.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: listHasGhost ? [coin('ghost', 'Ghost', 'ghx', 100, 0)] : [] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run21('loadMarkets()');
  run21("openTradeModal('ghost')");
  g21('f-size').value = '500'; g21('f-reason').value = ''; g21('f-exit').value = '';
  await g21('trade-form')._handlers.submit({ preventDefault() {} });
  listHasGhost = false; // the coin leaves every list and the by-id fetch finds nothing
  await run21('loadMarkets()');
  run21('priceBook = {}'); // no price anywhere: not in a list, not in the book,
  run21('state.positions[0].lastPrice = null'); // and none remembered on the position
  run21('renderPositions()');
  check('a position with no price seen yet shows the at-cost note exactly once',
    (g21('positions-note').textContent.match(/no price seen yet/g) || []).length === 1 &&
    g21('positions-note').textContent.includes('counted in equity at cost'));

  // (e) wallet session: remembered at verify, restored on boot, cleared on disconnect
  const t18 = buildContext();
  const g18 = t18.getEl, run18 = t18.run;
  const { generateKeyPairSync: gen18, sign: sign18, webcrypto: wc18 } = require('node:crypto');
  t18.sandbox.crypto = wc18;
  const kp18 = gen18('ed25519');
  const pub18 = Buffer.from(kp18.publicKey.export({ format: 'jwk' }).x, 'base64url');
  const B58_18 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const enc18 = (buf) => { let n = BigInt('0x' + buf.toString('hex')); let out = ''; while (n > 0n) { out = B58_18[Number(n % 58n)] + out; n /= 58n; } return out || '1'; };
  const pubStr18 = enc18(pub18);
  t18.sandbox.phantom = { solana: {
    isPhantom: true,
    connect: async () => ({ publicKey: { toString: () => pubStr18 } }),
    signMessage: async (msg) => ({ signature: sign18(null, Buffer.from(msg), kp18.privateKey) }),
  } };
  await g18('wallet-btn')._handlers.click();
  check('verified connect remembers the pubkey in this browser',
    run18("localStorage.getItem('uvutrades.wallet')") === pubStr18);
  check('status says the account is saved in this browser (not on Solana)',
    g18('wallet-status').textContent.includes('saved in this browser for this wallet'));
  // A refresh boots straight into the wallet's account: seed a new
  // context's storage BEFORE the app evaluates, exactly like a real
  // browser returning to the page.
  const t18b = buildContext({
    'uvutrades.wallet': pubStr18,
    [`uvutrades.v1.${pubStr18}`]: JSON.stringify({ cash: 7777, realized: 0, positions: [], log: [{ ts: 1, type: 'open', symbol: 'SOL', name: 'Solana', sizeUsd: 1, price: 1, reason: '', exitPlan: '', flags: [] }], lastCloseByCoin: {}, lastFullCloseByCoin: {} }),
  });
  check('boot restores the remembered wallet session (no re-signing to see the trades)',
    t18b.run('walletKey') === pubStr18 && t18b.run('state.cash') === 7777 &&
    t18b.getEl('wallet-btn').textContent === 'Disconnect wallet' &&
    t18b.getEl('wallet-status').textContent.includes('session restored'));
  await t18b.getEl('wallet-btn')._handlers.click(); // disconnect in the restored session
  check('disconnect clears the remembered session and returns to guest',
    t18b.run("localStorage.getItem('uvutrades.wallet')") === null && t18b.run('walletKey') === null);

  // ---- Eric's fix list (2026-12-03, post-audit): ten scoped items ----
  // (1) chasing green needs the token itself up >8%, not just ahead
  const tF1 = buildContext(); const gF1 = tF1.getEl, runF1 = tF1.run;
  tF1.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, -12), coin('tiny', 'Tiny', 'tny', 50, 0.0086), coin('big', 'Big', 'big', 50, 20)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF1('loadMarkets()');
  runF1("openTradeModal('tiny')");
  check('fix 1: a token up 0.0086% with Bitcoin down 12% is NOT chasing green',
    !gF1('modal-flags').innerHTML.includes('Chasing green'));
  runF1("openTradeModal('big')");
  check('fix 1: a token up 20% and ahead of Bitcoin still is',
    gF1('modal-flags').innerHTML.includes('Chasing green'));

  // (2) mgusd blocked by id only — never by symbol
  check('fix 2: mgusd is a stablecoin by id, and only by id',
    runF1("isStablecoin({ id: 'mgusd', symbol: 'whatever' })") === true &&
    runF1("isStablecoin({ id: 'some-other-token', symbol: 'mgusd' })") === false);

  // (5) prices under $1: at least 6 decimals AND 2 significant digits,
  // judged on the drawn (toLocaleString) text
  check('fix 5: fmtPrice gives sub-$1 prices at least 6 decimals and 2 significant digits',
    runF1('fmtPrice(0.00000000024)') === '$0.00000000024' &&
    runF1('fmtPrice(0.00000347)') === '$0.0000035' &&
    runF1('fmtPrice(0.056)') === '$0.056000' &&
    runF1('fmtPrice(0.85)') === '$0.850000' &&
    runF1('fmtPrice(0.9985)') === '$0.998500' &&
    runF1('fmtPrice(0.999)') === '$0.999000' &&
    runF1('fmtPrice(0.9999999)') === '$0.9999999' &&
    runF1('fmtPrice(0.99999995)') === '$0.99999995' &&
    runF1('fmtPrice(0.0000004)') === '$0.00000040' &&
    runF1('fmtPrice(0.0000123)') === '$0.000012' &&
    runF1('fmtPrice(0)') === '$0.00' &&
    runF1('fmtPrice(-5)') === '—' &&
    runF1('fmtPrice(100)') === '$100.00');

  // (6) CSV formula cells are prefixed; plain numbers are not
  const tF6 = buildContext(); const runF6 = tF6.run;
  runF6("state.log.push({ ts: 1, type: 'close', symbol: 'X', name: 'X', sizeUsd: 1, price: 1, pnl: -12.5, sellPct: 100, holdMs: 1000, planVerdict: '', slot: null, wallet: '', reason: '=SUM(A1:A2)', exitPlan: '', flags: [] })");
  runF6("state.log.push({ ts: 2, type: 'open', symbol: 'Y', name: 'Y', sizeUsd: 1, price: 1, reason: '@handle', exitPlan: '', flags: [] })");
  const csvF6 = runF6('logToCsv()');
  check('fix 6: formula-leading reasons are quote-prefixed, a real -12.5 stays numeric',
    csvF6.includes("'=SUM(A1:A2)") && csvF6.includes("'@handle") &&
    csvF6.includes(',-12.5,') && !csvF6.includes("'-12.5"));

  // (7) readable-but-wrong-shaped saves are repaired, not wiped
  const tF7 = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 4321, realized: 0, positions: null, log: 'x', lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  check('fix 7: non-array positions/log become empty; the rest of the account survives',
    tF7.run('state.cash') === 4321 && tF7.run('state.positions.length') === 0 && tF7.run('state.log.length') === 0);
  const tF7b = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 9000, realized: 0, positions: [{ id: 'p1', coinId: 'zzz', name: 'Zzz', qty: 1, entryPrice: 10, openedAt: 1, reason: '', exitPlan: '', flags: [] }], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  check('fix 7: a position with no symbol is kept, symbol blank',
    tF7b.run('state.positions.length') === 1 && tF7b.run('state.positions[0].symbol') === '');

  // (3) search race: a slow older search can never overwrite a newer one
  const tF3 = buildContext(); const gF3 = tF3.getEl, runF3 = tF3.run;
  let pepeResolve = null;
  tF3.setFetch(async (url) => {
    if (url.includes('/api/search')) {
      if (url.includes('q=pepe')) return new Promise((res) => { pepeResolve = () => res({ ok: true, json: async () => ({ results: [{ id: 'pepe-token', name: 'Pepe Token', symbol: 'pepe', market_cap_rank: 50 }] }) }); });
      return { ok: true, json: async () => ({ results: [{ id: 'gusd-token', name: 'Gusd Result', symbol: 'gusd', market_cap_rank: 60 }] }) };
    }
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick(); await runF3('loadMarkets()');
  const pepePromise = runF3("runGlobalSearch('pepe')");
  await runF3("runGlobalSearch('gusd')");
  check('fix 3: the newer search renders its results',
    gF3('search-results').innerHTML.includes('Gusd Result'));
  pepeResolve(); await pepePromise; await tick();
  check('fix 3: the delayed older search cannot replace them',
    gF3('search-results').innerHTML.includes('Gusd Result') && !gF3('search-results').innerHTML.includes('Pepe Token'));
  const pepe2 = runF3("runGlobalSearch('pepe')");
  await runF3("runGlobalSearch('')");
  pepeResolve(); await pepe2; await tick();
  check('fix 3: clearing the box cannot be undone by an older search',
    gF3('search-results').innerHTML === '' && gF3('search-results').classList.contains('hidden'));

  // (4) sell percent: box, selection, and summary always agree
  const tF4 = buildContext(); const gF4 = tF4.getEl, runF4 = tF4.run;
  tF4.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('sellc', 'SellCoin', 'slc', 100, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF4('loadMarkets()');
  const submitF4 = () => gF4('trade-form')._handlers.submit({ preventDefault() {} });
  runF4("openTradeModal('sellc')");
  gF4('f-size').value = '1000';
  await submitF4();
  runF4(`closePosition('${runF4('state.positions[0].id')}')`);
  check('fix 4: the sell box opens on 50% in the box too',
    runF4('sellPct') === 50 && gF4('f-sell-pct').value === '50');
  // Regression fix: typing is never rewritten — the box may sit empty
  // or out of range, and Confirm enforces 1-100 by writing nothing.
  gF4('f-sell-pct').value = ''; gF4('f-sell-pct')._handlers.input();
  check('fix 4: the box can be cleared and stays cleared, with no summary claim',
    gF4('f-sell-pct').value === '' && !gF4('f-sell-summary').textContent.includes('Selling'));
  const cashF4 = runF4('state.cash');
  await submitF4();
  check('fix 4: confirm with a blank box writes no trade',
    runF4('state.positions.length') === 1 && runF4('state.cash') === cashF4 &&
    runF4("state.log.filter(e => e.type === 'close').length") === 0);
  gF4('f-sell-pct').value = '150'; gF4('f-sell-pct')._handlers.input();
  check('fix 4: typing 150 is not clamped and claims no whole-position sale',
    gF4('f-sell-pct').value === '150' && !gF4('f-sell-summary').textContent.includes('whole position'));
  await submitF4();
  check('fix 4: confirm at 150 writes nothing',
    runF4('state.positions.length') === 1 && runF4('state.cash') === cashF4 &&
    runF4("state.log.filter(e => e.type === 'close').length") === 0);
  gF4('f-sell-pct').value = '99.5'; gF4('f-sell-pct')._handlers.input();
  check('fix 4: 99.5 is not rounded up — no whole-position claim, no claim at all',
    !gF4('f-sell-summary').textContent.includes('whole position') &&
    !gF4('f-sell-summary').textContent.includes('Selling'));
  await submitF4();
  check('fix 4: confirm at 99.5 writes nothing',
    runF4('state.positions.length') === 1 && runF4('state.cash') === cashF4 &&
    runF4("state.log.filter(e => e.type === 'close').length") === 0);
  gF4('f-sell-pct').value = '30'; gF4('f-sell-pct')._handlers.input();
  check('fix 4: typing 30 selects 30% and the summary agrees',
    runF4('sellPct') === 30 && gF4('f-sell-summary').textContent.includes('Selling 30%'));
  await submitF4();
  check('fix 4: deleting 50 and typing 30 sells 30% and keeps the rest',
    runF4('state.positions.length') === 1 &&
    Math.abs(runF4('state.positions[0].qty') - 7) < 1e-9 &&
    runF4("state.log.find(e => e.type === 'close').sellPct") === 30);
  // A full sell through the box still works end to end.
  runF4(`closePosition('${runF4('state.positions[0].id')}')`);
  gF4('f-sell-pct').value = '100'; gF4('f-sell-pct')._handlers.input();
  await submitF4();
  check('fix 4: typing 100 sells the whole position',
    runF4('state.positions.length') === 0);

  // (8) the sell-box heading names the locked plan; the buy box keeps its own
  check('fix 8: sell box heading reads "Exit plan (set at buy)"',
    gF4('f-exit-heading').textContent === 'Exit plan (set at buy)');
  runF4("openTradeModal('sellc')");
  check('fix 8: buy box heading is the optional wording again',
    gF4('f-exit-heading').textContent.includes('Exit plan (optional)'));

  // (3, second list) a leftover position worth under $1: the hidden
  // size field rounds its cost to 0 — the sell box disables the field
  // so the browser's required/min validation cannot silently block
  // the sale; the buy box enables it again.
  const tF3b = buildContext(); const gF3b = tF3b.getEl, runF3b = tF3b.run;
  tF3b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('doge-x', 'Dogecoin', 'doge', 1, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF3b('loadMarkets()');
  const submitF3b = () => gF3b('trade-form')._handlers.submit({ preventDefault() {} });
  runF3b("openTradeModal('doge-x')");
  check('fix 3b: the buy box has the size field enabled',
    gF3b('f-size').disabled === false);
  gF3b('f-size').value = '1';
  await submitF3b();
  runF3b(`closePosition('${runF3b('state.positions[0].id')}')`);
  check('fix 3b: the sell box disables the hidden size field',
    gF3b('f-size').disabled === true);
  gF3b('f-sell-pct').value = '75'; gF3b('f-sell-pct')._handlers.input();
  await submitF3b();
  check('fix 3b: the 75% sale leaves a quarter of the position',
    runF3b('state.positions.length') === 1 && Math.abs(runF3b('state.positions[0].qty') - 0.25) < 1e-9);
  runF3b(`closePosition('${runF3b('state.positions[0].id')}')`);
  check('fix 3b: the leftover rounds its hidden cost to 0 and the field stays disabled',
    String(gF3b('f-size').value) === '0' && gF3b('f-size').disabled === true);
  gF3b('f-sell-pct').value = '100'; gF3b('f-sell-pct')._handlers.input();
  await submitF3b();
  check('fix 3b: confirm on 100% sells the sub-$1 leftover',
    runF3b('state.positions.length') === 0);

  // (10, fourth list) dollar sizes render at two decimals in the
  // decision log and the position row — a $0.50 sale no longer logs
  // as $1, and sub-dollar sales no longer log as $0.
  const tF10 = buildContext(); const gF10 = tF10.getEl, runF10 = tF10.run;
  tF10.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('doge-y', 'Dogecoin', 'doge', 1, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF10('loadMarkets()');
  const submitF10 = () => gF10('trade-form')._handlers.submit({ preventDefault() {} });
  const sellF10 = async (pct) => {
    runF10(`closePosition('${runF10('state.positions[0].id')}')`);
    gF10('f-sell-pct').value = String(pct); gF10('f-sell-pct')._handlers.input();
    await submitF10();
  };
  runF10("openTradeModal('doge-y')");
  gF10('f-size').value = '1';
  await submitF10();
  check('fix 10: the position row shows its dollar size at two decimals',
    gF10('positions-body').innerHTML.includes('($1.00'));
  await sellF10(50);  // sells $0.50 of the position
  await sellF10(50);  // sells $0.25
  await sellF10(25);  // sells $0.0625
  await sellF10(100); // sells the last $0.1875
  const logHtmlF10 = gF10('log-list').innerHTML;
  check('fix 10: the log shows $0.50, $0.25, $0.06 and $0.19 sales at two decimals',
    logHtmlF10.includes('$0.50 @') && logHtmlF10.includes('$0.25 @') &&
    logHtmlF10.includes('$0.06 @') && logHtmlF10.includes('$0.19 @'));

  // (11, fifth list) averaging down ignores floating-point noise:
  // repeated adds at one price can blend the stored entry a hair
  // above that price (1548.0400000000002) — only a real dip flags.
  const tF11 = buildContext(); const runF11 = tF11.run;
  runF11("state.positions.push({ id: 'px', coinId: 'ethereum', symbol: 'eth', name: 'Ethereum', qty: 0.03, entryPrice: 1548.0400000000002, openedAt: 1, reason: '', exitPlan: '', flags: [], lots: [] })");
  check('fix 11: an entry a float-hair above the price is not averaging down',
    !runF11("computeOpenFlags({ id: 'ethereum', symbol: 'eth', current_price: 1548.04, price_change_percentage_24h: 0 }, Date.now(), 50).join(' ')").includes('Averaging down'));
  check('fix 11: a real 0.04% dip still flags, as "0.04% underwater"',
    runF11("computeOpenFlags({ id: 'ethereum', symbol: 'eth', current_price: 1548.04 * 0.9996, price_change_percentage_24h: 0 }, Date.now(), 50).join(' ')").includes('0.04% underwater'));
  const tF11b = buildContext(); const gF11b = tF11b.getEl, runF11b = tF11b.run;
  tF11b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('ethereum', 'Ethereum', 'eth', 1548.04, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF11b('loadMarkets()');
  for (let i = 0; i < 6; i++) {
    runF11b("openTradeModal('ethereum')");
    gF11b('f-size').value = '50';
    await gF11b('trade-form')._handlers.submit({ preventDefault() {} });
  }
  check('fix 11: six $50 Ethereum buys at one price — none flags averaging down',
    runF11b("state.log.filter(e => e.type === 'open').every(e => !e.flags.join(' ').includes('Averaging down'))") === true &&
    runF11b("state.log.filter(e => e.type === 'open').length") === 6);

  // (9) hung requests time out; last good data stays on screen
  const tF9 = buildContext(); const gF9 = tF9.getEl, runF9 = tF9.run;
  const hang = (url, opts) => new Promise((_, rej) => {
    if (opts && opts.signal) {
      if (opts.signal.aborted) return rej(new Error('aborted'));
      opts.signal.addEventListener('abort', () => rej(new Error('aborted')));
    }
  });
  let f9Mode = 'good';
  tF9.setFetch(async (url, opts) => {
    if (f9Mode === 'hang') return hang(url, opts);
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('stay', 'Stay', 'sty', 100, 0)] }) };
    if (url.includes('/api/cooking')) return { ok: true, json: async () => ({ stubbed: false, quiet: false, source: 'test', fetchedAt: new Date().toISOString(), specials: [{ kind: 'coin', coinId: 'stay', name: 'The Stay Plate', sentence: 'Stay is trending.', freshness: 'On the grill' }] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick(); await runF9('loadMarkets()'); await runF9('loadCooking()');
  check('fix 9: baseline list and cooking render',
    gF9('screener-body').innerHTML.includes('Stay') && gF9('cooking-list').innerHTML.includes('Stay Plate'));
  runF9('REQUEST_TIMEOUT_MS = 60');
  f9Mode = 'hang';
  await runF9('loadMarkets()');
  check('fix 9: a hung markets request times out and keeps the last good list',
    runF9('markets.length') === 1 && runF9('marketsError') === true && gF9('screener-body').innerHTML.includes('Stay'));
  await runF9('loadCooking()');
  check('fix 9: a hung cooking request keeps the list already on screen',
    gF9('cooking-list').innerHTML.includes('Stay Plate'));

  // ---- Stored-data validation (2026-12-04, Eric's spec) ---------
  // The eight named assets stay buyable: the stablecoin lists are
  // NOT extended to them.
  const tV0 = buildContext(); const runV0 = tV0.run, gV0 = tV0.getEl;
  const namedIds = ['galaxy-usdt-quality', 'galaxy-usdc-quality', 'galaxy-usdc-quality-base', 'aave-gusd', 'geist-usdc', 'usdtez', 'fxarbusdtry', 'syrupusdt'];
  check('spec: the eight named assets are NOT blocked',
    namedIds.every((id) => runV0(`isStablecoin({ id: '${id}', symbol: 'zzz' })`) === false));
  tV0.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('galaxy-usdt-quality', 'Galaxy USDT Quality', 'gusdtq', 1.01, 0), coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runV0('loadMarkets()');
  check('spec: Galaxy USDT Quality carries a Paper buy button',
    gV0('screener-body').innerHTML.includes('data-trade="galaxy-usdt-quality"'));

  // A log of [{}] must not show "CLOSE Invalid Date".
  const tV1 = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 10000, realized: 0, positions: [], log: [{}], lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  tV1.run('renderAccount(); renderPositions(); renderLog();');
  check('spec: a log of [{}] shows no CLOSE Invalid Date',
    tV1.run('state.log.length') === 0 && !tV1.getEl('log-list').innerHTML.includes('Invalid Date'));

  // A position with no quantity, or a quantity stored as text, must
  // not show a zero-quantity row; the valid position is untouched.
  const tV2 = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 9000, realized: 0, positions: [
    { id: 'a', coinId: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'b', coinId: 'ethereum', symbol: 'ETH', name: 'Ethereum', qty: '5', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'c', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 1, entryPrice: 10, openedAt: 1700000000000 },
  ], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  tV2.run('renderAccount(); renderPositions(); renderLog();');
  check('spec: missing/text quantities are not shown; the valid position and cash are',
    tV2.run('state.positions.length') === 1 && tV2.run('state.positions[0].coinId') === 'solana' &&
    !tV2.getEl('positions-body').innerHTML.includes('Bitcoin') && !tV2.getEl('positions-body').innerHTML.includes('Ethereum') &&
    tV2.getEl('stat-cash').textContent === '$9,000.00');

  // Cash "abc": no dash, the can't-read wording instead, no buy or
  // sell uses it, and the original saved text survives load plus a
  // price refresh.
  const badSave = JSON.stringify({ cash: 'abc', realized: 0, positions: [
    { id: 'c', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 1, entryPrice: 10, openedAt: 1700000000000, lots: [{ ts: 1700000000000, qty: 1, price: 10 }] },
  ], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} });
  const tV3 = buildContext({ 'uvutrades.v1': badSave });
  const runV3 = tV3.run, gV3 = tV3.getEl;
  tV3.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 12, 0), coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runV3('loadMarkets()');
  runV3('renderAccount(); renderPositions(); renderLog();');
  check('spec: cash "abc" is stated as unreadable, never a dash',
    gV3('stat-cash').textContent === 'Saved cash cannot be read.' && gV3('stat-equity').textContent === 'Saved cash cannot be read.');
  runV3("openTradeModal('bitcoin')");
  gV3('f-size').value = '100';
  await gV3('trade-form')._handlers.submit({ preventDefault() {} });
  check('spec: no buy can go through while cash is unreadable',
    runV3('state.log.length') === 0 && runV3('state.positions.length') === 1 &&
    runV3("localStorage.getItem('uvutrades.v1')") === badSave);
  runV3("closePosition('c')");
  check('spec: no sell can start while cash is unreadable',
    runV3('state.positions.length') === 1 && runV3('state.log.length') === 0 &&
    gV3('f-coin-id').value !== 'c');
  await runV3('runConfirm()');
  check('spec: the trade execution itself refuses unreadable cash',
    runV3('state.log.length') === 0 && runV3('state.positions.length') === 1);
  check('spec: the original saved text is unchanged after load and a price refresh',
    runV3("localStorage.getItem('uvutrades.v1')") === badSave);

  // With a bad position present (missing quantity; quantity as
  // text), the ORIGINAL saved text must still be in localStorage
  // after the page loads and again after a price refresh — the
  // first price load must not save the cleaned copy back.
  const badPosSave = JSON.stringify({ cash: 9000, realized: 0, positions: [
    { id: 'a', coinId: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'b', coinId: 'ethereum', symbol: 'ETH', name: 'Ethereum', qty: '5', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'c', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 1, entryPrice: 10, openedAt: 1700000000000 },
  ], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} });
  const tV5 = buildContext({ 'uvutrades.v1': badPosSave });
  const runV5 = tV5.run;
  check('spec: after page load, the original text survives a bad position',
    runV5("localStorage.getItem('uvutrades.v1')") === badPosSave);
  tV5.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 12, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runV5('loadMarkets()');
  check('spec: after a price refresh, the original text still survives a bad position',
    runV5("localStorage.getItem('uvutrades.v1')") === badPosSave);

  // A $100 buy while cash is "abc" must not go through and must not
  // save cash as null — even a direct save() writes nothing.
  runV3("document.getElementById('f-size').value = '100'");
  await runV3('runConfirm()');
  runV3('save()');
  check('spec: a $100 buy with cash "abc" does not go through and cash is never saved as null',
    runV3('state.log.length') === 0 && runV3('state.positions.length') === 1 &&
    runV3("localStorage.getItem('uvutrades.v1')") === badSave &&
    runV3("localStorage.getItem('uvutrades.v1')").includes('"cash":"abc"'));

  // A normal $10,000 account still reads as $10,000.
  const tV4 = buildContext();
  tV4.run('renderAccount(); renderPositions(); renderLog();');
  check('spec: a normal account shows its $10,000',
    tV4.getEl('stat-cash').textContent === '$10,000.00');

  console.log(`\nAll ${passed} checks passed.`);
})().catch((err) => { console.error(err.message || err); process.exit(1); });
