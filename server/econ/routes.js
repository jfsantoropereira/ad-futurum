// The economy's HTTP routes and MCP tools share the read and write handlers.
import { z } from 'zod';
import { ApiError } from '../input.js';
import { COMMODITY_BOOKS, ECON_PAGE, makeEconReads } from './reads.js';
import { makeEconWrites } from './writes.js';
import { makeMarket } from './market.js';

export const MARKET_WRITES = ['market_post', 'market_take', 'market_close', 'redeem', 'socket_set'];
const CONTRACTS = { offers: ['sell', 'buy'], rentals: ['rent'], loans: ['loan'], orders: ['delivery', 'energy', 'energy_sell', 'grid_redeem'] };
const BOOKS = [...Object.keys(CONTRACTS), 'sockets', 'trades', 'deliveries', 'holdings', 'reactors'];
const MARKET_PATHS = [...Object.keys(CONTRACTS), 'sockets'].map((book) => '/api/' + book);

export const ECON_GUIDE = [
  '## Mars market\n\n### Your first joule',
  'Money on Mars is energy stored in players’ battery banks, measured in joules. Your balance is what is in your banks plus what other players owe you, less what you owe them. Title is the ledger’s record of who owns energy that sits in someone else’s bank.',
  'Earn by generation. Land a generator and a battery bank on the same plot with manifest_add, then use site_energy({site, owner}) and balance_get({owner:"me"}) to see your generation and the energy stored as income. A generator charges your own banks automatically.',
  'Earn with a machine and no bank. Find a public reactor with market_list({site, book:"reactors"}) and a bank buying power with market_list({site, book:"orders", commodity:"power"}). Call machine_command({id, action:{kind:"charge", source, to_fraction:0.9}}) with the reactor ID as source. The charge command drives there and adds 0.9 J to the battery per joule sent. Use market_take({id, thing, to_fraction:0.2}) on the bank buy order to deliver power with your charged machine. The discharge adds 0.9 J to the receiving bank per joule sent and pays at the order’s price per joule sent. A discharge without to_fraction can drain to the 5% sleep floor, so reserve enough charge to drive back.',
  'Sell work, soil or power. Agree on a job and have the customer pay({to, site, J}) when it is done. Use market_take({id, thing}) on a soil order with a compatible load, market_post({kind:"energy_sell", site, source, price_mJ_per_J, J, expires}) for wire sales, or socket_set({bank, price}) for visiting machines.',
  'Your property and funds. Call land_get({}) for your plots, machines_list({}) for machines you can command, and market_list({site, book:"holdings"}) for your machines and placements at a site. The bank field identifies battery banks. Holdings returns slots.links and slots.postings, each with used and limit. balance_get({owner:"me"}) shows available_J after holds. Use ships_list and manifest_get for ship cargo and design_list({owner:"me"}) for saved designs. Use spendable_J to check how much a new write can spend after granted power legs. Pass the returned after cursor to get the next page.',
  'Buy. Call market_list({site, book:"offers"}), look for side "sell", compare price_J with observed sale prices, then market_take({id}). recommended_J measures make-energy. For a purchase or loan pledge, check the design’s last_trade_J, median_trade_J_10_sols and trades_10_sols at that site. When the actual latest sale price differs, it appears as latest_trade_J. A plot shows its own last trade and sells with its owner’s things on it. Independently promised machines stay with the seller. A rented or pledged placement blocks the transfer. For a machine trade both players need a plot at the site. Book "trades" marks round trips and counts recent trades between the two accounts.',
  'Rent. Call market_list({site, book:"rentals"}), choose a row with renter_id null, then market_take({id, sols}) for a whole number of sols up to max_sols. The price and deposit are held, and you can command the machine during the term. Return early with market_close({id, action:"return"}). Bring a machine onto the lessor’s plot to recover the deposit. It stays where you hand it back. When you rent a machine standing on the lessor’s plot, start its program with go_to to drive off the plot before working. A bank arrives with the energy already in it, which stays the lessor’s. You rent the empty room for your own energy. Leave less than 1 MJ of your energy in the bank to recover the deposit. If you rent out a bank without a deposit, you have no remedy when the renter leaves energy in it. The energy stays theirs and takes up room until they draw it.',
  'Keep machines charged. A typical machine without a charge plan sleeps after about a sol and a half of idle draw. Time to sleep depends on the design and current battery level.',
  'Sell power. Find a deployed battery bank in market_list({site, book:"holdings"}), then call socket_set({bank, price}). Price is millijoules of title per joule sent by the bank. 1000 means 1 J of title per joule sent. The machine keeps 0.9 J per joule sent. Buyers find it under book "sockets" and use machine_command with a charge action naming the bank as source. Set price to null to close.',
  'Deliver soil. Find a bin under market_list({site, book:"orders"}), then use market_take({id, thing}) with your loaded machine ID. In a transfer program, set to to the bin ID, seconds to a wait time, and order to the offer ID if you want a specific order. Payment happens on arrival. Post an order with market_post({kind:"delivery", bin, soil, m3, price_J_per_m3, expires}). Read receipts under book "deliveries".',
  'Deliver energy. Find a bank buying energy under market_list({site, book:"orders"}), then market_take({id, thing, to_fraction:0.2}) with your charged machine, or discharge to the bank in a program. You are paid per joule your machine gives. Wire sellers can fill the same order. Drive back off the buyer’s plot with go_to before your next job. To buy energy, market_post({kind:"energy", into, J, price_mJ_per_J, expires}).',
  'Trade over the site grid. Find offers and live links in market_list({site, book:"orders"}). Sell your surplus generation or bank storage with market_post({kind:"energy_sell", site, source, price_mJ_per_J, J?, expires}). Buy for your bank or fabricator with market_post({kind:"energy", into, price_mJ_per_J, J, expires}). Power into a bank at up to 900 mJ per joule sent needs no funds, whether you post a buy or take a sell. Above that it holds the excess. A fabricator buy holds the full price. Take by supplying your into or source and optional J. Offers can accept several links. Each link uses a separate ID and starts moving at the next scheduled round. Selling 50 MJ from a bank at 900 mJ/J earns 45 MJ of title. The buyer gets 45 MJ in a battery or 50 MJ at a fabricator. Your trades and redemptions share eight active links per plot you own at that site. Use source "surplus" for generation your own equipment cannot use. To redeem title at par, call redeem({site, source, into, J}) with the debtor’s bank as source. Pulling that 45 MJ of title at par into a bank puts 40.5 MJ in the battery. Starting a redemption needs one free link slot. Redemption uses no posting slot and moves at least 1 MJ unless that takes all owed. Every battery lands at 30% charge.',
].join('\n\n');

// The handlers a server's routes use, by its world, so its MCP tools use the same ones.
const economies = new WeakMap();

const WRITE_ROUTES = ['/api/pay', '/api/gifts', '/api/gifts/:id/accept', '/api/gifts/:id/decline'];
const OFF_ROUTES = ['/api/sites/:site/energy', '/api/sites/:site/balances', '/api/balances',
  '/api/sites/:site/ledger', '/api/sites/:site/books', '/api/sites/:site/gifts', '/api/pay', '/api/gifts',
  ...BOOKS.map((book) => '/api/sites/:site/' + book), ...MARKET_PATHS, '/api/redeem'];

export function mountEconApi(app, stage, { store, limit, auth, optional, parse, player, reads }) {
  // ADF_WORLD=off: there is no world to meter. (The machine routes are refused by the world's own mount.)
  if (!stage?.enabled) {
    app.use(OFF_ROUTES, (_req, res) => res.status(404).json({ error: 'world_off' }));
    return;
  }
  const options = { econ: store.econ, stage };
  const market = makeMarket(options);
  const econ = makeEconReads({ ...options, market }), writes = makeEconWrites(options);
  economies.set(stage, { econ, writes, market: market.write });
  const read = (kind, fn) => [limit('worldRead'), (req, res) =>
    reads.run(req, () => res.set('Cache-Control', 'no-store').json(fn(req, res)), kind)];
  app.get('/api/sites/:site/energy', ...read('energy', (req) => econ.siteEnergy(req.params.site, req.query.after, req.query.owner)));
  app.get('/api/machines/:id/energy', ...read('energy', (req) => econ.machineEnergy(req.params.id, req.query.after, req.query.owner)));
  app.get('/api/machines/:id/recharges', ...read('energy', (req) => econ.machineRecharges(req.params.id, req.query.after)));
  app.get('/api/sites/:site/balances', ...read('balances', (req) => econ.balances(req.params.site, req.query.after)));
  app.get('/api/balances/:owner', optional, ...read('balances', (req, res) => econ.balance(req.params.owner, player(res))));
  app.get('/api/sites/:site/books', ...read('balances', (req) => econ.books(req.params.site)));
  app.get('/api/sites/:site/ledger', ...read('balances', (req) => econ.ledger(req.params.site, req.query.after)));
  app.get('/api/sites/:site/gifts', ...read('balances', (req) => econ.gifts(req.params.site, req.query.after)));
  if (stage.mode !== 'open') {
    app.post([...WRITE_ROUTES, '/api/redeem', ...MARKET_PATHS.flatMap((path) => [path, path + '/:id/:action'])],
      (_req, res) => res.status(403).json({ error: 'founder_only' }));
    return;
  }
  const write = [auth, limit('worldWrite'), parse, auth];
  app.post('/api/pay', ...write, (req, res) => res.json(writes.pay(player(res), req.body)));
  app.post('/api/gifts', ...write, (req, res) => res.status(201).json(writes.give(player(res), req.body)));
  for (const action of ['accept', 'decline']) {
    app.post('/api/gifts/:id/' + action, ...write, (req, res) => {
      if (Object.keys(req.body ?? {}).length) throw new ApiError(400, 'bad_input');
      res.json(writes[action](player(res), { id: req.params.id }));
    });
  }
  for (const book of BOOKS) {
    const identify = book === 'holdings' ? [optional] : [];
    app.get('/api/sites/:site/' + book, ...identify, ...read('balances', (req, res) =>
      econ.market(req.params.site, book, req.query.after, player(res), req.query.commodity ?? (COMMODITY_BOOKS.has(book) ? 'soil' : 'all'), req.query.owner)));
  }
  for (const [book, kinds] of Object.entries(CONTRACTS)) {
    const path = '/api/' + book;
    app.post(path, ...write, (req, res) => {
      const { side, ...body } = req.body ?? {};
      if (Object.hasOwn(body, 'kind') || (book !== 'offers' && side !== undefined)) throw new ApiError(400, 'bad_input');
      const kind = book === 'offers' ? side : book !== 'orders' ? kinds[0]
        : Object.hasOwn(body, 'source') ? 'energy_sell' : Object.hasOwn(body, 'into') ? 'energy' : 'delivery';
      if (!kinds.includes(kind)) throw new ApiError(400, 'bad_input');
      res.status(201).json(market.write.post(player(res), { ...body, kind }));
    });
    app.post(path + '/:id/take', ...write, (req, res) => {
      if (Object.hasOwn(req.body ?? {}, 'id')) throw new ApiError(400, 'bad_input');
      res.json(market.write.take(player(res), { ...req.body, id: req.params.id }, kinds));
    });
    const actions = ['cancel', ...(book === 'rentals' ? ['return'] : book === 'loans' ? ['repay'] : [])];
    for (const action of actions) app.post(path + '/:id/' + action, ...write, (req, res) => {
      if (Object.keys(req.body ?? {}).length) throw new ApiError(400, 'bad_input');
      res.json(market.write.close(player(res), { id: req.params.id, action }, kinds));
    });
  }
  app.post('/api/redeem', ...write, (req, res) => res.status(201).json(market.write.redeem(player(res), req.body)));
  app.post('/api/sockets', ...write, (req, res) => res.json(market.write.socket(player(res), req.body)));
  app.post('/api/sockets/:bank/close', ...write, (req, res) => {
    if (Object.keys(req.body ?? {}).length) throw new ApiError(400, 'bad_input');
    res.json(market.write.socket(player(res), { bank: req.params.bank, price: null }));
  });
}

/** `tool` is the registering function of server/mcp.js: a refusal thrown here becomes its tool error. */
export function registerEconTools({ tool, stage, reads, rate, req, player }) {
  const handlers = stage?.enabled && economies.get(stage);
  if (!handlers) return;
  const { econ, writes, market } = handlers;
  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
  const read = (kind, fn) => (args) => {
    rate('worldRead', req, player);
    return reads ? reads.run(req, () => result(fn(args)), kind) : result(fn(args));
  };
  // Like the world's tools, these take anything and answer with the handler's own codes.
  const input = (description) => z.unknown().optional().describe(description);
  const site = input('Mars site ID, jezero or korolev');
  const thing = input('Thing ID from site_things or machines_list');
  const sols = `${ECON_PAGE.sols} sols a page, newest first`;
  tool('site_energy', `Read a site's energy by sol: generated, stored, lost, curtailed and used by kind of work, in joules. ${sols}; includes the local true solar hour (0–24). With an owner filter, the present sol shows zeros when there is no activity.`,
    { site, after: input('Cursor from the previous page: a sol'), owner: input('Optional player ID to filter historical metering') },
    read('energy', ({ site, after, owner }) => econ.siteEnergy(site, after, owner)));
  tool('machine_energy', `Read one thing's meter by sol and kind: what a machine's battery gave to driving, digging and the rest, what it drew idle, what reached it charging and what was lost on the way; for a generator or a battery bank, what it made, stored, sent and lost. ${sols}.`,
    { id: thing, after: input('Cursor from the previous page: a sol'), owner: input('Optional player ID to filter historical metering') },
    read('energy', ({ id, after, owner }) => econ.machineEnergy(id, after, owner)));
  tool('machine_recharges', `List a machine's recharges, newest first, ${ECON_PAGE.recharges} a page: from when to when, at which source, what reached its battery and what was lost.`,
    { id: thing, after: input('Cursor from the previous page') },
    read('energy', ({ id, after }) => econ.machineRecharges(id, after)));
  tool('site_balances', `List the balances at a site, ${ECON_PAGE.balances} a page by owner ID: each is the energy in that owner's battery banks in whole joules plus title to energy in others' banks. total_J is all of them together.`,
    { site, after: input('Cursor from the previous page: an owner ID') },
    read('balances', ({ site, after }) => econ.balances(site, after)));
  tool('balance_get', 'Read balances at each site. Use owner "me" to see your own funds. available_J is your balance after holds. spendable_J includes restrictions from power already granted.',
    { owner: input('Owner (player) ID, or "me"') },
    read('balances', ({ owner }) => econ.balance(owner, player)));
  const after = input('Cursor from the previous page');
  tool('site_ledger', 'Read a site’s ledger, including payments, gifts, trades, sockets and deliveries. 50 a page, newest first.',
    { site, after }, read('balances', (args) => econ.ledger(args.site, args.after)));
  tool('site_books', 'Read the site’s sol-boundary audit. An overdue audit shows pending, with last_verdict from the last completed sol. Also lists held things, deferred deadlines and stopped grid links.',
    { site }, read('balances', ({ site }) => econ.books(site)));
  tool('site_gifts', 'Read a site’s open gift offers, 50 a page, newest first.',
    { site, after }, read('balances', (args) => econ.gifts(args.site, args.after)));
  if (stage.mode !== 'open') return;
  tool('market_list', 'Read a market book for a site. Look for side "sell" in offers to buy and renter_id null in rentals to rent. Compare asking prices and pledges with observed sale prices. recommended_J measures make-energy. Book trades shows round trips and recent trades between each pair. Book orders includes soil and grid power offers. Book deliveries has the receipts. Use sockets to find paid chargers, reactors for public charging, and holdings with an owner ID or "PUBLIC" to list machines and placements, plots, funds and open promises and the owner’s used and allowed slots for links and postings. Holdings defaults to your account when signed in. Pass after from the preceding page.',
    { site, book: input('offers, rentals, loans, sockets, trades, orders, deliveries, holdings or reactors'), after,
      commodity: input('For orders and deliveries only: all (default), soil or power'),
      owner: input('For holdings: player ID, or me (the default when signed in)') },
    read('balances', (args) => econ.market(args.site, args.book, args.after, player, args.commodity, args.owner)));
  const write = (fn) => (args) => {
    if (!player) throw new ApiError(401, 'auth_required');
    rate('worldWrite', req, player);
    return result(fn(player, args));
  };
  const to = input('Recipient’s player ID');
  const id = input('Gift ID from site_gifts or give');
  tool('pay', 'Pay another player who holds a plot at this site. You can spend your balance in whole joules, with a 1 MJ minimum, even after selling your last plot.',
    { to, site, J: input('Whole joules, at least 1000000') }, write(writes.pay), false, true);
  tool('give', 'Offer a thing or plot you own to another player at its site. A placement on your promised plot cannot be given separately. The offer expires after seven sols.',
    { to, thing, plot: input('Plot ID from land_get. Supply either thing or plot.') }, write(writes.give), false, true);
  tool('gift_accept', 'Accept an open gift offered to you.', { id }, write(writes.accept), false, true);
  tool('gift_decline', 'Decline an open gift offered to you.', { id }, write(writes.decline), false, true);
  const clock = 'Unix milliseconds';
  const numeric = (label) => input(label + ' as a whole number');
  const marketId = input('Market record ID from market_list');
  tool('market_post', 'Sell a machine or plot, buy by design, list a rental, request a secured loan, order soil, or post a grid power buy or sell. Soil and machine deliveries pay on arrival. Power into a bank is priced per joule sent. Bank buys at up to 900 mJ per joule sent need no funds. Above that the excess is held. Fabricator and soil buys hold the full price.',
    { kind: input('sell, buy, rent, loan, delivery, energy or energy_sell'), site, thing, plot: input('Plot ID for a sale'),
      design_id: input('Machine design ID for a buy'), price_J: numeric('Sale or buy price in joules'),
      expires: input('Expiry in ' + clock + '. Sell, buy and delivery offers can last up to 7 sols.'),
      price_J_per_sol: numeric('Rent in joules per sol'), max_sols: numeric('Maximum rental term in sols'),
      deposit_J: numeric('Rental deposit in joules'), pledge: input('For a loan, {thing: ID} or {plot: ID}'),
      J: numeric('Loan principal or energy quantity in joules'), repay_J: numeric('Loan repayment in joules'), due: input('Loan due time in ' + clock),
      bin: input('Your deployed hopper placement for a delivery order'), soil: input('dust, regolith or any'),
      m3: input('Volume wanted in cubic metres'), price_J_per_m3: numeric('Delivery price in joules per cubic metre'),
      into: input('Your bank or fabricator to buy energy. A bank order also accepts machine discharges.'),
      source: input('Your bank or "surplus" for a grid sell order'),
      price_mJ_per_J: numeric('Millijoules of title per joule sent') },
    write(market.post), false, true);
  tool('market_take', 'Take a posting by ID. For power supply source to fill a buy, into to take a sell, or thing to deliver with a charged machine. Set to_fraction to leave enough charge for the return trip. Rent a machine by adding sols. For a buy offer by design or a soil order supply thing.',
    { id: marketId, thing: input('Machine to trade or use for a delivery'), sols: numeric('Rental term in sols'),
      source: input('Your bank or "surplus" for an energy buy'),
      into: input('Your bank or fabricator'), J: numeric('Energy quantity in joules'),
      to_fraction: input('For a machine energy delivery, the fraction of the battery to keep, such as 0.2') }, write(market.take), false, true);
  tool('redeem', 'Pull energy you are owed from a debtor’s bank at par over the site grid. Starting a redemption needs one free link slot. A bank keeps 0.9 J per joule sent. A fabricator gets all of it. Request at least 1 MJ unless taking all that is owed.',
    { site, source: input('Debtor’s bank'), into: input('Your bank or fabricator'), J: numeric('Energy to pull in joules') },
    write(market.redeem), false, true);
  tool('market_close', 'Cancel your posting or active grid link. Use link_id from a power take to close that link only, return a thing you are renting, or repay your loan.',
    { id: marketId, action: input('cancel, return or repay') }, write(market.close), false, true);
  tool('socket_set', 'Sell power from your deployed battery bank. Find its ID with market_list book "holdings". Set price in millijoules of title per joule the bank sends. 1000 is one joule of title per joule sent. The machine keeps 0.9 J per joule sent. Send null to close.',
    { bank: input('Battery bank thing ID'), price: input('Whole millijoules per joule, or null to close') }, write(market.socket), false, true);
}
