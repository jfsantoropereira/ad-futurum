// Shared 5-minute (300 s) hybrid real-time / time-lapse Starship mission profile.
// Consumed by Starbase, Space (#/space, #/space/earth, #/space/mars), and Mars
// scenes so every view stays synchronized to the same flight clock.

export const TRANSIT_DEFAULT_S = 300;

export const PHASES = [
  { id: 'launch',  label: 'STARBASE LAUNCH',  t0: 0,   t1: 45,  pace: 'realtime',  scene: 'starbase' },
  { id: 'refuel',  label: 'ORBITAL REFUEL',   t0: 45,  t1: 105, pace: 'hybrid',    scene: 'space/earth' },
  { id: 'transit', label: 'MARS TRANSIT',     t0: 105, t1: 240, pace: 'timelapse', scene: 'space' },
  { id: 'edl',     label: 'MARS ENTRY & EDL', t0: 240, t1: 300, pace: 'realtime',  scene: 'mars' },
];

export const SUBPHASES = [
  { id: 'ignition',   phase: 'launch',  label: 'LIFTOFF',          t0: 0,   t1: 22 },
  { id: 'hotstage',   phase: 'launch',  label: 'HOT-STAGING',      t0: 22,  t1: 32 },
  { id: 'catch',      phase: 'launch',  label: 'BOOSTER CATCH',    t0: 32,  t1: 45 },
  { id: 'cadence',    phase: 'refuel',  label: 'TANKER LAUNCHES',  t0: 45,  t1: 65 },
  { id: 'docking',    phase: 'refuel',  label: 'ORBITAL REFUEL',   t0: 65,  t1: 95 },
  { id: 'align',      phase: 'refuel',  label: 'TMI ALIGNMENT',    t0: 95,  t1: 105 },
  { id: 'tmi',        phase: 'transit', label: 'TMI BURN',         t0: 105, t1: 120 },
  { id: 'cruise',     phase: 'transit', label: 'MARS TRANSFER',    t0: 120, t1: 225 },
  { id: 'approach',   phase: 'transit', label: 'MARS APPROACH',    t0: 225, t1: 240 },
  { id: 'entry',      phase: 'edl',     label: 'ATMOS ENTRY',      t0: 240, t1: 260 },
  { id: 'bellyflop',  phase: 'edl',     label: 'BELLY FLOP',       t0: 260, t1: 280 },
  { id: 'flipburn',   phase: 'edl',     label: 'LANDING BURN',     t0: 280, t1: 295 },
  { id: 'touchdown',  phase: 'edl',     label: 'TOUCHDOWN',        t0: 295, t1: 300 },
];

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

/**
 * Evaluate the canonical mission state at elapsed mission seconds `missionS` in [0, 300].
 * Also supports arbitrary transit durations by normalizing through `durationS`.
 */
export function missionStateAt(elapsedS, durationS = TRANSIT_DEFAULT_S) {
  const dur = durationS > 0 ? durationS : TRANSIT_DEFAULT_S;
  const u = clamp(elapsedS / dur, 0, 1);
  const t = u * TRANSIT_DEFAULT_S;
  const phase = PHASES.find((p) => t < p.t1) ?? PHASES[PHASES.length - 1];
  const sub = SUBPHASES.find((s) => t < s.t1) ?? SUBPHASES[SUBPHASES.length - 1];
  const phaseU = clamp((t - phase.t0) / Math.max(1e-6, phase.t1 - phase.t0), 0, 1);
  const subU = clamp((t - sub.t0) / Math.max(1e-6, sub.t1 - sub.t0), 0, 1);
  const remainingS = Math.max(0, dur - elapsedS);
  const done = elapsedS >= dur;
  // Mid-course trajectory correction maneuver pulse around t = 175 s (171..179 s)
  const tcmBurn = t >= 171 && t <= 179 ? Math.sin(((t - 171) / 8) * Math.PI) : 0;
  return {
    u,
    t,
    elapsedS: clamp(elapsedS, 0, dur),
    durationS: dur,
    remainingS,
    done,
    phase: phase.id,
    phaseLabel: phase.label,
    phaseU,
    pace: phase.pace,
    subphase: sub.id,
    subLabel: sub.label,
    subU,
    tcmBurn,
    recommendedScene: phase.scene,
  };
}

/** Evaluate a server transit record `{ launched_at_ms, lands_at_ms, site, ... }` at `nowMs`. */
export function evaluateTransit(transit, nowMs = Date.now()) {
  if (!transit) return null;
  const launched = Number(transit.launched_at_ms ?? Date.parse(transit.launched_at));
  const lands = Number(transit.lands_at_ms ?? Date.parse(transit.lands_at));
  if (!Number.isFinite(launched) || !Number.isFinite(lands) || lands <= launched) return null;
  const durationS = (lands - launched) / 1000;
  const elapsedS = (nowMs - launched) / 1000;
  return {
    ...missionStateAt(elapsedS, durationS),
    transit,
    active: elapsedS >= -5 && elapsedS <= durationS + 15,
  };
}

/**
 * Parse `?demoFlight=<seconds|play|launch|refuel|transit|edl|bellyflop|docking|tmi>`
 * from a route query object or URLSearchParams for deterministic preview & capture.
 */
export function demoTransitFromQuery(query, nowMs = Date.now(), startRefMs = nowMs) {
  const raw = query?.get ? query.get('demoFlight') : query?.demoFlight;
  if (raw == null || raw === '' || raw === '0' || raw === 'false') return null;
  const site = (query?.get ? query.get('demoSite') : query?.demoSite) || 'korolev';
  const named = {
    play: { offset: 0, live: true },
    launch: { offset: 14, live: false },
    hotstage: { offset: 26, live: false },
    catch: { offset: 40, live: false },
    refuel: { offset: 78, live: false },
    docking: { offset: 80, live: false },
    cadence: { offset: 54, live: false },
    tmi: { offset: 112, live: false },
    transit: { offset: 175, live: false },
    edl: { offset: 250, live: false },
    entry: { offset: 250, live: false },
    bellyflop: { offset: 270, live: false },
    flipburn: { offset: 288, live: false },
    touchdown: { offset: 297, live: false },
  };
  let offsetS = 0;
  let live = false;
  const key = String(raw).toLowerCase();
  if (Object.hasOwn(named, key)) {
    offsetS = named[key].offset;
    live = named[key].live;
  } else if (key.startsWith('play:')) {
    offsetS = Number(key.slice(5)) || 0;
    live = true;
  } else {
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    offsetS = clamp(n, 0, TRANSIT_DEFAULT_S);
    live = false;
  }
  const following = (query?.get ? query.get('follow') : query?.follow) === '1';
  const rawElapsed = offsetS + (nowMs - startRefMs) / 1000;
  const elapsedS = live ? (following ? Math.min(TRANSIT_DEFAULT_S, rawElapsed) : rawElapsed % TRANSIT_DEFAULT_S) : offsetS;
  const launched_at_ms = nowMs - elapsedS * 1000;
  const lands_at_ms = launched_at_ms + TRANSIT_DEFAULT_S * 1000;
  return {
    ship_id: 'demo-starship-v3',
    number: 1,
    salvo: 1,
    owner_id: 'DEMO',
    owner: 'DEMO',
    site,
    launched_at_ms,
    lands_at_ms,
    spot: 0,
    demo: true,
    frozen: !live,
  };
}

/** Format remaining transit countdown as `T-MM:SS`. */
export function formatFlightEta(remainingS) {
  const s = Math.max(0, Math.ceil(remainingS));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `T-${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

// ---- end-to-end follow route -------------------------------------------------
// Where a followed flight is best watched at each mission second. The
// boundaries sit where the next scene has something to show: the globe picks
// the flight up once the tanker cadence is airborne (52 s), the transfer map
// once TMI is done (120 s), the Mars approach view for the last 15 s before
// entry interface (225 s) and the ground from entry (240 s).
export const FOLLOW_STAGES = Object.freeze([
  Object.freeze({ stage: 'starbase', t0: 0, t1: 52 }),
  Object.freeze({ stage: 'earth', t0: 52, t1: 120 }),
  Object.freeze({ stage: 'space', t0: 120, t1: 225 }),
  Object.freeze({ stage: 'mars-orbit', t0: 225, t1: 240 }),
  Object.freeze({ stage: 'mars-edl', t0: 240, t1: Infinity }),
]);

const STAGE_HASH = {
  starbase: () => '#/starbase',
  earth: () => '#/space/earth',
  space: () => '#/space',
  'mars-orbit': () => '#/space/mars',
  'mars-edl': (site) => `#/mars/${site}`,
};

/** Route path for a follow stage ('starbase', 'earth', 'space', 'mars-orbit', 'mars-edl'). */
export function followStageHash(stage, site = 'jezero') {
  return STAGE_HASH[stage]?.(site || 'jezero') ?? '#/space';
}

/** The follow stage at mission second t: { stage, hash, index, t0, t1 }. */
export function followStageAt(t, site = 'jezero') {
  const x = Number.isFinite(t) ? t : 0;
  let index = FOLLOW_STAGES.findIndex((s) => x < s.t1);
  if (index < 0) index = FOLLOW_STAGES.length - 1;
  const s = FOLLOW_STAGES[index];
  return { stage: s.stage, hash: followStageHash(s.stage, site), index, t0: s.t0, t1: s.t1 };
}

/** The follow stage a parsed route shows, or null if it is not on the follow path. */
export function followStageOfRoute(route) {
  if (!route) return null;
  if (route.name === 'starbase') return 'starbase';
  if (route.name === 'mars' && route.args?.length) return 'mars-edl';
  if (route.name !== 'space') return null;
  const [body, moon] = route.args ?? [];
  if (!body) return 'space';
  if (moon) return null;
  return body === 'earth' ? 'earth' : body === 'mars' ? 'mars-orbit' : null;
}
