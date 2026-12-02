import { isIPv4, isIPv6 } from 'node:net';
import { ApiError } from './input.js';

const MINUTE = 60, HOUR = 3600;
// [window seconds, per address, per account or name]. A missing number means no
// limit on that key. Mobile carriers put many people behind one IPv4 address,
// so address limits are loose and per-account limits carry the real weight.
// None of these is a pool for the whole site: what all callers share (sign-up
// places, the read budget, streams, renders, storage) is shared out per address
// group where it is kept, so that no one caller can use it up for the rest.
const budgets = {
  signup: [[MINUTE, 30], [HOUR, 300]],        // attempts; places are counted in signupPlace()
  signupName: [[MINUTE, 0, 5]],               // the same callsign: 5 tries a minute
  signin: [[MINUTE, 60], [HOUR, 1200]],       // per name: see lockout.js
  account: [[MINUTE, 60, 30]],                // sessions, keys, password, providers
  ticket: [[MINUTE, 60, 30]],
  write: [[MINUTE, 120, 60]],
  preview: [[MINUTE, 120, 60]],
  mcp: [[MINUTE, 180, 90]],                   // per JSON-RPC message, not per POST
  mcpPost: [[MINUTE, 600, 300]],              // POSTs, before the body is read: only a flood meets it
  presence: [[MINUTE, 12]],
  worldWrite: [[MINUTE, 240, 60]],
  worldRead: [[MINUTE, 120]],
  tiles: [[MINUTE, 300]],                     // ground pages: a region is up to 24 of them
  machineSnapshot: [[MINUTE, 1200]],
  worldFresh: [[MINUTE, 30]],
};
const codes = { write: 'Rate limit reached', preview: 'Rate limit reached', presence: 'Rate limit reached' };
// Keys tracked per kind and window. Past this, new addresses share one overflow
// counter with a larger budget instead of being refused outright, so filling the
// table (cheap with IPv6) cannot lock everyone else out.
const MAX_KEYS = 100000;
const OVERFLOW_FACTOR = 50;

// Sign-up places an hour, counted when an account is made and never before.
// `total` is what the site takes in an hour. Every address group's first
// `first` accounts come out of the total alone, so a group that has made none
// this hour is refused only when the whole hour is spent. Past its first few a
// group draws on `regular`, which is smaller than the total by the places kept
// for first arrivals. While less than half of `regular` is used a group may
// take up to `quiet` an hour (what one address could make before this
// release); once half is used, only `busy`. So a carrier address is as well
// off as it was on a quiet hour, and on a busy one no group holds more than a
// twentieth of the hour.
export const SIGNUP = { total: 1000, first: 5, regular: 600, quiet: 300, busy: 50 };

/**
 * The address groups a caller belongs to, narrowest first: one IPv4 address,
 * or an IPv6 /64 and its /48. A /64 is one subscriber's network. A /48 is
 * what a tunnel broker or a hosting firm hands one customer, so the pools that
 * all callers share are counted per /48: 65,536 /64s are one caller there.
 */
export function addressGroups(ip = '') {
  // Express may receive an empty or malformed proxy address. Group those together.
  if (!isIPv6(ip)) return [isIPv4(ip) ? ip : 'unknown'];
  const normalized = new URL(`http://[${ip.split('%')[0]}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(normalized);
  if (mapped) {
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
    return [[high >> 8, high & 255, low >> 8, low & 255].join('.')];
  }
  const [head, tail = ''] = normalized.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  const [a, b, c, d] = groups;
  return [`${a}:${b}:${c}:${d}::/64`, `${a}:${b}:${c}::/48`];
}

export const addressKey = (ip) => addressGroups(ip)[0];
/** The group that shares in a site-wide pool: an IPv4 address or an IPv6 /48. */
export const wideGroup = (ip) => addressGroups(ip).at(-1);

export function makeLimits(now = () => Date.now()) {
  const tables = new Map();
  const refused = new Map();
  const refuse = (kind) => refused.set(kind, (refused.get(kind) ?? 0) + 1);
  let signupHour;

  /**
   * Hold a sign-up place for `req`'s address group, or throw 429 `signup_full`.
   * The place counts for the hour only once `commit()` is called, when the
   * account exists; `release()` gives it back (the name was taken, the
   * password work was refused, the request failed). A held place counts while
   * it is held, so many requests at once cannot overshoot the hour.
   */
  function signupPlace(req) {
    const hour = Math.floor(now() / (HOUR * 1000));
    if (signupHour?.hour !== hour) signupHour = { hour, groups: new Map(), total: 0, regular: 0 };
    const state = signupHour, key = wideGroup(req.ip);
    const used = state.groups.get(key) ?? 0;
    const regular = used >= SIGNUP.first;
    const room = state.total < SIGNUP.total && (!regular ||
      (state.regular < SIGNUP.regular && used < (state.regular < SIGNUP.regular / 2 ? SIGNUP.quiet : SIGNUP.busy)));
    if (!room) {
      refuse('signup_full');
      const error = new ApiError(429, 'signup_full');
      error.retryAfter = (hour + 1) * HOUR - Math.floor(now() / 1000);
      throw error;
    }
    state.groups.set(key, used + 1);
    state.total++;
    if (regular) state.regular++;
    let settled = false;
    return {
      commit() { settled = true; },
      release() {
        if (settled) return;
        settled = true;
        // An hour that has turned over since has forgotten this place already.
        if (signupHour !== state) return;
        const left = state.groups.get(key) - 1;
        if (left) state.groups.set(key, left);
        else state.groups.delete(key);
        state.total--;
        if (regular) state.regular--;
      },
    };
  }

  const take = (kind, period, key, max, count) => {
    const name = `${kind}:${period}`, window = Math.floor(now() / 1000 / period);
    let table = tables.get(name);
    if (!table || table.window !== window) tables.set(name, table = { window, counts: new Map() });
    let used = table.counts.get(key);
    if (used === undefined && table.counts.size >= MAX_KEYS) {
      if (kind === 'presence') return;
      key = 'overflow';
      max *= OVERFLOW_FACTOR;
      used = table.counts.get(key);
    }
    used ??= 0;
    // A call that counts for several (an MCP batch) is taken whole or not at all.
    if (used + count > max) {
      refuse(kind);
      const error = new ApiError(429, codes[kind] ?? 'rate_limit');
      error.retryAfter = (window + 1) * period - Math.floor(now() / 1000);
      throw error;
    }
    table.counts.set(key, used + count);
  };

  /** `who` is the signed-in player, or { name } for sign-up and sign-in. `count` is how many this call stands for. */
  const rate = (kind, req, who, count = 1) => {
    for (const [period, perAddress, perKey] of budgets[kind]) {
      if (perAddress) {
        const groups = kind === 'signup' || kind === 'signin' ? addressGroups(req.ip) : [addressKey(req.ip)];
        for (const group of groups) take(kind, period, 'ip:' + group, perAddress, count);
      }
      if (who && perKey) take(kind, period, who.id ? 'player:' + who.id : 'name:' + who.name, perKey, count);
    }
  };
  rate.signupPlace = signupPlace;
  /** Count a refusal made elsewhere (storage, renders), for the owner's counters. */
  rate.note = refuse;
  rate.refused = () => Object.fromEntries(refused);
  return rate;
}
