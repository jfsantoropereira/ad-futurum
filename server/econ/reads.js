import { readBooks } from './books.js';
import { joules, millis, showMoney } from './money.js';
// The economy's public reads (docs/ECONOMY.md, Reads): a site's energy by sol,
// one thing's energy by sol and kind, and accounts. None of them writes. Each
// is one function here, behind an HTTP route and an MCP tool (routes.js).
//
// What the meter holds is settled. The rest of the present sol is the world's
// to say, in closed form (`energyNow`), and is asked for at most once a second
// for a site, like a snapshot page: everyone who reads in that second is given
// the same figures, true at the `time` in the answer.
import { localSolarTime, marsTime } from '../../shared/marstime.js';
import { SITES as SITE_LOCATIONS } from '../../shared/constants.js';
import { thingId } from '../../shared/sim/program.js';
import { refusal, SITES } from '../input.js';
import { METER_KINDS, USE_KINDS } from './store.js';
import { ownerId } from './writes.js';
import { linkLimit, postingLimit } from './grid.js';
import { makeWallet } from './wallet.js';
import { composeNetWorth, EMPTY_ASSETS, ownerAssetValuation, siteAssetValuations } from './assets.js';

export const COMMODITY_BOOKS = new Set(['orders', 'deliveries']);
const MARKET_BOOKS = ['offers', 'rentals', 'loans', 'orders', 'sockets', 'trades', 'deliveries', 'holdings', 'reactors'];

/** Rows a page: sols of energy, owners with an account, recharges. */
export const ECON_PAGE = { sols: 8, balances: 50, leaderboard: 50, recharges: 50, ledger: 50, gifts: 50, market: 50 };
const ACCOUNT_FIELDS = ['balance_J', 'bank_J', 'title_J', 'held_J', 'available_J', 'spendable_J'];
const EMPTY_ACCOUNT = Object.fromEntries(ACCOUNT_FIELDS.map((field) => [field, 0]));
const LIVE_MS = 1000;
const KEPT_SOLS = 512;
const refuse = (status, code, info) => { throw refusal(status, code, info); };

/** A page's cursor: a whole number given as a number or as digits. Absent, it is `first`. */
function cursor(after, first) {
  if (after === undefined || after === null || after === '') return first;
  const value = typeof after === 'string' && /^\d{1,15}$/.test(after) ? Number(after) : after;
  if (!Number.isSafeInteger(value) || value < 0) refuse(400, 'bad_input');
  return value;
}

function addTo(sums, { kind, mJ, ms }) {
  const sum = sums.get(kind);
  if (sum) {
    sum.mJ += mJ;
    sum.ms += ms;
  } else sums.set(kind, { mJ, ms });
}

/** One sol of a site or of a thing. Energy in joules, to the millijoule; time in milliseconds. */
function solView(sol, sums, open) {
  const total = (kinds) => kinds.reduce((sum, kind) => sum + (sums.get(kind)?.mJ ?? 0), 0) / 1000;
  const kinds = {};
  for (const kind of [...METER_KINDS, ...[...sums.keys()].filter((kind) => !METER_KINDS.includes(kind)).sort()]) {
    const sum = sums.get(kind);
    if (sum) kinds[kind] = { J: (sum.mJ - (kind === 'curtailed' ? sums.get('grid_surplus')?.mJ ?? 0 : 0)) / 1000, ms: sum.ms };
  }
  return { sol, open, generated_J: total(['generated']), stored_J: total(['stored']), lost_J: total(['store_loss', 'charge_loss', 'deposit_loss', 'grid_loss']),
    curtailed_J: total(['curtailed']) - total(['grid_surplus']), used_J: total(USE_KINDS), kinds };
}

const PLAYER_FIELDS = [
  ['owner_id', 'owner_name'],
  ['from_id', 'from_name'],
  ['to_id', 'to_name'],
  ['buyer_id', 'buyer_name'],
  ['seller_id', 'seller_name'],
  ['lessor_id', 'lessor_name'],
  ['renter_id', 'renter_name'],
  ['borrower_id', 'borrower_name'],
  ['lender_id', 'lender_name'],
  ['taker_id', 'taker_name'],
  ['seller', 'seller_name'],
  ['buyer', 'buyer_name'],
  ['giver_owner', 'giver_owner_name'],
  ['bin_owner', 'bin_owner_name'],
  ['bank_owner', 'bank_owner_name'],
];

/** Attach sibling *_name fields for every bare player ID field present on a row (and nested grid links). */
function namePlayers(row, nameOf) {
  const out = { ...row };
  for (const [idField, nameField] of PLAYER_FIELDS) {
    if (Object.hasOwn(row, idField) && !Object.hasOwn(row, nameField)) out[nameField] = nameOf(row[idField]);
  }
  if (Array.isArray(row.links)) out.links = row.links.map((link) => namePlayers(link, nameOf));
  return out;
}

export function makeEconReads({ econ, stage, sites = SITES, market }) {
  const has = (seam) => typeof stage[seam] === 'function';
  const siteOf = (id) => sites.includes(id) ? id : refuse(404, 'bad_site');
  function makeNamer() {
    const seen = new Map();
    return (id) => {
      if (id === null || id === undefined) return null;
      if (seen.has(id)) return seen.get(id);
      const name = econ.player(id)?.name ?? null;
      seen.set(id, name);
      return name;
    };
  }
  function publicOwner(id, viewer) {
    if (id === 'me') id = viewer?.id ?? refuse(401, 'auth_required', { field: 'owner', reason: 'sign in to read as "me"' });
    if (id === 'PUBLIC') id = econ.publicOwner();
    if (id === 'FOUNDER') id = econ.founder();
    if (!ownerId(id)) refuse(400, 'bad_input', { field: 'owner', reason: 'expected a player ID, "me", "PUBLIC" or "FOUNDER"' });
    return econ.player(id) ?? refuse(404, 'not_found', { field: 'owner', reason: 'no player with that ID' });
  }
  // A sol's settled totals are kept until a row of that sol is written.
  const settled = new Map();
  // The unsettled part, by site: { at, sol, things: id -> rows, sols: sol -> totals with it added, written: things metered since }.
  const live = new Map();
  // Bank energy and titles, by site, for a second.
  const banks = new Map();
  const wallet = makeWallet(econ, () => stage);
  econ.watch((site, thing, sol) => {
    settled.delete(site + '|' + sol);
    live.get(site)?.written.add(thing);
  });

  function settledSums(site, sol) {
    const key = site + '|' + sol;
    let sums = settled.get(key);
    if (!sums) {
      sums = new Map(econ.siteSol(site, sol).map(({ kind, mJ, ms }) => [kind, { mJ, ms }]));
      if (settled.size >= KEPT_SOLS) settled.delete(settled.keys().next().value);
      settled.set(key, sums);
    }
    return sums;
  }

  /**
   * The present, for a site: what is not settled yet, and for every sol that
   * has such a part its settled totals taken at the same moment, so the two
   * never count one plan twice. For a reader of one thing it is taken afresh if
   * that thing has been metered since (its settled rows are read as they are now).
   */
  function present(site, thing) {
    const t = stage.time();
    let now = live.get(site);
    if (now && t >= now.at && t - now.at < LIVE_MS && (thing === null ? now.written.size === 0 : !now.written.has(thing))) return now;
    now = { at: t, sol: marsTime(t).sol, things: new Map(), sols: new Map(), written: new Set() };
    for (const row of has('energyNow') ? stage.energyNow(site, t) ?? [] : []) {
      if (!now.things.has(row.thing_id)) now.things.set(row.thing_id, []);
      now.things.get(row.thing_id).push(row);
      if (!now.sols.has(row.sol)) now.sols.set(row.sol, new Map([...settledSums(site, row.sol)].map(([kind, sum]) => [kind, { ...sum }])));
      addTo(now.sols.get(row.sol), row);
    }
    live.set(site, now);
    return now;
  }

  // An owner's banks as the world lists them, read at the instant of the balances beside them
  // (in open mode the balances are worked out afresh on every call, and so is this).
  const ownBanks = (site, ownerId, entry) => stage.banks(site, ownerId, entry.at)
    .map((bank) => ({ ...bank, pos: [...bank.pos], stored_J: Math.floor(bank.stored_J), capacity_J: Math.floor(bank.capacity_J) }));
  function accounts(site) {
    if (!has('bankEnergy')) refuse(404, 'economy_off');
    const t = stage.time(), seq = econ.ledgerHead(site);
    let entry = banks.get(site);
    if (stage.mode !== 'open' && entry && seq === entry.seq && t >= entry.at && t - entry.at < LIVE_MS) return entry;
    const founder = econ.founder(), commons = econ.publicOwner(), energy = stage.bankEnergy(site, t);
    const exclude = new Set([founder, commons].filter(Boolean));
    const titles = econ.titles(site).map(({ owner_id }) => owner_id), pending = wallet.reservations(site, t);
    const { byOwner: assets, participants: assetParticipants } = siteAssetValuations(econ, stage, site, t, { exclude });
    const rows = new Map();
    const participants = new Set(assetParticipants);
    let total_mJ = 0, total_net_worth_mJ = 0, total_net_worth_J = 0;
    // Sum the exact balances before rounding any one owner's display.
    for (const id of [...new Set([...energy.keys(), ...titles, ...pending.keys()])].sort()) {
      if (exclude.has(id)) continue;
      participants.add(id);
      const account = wallet.funds(site, id, t, { energy, pending, checkGrants: true });
      const shown = showMoney(account, ACCOUNT_FIELDS);
      const enriched = { ...shown, ...composeNetWorth(shown, assets.get(id) ?? EMPTY_ASSETS) };
      rows.set(id, enriched);
      total_mJ += millis(account.balance_J);
      total_net_worth_mJ += enriched.net_worth_mJ;
      total_net_worth_J += enriched.net_worth_J;
    }
    const emptyShown = showMoney(EMPTY_ACCOUNT, ACCOUNT_FIELDS);
    const rowFor = (id) => {
      if (rows.has(id)) return rows.get(id);
      const ownerAssets = exclude.has(id)
        ? ownerAssetValuation(econ, stage, site, id, t)
        : (assets.get(id) ?? EMPTY_ASSETS);
      return { ...emptyShown, ...composeNetWorth(emptyShown, ownerAssets) };
    };
    entry = { at: t, seq, rows, ids: [...rows.keys()], participants, rowFor,
      total_mJ, total_J: Math.floor(joules(total_mJ)), total_net_worth_mJ, total_net_worth_J };
    banks.set(site, entry);
    return entry;
  }

  return {
    /** A site's energy, a page of sols, newest first. `after` is the cursor of the page before. */
    siteEnergy(siteId, after, owner_id, viewer) {
      const site = siteOf(siteId), sols = [];
      const owner = owner_id === undefined ? undefined : publicOwner(owner_id, viewer);
      const now = present(site, owner ? null : undefined);
      const openSols = owner ? new Map() : now.sols;
      if (owner) for (const rows of now.things.values()) for (const row of rows) {
        if (row.owner_id !== owner.id) continue;
        if (!openSols.has(row.sol)) openSols.set(row.sol, new Map(econ.siteSol(site, row.sol, owner.id)
          .map(({ kind, mJ, ms }) => [kind, { mJ, ms }])));
        addTo(openSols.get(row.sol), row);
      }
      const first = cursor(after, now.sol + 1);
      if (owner && now.sol < first && !openSols.has(now.sol)) {
        openSols.set(now.sol, new Map(econ.siteSol(site, now.sol, owner.id).map(({ kind, mJ, ms }) => [kind, { mJ, ms }])));
      }
      for (let before = first; sols.length <= ECON_PAGE.sols;) {
        // The newest sol below `before` that has rows, settled or not.
        let sol = econ.solBefore(site, before, owner?.id);
        for (const open of openSols.keys()) if (open < before && (sol === null || open > sol)) sol = open;
        if (sol === null) break;
        sols.push(sol);
        before = sol;
      }
      const sums = (sol) => owner ? new Map(econ.siteSol(site, sol, owner.id).map(({ kind, mJ, ms }) => [kind, { mJ, ms }]))
        : settledSums(site, sol);
      return { site, time: now.at, sol: now.sol, local_solar_hour: localSolarTime(SITE_LOCATIONS[site].lon, now.at), ...(owner && { owner }),
        sols: sols.slice(0, ECON_PAGE.sols).map((sol) => solView(sol, openSols.get(sol) ?? sums(sol), openSols.has(sol))),
        after: sols.length > ECON_PAGE.sols ? sols[ECON_PAGE.sols - 1] : null };
    },
    /** One thing's energy by sol and kind, a page of sols, newest first. */
    machineEnergy(id, after, owner_id, viewer) {
      if (!thingId(id)) refuse(400, 'bad_input');
      const site = econ.thingSite(id, sites) ?? refuse(404, 'not_found');
      const now = present(site, id), before = cursor(after, now.sol + 1);
      const bySol = new Map(), open = new Set();
      const owner = owner_id === undefined ? undefined : publicOwner(owner_id, viewer);
      // One sol more than a page, to know whether there is another page.
      for (const row of econ.thingRows(site, id, before, owner?.id)) {
        if (!bySol.has(row.sol)) {
          if (bySol.size > ECON_PAGE.sols) break;
          bySol.set(row.sol, new Map());
        }
        addTo(bySol.get(row.sol), row);
      }
      for (const row of now.things.get(id) ?? []) {
        if (row.sol >= before || owner && row.owner_id !== owner.id) continue;
        if (!bySol.has(row.sol)) bySol.set(row.sol, new Map());
        addTo(bySol.get(row.sol), row);
        open.add(row.sol);
      }
      const sols = [...bySol.keys()].sort((a, b) => b - a);
      return { id, site, time: now.at, sol: now.sol, ...(owner && { owner }),
        sols: sols.slice(0, ECON_PAGE.sols).map((sol) => solView(sol, bySol.get(sol), open.has(sol))),
        after: sols.length > ECON_PAGE.sols ? sols[ECON_PAGE.sols - 1] : null };
    },
    /**
     * One thing's recharges, newest first: when, at which source, what reached
     * its battery and what was lost. (From the proposed recharge log: empty
     * until the world writes it.)
     */
    machineRecharges(id, after) {
      if (!thingId(id)) refuse(400, 'bad_input');
      if (!econ.thingSite(id, sites)) refuse(404, 'not_found');
      const rows = econ.charges(id, cursor(after, Number.MAX_SAFE_INTEGER), ECON_PAGE.recharges + 1);
      const page = rows.slice(0, ECON_PAGE.recharges);
      return { id, time: stage.time(),
        recharges: page.map(({ site, owner_id, source_id, t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ }) => ({
          site, owner_id, source_id, t0, t1, charged_J: in_mJ / 1000, lost_J: loss_mJ / 1000,
          direct_J: direct_mJ / 1000, discharged_J: discharged_mJ / 1000 })),
        after: rows.length > ECON_PAGE.recharges ? page.at(-1).seq : null };
    },
    /** The accounts at a site, by owner ID. `total_J` is all of them: the energy in the players' banks. */
    balances(siteId, after) {
      const site = siteOf(siteId), entry = accounts(site);
      if (after !== undefined && after !== null && after !== '' && !ownerId(after)) refuse(400, 'bad_input');
      const start = after ? entry.ids.findIndex((id) => id > after) : 0;
      const page = start < 0 ? [] : entry.ids.slice(start, start + ECON_PAGE.balances);
      return { site, time: entry.at, count: entry.ids.length, total_J: entry.total_J, total_mJ: entry.total_mJ,
        total_net_worth_J: entry.total_net_worth_J, total_net_worth_mJ: entry.total_net_worth_mJ,
        balances: page.map((id) => ({ owner: econ.player(id) ?? { id, name: null }, ...entry.rows.get(id) })),
        after: start >= 0 && start + ECON_PAGE.balances < entry.ids.length ? page.at(-1) : null };
    },
    /** All non-reserved players at a site ranked by true net_worth_J descending. */
    leaderboard(siteId, after) {
      const site = siteOf(siteId), entry = accounts(site);
      const offset = cursor(after, 0);
      const ranked = [];
      let total_net_worth_J = 0, total_net_worth_mJ = 0;
      for (const id of entry.participants) {
        const info = econ.player(id);
        if (info?.name === 'FOUNDER' || info?.name === 'PUBLIC') continue;
        const row = entry.rowFor(id);
        total_net_worth_J += row.net_worth_J;
        total_net_worth_mJ += row.net_worth_mJ;
        ranked.push({
          player: id,
          name: info?.name ?? null,
          net_worth_J: row.net_worth_J,
          net_worth_mJ: row.net_worth_mJ,
          liquid_bank_J: row.liquid_bank_J,
          liquid_bank_mJ: row.liquid_bank_mJ,
          title_J: row.title_J,
          title_mJ: row.title_mJ,
          escrow_J: row.escrow_J,
          escrow_mJ: row.escrow_mJ,
          assets_embodied_J: row.assets_embodied_J,
          assets_embodied_mJ: row.assets_embodied_mJ,
          assets_breakdown: row.assets_breakdown,
        });
      }
      ranked.sort((a, b) =>
        (b.net_worth_mJ - a.net_worth_mJ) ||
        (b.net_worth_J - a.net_worth_J) ||
        (a.player < b.player ? -1 : a.player > b.player ? 1 : 0),
      );
      const page = ranked.slice(offset, offset + ECON_PAGE.leaderboard).map((row, idx) => ({
        rank: offset + idx + 1,
        ...row,
      }));
      return {
        site,
        time: entry.at,
        count: ranked.length,
        total_net_worth_J,
        total_net_worth_mJ,
        leaderboard: page,
        after: offset + ECON_PAGE.leaderboard < ranked.length ? page.at(-1).rank : null,
      };
    },
    /** One owner's account at each site. `viewer` is the caller, for the owner "me". */
    balance(owner, viewer) {
      if (!has('bankEnergy')) refuse(404, 'economy_off');
      // Asked for nobody in particular, a signed-in caller means their own.
      if (owner === undefined && viewer) owner = 'me';
      if (owner === 'me') owner = viewer?.id ?? refuse(401, 'auth_required');
      if (!ownerId(owner)) refuse(400, 'bad_input', { field: 'owner', reason: owner === undefined ? 'missing; a player id, or "me"' : 'expected a player id, or "me"' });
      const found = econ.player(owner) ?? refuse(404, 'not_found');
      if (found.name === 'FOUNDER' || found.name === 'PUBLIC') refuse(404, 'no_account');
      // Your own banks are listed with your balance, so you need not page your holdings to find them.
      // (For another owner the holdings book has them.)
      const own = viewer?.id === found.id && has('banks');
      const t = stage.time();
      return { owner: { id: found.id, name: found.name }, balances: sites.map((site) => {
        const energy = stage.bankEnergy(site, t);
        const pending = wallet.reservations(site, t);
        const account = wallet.funds(site, found.id, t, { energy, pending, checkGrants: true });
        const shown = showMoney(account, ACCOUNT_FIELDS);
        const ownerAssets = ownerAssetValuation(econ, stage, site, found.id, t);
        const enriched = { ...shown, ...composeNetWorth(shown, ownerAssets) };
        return { site, time: t, ...enriched,
          ...(own && { banks: ownBanks(site, found.id, { at: t }) }) };
      }) };
    },
    books(siteId) {
      const result = readBooks(econ, stage, siteOf(siteId));
      if (!result.violations?.length) return result;
      const nameOf = makeNamer();
      return { ...result, violations: result.violations.map((row) => namePlayers(row, nameOf)) };
    },
    ledger(siteId, after) {
      const site = siteOf(siteId), time = stage.time(), nameOf = makeNamer();
      const rows = econ.ledgerPage(site, cursor(after, Number.MAX_SAFE_INTEGER), ECON_PAGE.ledger + 1);
      const entries = rows.slice(0, ECON_PAGE.ledger).map((row) => namePlayers(showMoney(row, ['J']), nameOf));
      return { site, time, entries, after: rows.length > ECON_PAGE.ledger ? entries.at(-1).seq : null };
    },
    gifts(siteId, after) {
      const site = siteOf(siteId), time = stage.time(), nameOf = makeNamer();
      const rows = econ.giftsPage(site, time, cursor(after, Number.MAX_SAFE_INTEGER), ECON_PAGE.gifts + 1);
      const gifts = rows.slice(0, ECON_PAGE.gifts).map((row) => namePlayers(row, nameOf));
      return { site, time, gifts, after: rows.length > ECON_PAGE.gifts ? gifts.at(-1).id : null };
    },
    market(siteId, book, after, viewer, commodity = 'all', owner_id) {
      if (!['all', 'soil', 'power'].includes(commodity) || commodity !== 'all' && !COMMODITY_BOOKS.has(book)) refuse(400, 'bad_input');
      const site = siteOf(siteId), time = stage.time(), limit = ECON_PAGE.market;
      let rows, key;
      if (!MARKET_BOOKS.includes(book)) refuse(400, 'bad_input', { field: 'book', reason: (book === undefined ? 'missing' : 'unknown book') + '; one of ' + MARKET_BOOKS.join(', ') });
      if (book === 'reactors') {
        if (after !== undefined || owner_id !== undefined) refuse(400, 'bad_input');
        const commons = econ.publicOwner();
        const reactors = (commons ? econ.market.things(commons, site) : []).map(({ id }) => market.viewHolding(id, time))
          .filter(({ generator, deployed }) => generator && deployed);
        return { site, time, reactors, after: null };
      }
      const nameOf = makeNamer();
      if (book === 'sockets') {
        if (after !== undefined && (typeof after !== 'string' || !thingId(after))) refuse(400, 'bad_input');
        rows = econ.market.sockets(site, after ?? '', limit + 1).map((row) => market.viewSocket(row, time));
        key = 'bank';
      } else if (book === 'holdings') {
        if (owner_id === undefined) {
          if (!viewer) refuse(401, 'auth_required');
          owner_id = viewer.id;
        }
        const owner = publicOwner(owner_id, viewer);
        if (after !== undefined && (typeof after !== 'string' || !thingId(after))) refuse(400, 'bad_input');
        rows = econ.market.holdings(site, owner.id, after ?? '', limit + 1).map(({ id }) => market.viewHolding(id, time));
        const holdings = rows.slice(0, limit);
        const balance = accounts(site).rowFor(owner.id);
        const slots = {
          links: { used: econ.market.linkCount(owner.id, site), limit: linkLimit(econ.market, owner.id, site) },
          postings: { used: econ.market.postingCount(owner.id, site, time), limit: postingLimit(econ.market, owner.id, site) },
        };
        return {
          site, time, owner, holdings, balance,
          net_worth_J: balance.net_worth_J,
          net_worth_mJ: balance.net_worth_mJ,
          liquid_bank_J: balance.liquid_bank_J,
          liquid_bank_mJ: balance.liquid_bank_mJ,
          escrow_J: balance.escrow_J,
          escrow_mJ: balance.escrow_mJ,
          assets_embodied_J: balance.assets_embodied_J,
          assets_embodied_mJ: balance.assets_embodied_mJ,
          assets_breakdown: balance.assets_breakdown,
          slots, plots: econ.market.plots(owner.id, site),
          promises: econ.market.ownerPromises(site, owner.id, time).map((row) => namePlayers(market.view(row, time), nameOf)),
          gifts: econ.ownerGifts(site, owner.id, time).map((row) => namePlayers(row, nameOf)), after: rows.length > limit ? holdings.at(-1).id : null,
        };
      } else {
        const before = cursor(after, Number.MAX_SAFE_INTEGER);
        if (book === 'trades') {
          rows = econ.market.trades(site, before, limit + 1);
          key = 'seq';
        } else if (book === 'deliveries') {
          rows = econ.market.deliveries(site, before, limit + 1, commodity).map((row) => showMoney(row, ['price_J']));
          key = 'seq';
        } else {
          if (!['offers', 'rentals', 'loans', 'orders'].includes(book)) refuse(400, 'bad_input');
          rows = econ.market.page(site, book, time, before, limit + 1, commodity).map((row) => market.view(row, time));
          key = 'id';
        }
      }
      const page = rows.slice(0, limit).map((row) => namePlayers(row, nameOf));
      return { site, time, [book]: page, after: rows.length > limit ? page.at(-1)[key] : null };
    },
  };
}
