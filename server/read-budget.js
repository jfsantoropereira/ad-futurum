// One budget for the public reads that cost the server real work, whichever
// way they come in (HTTP or MCP), counted in milliseconds of the server's own
// thread rather than in requests: a cached page costs microseconds and a cold
// scan a few milliseconds, and the budget sees the difference. A read is
// charged what it took and nothing else: no flat fee, no count a minute.
//
// Every read draws on two buckets, one for the caller's address group (an
// IPv4 address or an IPv6 /48: limits.js) and one for the whole server. Each
// refills at a steady rate up to a burst. A read may start while both have
// something left, and is charged once it is done: so a caller overdraws by at
// most one read, and no read is longer than a few milliseconds (each is
// bounded by its own limits).
//
// The server's bucket is shared out, so that it is fair before it is tight:
// - one group's rate is a fifth of the server's, so no one caller can empty it;
// - when several callers together have emptied it, a group that has asked for
//   little is still answered, from a floor. The floors are not extra: they
//   draw on the same bucket, ahead of everything else, and may take it a
//   bounded way below zero. They are taken in turn: the groups standing on a
//   floor in the same second share `floors.rate_ms` equally (none more than
//   `floor.rate_ms`), and what they leave brings the bucket back up; while it
//   is in the top sixteenth of where the floors may take it, a group may take
//   more than that equal share, up to `floor.rate_ms`. So the server's rate is
//   the most all readers get, however many groups there are, and a caller who
//   reads a list, a design or a cached page (microseconds each) is answered
//   while a flood waits.
// The same is done one level down, inside an IPv6 /48: when one /64 has spent
// the /48's budget, each /64 still has a floor in it, taken in turn.
// An empty group bucket (and /64 floor) answers 429 `read_budget` with
// Retry-After; an empty server bucket and an empty floor answer 503 `overloaded`.
import { performance } from 'node:perf_hooks';
import { ApiError } from './input.js';
import { addressGroups } from './limits.js';

export const READ_BUDGET = {
  // A twentieth of a core for one address group, with half a second in hand.
  group: { rate_ms: 50, burst_ms: 500 },
  // The most one group takes from its floor when the server's bucket is empty, and holds in hand (ten seconds of
  // it while the floors have room, two when they are all taken), and the least it holds however small its share:
  // a visit's worth of cheap reads (a list of a hundred designs costs half a millisecond, two at worst).
  // (Measured: twenty people behind one address, each opening the Factory every two seconds, read about 10 ms a second.)
  floor: { rate_ms: 10, burst_ms: 100, least_ms: 4 },
  // What all the floors take between them, out of the server's rate (four fifths: up to twenty groups have the
  // whole 10 ms each, more share it), and how far below zero they may take its bucket.
  floors: { rate_ms: 200, burst_ms: 2000 },
  // A quarter of a core for all public readers together, floors included, a second in hand.
  server: { rate_ms: 250, burst_ms: 1000 },
  // Inside an IPv6 /48: one /64's floor, and all of the /48's floors together (four fifths of the group's rate).
  subnet: { rate_ms: 5, burst_ms: 50, least_ms: 2 },
  subnets: { rate_ms: 40, burst_ms: 500 },
};
const MAX_GROUPS = 100000;
// Besides the budget, each kind of engine read has a ceiling a second for the
// whole server, in requests, sized from its measured worst cost (docs/WORLD.md, Costs).
// (Snapshot pages are shared and cached: the engine limits how many it builds, not how many it hands out.)
// Reads from the database (designs, lists, manifests, validation) have no
// ceiling: the budget above charges them what they cost, and that bounds them.
export const READ_CEILING = { snapshot: 2000, tiles: 100, changes: 60, scan: 40, things: 60, machine: 200, land: 100, stream: 50, streamCatchup: 100,
  energy: 200, balances: 200 };
// The part of a kind's ceiling one address group may take in a second.
export const CEILING_SHARE = 0.25;
// The part a group may take in a second whatever the others have taken: a ceiling the
// others filled refuses only a caller past this. (What bounds the cost of these reads for
// any number of groups is the budget in milliseconds, which is asked first.)
export const CEILING_KEEP = 0.05;

function ceilings(limits, share, keep, now) {
  const used = new Map();
  let second = 0;
  return (kind, key) => {
    const limit = limits[kind];
    if (limit === undefined) return;
    const s = Math.floor(now() / 1000);
    if (s !== second) { second = s; used.clear(); }
    const own = kind + '|' + key, mine = used.get(own) ?? 0, all = used.get(kind) ?? 0;
    // The caller's own share first: that refusal is the caller's to wait out, the other is not.
    if (mine >= Math.max(1, Math.floor(limit * share))) {
      const error = new ApiError(429, 'read_budget');
      error.retryAfter = 1;
      throw error;
    }
    if (all >= limit && mine >= Math.max(1, Math.floor(limit * keep))) throw new ApiError(503, 'overloaded');
    used.set(own, mine + 1);
    used.set(kind, all + 1);
  };
}

export function makeReadBudget({ limits: given = {}, ceiling = READ_CEILING, share = CEILING_SHARE, keep = CEILING_KEEP, clock = () => performance.now(), now = () => Date.now() } = {}) {
  const limits = { ...READ_BUDGET, ...given };
  const groups = new Map(), subnets = new Map(), counted = ceilings(ceiling, share, keep, now);
  const turns = () => ({ second: -1, now: 0, before: 0 });
  const server = { level: limits.server.burst_ms, at: clock(), turns: turns() };
  const stats = { reads: 0, charged_ms: 0, refused_group: 0, refused_server: 0, refused_share: 0, floor_reads: 0, subnet_reads: 0, worst_ms: 0 };
  const refill = (bucket, spec, t) => {
    bucket.level = Math.min(spec.burst_ms, bucket.level + (t - bucket.at) * spec.rate_ms / 1000);
    bucket.at = t;
  };
  // A new bucket starts full, so dropping the oldest when a table is full costs nobody.
  function bucket(table, key, make) {
    let found = table.get(key);
    if (!found) {
      if (table.size >= MAX_GROUPS) table.delete(table.keys().next().value);
      table.set(key, found = make());
    }
    return found;
  }
  const floorOf = (spec, t) => ({ level: spec.burst_ms, at: t, second: -1 });
  const group = (key, t) => bucket(groups, key, () => ({ key, level: limits.group.burst_ms, at: t, floor: floorOf(limits.floor, t) }));
  /**
   * Whether `member` has something left on its floor. Floors are taken in turn: the members
   * that stood on one lately share `all.rate_ms` equally, none more than `each.rate_ms`, and
   * hold a fifth as many seconds of it as `each` holds of its own (`each.least_ms` at least).
   * So what the floors take together does not grow with their number. ("Lately": the count of a second
   * is remembered, a fifth less each second, so standing down for a moment and coming back
   * together does not make the crowd look small.) That equal share is what a member
   * has once the bucket the floors draw on (`level`) is a sixteenth of the way to where they
   * may take it; above that the floors are not using what they could, and a member may take and
   * hold more, up to all of `each` at zero: twenty people behind one address are not held to a
   * thirtieth because thirty others each read a little.
   */
  function standing(pool, member, each, all, level, t) {
    const second = Math.floor(t / 1000);
    if (pool.second !== second) {
      pool.before = Math.max(pool.now, pool.before * 0.8) * 0.8 ** Math.min(100, second - pool.second - 1);
      pool.now = 0;
      pool.second = second;
    }
    if (member.second !== second) {
      member.second = second;
      pool.now++;
    }
    const equal = Math.min(each.rate_ms, all.rate_ms / Math.max(pool.before, pool.now));
    const slack = Math.min(1, Math.max(0, 1 + 16 * level / all.burst_ms));
    const rate = equal + (each.rate_ms - equal) * slack;
    // The least a member holds is for when the floors have room to give it: it fades to nothing
    // as the bucket nears the halfway mark of where they may take it, so that a crowd arriving
    // together is not handed the least each on top of its shares.
    const least = (each.least_ms ?? 0) * Math.min(1, Math.max(0, 1 + 2 * level / all.burst_ms));
    const hold = each.rate_ms > 0 ? Math.min(each.burst_ms, Math.max(each.burst_ms * (0.2 + 0.8 * slack) * rate / each.rate_ms, least)) : 0;
    member.level = Math.min(hold, member.level + (t - member.at) * rate / 1000);
    member.at = t;
    return member.level > 0;
  }
  /** Refuse the read if the caller's bucket is spent and its /64's floor, or the server's and the caller's floor. Returns what to charge. */
  function admit(req, t = clock(), kind) {
    const [narrow, wide = narrow] = addressGroups(req?.ip);
    const own = group(wide, t), entry = { own, subnet: null, floor: false };
    refill(own, limits.group, t);
    refill(server, limits.server, t);
    if (own.level <= 0) {
      // Only an IPv6 /48 has members: behind one IPv4 address nobody can be told apart.
      const subnet = narrow === wide ? null : bucket(subnets, narrow, () => floorOf(limits.subnet, t));
      // (Whoever asks is counted as standing, let in or not: the shares are of those who ask.)
      if (!subnet || !standing(own.turns ??= turns(), subnet, limits.subnet, limits.subnets, own.level, t) || own.level <= -limits.subnets.burst_ms) {
        stats.refused_group++;
        const error = new ApiError(429, 'read_budget');
        error.retryAfter = Math.min(3600, Math.max(1, Math.ceil(-own.level / limits.group.rate_ms) || 1));
        throw error;
      }
      entry.subnet = subnet;
    }
    if (server.level <= 0) {
      if (!standing(server.turns, own.floor, limits.floor, limits.floors, server.level, t) || server.level <= -limits.floors.burst_ms) {
        stats.refused_server++;
        throw new ApiError(503, 'overloaded');
      }
      entry.floor = true;
    }
    // Counted only once the caller's own budget has let it in: a refused read uses up nobody's ceiling.
    if (kind) {
      try { counted(kind, own.key); }
      catch (error) {
        if (error.status === 429) stats.refused_share++;
        else stats.refused_server++;
        throw error;
      }
    }
    return entry;
  }
  // Nothing is forgiven: a floor read is let in only while the bucket it overdraws is above its
  // bound, so the debt is at most that bound and one read, and is paid back within seconds.
  function charge({ own, subnet, floor }, ms) {
    own.level -= ms;
    if (subnet) {
      subnet.level -= ms;
      stats.subnet_reads++;
    }
    if (floor) {
      own.floor.level -= ms;
      stats.floor_reads++;
    }
    server.level -= ms;
    stats.reads++;
    stats.charged_ms += ms;
    stats.worst_ms = Math.max(stats.worst_ms, ms);
  }
  /**
   * Run `fn` as a read for `req`'s address group and charge the time its
   * synchronous part took (a promise it returns is not waited for: what runs
   * later, off this call, is charged by whoever runs it). `kind` names the
   * read's ceiling, if it has one.
   */
  function run(req, fn, kind, minimumMs = 0) {
    const t = clock(), entry = admit(req, t, kind);
    try { return fn(); } finally { charge(entry, Math.max(clock() - t, minimumMs)); }
  }
  // Work that is charged without being asked for first takes what its payers have in hand and
  // no more: it never takes a bucket below zero, where only the floors may go.
  const take = (bucket, ms) => { bucket.level = Math.max(Math.min(bucket.level, 0), bucket.level - ms); };
  return {
    run,
    /** Whether `req` may read now, without reading: throws as run() would. For work that must be refused before it is begun. */
    admit: (req) => { admit(req); },
    /**
     * Charge work done for `req` outside run(), in milliseconds: work that is never refused
     * (reading a body already let in, a write that came over MCP). It slows the caller's
     * later reads and refuses nobody else's.
     */
    spend(req, ms) {
      const t = clock(), own = group(addressGroups(req?.ip).at(-1), t);
      refill(own, limits.group, t);
      refill(server, limits.server, t);
      take(own, ms);
      take(server, ms);
      stats.charged_ms += ms;
    },
    stats: () => ({ ...stats, server_ms: server.level, groups: groups.size }),
  };
}
