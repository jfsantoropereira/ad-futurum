// The live change stream. Each event is serialised once, when it is stored,
// and the same bytes go to every follower. A follower may ask for a region and
// then gets only the events that touch it. A follower that is behind reads
// pages straight from the event log; one that is up to date is written to once
// per scheduler turn.
import { ApiError } from './input.js';
import { addressGroups } from './limits.js';
import { overlaps } from './world-space.js';

// Streams one address (an IPv4 address or an IPv6 /64) may hold over all sites,
// an IPv6 /48 may hold (a /64 is one subscriber; a /48 is many, or one caller
// with 65,536 /64s: either way no more than a fortieth of a site), a site may
// hold, and the server may hold; events sent per catch-up page; clock period.
export const STREAM = { per_site: 384, per_address: 2, per_prefix: 6, total: 576, page: 64, clock_ms: 15000 };
// Both world modes use the founder ceilings. Each follower names a region
// no wider than `radius_m`.
export const FOUNDER_STREAM = { ...STREAM, per_site: 256, total: 384, radius_m: 1024 };
export const frame = (seq, time, json) =>
  'id: ' + seq + '\nevent: change\ndata: {"seq":' + seq + ',"time":' + time + ',' + json.slice(1) + '\n\n';

export function makeStream({ events, floor, sequence, now, epoch, limits = STREAM }) {
  const sites = new Map(), addresses = new Map();
  let flushing = false, closed = false, total = 0;
  const state = (id) => {
    let site = sites.get(id);
    if (!site) sites.set(id, site = { followers: new Set(), pending: [] });
    return site;
  };
  const clock = () => 'event: clock\ndata: ' + JSON.stringify({ time: now(), epoch }) + '\n\n';

  function flush() {
    flushing = false;
    for (const site of sites.values()) {
      const batch = site.pending;
      if (!batch.length) continue;
      site.pending = [];
      const last = batch.at(-1).seq;
      let whole;
      for (const follower of site.followers) {
        if (!follower.live) continue;
        let text;
        // A follower that has just caught up may already hold the first of these.
        if (follower.box || follower.since >= batch[0].seq) {
          text = '';
          for (const item of batch) {
            if (item.seq > follower.since && (!follower.box || !item.box || overlaps(item.box, follower.box))) text += item.frame;
          }
        } else text = whole ??= batch.map((item) => item.frame).join('');
        follower.since = last;
        if (text) follower.send(text);
      }
    }
  }

  const heartbeat = setInterval(() => {
    const text = clock();
    for (const site of sites.values()) for (const follower of site.followers) {
      if (follower.blocked) follower.res.destroy();
      else follower.res.write(text);
    }
  }, limits.clock_ms);
  heartbeat.unref();

  return {
    /** Hand over an event that has been committed. */
    publish(id, seq, time, json, box) {
      const site = sites.get(id);
      if (!site?.followers.size) return;
      site.pending.push({ seq, box, frame: frame(seq, time, json) });
      if (!flushing) {
        flushing = true;
        setImmediate(flush);
      }
    },
    followers(id) { return id === undefined ? total : sites.get(id)?.followers.size ?? 0; },
    connect(req, res, id, since, { box, epoch: seen, read = (fn) => fn() } = {}) {
      const site = state(id), groups = addressGroups(req.ip);
      // Each refusal has its own code: the first is the caller's to fix, the second is not.
      groups.forEach((group, level) => {
        if ((addresses.get(group) ?? 0) >= (level ? limits.per_prefix : limits.per_address)) throw new ApiError(429, 'too_many_streams');
      });
      if (site.followers.size >= limits.per_site || total >= limits.total) throw new ApiError(503, 'streams_full');
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
      res.flushHeaders();
      let queued = false, done = false;
      const follower = {
        res, box, since, live: false, blocked: false,
        send(text) {
          if (res.write(text) !== false) return;
          // A slow reader leaves the live set and catches up from the log.
          follower.blocked = true;
          follower.live = false;
          res.once('drain', () => {
            follower.blocked = false;
            schedule();
          });
        },
      };
      function schedule() {
        if (queued || follower.blocked || done) return;
        queued = true;
        setImmediate(pump);
      }
      function pump() {
        queued = false;
        if (done || closed) return;
        const latest = sequence(id);
        if (follower.since > latest || follower.since < floor(id) || seen !== undefined && seen !== epoch) {
          res.end('event: reset\ndata: ' + JSON.stringify({ seq: latest, time: now(), epoch }) + '\n\n');
          return;
        }
        if (follower.since === latest) {
          follower.live = true;
          return;
        }
        try {
          read(() => {
            const { rows, through } = events(id, follower.since, limits.page, follower.box);
            let text = '';
            for (const row of rows) text += frame(row.seq, row.time, row.json);
            follower.since = through;
            follower.live = through >= latest;
            if (text) follower.send(text);
          });
        } catch (error) {
          if (!(error instanceof ApiError) || ![429, 503].includes(error.status)) throw error;
          res.end();
          return;
        }
        if (!follower.live) schedule();
      }
      site.followers.add(follower);
      total++;
      for (const group of groups) addresses.set(group, (addresses.get(group) ?? 0) + 1);
      res.once('close', () => {
        done = true;
        total--;
        site.followers.delete(follower);
        for (const group of groups) {
          const left = addresses.get(group) - 1;
          if (left) addresses.set(group, left);
          else addresses.delete(group);
        }
      });
      res.write(clock());
      schedule();
    },
    close() {
      closed = true;
      clearInterval(heartbeat);
    },
  };
}
