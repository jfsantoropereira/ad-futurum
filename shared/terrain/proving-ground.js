// Deterministic 64 m x 64 m Mars Proving Ground built 100% on the Stage 1
// terrain / SDF / stone / physics-patch pipeline (docs/V35_CONTRACT.md 1.1 & 3.1).
//
// Pure JS (no DOM, no Three.js, no Node-only imports): both the server/worker
// physics pipeline and the browser Proving Ground scene consume this module
// verbatim so collision and rendering share the exact same surface, stones,
// and 0.25 m smooth 3D SDF chunks.
import { sin } from './math.js';
import { smooth, hash, u01 } from './field.js';
import { TIERS, stoneCentreY, stoneRadius } from './stones.js';
import { extractPhysicsTerrainPatch } from './patch.js';
import { createVoxelWorld, VOXEL_MAT } from '../voxels.js';

export const PROVING_COURSE_VERSION = 'pg-v35-1';
export const PROVING_GRAVITY_MS2 = 3.721;

export const PROVING_BOUNDS = Object.freeze({
  halfExtentM: 32,
  sizeM: 64,
  stepM: 0.25,
  grid: 257,
  minX: -32,
  maxX: 32,
  minZ: -32,
  maxZ: 32,
});

export const PROVING_ZONES = Object.freeze({
  settle_pad: Object.freeze({
    id: 'settle_pad',
    label: 'SETTLE PAD',
    center: Object.freeze([0, 0]),
    bounds: Object.freeze([-10, -10, 8, 10]),
    spawn: Object.freeze([0, 0]),
    heading_deg: 0,
    approach_dir: Object.freeze([1, 0]),
  }),
  boulders_moguls: Object.freeze({
    id: 'boulders_moguls',
    label: 'BOULDERS & MOGULS',
    center: Object.freeze([18, 0]),
    bounds: Object.freeze([8, -10, 28, 10]),
    spawn: Object.freeze([7, 0]),
    target: Object.freeze([26, 0]),
    heading_deg: 0,
    approach_dir: Object.freeze([1, 0]),
  }),
  slopes_handling: Object.freeze({
    ramp_15: Object.freeze({
      id: 'ramp_15',
      label: '15° RAMP',
      center: Object.freeze([-19, -6]),
      bounds: Object.freeze([-28, -10, -10, -2]),
      spawn: Object.freeze([-9, -6]),
      target: Object.freeze([-25, -6]),
      heading_deg: 180,
      approach_dir: Object.freeze([-1, 0]),
      slope_deg: 15,
      ramp_start_x: -12,
      ramp_end_x: -22,
      plateau_x: -26,
    }),
    ramp_25: Object.freeze({
      id: 'ramp_25',
      label: '25° RAMP',
      center: Object.freeze([-19, 6]),
      bounds: Object.freeze([-28, 2, -10, 10]),
      spawn: Object.freeze([-9, 6]),
      target: Object.freeze([-25, 6]),
      heading_deg: 180,
      approach_dir: Object.freeze([-1, 0]),
      slope_deg: 25,
      ramp_start_x: -12,
      ramp_end_x: -20,
      plateau_x: -26,
    }),
    turning_apron: Object.freeze({
      id: 'turning_apron',
      label: 'HANDLING APRON',
      center: Object.freeze([0, -19]),
      bounds: Object.freeze([-12, -28, 12, -11]),
      spawn: Object.freeze([-6, -19]),
      target: Object.freeze([8, -19]),
      heading_deg: 0,
      approach_dir: Object.freeze([1, 0]),
    }),
  }),
  dig_bank: Object.freeze({
    regolith_bank: Object.freeze({
      id: 'regolith_bank',
      label: 'SDF REGOLITH BANK',
      center: Object.freeze([-4, 18]),
      bounds: Object.freeze([-8, 16, 0, 20]),
      spawn: Object.freeze([-4, 13.0]),
      target: Object.freeze([-4, 16.2]),
      face_z: 16.5,
      heading_deg: -90,
      approach_dir: Object.freeze([0, 1]),
      material: 'regolith',
    }),
    ice_bank: Object.freeze({
      id: 'ice_bank',
      label: 'SDF ICE CLIFF',
      center: Object.freeze([8, 18]),
      bounds: Object.freeze([4, 16, 12, 20]),
      spawn: Object.freeze([8, 13.0]),
      target: Object.freeze([8, 16.2]),
      face_z: 16.5,
      heading_deg: -90,
      approach_dir: Object.freeze([0, 1]),
      material: 'ice',
    }),
  }),
});

const TWO_PI = 2 * Math.PI;
const HALF_PI = 0.5 * Math.PI;
const DEG_TO_RAD = Math.PI / 180;
const TAN_15 = Math.tan(15 * DEG_TO_RAD);
const TAN_25 = Math.tan(25 * DEG_TO_RAD);
const RAMP_FILLET_M = 0.5;
const RAMP_BACK_END_X = -28.0;
const RAMP_BACK_TAPER_X = -31.5;

/**
 * C1-continuous incline rising as x decreases from xStart to xEnd with exact
 * constant slope `tanSlope` between the bottom and top quadratic fillets,
 * reaching plateau height `tanSlope * (xStart - xEnd)` and tapering smoothly
 * back to 0 behind the plateau (`x < -28`).
 */
function rampProfileX(x, xStart, xEnd, tanSlope) {
  const u = xStart - x;
  const r = RAMP_FILLET_M;
  if (u <= -r) return 0;
  const L = xStart - xEnd;
  let h;
  if (u < r) {
    const t = u + r;
    h = (tanSlope * t * t) / (4 * r);
  } else if (u <= L - r) {
    h = tanSlope * u;
  } else if (u < L + r) {
    const t = L + r - u;
    h = tanSlope * L - (tanSlope * t * t) / (4 * r);
  } else {
    h = tanSlope * L;
  }
  if (x < RAMP_BACK_END_X) {
    h *= smooth(RAMP_BACK_TAPER_X, RAMP_BACK_END_X, x);
  }
  return h;
}

/**
 * Pure deterministic virgin heightfield (metres, Y-up) for the proving ground.
 * - Settle pad (`x in [-10, 8], z in [-10, 10]`): flat y = 0.
 * - Turning apron (`x in [-12, 12], z in [-28, -11]`): flat y = 0.
 * - Boulders & moguls (`x in [10, 27.5], z in [-5, 5]`): C1 staggered cross-axle
 *   moguls (amplitude 0.16 m, wavelength 3.4 m, opposite phase z < 0 vs z > 0)
 *   followed by washboard ripples (amplitude 0.06 m, wavelength 1.2 m).
 * - 15 deg & 25 deg ramps (`x < -11.5`): exact C1 inclines, flat plateaus,
 *   and smooth side batters tapering to y = 0 outside the driving decks.
 */
function virginHeightAt(x, z) {
  let h = 0;

  // Boulders & moguls: staggered cross-axle moguls (x in [10, 23]) + washboard (x in [23, 27.5]).
  if (x > 10 && x < 27.5 && z > -5 && z < 5) {
    if (x < 23) {
      const envX = smooth(10.0, 11.5, x) * (1 - smooth(21.5, 23.0, x));
      const envZ = smooth(-5.0, -3.5, z) * (1 - smooth(3.5, 5.0, z));
      if (envX > 0 && envZ > 0) {
        // Opposite phase on left (z < 0) vs right (z > 0) tracks with C1 blend across z = 0.
        const side = 2 * smooth(-1.2, 1.2, z) - 1;
        h += 0.16 * envX * envZ * sin((TWO_PI * (x - 10.0)) / 3.4 + HALF_PI * side);
      }
    } else {
      const wEnvX = smooth(23.0, 23.75, x) * (1 - smooth(26.75, 27.5, x));
      const wEnvZ = smooth(-5.0, -4.0, z) * (1 - smooth(4.0, 5.0, z));
      if (wEnvX > 0 && wEnvZ > 0) {
        h += 0.06 * wEnvX * wEnvZ * sin((TWO_PI * (x - 23.0)) / 1.2);
      }
    }
  }

  // Slopes: 15 deg ramp (deck z in [-9.5, -2.5], batters to [-11.0, -0.5])
  // and 25 deg ramp (deck z in [2.5, 9.5], batters to [0.5, 11.5]).
  if (x < -11.5 && x > RAMP_BACK_TAPER_X) {
    if (z > -11.0 && z < -0.5) {
      const zEnv = smooth(-11.0, -9.5, z) * (1 - smooth(-2.5, -0.5, z));
      if (zEnv > 0) h += rampProfileX(x, -12.0, -22.0, TAN_15) * zEnv;
    } else if (z > 0.5 && z < 11.5) {
      const zEnv = smooth(0.5, 2.5, z) * (1 - smooth(9.5, 11.5, z));
      if (zEnv > 0) h += rampProfileX(x, -12.0, -20.0, TAN_25) * zEnv;
    }
  }

  return h;
}

/**
 * Virgin surface material classification for the proving ground.
 * - 'ice' on the ice cliff footprint
 * - 'rock' on the steep ramp batters outside the regolith driving decks
 * - 'regolith' elsewhere
 */
function baseMaterialAt(x, z) {
  if (x >= 4 && x <= 12 && z >= 16 && z <= 20) return 'ice';
  if (x < -11.5 && x > RAMP_BACK_TAPER_X) {
    const onRamp15Batter = (z > -11.0 && z < -9.5) || (z > -2.5 && z < -0.5);
    const onRamp25Batter = (z > 0.5 && z < 2.5) || (z > 9.5 && z < 11.5);
    const onBackBatter = x < RAMP_BACK_END_X && ((z > -11.0 && z < -0.5) || (z > 0.5 && z < 11.5));
    if ((onRamp15Batter || onRamp25Batter || onBackBatter) && virginHeightAt(x, z) > 0.12) {
      return 'rock';
    }
  }
  return 'regolith';
}

// Deterministic rock field in the boulders & moguls zone (x in [9.5, 26.5], z in [-7, 7]).
// Uses the exact Stage 1 stones.js Tier-0 record schema so both extractPhysicsTerrainPatch
// and client rocks.js consume it verbatim.
const ROCK_SEED = 3501;

function buildProvingRocks() {
  const candidates = [];

  // 16 staggered corridor stones along z in [-2.4, 2.4] so wheels roll over realistic
  // 10-24 cm protruding obstacles while rigid/low-clearance vehicles bounce or scrape.
  for (let i = 0; i < 16; i++) {
    const h = hash(i + 1, 11, ROCK_SEED);
    const x = 9.9 + i * 1.02 + (u01(h, 1) - 0.5) * 0.42;
    const laneSign = (i & 1) === 0 ? -1 : 1;
    // Alternating left/right corridor tracks with occasional near-center obstacle.
    const zBand = (i % 4 === 2) ? 0.35 + u01(h, 2) * 0.65 : 0.95 + u01(h, 2) * 1.35;
    const z = laneSign * zBand;
    const rad = 0.175 + u01(h, 3) * 0.105; // 0.175 .. 0.280 m
    candidates.push({ x, z, rad, h });
  }

  // 18 flanking stones across z in [-6.8, -2.7] U [2.7, 6.8] for full-field realism.
  for (let i = 0; i < 18; i++) {
    const h = hash(i + 1, 29, ROCK_SEED);
    const x = 9.8 + (i / 17) * 16.4 + (u01(h, 1) - 0.5) * 0.6;
    const side = (i & 1) === 0 ? -1 : 1;
    const z = side * (2.8 + u01(h, 2) * 3.9);
    const rad = 0.18 + u01(h, 3) * 0.105; // 0.180 .. 0.285 m
    candidates.push({ x, z, rad, h });
  }

  const tileSize = TIERS[0].size; // 16 m
  const tileCounters = new Map();
  const placed = [];

  for (const c of candidates) {
    const x = Math.max(9.6, Math.min(26.4, c.x));
    const z = Math.max(-6.9, Math.min(6.9, c.z));
    // Keep [7, 0] spawn clear within 2.0 m and [26, 0] target clear within 0.8 m.
    if (Math.hypot(x - 7, z) < 2.2) continue;
    if (Math.hypot(x - 26, z) < 0.85) continue;
    // Keep minimum spacing so stones never overlap each other.
    let tooClose = false;
    for (const p of placed) {
      if (Math.hypot(x - p.x, z - p.z) < 0.85) { tooClose = true; break; }
    }
    if (tooClose) continue;

    const h = c.h;
    const rad = c.rad;
    // Scale multipliers guarantee stoneRadius(r) in [0.16, 0.30] m and vertical protrusion
    // (0.72 - sink) * sy in [0.105, 0.23] m above virginHeightAt(x, z).
    const sx = rad * (0.94 + 0.14 * u01(h, 4));
    const sy = rad * (1.06 + 0.24 * u01(h, 5));
    const sz = rad * (0.92 + 0.14 * u01(h, 6));
    const rot = u01(h, 7) * TWO_PI;
    const tilt = (u01(h, 8) - 0.5) * 0.35;
    const col = (h >>> 3) & 3;
    const y = virginHeightAt(x, z);

    const tx = Math.floor(x / tileSize);
    const tz = Math.floor(z / tileSize);
    const tk = `${tx},${tz}`;
    const id = tileCounters.get(tk) ?? 0;
    tileCounters.set(tk, id + 1);

    placed.push(Object.freeze({
      x, z, y, rad, sx, sy, sz,
      rot, tilt,
      kind: 0,
      col,
      sink: 0.14,
      id,
    }));
  }

  return placed;
}

/**
 * Build the Stage-1-compatible stones interface over the deterministic rock set.
 */
function createProvingStones(rocks) {
  const tileSize = TIERS[0].size;
  const tiles = new Map();
  for (const r of rocks) {
    const tx = Math.floor(r.x / tileSize);
    const tz = Math.floor(r.z / tileSize);
    const key = `${tx},${tz}`;
    let list = tiles.get(key);
    if (!list) tiles.set(key, list = []);
    list.push(r);
  }

  function scatter(T, tx, tz) {
    if (T !== 0) return [];
    const list = tiles.get(`${tx},${tz}`);
    if (!list) return [];
    // Return shallow copies so client rocks.js can set r.hide without mutating canonical records.
    return list.map((r) => ({ ...r }));
  }

  function obstacles(x0, z0, x1, z1, minRadius = 0.8, out = []) {
    for (let i = 0; i < rocks.length; i++) {
      const r = rocks[i];
      const rad = stoneRadius(r);
      if (rad >= minRadius && r.x + rad > x0 && r.x - rad < x1 && r.z + rad > z0 && r.z - rad < z1) {
        out.push({ x: r.x, y: stoneCentreY(r), z: r.z, radius: rad });
      }
    }
    return out;
  }

  const forget = () => {};

  return { scatter, obstacles, forget };
}

/**
 * Populate the two Stage 1 0.25 m SDF dig banks using real voxels.placeRegion
 * and voxels.digRegion calls:
 * 1. Regolith bank (`cx in [-2, -1], cz = 4`, relaxing cleanly into `cz = 5`):
 *    loose regolith rising to ~1.6 m, naturally slumped at ~35 deg angle of repose.
 * 2. Ice cliff (`cx in [1, 2], cz = 4`): cohesive ICE over ICE_CEMENTED base
 *    rising to ~2.2 m with a real lower-face 3D undercut/overhang that does NOT slump.
 */
function populateDigBanks(voxels) {
  // 1. Loose regolith bank: place in cx in [-2, -1], cz = 4, then trim the front
  //    face so Stage 1's angle-of-repose slumping settles it to ~35 deg (~1.6 m peak).
  voxels.placeRegion({
    shape: 'box',
    min: [-7.0, 0.0, 17.4],
    max: [-1.0, 2.35, 19.85],
    material: VOXEL_MAT.REGOLITH,
  });
  // Trigger Stage 1's real loose-soil slumping pass, keeping edits bounded to
  // cx in [-2, -1] and cz in [4, 5] (preserving the approach apron z < 16).
  voxels.digRegion(
    {
      shape: 'box',
      min: [-7.25, 0.1, 17.25],
      max: [-0.75, 2.4, 18.2],
    },
    {
      mayChange: (x0, z0, x1, z1) => x0 >= -7.9 && x1 <= -0.1 && z0 >= 15.95 && z1 <= 22.0,
    },
  );

  // 2. Cohesive polar ice cliff in cx in [1, 2], cz = 4:
  //    ICE upper cliff over ICE_CEMENTED base rising to ~2.2 m, plus a real lower-face
  //    3D undercut (z in [16.25, 17.15], y in [0.25, 1.0]) that stands without slumping.
  voxels.placeRegion({
    shape: 'box',
    min: [4.5, 0.0, 16.5],
    max: [11.5, 2.25, 19.5],
    material: VOXEL_MAT.ICE,
  });
  voxels.placeRegion({
    shape: 'box',
    min: [4.5, 0.0, 16.5],
    max: [11.5, 0.65, 19.5],
    material: VOXEL_MAT.ICE_CEMENTED,
    overwrite: true,
  });
  voxels.digRegion({
    shape: 'box',
    min: [5.0, 0.25, 16.25],
    max: [11.0, 1.0, 17.15],
  });
}

/**
 * Create a fresh, deterministic Stage-1-compatible Mars Proving Ground site instance.
 */
export function createProvingGroundSite(opts = {}) {
  const rocks = buildProvingRocks();
  const stones = createProvingStones(rocks);
  const voxels = createVoxelWorld(
    { heightAt: virginHeightAt, virginHeightAt, materialAt: baseMaterialAt },
    opts.voxelOptions,
  );
  populateDigBanks(voxels);

  function heightAt(x, z) {
    const h = voxels.columnSurfaceY(x, z);
    return Number.isFinite(h) ? h : virginHeightAt(x, z);
  }

  function materialAt(x, z) {
    return baseMaterialAt(x, z);
  }

  const field = {
    H: (x, z) => heightAt(x, z),
    heightAt,
    virginHeightAt,
    materialAt,
    polar: false,
    cfg: { wind: [0.8, 0.6] },
  };

  function extractPatch(patchOpts = {}) {
    return extractPhysicsTerrainPatch({
      siteId: 'proving_ground',
      heightAt,
      virginHeightAt,
      stones,
      voxels,
      cx: 0,
      cz: 0,
      halfExtentM: PROVING_BOUNDS.halfExtentM,
      stepM: PROVING_BOUNDS.stepM,
      minRockRadiusM: 0.10,
      maxRocks: 256,
      maxSdfChunks: 32,
      ...patchOpts,
    });
  }

  function summary() {
    const st = voxels.stats();
    return {
      course_version: PROVING_COURSE_VERSION,
      gravity_ms2: PROVING_GRAVITY_MS2,
      bounds: PROVING_BOUNDS,
      zones: PROVING_ZONES,
      rock_count: rocks.length,
      edited_chunk_count: st.chunks,
    };
  }

  return {
    siteId: 'proving_ground',
    courseVersion: PROVING_COURSE_VERSION,
    bounds: PROVING_BOUNDS,
    zones: PROVING_ZONES,
    virginHeightAt,
    heightAt,
    materialAt,
    stones,
    rocks,
    voxels,
    field,
    extractPatch,
    summary,
  };
}

let cachedSummary = null;

/**
 * Return the canonical summary metadata for the current Mars Proving Ground course.
 */
export function getProvingCourseSummary() {
  if (!cachedSummary) cachedSummary = createProvingGroundSite().summary();
  return { ...cachedSummary };
}
