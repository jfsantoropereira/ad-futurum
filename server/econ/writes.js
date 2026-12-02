import { SOL_MS } from '../../shared/marstime.js';
import { thingId } from '../../shared/sim/program.js';
import { ApiError, SITES } from '../input.js';
import { checkPlotPromise, plotBundle, transferAssets } from './assets.js';
import { GIFT_LIMIT, MIN_PAY_J } from './store.js';
import { makeGrid } from './grid.js';
import { money, showMoney } from './money.js';
import { makeWallet } from './wallet.js';

export const refuse = (status, code, failures) => { throw new ApiError(status, code, failures); };
export const ownerId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
export const parcelId = (value) => typeof value === 'string' && /^[a-z0-9-]{1,80}$/.test(value);
export const recordId = (value) => {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(id) || id < 1) refuse(400, 'bad_input');
  return id;
};
const lapse = Math.ceil(7 * SOL_MS);

export function econActions({ econ, stage, wallet = makeWallet(econ, () => stage) }) {
  function player(id) {
    if (!ownerId(id)) refuse(400, 'bad_input');
    const row = econ.player(id) ?? refuse(404, 'not_found');
    if (row.name === 'FOUNDER' || row.name === 'PUBLIC') refuse(403, 'reserved_owner');
    return row;
  }

  function sameSite(owner, site) {
    const plots = econ.plotSites(owner);
    if (!plots.includes(site)) refuse(409, plots.length ? 'wrong_site' : 'no_plot');
  }

  function eligible(from, to, site) {
    player(to);
    if (from === to) refuse(409, 'self_transfer');
    sameSite(to, site);
  }

  function owns(owner, kind, asset) {
    const item = econ[kind](asset) ?? refuse(404, 'not_found');
    if (item.owner_id === econ.founder() || item.owner_id === econ.publicOwner()) refuse(403, 'reserved_owner');
    if (item.owner_id !== owner) refuse(403, 'not_owner');
    if (kind === 'plot' && item.kind !== 'plot') refuse(409, 'not_a_plot');
    return item.site;
  }

  function write(caller, fn) {
    if (!caller) refuse(401, 'auth_required');
    if (stage.mode !== 'open') refuse(403, 'founder_only');
    const from = player(caller.id).id, time = stage.time();
    return stage.atomic(() => fn(from, time));
  }
  return { player, sameSite, eligible, owns, write, canSpend: wallet.canSpend, wallet };
}

export function makeEconWrites({ econ, stage, sites = SITES }) {
  const { eligible, owns, write, sameSite, canSpend, wallet } = econActions({ econ, stage });
  const grid = makeGrid({ econ, stage, wallet, sameSite });
  function respond(caller, input, accept) {
    return write(caller, (recipient, time) => {
      if (Object.keys(input ?? {}).some((key) => key !== 'id')) refuse(400, 'bad_input');
      const gift = econ.gift(recordId(input?.id)) ?? refuse(404, 'not_found');
      const { id, site, from_id, to_id, kind, asset_id, expires_at } = gift;
      if (to_id !== recipient) refuse(403, 'not_recipient');
      if (expires_at <= time) refuse(409, 'gift_expired');
      sameSite(recipient, site);
      stage.chargePlanning(recipient, site, time);
      if (!accept) {
        econ.declineGift(id);
        return { id, declined: true };
      }
      if (owns(from_id, kind, asset_id) !== site) refuse(409, 'wrong_site');
      const items = kind === 'plot' ? plotBundle(econ, stage, site, from_id, asset_id, time, true)
        : [stage.marketThing(asset_id, time)];
      if (kind === 'thing') checkPlotPromise(econ.market, from_id, site, items[0], time);
      const { mJ } = transferAssets(econ, stage, grid, { site, from: from_id, owner: caller, items, time,
        ...(kind === 'plot' && { plot: asset_id }) });
      if (mJ) canSpend(from_id, site, time, 0);
      return { id, entry: econ.acceptGift(time, gift, mJ, items.map(({ thing }) => thing.id)) };
    });
  }

  return {
    pay(caller, input) {
      return write(caller, (from, time) => {
        const { to, site, J } = input ?? {};
        if (Object.keys(input ?? {}).some((key) => !['to', 'site', 'J'].includes(key)) || (!Number.isSafeInteger(J) || !money(J))) refuse(400, 'bad_input');
        if (!sites.includes(site)) refuse(404, 'bad_site');
        if (J < MIN_PAY_J) refuse(400, 'payment_too_small');
        eligible(from, to, site);
        if (econ.plotSites(from).includes(site)) stage.chargePlanning(from, site, time);
        else stage.checkMarketWrite(site, time);
        canSpend(from, site, time, J);
        return showMoney(econ.pay(time, site, from, to, J), ['J']);
      });
    },
    give(caller, input) {
      return write(caller, (from, time) => {
        const { to, thing, plot } = input ?? {};
        if (Object.keys(input ?? {}).some((key) => !['to', 'thing', 'plot'].includes(key)) ||
          (thing === undefined ? !parcelId(plot) : plot !== undefined || !thingId(thing))) refuse(400, 'bad_input');
        const kind = thing === undefined ? 'plot' : 'thing', asset = thing ?? plot;
        const site = owns(from, kind, asset);
        eligible(from, to, site);
        if (econ.market.marketPromise(kind, asset, time)) refuse(409, 'asset_promised');
        if (kind === 'plot') plotBundle(econ, stage, site, from, asset, time, true);
        else checkPlotPromise(econ.market, from, site, stage.marketThing(asset, time), time);
        stage.chargePlanning(from, site, time);
        const offers = econ.outgoingGifts(from, time);
        if (offers.some(({ kind: type, asset_id }) => type === kind && asset_id === asset)) refuse(409, 'gift_exists');
        if (offers.length >= GIFT_LIMIT) refuse(409, 'gift_limit');
        return econ.offerGift(time, time + lapse, site, from, to, kind, asset);
      });
    },
    accept: (caller, input) => respond(caller, input, true),
    decline: (caller, input) => respond(caller, input, false),
  };
}
