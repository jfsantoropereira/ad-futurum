// Follow a flight from the pad to the ground, across scenes.
//
// A route with ?follow=1 and either ?watch=<ship_id> (a real ship) or
// ?demoFlight=play[:s] (the demo) is a follow. While it lasts the director
// moves the view to the scene that shows the flight best (FOLLOW_STAGES in
// missionProfile.js), a little ahead of each hand-over it warms the next
// scene, and at touchdown it asks the server for the world again so the
// landed ship shows without waiting for the 30 s poll.
//
// The demo clock lives in the URL: every hop rewrites demoFlight=play:<t>, so
// the scene that takes over (which starts its own demo clock on enter) picks
// the flight up at the same second instead of from the start.
//
// The director never takes the view back from the player: any navigation it
// did not make, Back included, that leaves the stage the flight is in ends
// the follow and drops follow=1 from the address.
import { evaluateTransit, demoTransitFromQuery, FOLLOW_STAGES, followStageAt, followStageOfRoute, followStageHash, TRANSIT_DEFAULT_S } from './scenes/space/missionProfile.js';

const PREWARM_S = 12;          // warm the next scene this long before the hand-over
const TOUCHDOWN_LEAD_MS = 500; // first world refresh this long before lands_at
const TOUCHDOWN_RETRY_MS = 3000;
const TOUCHDOWN_SPAN_MS = 15000;
const STEP_MS = 200;           // how often the director looks at the clock

const DEMO_FINISH_SETTLE_S = 1.5;
const WATCH_MISSING_TIMEOUT_MS = 15000;

function parseDemo(q) {
  const raw = q && typeof q === 'object' ? q.demoFlight : q;
  if (raw == null || raw === '' || raw === '0' || raw === 'false') return null;
  const rawT = q && typeof q === 'object' ? q.demoT : null;
  const demoT = rawT != null && rawT !== '' ? Number(rawT) : NaN;
  if (Number.isFinite(demoT)) {
    return { live: false, offset: Math.min(TRANSIT_DEFAULT_S, Math.max(0, demoT)) };
  }
  const key = String(raw).toLowerCase();
  if (key === 'play') return { live: true, offset: 0 };
  if (key.startsWith('play:')) return { live: true, offset: Number(key.slice(5)) || 0 };
  return { live: false };
}

/** Route key that ignores query order and encoding. */
function routeKey(route) {
  const q = Object.entries(route.query ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${route.name}/${(route.args ?? []).join('/')}?${new URLSearchParams(q).toString()}`;
}

function withQuery(path, query) {
  const s = new URLSearchParams(query).toString();
  return s ? `${path}?${s}` : path;
}

/**
 * createFlightFollow({ nav, replace, prewarm, parse, route, busy, world, serverNow, refreshWorld })
 *   nav(hash)        push a navigation (main.js nav)
 *   replace(hash)    quietly update the current URL without navigating
 *   prewarm(hash)    load a scene behind the current one
 *   parse(hash)      main.js parseRoute
 *   route()          the route on screen (or being entered)
 *   busy()           true while a scene change is still running
 *   world()          latest /api/world payload or null
 *   serverNow()      server clock, ms
 *   refreshWorld()   fetch the world now
 */
export function createFlightFollow(opts) {
  const { nav, replace, prewarm, parse, route: routeNow, busy, world, serverNow, refreshWorld } = opts;
  let follow = null;
  let pending = null;
  let lastStep = 0;

  function findTransit(id) {
    const list = world?.()?.transits;
    if (!Array.isArray(list)) return null;
    return list.find((tr) => String(tr?.ship_id) === id) ?? null;
  }

  function start(q) {
    const watch = q.watch != null && String(q.watch).trim() !== '' ? String(q.watch).trim() : null;
    const demo = parseDemo(q);
    if (!watch && !demo) return null;
    const now = Date.now();
    const f = {
      kind: demo && !watch ? 'demo' : 'watch',
      id: watch,
      demo,
      flights: new Set([String(q.demoFlight ?? '')]),
      // The demo's own launch epoch: t = (now - epoch) / 1000, never wrapped.
      epochMs: demo?.live ? now - demo.offset * 1000 : null,
      frozenQuery: demo && !demo.live ? { ...q } : null,
      site: q.demoSite || 'korolev',
      stageIndex: 0,
      prewarmed: new Set(),
      seen: false,
      landsAt: null,
      touchdown: null,
      startedAt: now,
      query: { ...q },
    };
    if (f.kind === 'watch') {
      f.site = 'jezero';
      const tr = findTransit(watch);
      if (tr) take(f, tr); else void refreshWorld?.();
    }
    return f;
  }

  function take(f, tr) {
    f.seen = true;
    f.site = tr.site || f.site;
    const lands = Number(tr.lands_at_ms ?? Date.parse(tr.lands_at));
    if (Number.isFinite(lands)) f.landsAt = lands;
  }

  function matches(f, q) {
    if (!f) return false;
    if (f.kind === 'watch') return String(q.watch ?? '').trim() === f.id;
    return !q.watch && f.flights.has(String(q.demoFlight ?? '')) && String(q.demoT ?? '') === String(f.query?.demoT ?? '');
  }

  /** Mission seconds of the followed flight now, or null when not known yet. */
  function currentT(f = follow) {
    if (!f) return null;
    if (f.kind === 'demo') {
      if (f.demo.live) return Math.min(TRANSIT_DEFAULT_S, Math.max(0, (Date.now() - f.epochMs) / 1000));
      if (Number.isFinite(f.demo.offset)) return f.demo.offset;
      const now = Date.now();
      return evaluateTransit(demoTransitFromQuery(f.frozenQuery, now, now), now)?.t ?? null;
    }
    const tr = findTransit(f.id);
    if (tr) {
      take(f, tr);
      return evaluateTransit(tr, serverNow())?.t ?? null;
    }
    // Gone from the transits after it was seen: it has landed.
    if (f.seen) return TRANSIT_DEFAULT_S;
    return null;
  }

  /** The address for stage st, carrying the follow and the demo clock. */
  function stageHash(stage, q, t) {
    const query = { ...q, follow: '1' };
    if (follow?.kind === 'demo' && follow.demo.live) {
      query.demoFlight = `play:${(Math.round(t * 10) / 10).toFixed(1)}`;
      follow.flights.add(query.demoFlight);
    }
    return withQuery(followStageHash(stage, follow?.site), query);
  }

  /** The current address without follow=1 (demo clock kept where it is when finite). */
  function stripped(route, t = currentT()) {
    const query = { ...(route.query ?? {}) };
    delete query.follow;
    const demo = parseDemo(query);
    if (demo?.live && Number.isFinite(t)) query.demoFlight = `play:${(Math.round(t * 10) / 10).toFixed(1)}`;
    const path = route.hash.split('?')[0];
    return withQuery(path, query);
  }

  function finish(route, { freezeTouchdown = false } = {}) {
    follow = null;
    if (!route) return;
    const query = { ...(route.query ?? {}) };
    delete query.follow;
    if (freezeTouchdown) query.demoFlight = String(TRANSIT_DEFAULT_S);
    const path = route.hash.split('?')[0];
    replace?.(withQuery(path, query));
  }

  function go(hash) {
    pending = routeKey(parse(hash));
    nav(hash);
  }

  /**
   * Called by main.js for every route it is about to show. Returns an address
   * to show instead (replacing this one), or null.
   */
  function onRoute(route, { pop = false } = {}) {
    const q = route.query ?? {};
    const byDirector = pending != null && routeKey(route) === pending;
    pending = null;
    if (q.follow !== '1') {
      follow = null;
      return null;
    }
    if (byDirector && follow) {
      follow.query = { ...q };
      return null;
    }
    const same = matches(follow, q);
    if (pop || same) {
      // Back, forward, or the player's own move with the follow still in the
      // address: keep following only if this is where the flight is.
      if (!same) return stripped(route, NaN);
      const t = currentT();
      const want = t == null ? null : followStageAt(t, follow.site).stage;
      if (want == null || want === followStageOfRoute(route)) {
        follow.query = { ...q };
        return null;
      }
      const out = stripped(route, t);
      follow = null;
      return out;
    }
    follow = start(q);
    if (!follow) return stripped(route, NaN);
    const t = currentT();
    if (t == null) return null;
    const st = followStageAt(t, follow.site);
    follow.stageIndex = st.index;
    if (followStageOfRoute(route) === st.stage) {
      if (follow.kind === 'demo' && follow.demo.live) follow.flights.add(String(q.demoFlight));
      return null;
    }
    const hash = stageHash(st.stage, q, t);
    pending = routeKey(parse(hash));
    return hash;
  }

  /** A scene changed the address quietly (ctx.replace). */
  function onReplace(route) {
    if (!follow) return;
    if (route?.query?.follow !== '1') { follow = null; return; }
    if (matches(follow, route.query)) follow.query = { ...route.query };
    else if (follow.kind === 'demo') follow.flights.add(String(route.query.demoFlight ?? ''));
  }

  function touchdown() {
    const f = follow;
    if (f.kind !== 'watch' || !Number.isFinite(f.landsAt)) return;
    const now = serverNow();
    if (!f.touchdown) {
      if (now < f.landsAt - TOUCHDOWN_LEAD_MS) return;
      f.touchdown = { next: now, until: now + TOUCHDOWN_SPAN_MS };
    }
    const td = f.touchdown;
    if (td.done || now < td.next) return;
    // Once the ship has left the transits the landed list has it.
    if (now > td.until || (td.asked && !findTransit(f.id))) { td.done = true; return; }
    td.asked = true;
    td.next = now + TOUCHDOWN_RETRY_MS;
    void refreshWorld?.();
  }

  function update() {
    if (!follow) return;
    const nowMs = performance.now();
    if (nowMs - lastStep < STEP_MS) return;
    lastStep = nowMs;
    touchdown();
    if (busy?.()) return;
    const route = routeNow?.();
    if (!route) return;
    if (follow.kind === 'watch') {
      if (follow.seen && !findTransit(follow.id) && (!follow.touchdown || follow.touchdown.done)) {
        // Watched ship has landed and left transits: end follow so Mars stays on its landed ship.
        finish(route);
        return;
      }
      if (!follow.seen && Date.now() - follow.startedAt > WATCH_MISSING_TIMEOUT_MS && Array.isArray(world?.()?.transits)) {
        finish(route);
        return;
      }
    }
    const t = currentT();
    if (t == null) return;
    const st = followStageAt(t, follow.site);
    // Never back up a stage (a demo that loops, a clock that steps back).
    if (st.index < follow.stageIndex) return;
    follow.stageIndex = st.index;
    const q = route.query ?? follow.query;
    if (followStageOfRoute(route) !== st.stage) {
      go(stageHash(st.stage, q, t));
      return;
    }
    if (follow.kind === 'demo' && follow.demo.live) {
      const rawT = (Date.now() - follow.epochMs) / 1000;
      if (rawT >= TRANSIT_DEFAULT_S + DEMO_FINISH_SETTLE_S) {
        // Landed on Mars: end follow and freeze at touchdown so the ship stays on the pad.
        finish(route, { freezeTouchdown: true });
        return;
      }
    }
    const next = FOLLOW_STAGES[st.index + 1];
    if (next && next.t0 - t <= PREWARM_S && !follow.prewarmed.has(next.stage)) {
      follow.prewarmed.add(next.stage);
      const query = { ...q, follow: '1' };
      if (follow.kind === 'demo' && follow.demo.live) query.demoFlight = `play:${next.t0.toFixed(1)}`;
      void prewarm(withQuery(followStageHash(next.stage, follow.site), query));
    }
  }

  return {
    onRoute,
    onReplace,
    update,
    /** End the follow; returns the address without follow=1 (or null if none ran). */
    stop(route = routeNow?.()) {
      if (!follow) return null;
      const out = route ? stripped(route, NaN) : null;
      follow = null;
      return out;
    },
    get active() { return !!follow; },
    /** For tools and tests: what the director is doing. */
    status() {
      if (!follow) return { active: false };
      const t = currentT();
      return {
        active: true, kind: follow.kind, id: follow.id, site: follow.site, t,
        stage: t == null ? null : followStageAt(t, follow.site).stage,
        prewarmed: [...follow.prewarmed],
        touchdown: follow.touchdown ? { ...follow.touchdown } : null,
      };
    },
  };
}
