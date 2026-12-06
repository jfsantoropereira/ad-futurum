// The economy's HTTP routes and MCP tools share the read and write handlers.
import { z } from 'zod';
import { ApiError, SITES } from '../input.js';
import { SLEEP_FRACTION } from '../../shared/sim/state.js';
import { SOIL_TYPES } from './delivery.js';
import { COMMODITY_BOOKS, ECON_PAGE, makeEconReads } from './reads.js';
import { makeEconWrites } from './writes.js';
import { makeMarket } from './market.js';

export const MARKET_WRITES = ['market_post', 'market_take', 'market_close', 'redeem', 'socket_set'];
const CONTRACTS = { offers: ['sell', 'buy'], rentals: ['rent'], loans: ['loan'], orders: ['delivery', 'energy', 'energy_sell', 'grid_redeem'] };
const BOOKS = [...Object.keys(CONTRACTS), 'sockets', 'trades', 'deliveries', 'holdings', 'reactors'];
const MARKET_PATHS = [...Object.keys(CONTRACTS), 'sockets'].map((book) => '/api/' + book);

// The handlers a server's routes use, by its world, so its MCP tools use the same ones.
const economies = new WeakMap();
export const econReadsFor = (stage) => (stage?.enabled ? economies.get(stage)?.econ ?? null : null);

const WRITE_ROUTES = ['/api/pay', '/api/gifts', '/api/gifts/:id/accept', '/api/gifts/:id/decline'];
const OFF_ROUTES = ['/api/sites/:site/energy', '/api/sites/:site/balances', '/api/sites/:site/leaderboard', '/api/balances',
  '/api/sites/:site/ledger', '/api/sites/:site/books', '/api/sites/:site/gifts', '/api/pay', '/api/gifts',
  ...BOOKS.map((book) => '/api/sites/:site/' + book), ...MARKET_PATHS, '/api/redeem'];

export function mountEconApi(app, stage, { store, limit, auth, visitor, parse, player, reads }) {
  // ADF_WORLD=off: there is no world to meter. (The machine routes are refused by the world's own mount.)
  if (!stage?.enabled) {
    app.use(OFF_ROUTES, (_req, res) => res.status(404).json({ error: 'world_off' }));
    return;
  }
  const options = { econ: store.econ, stage };
  const market = makeMarket(options);
  const econ = makeEconReads({ ...options, market }), writes = makeEconWrites(options);
  economies.set(stage, { econ, writes, market: market.write });
  // The caller is identified before the read is counted, so a signed-in reader is counted by account.
  // A stale or bad token is an anonymous caller here, never a 401: these reads are public, and the
  // two that depend on who asks (balances of "me", holdings) refuse an anonymous "me" themselves.
  const read = (kind, fn) => [visitor, limit('worldRead'), (req, res) =>
    reads.run(req, () => res.set('Cache-Control', 'no-store').json(fn(req, res)), kind)];
  app.get('/api/sites/:site/energy', ...read('energy', (req, res) => econ.siteEnergy(req.params.site, req.query.after, req.query.owner, player(res))));
  app.get('/api/machines/:id/energy', ...read('energy', (req, res) => econ.machineEnergy(req.params.id, req.query.after, req.query.owner, player(res))));
  app.get('/api/machines/:id/recharges', ...read('energy', (req) => econ.machineRecharges(req.params.id, req.query.after)));
  app.get('/api/sites/:site/balances', ...read('balances', (req) => econ.balances(req.params.site, req.query.after)));
  app.get('/api/sites/:site/leaderboard', ...read('balances', (req) => econ.leaderboard(req.params.site, req.query.after)));
  app.get('/api/balances/:owner', ...read('balances', (req, res) => econ.balance(req.params.owner, player(res))));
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
    app.get('/api/sites/:site/' + book, ...read('balances', (req, res) =>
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

/**
 * `tool` is the registering function of server/mcp.js: a refusal thrown here becomes its tool error.
 * `arg(schema, description, { required, check })` is its argument: tools/list shows the schema; a
 * call is held only to `check`, so these handlers still answer with their own codes.
 */
export function registerEconTools({ tool, arg, stage, reads, rate, req, player }) {
  const handlers = stage?.enabled && economies.get(stage);
  if (!handlers) return;
  const { econ, writes, market } = handlers;
  // Sent once, as JSON text, like every reply of server/mcp.js.
  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const read = (kind, fn) => (args) => {
    rate('worldRead', req, player);
    return reads ? reads.run(req, () => result(fn(args)), kind) : result(fn(args));
  };
  const required = true;
  const text = (description, options) => arg(z.string(), description, options);
  // Whole numbers: shown as integers, held here only to being numbers.
  const whole = (description, options) => arg(z.int().min(0), description, { check: z.number(), ...options });
  // The same, for what the handlers refuse at zero.
  const count = (description, options) => arg(z.int().min(1), description, { check: z.number(), ...options });
  const site = arg(z.enum(SITES), 'Mars site: jezero or korolev', { required, check: z.string() });
  const thing = text('Thing ID from machines_list, site_things or market_list holdings', { required });
  const owner = text('Player ID to filter by, or "me"');
  // Shown as the two scalar kinds a page hands back; a null (the last page's `after`) is taken as no cursor.
  const after = arg(z.union([z.string(), z.int().min(0)]), 'Cursor: the after value of the previous page, as it was given', { check: z.union([z.string(), z.number(), z.null()]) });
  const sols = `${ECON_PAGE.sols} sols a page, newest first`;
  tool('site_energy', `Read a site's energy by sol: generated, stored, lost, curtailed and used by kind of work, in joules. ${sols}; includes the local true solar hour (0–24). With an owner filter, the present sol shows zeros when there is no activity.`,
    { site, after, owner }, read('energy', ({ site, after, owner }) => econ.siteEnergy(site, after, owner, player)));
  tool('machine_energy', `Read one thing's meter by sol and kind: what a machine's battery gave to driving, digging and the rest, what it drew idle, what reached it charging and what was lost on the way; for a generator or a battery bank, what it made, stored, sent and lost. ${sols}.`,
    { id: thing, after, owner }, read('energy', ({ id, after, owner }) => econ.machineEnergy(id, after, owner, player)));
  tool('machine_recharges', `List a machine's recharges, newest first, ${ECON_PAGE.recharges} a page: from when to when, at which source, what reached its battery and what was lost.`,
    { id: thing, after }, read('energy', ({ id, after }) => econ.machineRecharges(id, after)));
  tool('site_balances', `List the balances at a site, ${ECON_PAGE.balances} a page by owner ID: each is the energy in that owner's battery banks in whole joules plus title to energy in others' banks, together with true net_worth_J and assets_breakdown. total_J is all account balances together; total_net_worth_J is all account net worth together.`,
    { site, after }, read('balances', ({ site, after }) => econ.balances(site, after)));
  tool('site_leaderboard', `Rank all non-reserved players at a site by true net_worth_J (liquid_bank_J + escrow_J + title_J + assets_embodied_J), ${ECON_PAGE.leaderboard} a page. Includes players with any balance, title, plot, machine, structure, cargo or active build; excludes FOUNDER and PUBLIC.`,
    { site, after }, read('balances', ({ site, after }) => econ.leaderboard(site, after)));
  tool('balance_get', 'Read balances and true net worth (net_worth_J with assets_breakdown) at each site: yours when owner is "me" or left out, with your banks listed (banks). available_J is your balance after holds. spendable_J includes restrictions from power already granted.',
    { owner: text('Player ID, or "me" (the default when signed in) for your own') },
    read('balances', ({ owner }) => econ.balance(owner, player)));
  tool('site_ledger', 'Read a site’s ledger, including payments, gifts, trades, sockets and deliveries. 50 a page, newest first.',
    { site, after }, read('balances', (args) => econ.ledger(args.site, args.after)));
  tool('site_books', 'Read the site’s sol-boundary audit. An overdue audit shows pending, with last_verdict from the last completed sol. Also lists held things, deferred deadlines, stopped grid links, and redemptions that closed without filling (grid_links_closed, with the reason).',
    { site }, read('balances', ({ site }) => econ.books(site)));
  tool('site_gifts', 'Read a site’s open gift offers, 50 a page, newest first.',
    { site, after }, read('balances', (args) => econ.gifts(args.site, args.after)));
  if (stage.mode !== 'open') return;
  const books = ['offers', 'rentals', 'loans', 'sockets', 'trades', 'orders', 'deliveries', 'holdings', 'reactors'];
  tool('market_list', 'Read a market book for a site. Look for side "sell" in offers to buy and renter_id null in rentals to rent. Compare asking prices and pledges with observed sale prices. recommended_J measures make-energy. Book trades shows round trips and recent trades between each pair. Book orders includes soil and grid power offers. Book deliveries has the receipts. Use sockets to find paid chargers, reactors for public charging, and holdings with an owner ID or "PUBLIC" to list machines and placements, plots, funds and open promises and the owner’s used and allowed slots for links and postings. Holdings defaults to your account when signed in. Pass after from the preceding page.',
    { site, book: arg(z.enum(books), 'The book to read', { required, check: z.string() }), after,
      commodity: arg(z.enum(['all', 'soil', 'power']), 'For orders and deliveries only: all (default), soil or power', { check: z.string() }),
      owner: text('For holdings: player ID, PUBLIC, or me (the default when signed in)') },
    // A last page gives `after: null`; handed back, it means what leaving it out means.
    read('balances', (args) => econ.market(args.site, args.book, args.after ?? undefined, player, args.commodity, args.owner)));
  const write = (fn) => (args) => {
    if (!player) throw new ApiError(401, 'auth_required');
    rate('worldWrite', req, player);
    return result(fn(player, args));
  };
  const to = text('Recipient’s player ID', { required });
  // Market and gift records are numbered: an ID is given as a number or as its digits.
  const record = (description) => arg(z.union([z.int().min(1), z.string()]), description, { required, check: z.union([z.number(), z.string()]) });
  const id = record('Gift ID from site_gifts or give');
  tool('pay', 'Pay another player who holds a plot at this site. You can spend your balance in whole joules, with a 1 MJ minimum, even after selling your last plot.',
    { to, site, J: whole('Whole joules, at least 1000000', { required }) }, write(writes.pay), false);
  tool('give', 'Offer a thing or plot you own to another player at its site. A placement on your promised plot cannot be given separately. The offer expires after seven sols.',
    { to, thing: text('Thing to give. Supply either thing or plot'), plot: text('Plot ID from land_get. Supply either thing or plot') }, write(writes.give), false);
  tool('gift_accept', 'Accept an open gift offered to you.', { id }, write(writes.accept), false);
  tool('gift_decline', 'Decline an open gift offered to you.', { id }, write(writes.decline), false);
  const clock = 'Unix milliseconds';
  // Which fields each kind takes (market.js post): anything else is refused.
  const POST_KINDS = {
    sell: 'thing or plot, price_J, expires, site optional',
    buy: 'site, design_id, price_J, expires',
    rent: 'thing, price_J_per_sol, max_sols, deposit_J, site optional',
    loan: 'pledge, J, repay_J, due, site optional',
    delivery: 'bin, soil, m3, price_J_per_m3, expires, site optional',
    energy: 'into, J, price_mJ_per_J, expires, site optional',
    energy_sell: 'source, price_mJ_per_J, expires, J optional, site (required with source "surplus")',
  };
  const kinds = (list) => ` (${list})`;
  tool('market_post', 'Sell a machine or plot, buy by design, list a rental, request a secured loan, order soil, or post a grid power buy or sell. Fields by kind: ' +
    Object.entries(POST_KINDS).map(([kind, fields]) => `${kind}: ${fields}`).join('; ') + '. Any other field is refused. Soil and machine deliveries pay on arrival. Power into a bank is priced per joule sent. Bank buys at up to 900 mJ per joule sent need no funds. Above that the excess is held. Fabricator and soil buys hold the full price.',
    { kind: arg(z.enum(Object.keys(POST_KINDS)), 'What to post; it decides the other fields', { required, check: z.string() }),
      site: arg(z.enum(SITES), 'Mars site: jezero or korolev' + kinds('buy, energy_sell with source surplus; optional for the others'), { check: z.string() }),
      thing: text('Your machine' + kinds('sell, rent')), plot: text('Your plot ID' + kinds('sell')),
      design_id: text('Machine design ID' + kinds('buy')), price_J: whole('Price in joules' + kinds('sell, buy')),
      expires: whole(`Expiry in ${clock}, up to 7 sols ahead` + kinds('sell, buy, delivery, energy, energy_sell')),
      price_J_per_sol: whole('Rent in joules per sol' + kinds('rent')), max_sols: count('Longest rental term in sols, at least 1' + kinds('rent')),
      deposit_J: whole('Rental deposit in joules' + kinds('rent')),
      pledge: arg(z.strictObject({ thing: z.string().optional().describe('Your machine'), plot: z.string().optional().describe('Your plot ID') }),
        'What secures the loan: {thing} or {plot}' + kinds('loan'), { check: z.record(z.string(), z.unknown()) }),
      J: count('Whole joules: the loan principal, or energy: for energy, joules your bank receives; for energy_sell, joules your source sends' + kinds('loan, energy, energy_sell')),
      repay_J: count('Loan repayment in joules' + kinds('loan')), due: whole(`Loan due time in ${clock}` + kinds('loan')),
      bin: text('Your deployed hopper placement that receives the soil' + kinds('delivery')),
      soil: arg(z.enum(SOIL_TYPES), 'dust, regolith or any' + kinds('delivery'), { check: z.string() }),
      m3: arg(z.number().gt(0), 'Volume wanted in cubic metres' + kinds('delivery'), { check: z.number() }),
      price_J_per_m3: whole('Price in joules per cubic metre' + kinds('delivery')),
      into: text('Your bank or fabricator that buys the energy. A bank order also accepts machine discharges' + kinds('energy')),
      source: text('Your bank, or "surplus" for generation your equipment cannot use' + kinds('energy_sell')),
      price_mJ_per_J: whole('Millijoules of title per joule the source sends' + kinds('energy, energy_sell')) },
    write(market.post), false);
  tool('market_take', 'Take a posting by ID. By what it is: a sell offer of a machine or plot, id alone; a buy offer by design, thing (your machine of that design); a rental, sols; a loan request, id alone (you lend); a soil order, thing (your loaded machine delivers); a power buy order, thing (your charged machine discharges there, to_fraction optional) or source (your bank or "surplus" sends over the grid, J optional); a power sell offer, into (your bank or fabricator, J optional). Prices are per joule the source sends. J is the most to move: joules that reach the buyer when you fill a power buy order, joules the seller’s source sends when you take a power sell offer. A bank keeps 0.9 J of each joule sent: credit_mJ_per_J 900 in a reply is the part of the price per joule paid in title to that energy, and only the price above it is held from funds.',
    { id: record('Market record ID from market_list'), thing: text('Your machine to sell to a buy offer or to deliver with'),
      sols: count('Rental term in whole sols, 1 up to the rental’s max_sols'),
      source: text('Your bank or "surplus", to fill a power buy order over the grid'),
      into: text('Your bank or fabricator, to take a power sell offer'), J: count('Most whole joules to move: received by the buyer for a buy order, sent by the seller for a sell offer; default all that is left'),
      to_fraction: arg(z.number().min(SLEEP_FRACTION).max(1), `Machine delivery to a power buy order only: battery fraction to keep for the trip back, such as 0.2; at least the ${SLEEP_FRACTION * 100}% sleep floor`, { check: z.number() }) },
    write(market.take), false);
  tool('redeem', 'Pull energy you are owed from a debtor’s bank at par over the site grid. Starting a redemption needs one free link slot. A bank keeps 0.9 J per joule sent. A fabricator gets all of it, but takes grid power only for what its owner’s own supply leaves free. A redemption closes when a round moves nothing: the reply’s warnings flag immediate blockers and note the standing fabricator-sharing rule (into_port_shared), and site_books grid_links_closed says why one closed. Request at least 1 MJ unless taking all that is owed.',
    { site, source: text('Debtor’s bank', { required }), into: text('Your bank or fabricator', { required }),
      J: count('Whole joules to pull', { required }) },
    write(market.redeem), false);
  tool('market_close', 'Cancel your posting or active grid link. Use link_id from a power take to close that link only, return a thing you are renting, or repay your loan.',
    { id: record('Market record ID, or link_id from a power take'),
      action: arg(z.enum(['cancel', 'return', 'repay']), 'cancel a posting or link, return a rental, repay a loan', { required, check: z.string() }) },
    write(market.close), false);
  tool('socket_set', 'Sell power from your deployed battery bank. Find its ID with market_list book "holdings". Set price in millijoules of title per joule the bank sends. 1000 is one joule of title per joule sent. The machine keeps 0.9 J per joule sent. Send null to close.',
    { bank: text('Battery bank thing ID', { required }),
      price: arg(z.union([z.int().min(0), z.null()]), 'Whole millijoules per joule, or null to close', { required, check: z.union([z.number(), z.null()]) }) },
    write(market.socket), false);
}
