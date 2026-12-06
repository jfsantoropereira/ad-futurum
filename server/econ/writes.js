import { SOL_MS } from '../../shared/marstime.js';
import { thingId } from '../../shared/sim/program.js';
import { ApiError, refusal, SITES } from '../input.js';
import { checkPlotPromise, plotBundle, transferAssets } from './assets.js';
import { GIFT_LIMIT, MIN_PAY_J } from './store.js';
import { makeGrid } from './grid.js';
import { money, showMoney } from './money.js';
import { makeWallet } from './wallet.js';

export const refuse = (status, code, failures) => { throw new ApiError(status, code, failures); };
export const ownerId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
export const parcelId = (value) => typeof value === 'string' && /^[a-z0-9-]{1,80}$/.test(value);
const valueType = (value) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
const badInput = (field, reason, detail) => { throw refusal(400, 'bad_input', { field, reason, detail }); };
const reject = (status, code, info) => { throw refusal(status, code, info); };

function checkFields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    badInput('input', input === undefined
      ? `missing; expected an object with ${allowed.join(', ')}`
      : `expected an object, got ${valueType(input)}`);
  }
  const extra = Object.keys(input).find((key) => !allowed.includes(key));
  if (extra !== undefined) badInput(extra, `unknown argument; allowed: ${allowed.join(', ')}`);
}

function requireWholeJoules(value, field, min) {
  if (value === undefined || value === null) {
    badInput(field, `missing; expected a whole number of joules (>= ${min} J)`);
  }
  if (typeof value !== 'number') {
    badInput(field, `expected a whole number of joules, got ${valueType(value)}`);
  }
  if (!Number.isSafeInteger(value)) {
    badInput(field, Number.isFinite(value)
      ? 'expected a whole number of joules, not a decimal or out-of-range number'
      : 'must be a finite whole number of joules');
  }
  if (!money(value)) badInput(field, 'exceeds maximum representable joules');
  return value;
}

function requireThingId(value, field) {
  if (value === undefined || value === null) badInput(field, 'missing; expected a thing id');
  if (typeof value !== 'string') badInput(field, `expected a thing id, got ${valueType(value)}`);
  if (!thingId(value)) badInput(field, 'invalid thing id (lowercase letters, digits, _ and -, up to 128 chars)');
  return value;
}

function requireParcelId(value, field) {
  if (value === undefined || value === null) badInput(field, 'missing; expected a plot id');
  if (typeof value !== 'string') badInput(field, `expected a plot id, got ${valueType(value)}`);
  if (!parcelId(value)) badInput(field, 'invalid plot id (lowercase letters, digits and -, up to 80 chars)');
  return value;
}

export const recordId = (value, field = 'id', label = 'record id') => {
  if (value === undefined || value === null) badInput(field, `missing; expected a positive whole ${label}`);
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof id !== 'number') badInput(field, `expected a positive whole ${label}, got ${valueType(value)}`);
  if (!Number.isSafeInteger(id) || id < 1) badInput(field, 'must be a positive whole number (>= 1)');
  return id;
};
const lapse = Math.ceil(7 * SOL_MS);

export function econActions({ econ, stage, wallet = makeWallet(econ, () => stage) }) {
  function player(id, field) {
    if (!ownerId(id)) {
      const target = field ?? 'caller';
      if (id === undefined || id === null) badInput(target, 'missing; expected a player id');
      if (typeof id !== 'string') badInput(target, `expected a player id, got ${valueType(id)}`);
      badInput(target, 'invalid player id (letters, digits, _ and -, up to 64 chars)');
    }
    const row = econ.player(id) ?? reject(404, 'not_found', { field, reason: 'player not found' });
    if (row.name === 'FOUNDER' || row.name === 'PUBLIC') {
      reject(403, 'reserved_owner', {
        field,
        reason: field ? 'cannot transfer to a reserved account' : 'the reserved accounts FOUNDER and PUBLIC take no part in economy writes',
      });
    }
    return row;
  }

  function sameSite(owner, site, { field, who } = {}) {
    const plots = econ.plotSites(owner);
    if (!plots.includes(site)) {
      if (plots.length) {
        const reason = who === 'recipient' ? `recipient holds no plot at ${site}`
          : who === 'you' ? `you hold no plot at ${site}`
            : `no plot held at ${site}`;
        reject(409, 'wrong_site', { field, reason, detail: { site } });
      }
      const reason = who === 'recipient' ? 'recipient holds no plot at any site'
        : who === 'you' ? 'you hold no plot at any site'
          : 'no plot held at any site';
      reject(409, 'no_plot', { field, reason });
    }
  }

  function eligible(from, to, site) {
    player(to, 'to');
    if (from === to) reject(409, 'self_transfer', { field: 'to', reason: 'cannot transfer to yourself' });
    sameSite(to, site, { field: 'to', who: 'recipient' });
  }

  function owns(owner, kind, asset, { field, subject } = {}) {
    const item = econ[kind](asset) ?? reject(404, 'not_found', {
      field,
      reason: subject === 'giver' ? `offered ${kind} no longer exists` : `${kind} not found`,
    });
    if (item.owner_id === econ.founder() || item.owner_id === econ.publicOwner()) {
      reject(403, 'reserved_owner', {
        field,
        reason: subject === 'giver' ? `offered ${kind} belongs to a reserved account` : `${kind} belongs to a reserved account`,
      });
    }
    if (item.owner_id !== owner) {
      reject(403, 'not_owner', {
        field,
        reason: subject === 'giver' ? `giver no longer owns the offered ${kind}`
          : subject === 'caller' ? `you do not own this ${kind}`
            : `the ${kind} is not owned by the account this needs`,
      });
    }
    if (kind === 'plot' && item.kind !== 'plot') {
      reject(409, 'not_a_plot', {
        field,
        reason: subject === 'giver' ? 'offered parcel is not a transferable plot' : 'parcel is not a transferable plot',
      });
    }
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
      checkFields(input, ['id']);
      const gift = econ.gift(recordId(input.id, 'id', 'gift id'))
        ?? reject(404, 'not_found', { field: 'id', reason: 'gift not found' });
      const { id, site, from_id, to_id, kind, asset_id, expires_at } = gift;
      if (to_id !== recipient) reject(403, 'not_recipient', { field: 'id', reason: 'this gift was not offered to you' });
      if (expires_at <= time) {
        reject(409, 'gift_expired', {
          field: 'id',
          reason: 'gift offer has expired',
          detail: { expires_at_ms: expires_at, now_ms: time },
        });
      }
      sameSite(recipient, site, { who: 'you' });
      stage.chargePlanning(recipient, site, time);
      if (!accept) {
        econ.declineGift(id);
        return { id, declined: true };
      }
      if (owns(from_id, kind, asset_id, { field: 'id', subject: 'giver' }) !== site) {
        reject(409, 'wrong_site', { field: 'id', reason: `offered ${kind} is no longer at ${site}`, detail: { site } });
      }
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
        checkFields(input, ['to', 'site', 'J']);
        const { to, site, J } = input;
        requireWholeJoules(J, 'J', MIN_PAY_J);
        if (!sites.includes(site)) {
          const reason = site === undefined || site === null ? `missing; allowed: ${sites.join(', ')}`
            : typeof site !== 'string' ? `expected a site name (${sites.join(', ')}), got ${valueType(site)}`
              : `unknown site ${JSON.stringify(site)}; allowed: ${sites.join(', ')}`;
          reject(404, 'bad_site', { field: 'site', reason });
        }
        if (J < MIN_PAY_J) {
          reject(400, 'payment_too_small', {
            field: 'J',
            reason: `below the minimum payment of ${MIN_PAY_J} J`,
            detail: { min_J: MIN_PAY_J, got_J: J },
          });
        }
        eligible(from, to, site);
        if (econ.plotSites(from).includes(site)) stage.chargePlanning(from, site, time);
        else stage.checkMarketWrite(site, time);
        canSpend(from, site, time, J);
        return showMoney(econ.pay(time, site, from, to, J), ['J']);
      });
    },
    give(caller, input) {
      return write(caller, (from, time) => {
        checkFields(input, ['to', 'thing', 'plot']);
        const { to, thing, plot } = input;
        if (thing !== undefined && plot !== undefined) {
          badInput('plot', 'supply either thing or plot, not both');
        }
        if (thing === undefined && plot === undefined) {
          badInput('thing', 'missing; supply either thing or plot');
        }
        const kind = thing === undefined ? 'plot' : 'thing';
        const asset = kind === 'thing' ? requireThingId(thing, 'thing') : requireParcelId(plot, 'plot');
        const site = owns(from, kind, asset, { field: kind, subject: 'caller' });
        eligible(from, to, site);
        if (econ.market.marketPromise(kind, asset, time)) {
          reject(409, 'asset_promised', { field: kind, reason: `this ${kind} is already promised to an active market posting` });
        }
        const items = kind === 'plot' ? plotBundle(econ, stage, site, from, asset, time, true) : [stage.marketThing(asset, time)];
        // A gift in flight would bind the flyer to a deal it took off without.
        if (items.some((item) => item?.thing?.inFlight)) {
          reject(409, 'in_flight', { field: kind, reason: `this ${kind} is in flight` });
        }
        if (kind === 'thing') checkPlotPromise(econ.market, from, site, items[0], time);
        stage.chargePlanning(from, site, time);
        const offers = econ.outgoingGifts(from, time);
        if (offers.some(({ kind: type, asset_id }) => type === kind && asset_id === asset)) {
          reject(409, 'gift_exists', { field: kind, reason: `an open gift offer already exists for this ${kind}` });
        }
        if (offers.length >= GIFT_LIMIT) {
          reject(409, 'gift_limit', {
            reason: `at most ${GIFT_LIMIT} open outgoing gifts allowed`,
            detail: { limit: GIFT_LIMIT, open: offers.length },
          });
        }
        return econ.offerGift(time, time + lapse, site, from, to, kind, asset);
      });
    },
    accept: (caller, input) => respond(caller, input, true),
    decline: (caller, input) => respond(caller, input, false),
  };
}
