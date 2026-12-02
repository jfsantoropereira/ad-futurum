// Slows password guessing without letting anyone lock a player out for good.
//
// - Per (name, address group): 5 free failures, then a wait that doubles from 1 s up to
//   15 min. This is what stops a single guesser.
// - Per name, from all addresses: past 50 failures in 15 min the name is under
//   attack. Addresses that have signed in to it before (remembered in memory)
//   pass through the per-name limit. Clean addresses asked to wait share a
//   reserved slot, so first attempts from new addresses cannot fill it.
// - Sessions, agent keys and provider sign-in never pass through here, so a player
//   who is already signed in stays signed in whatever happens to the name.
// The same rules apply whether the name exists or not, so a lockout says nothing
// about which names are real. State is in memory: a restart clears it.
import { ApiError } from './input.js';
import { addressGroups } from './limits.js';

const FREE = 5, FIRST_WAIT_MS = 1000, MAX_WAIT_MS = 15 * 60000;
const ATTACK_WINDOW_MS = 15 * 60000, ATTACK_FAILURES = 50, ATTACK_GAP_MS = 2000;
const TRUSTED_PER_NAME = 8, MAX_ENTRIES = 100000;

function bounded(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
}

export function makeLockout(now = () => Date.now()) {
  const pairs = new Map();   // name|address -> { failures, until }
  const cleanRetries = new Map(); // name|address -> eligibility expiration
  const names = new Map();   // name -> { start, failures, next, cleanNext, trusted: Set }
  let locks = 0;

  const refuse = (until) => {
    locks++;
    const error = new ApiError(429, 'locked');
    error.retryAfter = Math.max(1, Math.ceil((until - now()) / 1000));
    throw error;
  };
  const nameState = (name) => {
    let state = names.get(name);
    if (!state || now() - state.start > ATTACK_WINDOW_MS) {
      state = { start: now(), failures: 0, next: 0, cleanNext: 0, trusted: state?.trusted ?? new Set() };
      bounded(names, name, state);
    }
    return state;
  };

  return {
    /** Throws 429 `locked` before any password work is done. */
    check(name, ip) {
      const groups = addressGroups(ip), t = now();
      const records = groups.map((group) => pairs.get(name + '|' + group));
      const until = Math.max(...records.map((pair) => pair?.until ?? 0));
      if (until > t) refuse(until);
      const state = names.get(name);
      if (state && t - state.start <= ATTACK_WINDOW_MS && state.failures >= ATTACK_FAILURES && !state.trusted.has(groups[0])) {
        const key = name + '|' + groups.at(-1);
        if (state.next <= t) {
          state.next = t + ATTACK_GAP_MS;
          cleanRetries.delete(key);
        } else if (records.some(Boolean)) {
          refuse(state.next);
        } else if (cleanRetries.get(key) > t && state.cleanNext <= t) {
          state.cleanNext = t + ATTACK_GAP_MS;
          cleanRetries.delete(key);
        } else {
          bounded(cleanRetries, key, t + 3 * ATTACK_GAP_MS);
          refuse(Math.min(state.next, Math.max(t + 1000, state.cleanNext)));
        }
      }
    },
    fail(name, ip) {
      for (const group of addressGroups(ip)) {
        const key = name + '|' + group;
        const pair = pairs.get(key) ?? { failures: 0, until: 0 };
        pair.failures++;
        if (pair.failures >= FREE) pair.until = now() + Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (pair.failures - FREE));
        bounded(pairs, key, pair);
      }
      nameState(name).failures++;
    },
    success(name, ip) {
      const groups = addressGroups(ip), address = groups[0];
      for (const group of groups) pairs.delete(name + '|' + group);
      const { trusted } = nameState(name);
      trusted.delete(address);
      trusted.add(address);
      if (trusted.size > TRUSTED_PER_NAME) trusted.delete(trusted.values().next().value);
    },
    stats: () => ({ locks, tracked_pairs: pairs.size, tracked_names: names.size }),
  };
}
