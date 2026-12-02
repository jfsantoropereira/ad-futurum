// Every economy read and write the screens make, in one place.
//
// The reads are the public routes of docs/API.md (Economy reads, Pay and
// give, Land, Stage B world) on their read budget: nothing is asked per
// frame, a poll runs every few seconds at most and only while what it feeds
// is on screen and the tab is visible, and a refusal (429 read_budget,
// 503 overloaded) waits as long as Retry-After says before it asks again.
//
// The market (slice 3: offers, rentals, loans, sockets, the tape) arrived in
// the tree while these screens were being built (docs/API.md, The market).
// Its rows are read through small normalisers, so a field renamed there is
// one change here. A route a server does not have answers 404 without one
// of the economy's own codes: it is marked missing, its view stays empty,
// and it is not asked again for five minutes.

/** The market's routes (docs/API.md, The market). */
export const MARKET = {
  offers: (site) => `/api/sites/${site}/offers`,
  rentals: (site) => `/api/sites/${site}/rentals`,
  loans: (site) => `/api/sites/${site}/loans`,
  sockets: (site) => `/api/sites/${site}/sockets`,
  trades: (site) => `/api/sites/${site}/trades`,
  orders: (site) => `/api/sites/${site}/orders`,
  deliveries: (site) => `/api/sites/${site}/deliveries`,
  holdings: (site) => `/api/sites/${site}/holdings`,
  post: { offer: '/api/offers', rental: '/api/rentals', loan: '/api/loans', socket: '/api/sockets', order: '/api/orders' },
  take: (kind, id) => `/api/${kind}/${encodeURIComponent(id)}/take`,
  act: (kind, id, action) => `/api/${kind}/${encodeURIComponent(id)}/${action}`,
};

// The economy's and the world's own refusals: a 404 with one of these is an answer, not a missing route.
const KNOWN_404 = new Set(['bad_site', 'not_found', 'world_off', 'economy_off', 'no_account']);
const MISSING_WAIT_MS = 300000;
const missing = new Map();             // path without query -> time it may be asked again

const bare = (path) => path.split('?')[0].replace(/\/[^/]*[0-9a-f]{8}[^/]*/gi, '/:id');
export const isMissing = (err) => err?.missing === true;

export function makeApi(session) {
  async function get(path, { auth = false } = {}) {
    const key = bare(path);
    if ((missing.get(key) ?? 0) > Date.now()) throw Object.assign(new Error('missing'), { missing: true, status: 404 });
    try {
      return auth ? await session.get(path) : await session.request(path, { publicOnly: true });
    } catch (err) {
      if (err.status === 404 && !KNOWN_404.has(err.data?.error)) {
        missing.set(key, Date.now() + MISSING_WAIT_MS);
        err.missing = true;
      }
      throw err;
    }
  }
  async function post(path, body) {
    try { return await session.post(path, body); }
    catch (err) {
      if (err.status === 404 && !KNOWN_404.has(err.data?.error)) err.missing = true;
      throw err;
    }
  }

  // Designs do not change under an ID: one read each, kept for the page's life.
  const designs = new Map();
  const design = (id) => {
    if (!id) return Promise.resolve(null);
    if (!designs.has(id)) designs.set(id, get(`/api/designs/${encodeURIComponent(id)}`).catch(() => { designs.delete(id); return null; }));
    return designs.get(id);
  };

  const list = (field, normal) => (data) => ({ ...data, [field]: (data?.[field] ?? []).map(normal).filter(Boolean) });

  return {
    get, post, design,
    // ---- slices 1 and 2: these exist
    siteEnergy: (site, after) => get(`/api/sites/${site}/energy${after != null ? '?after=' + after : ''}`),
    thingEnergy: (id) => get(`/api/machines/${encodeURIComponent(id)}/energy`),
    recharges: (id) => get(`/api/machines/${encodeURIComponent(id)}/recharges`),
    thing: (id) => get(`/api/machines/${encodeURIComponent(id)}`),
    balances: (site, after) => get(`/api/sites/${site}/balances${after ? '?after=' + encodeURIComponent(after) : ''}`),
    mine: () => get('/api/balances/me', { auth: true }),
    ledger: (site) => get(`/api/sites/${site}/ledger`),
    gifts: (site) => get(`/api/sites/${site}/gifts`),
    land: (site, x, z, r = 2048) => get(`/api/sites/${site}/land?x=${Math.round(x)}&z=${Math.round(z)}&radius_m=${r}`),
    near: (site, x, z, r) => get(`/api/sites/${site}/things?x=${Math.round(x)}&z=${Math.round(z)}&radius_m=${r}`),
    myLand: () => get('/api/land', { auth: true }),
    myMachines: () => get('/api/machines', { auth: true }),
    pay: (to, site, J) => post('/api/pay', { to, site, J }),
    give: (asset, to) => post('/api/gifts', { ...asset, to }),
    accept: (id) => post(`/api/gifts/${encodeURIComponent(id)}/accept`),
    decline: (id) => post(`/api/gifts/${encodeURIComponent(id)}/decline`),
    // ---- slice 3: the market
    offers: (site) => get(MARKET.offers(site)).then(list('offers', normalOffer)),
    rentals: (site) => get(MARKET.rentals(site)).then(list('rentals', normalRental)),
    loans: (site) => get(MARKET.loans(site)).then(list('loans', normalLoan)),
    sockets: (site) => get(MARKET.sockets(site)).then(list('sockets', normalSocket)),
    trades: (site) => get(MARKET.trades(site)).then(list('trades', normalTrade)),
    sell: (site, asset, price_J, expires) => post(MARKET.post.offer, { site, side: 'sell', ...asset, price_J, expires }),
    buy: (site, design_id, price_J, expires) => post(MARKET.post.offer, { site, side: 'buy', design_id, price_J, expires }),
    takeOffer: (id, thing) => post(MARKET.take('offers', id), thing ? { thing } : {}),
    cancelOffer: (id) => post(MARKET.act('offers', id, 'cancel')),
    rentOut: (site, thing, price_J_per_sol, max_sols, deposit_J) => post(MARKET.post.rental, { site, thing, price_J_per_sol, max_sols, deposit_J }),
    rent: (id, sols) => post(MARKET.take('rentals', id), { sols }),
    cancelRental: (id) => post(MARKET.act('rentals', id, 'cancel')),
    cancelLoan: (id) => post(MARKET.act('loans', id, 'cancel')),
    giveBack: (id) => post(MARKET.act('rentals', id, 'return')),
    borrow: (site, pledge, J, repay_J, due) => post(MARKET.post.loan, { site, pledge, J, repay_J, due }),
    lend: (id) => post(MARKET.take('loans', id)),
    repay: (id) => post(MARKET.act('loans', id, 'repay')),
    openSocket: (bank, price) => post(MARKET.post.socket, { bank, price }),
    closeSocket: (bank) => post(MARKET.act('sockets', bank, 'close')),
    // ---- slice 4: soil, sold by delivering it
    orders: (site) => get(MARKET.orders(site)).then(list('orders', normalOrder)),
    deliveries: (site) => get(MARKET.deliveries(site)),
    // ---- the site grid (docs/API.md, the market: grid power offers, links, redemption)
    powerOrders: (site) => get(MARKET.orders(site) + '?commodity=power').then(list('orders', normalPower)),
    /** The server's own counters from a holdings answer (docs/API.md): link slots and posting slots, each { used, limit }. */
    slots: (held) => ({ links: held?.slots?.links ?? null, postings: held?.slots?.postings ?? null }),
    powerReceipts: (site) => get(MARKET.deliveries(site) + '?commodity=power').then(list('deliveries', normalReceipt)),
    sellPower: (site, source, price_mJ_per_J, J, expires) => post(MARKET.post.order, { site, source, price_mJ_per_J, expires, ...(J ? { J } : {}) }),
    buyPower: (site, into, price_mJ_per_J, J, expires) => post(MARKET.post.order, { site, into, price_mJ_per_J, J, expires }),
    /** Link one of my ends to someone's offer: my bank or fabricator into a sell, my bank or my surplus out to a buy. */
    linkPower: (order, end, J) => post(MARKET.take('orders', order.id), { ...(order.side === 'sell' ? { into: end } : { source: end }), ...(J ? { J } : {}) }),
    /** Withdraw a power offer (its id), or end one link to it (the link's id): the same cancel. */
    stopPower: (id) => post(MARKET.act('orders', id, 'cancel')),
    /** Pull energy owed to me (my credit) from a debtor's bank into my bank or fabricator, at par. */
    redeem: (site, source, into, J) => post('/api/redeem', { site, source, into, J }),
    /** Any player's machines and placements at a site, for a spectator too (the public holdings read), or null without it. */
    /** The site's books as the server last checked them (public). */
    books: (site) => get(`/api/sites/${site}/books`),
    holdingsOf: (site, owner) => get(`${MARKET.holdings(site)}?owner=${encodeURIComponent(owner)}`).catch(() => null),
    holdings: (site) => get(MARKET.holdings(site), { auth: true }),
    postOrder: (site, bin, soil, m3, price_J_per_m3, expires) => post(MARKET.post.order, { site, bin, soil, m3, price_J_per_m3, expires }),
    deliver: (id, thing) => post(MARKET.take('orders', id), { thing }),
    cancelOrder: (id) => post(MARKET.act('orders', id, 'cancel')),
    // ---- slice 5: the fabricator (docs/WORLD.md: the build command; program_stop cancels a job)
    designList: (query) => get(`/api/designs?${query}`, { auth: query.includes('owner=me') }),
    command: (id, action) => post(`/api/machines/${encodeURIComponent(id)}/command`, action),
    build: (fabricator, design_id) => post(`/api/machines/${encodeURIComponent(fabricator)}/command`, { kind: 'build', design_id }),
    stopBuild: (fabricator) => session.del(`/api/machines/${encodeURIComponent(fabricator)}/program`),
  };
}

// ---- the market's rows as the screens use them, whatever small differences the real routes turn out to have
const ms = (t) => (typeof t === 'number' ? t : typeof t === 'string' ? Date.parse(t) : NaN);
const idOf = (o) => (typeof o === 'string' ? o : o?.id ?? null);
const nameOf = (o) => (typeof o === 'object' && o ? o.name ?? null : null);
const assetOf = (r) => (r.plot ? { kind: 'plot', id: idOf(r.plot) } : r.thing ? { kind: 'thing', id: idOf(r.thing) }
  : r.asset_id && (r.asset_kind === 'plot' || r.asset_kind === 'thing') ? { kind: r.asset_kind, id: r.asset_id } : null);
const posOf = (r) => r.pos ?? r.at ?? r.thing?.pos ?? r.thing?.state?.pos ?? (r.rect ? [(r.rect[0] + r.rect[2]) / 2, (r.rect[1] + r.rect[3]) / 2] : null);

/** What the design has sold for at the site (docs/API.md, observed prices): the last sale, the ten-sol median and count. */
const observed = (r) => ({ last_J: r.last_trade_J ?? null, median_J: r.median_trade_J_10_sols ?? null, sales: r.trades_10_sols ?? null });
function normalOffer(r) {
  if (!r?.id) return null;
  return {
    id: r.id, side: r.side ?? (r.design_id && !r.thing && !r.plot ? 'buy' : 'sell'),
    owner: { id: idOf(r.owner) ?? r.owner_id ?? r.seller_id ?? r.buyer_id, name: nameOf(r.owner) },
    asset: assetOf(r), name: r.name ?? r.thing?.name ?? null, design_id: r.design_id ?? r.thing?.design_id ?? null,
    price_J: r.price_J, recommended_J: r.recommended_J ?? r.recommended_price_J ?? r.recommended?.J ?? null, ...observed(r),
    expires_at: ms(r.expires_at ?? r.expires), pos: posOf(r),
  };
}
function normalRental(r) {
  if (!r?.id) return null;
  return {
    id: r.id, asset: assetOf(r) ?? { kind: 'thing', id: idOf(r.thing) }, name: r.name ?? r.thing?.name ?? null,
    lessor: { id: idOf(r.lessor) ?? r.lessor_id ?? r.owner_id, name: nameOf(r.lessor) },
    renter: r.renter || r.renter_id ? { id: idOf(r.renter) ?? r.renter_id, name: nameOf(r.renter) } : null,
    price_J_per_sol: r.price_J_per_sol, max_sols: r.max_sols, deposit_J: r.deposit_J,
    ends_at: ms(r.ends_at ?? r.returns_at ?? r.until), recommended_J: r.recommended_J ?? null, ...observed(r), pos: posOf(r),
  };
}
function normalLoan(r) {
  if (!r?.id) return null;
  const pledge = r.pledge ? assetOf(r.pledge) ?? { kind: 'thing', id: idOf(r.pledge) } : assetOf(r);
  return {
    id: r.id, pledge, name: r.name ?? r.pledge?.name ?? null,
    borrower: { id: idOf(r.borrower) ?? r.borrower_id, name: nameOf(r.borrower) },
    lender: r.lender || r.lender_id ? { id: idOf(r.lender) ?? r.lender_id, name: nameOf(r.lender) } : null,
    J: r.J, repay_J: r.repay_J, due: ms(r.due ?? r.due_at ?? r.expires), recommended_J: r.recommended_J ?? null, ...observed(r), pos: posOf(r),
  };
}
function normalSocket(r) {
  const bank = idOf(r?.bank) ?? r?.bank_id ?? r?.id;
  if (!bank) return null;
  return { bank, name: r.name ?? r.bank?.name ?? null, owner: { id: idOf(r.owner) ?? r.owner_id, name: nameOf(r.owner) }, price: r.price ?? r.price_mJ_per_J, pos: posOf(r) };
}
function normalOrder(r) {
  if (!r?.id) return null;
  return {
    id: r.id, bin: r.bin ?? r.asset_id, name: r.name ?? null, owner: { id: idOf(r.owner) ?? r.owner_id, name: nameOf(r.owner) },
    soil: r.soil ?? 'any', m3: r.m3, remaining_m3: r.remaining_m3 ?? r.m3, price_J_per_m3: r.price_J_per_m3, held_J: r.held_J ?? null,
    recommended_J_per_m3: r.recommended_J_per_m3 ?? null, expires_at: ms(r.expires_at ?? r.expires), pos: posOf(r),
  };
}
// A grid power order: `energy` is a buy (into a bank or fabricator), `energy_sell` a sell (from surplus or a bank),
// `grid_redeem` a creditor's pull at par. Every price is millijoules of money per joule sent (so no basis is read); amounts here in joules.
function normalPower(r) {
  if (!r?.id) return null;
  const side = r.kind === 'energy_sell' ? 'sell' : r.kind === 'grid_redeem' ? 'pull' : 'buy';
  const links = (r.links ?? []).map((L) => ({
    id: L.id, source: L.source, into: L.into, seller: L.seller, buyer: L.buyer, taker: L.taker_id ?? null, limit_J: L.limit_mJ != null ? L.limit_mJ / 1000 : null,
    sent_J: (L.sent_mJ ?? 0) / 1000, received_J: (L.received_mJ ?? L.sent_mJ ?? 0) / 1000, hold_J: L.hold_J ?? (L.hold_mJ != null ? L.hold_mJ / 1000 : null),
  }));
  const inJ = (mJ, J) => (mJ != null ? mJ / 1000 : J ?? null);
  return {
    id: r.id, side, owner: { id: idOf(r.owner) ?? r.owner_id, name: nameOf(r.owner) },
    source: r.source ?? null, into: r.into ?? r.bank ?? null, name: r.name ?? null, pos: posOf(r),
    J: inJ(r.mJ, r.J), remaining_J: inJ(r.remaining_mJ, r.remaining_J), price_mJ_per_J: r.price_mJ_per_J, held_J: inJ(r.held_mJ, r.held_J),
    expires_at: ms(r.expires_at ?? r.expires), links,
  };
}
function normalReceipt(r) {
  if (!r) return null;
  return {
    seq: r.seq, time: ms(r.time), sol: r.sol, order_id: r.order_id, side: r.order_kind === 'energy_sell' ? 'sell' : r.order_kind === 'grid_redeem' || r.par ? 'pull' : 'buy',
    par: !!r.par, price_mJ_per_J: r.price_mJ_per_J, given_J: (r.given_mJ ?? 0) / 1000, delivered_J: (r.delivered_mJ ?? 0) / 1000,
    price_J: r.price_J ?? (r.price_mJ != null ? r.price_mJ / 1000 : 0), from_id: r.giver_owner, to_id: r.bank_owner ?? r.buyer_id, link_id: r.link_id ?? null,
  };
}
function normalTrade(r) {
  if (!r) return null;
  return {
    seq: r.seq ?? r.id, time: ms(r.time), kind: r.kind ?? (r.plot ? 'plot sale' : 'sale'), from_id: r.from_id ?? idOf(r.from) ?? r.seller_id,
    to_id: r.to_id ?? idOf(r.to) ?? r.buyer_id, J: r.J ?? r.price_J, ref: r.ref ?? r.plot ?? r.asset_id ?? r.thing_ids?.[0] ?? idOf(r.thing), name: r.name ?? null,
    recommended_J: r.recommended_J ?? null, round_trip: !!r.round_trip, pair_trades: r.pair_trades_10_sols ?? null,
  };
}

/**
 * A poll: fn() now, then every `every` ms while it is running and the tab is
 * visible; after a refusal, when Retry-After says (a minute at most).
 * stop() ends it, kick() asks again at once (after a write).
 */
export function poll(fn, every) {
  let timer = 0, live = true, busy = false;
  const next = (ms) => { clearTimeout(timer); if (live) timer = setTimeout(run, ms); };
  async function run() {
    if (!live) return;
    if (document.hidden) { next(every); return; }
    if (busy) return;
    busy = true;
    let wait = every;
    try { await fn(); }
    catch (err) {
      if (err?.status === 429 || err?.status === 503) wait = Math.min(60000, Math.max(every, (err.retryAfter || 5) * 1000));
    } finally { busy = false; }
    next(wait);
  }
  const vis = () => { if (!document.hidden && live) next(0); };
  document.addEventListener('visibilitychange', vis);
  run();
  return {
    stop() { live = false; clearTimeout(timer); document.removeEventListener('visibilitychange', vis); },
    kick() { next(0); },
  };
}
