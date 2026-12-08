// What players have landed, drawn where the world says it is: every thing on a
// plot that is not FOUNDER's (the exhibit is the base's and machines.js's),
// the public reactors, and any player's machine out of its plot (at a public
// reactor, crossing). The base is drawn from its layout file; this is drawn
// from the world.
//
// Where the rows come from, and what that costs the read budget:
//   - machines: the machine page and stream that machines.js already reads
//     round the camera (tee() hands this file a copy of each answer and frame):
//     no read of its own, and they move by their plans as the founder's do;
//   - what stands on a plot (placements, and machines parked there): one read
//     of the plot (/things, 85 m round its middle), when the camera first comes
//     within LOAD_M of it, nearest first, one plot every READ_GAP_MS, again
//     after REREAD_MS or when the stream tells of a change on it;
//   - the public reactors: positions from /reactors (falling back to the
//     site's landing file), then one /things read per <= 128 m group, paced
//     at READ_GAP_MS, once.
//
// Drawing, for a field of fifty plots of twenty things on a phone:
//   - each design is cut once into a full kit and a stand-in (baseKits.js; the
//     Starship as the base draws its own, baseShip.js), drawn in the base's own
//     material (base.adopt), lit and shadowed as the base is;
//   - each design is two instanced meshes: the full kit for the NEAR_MOST
//     nearest within NEAR_M of the camera, the stand-in for the FAR_MOST next
//     within FAR_M. Beyond that a thing is not drawn and its post
//     (econ/world.js) stands for it. So a design costs two draw calls whatever
//     its count, and a few hundred stand-ins of a few hundred triangles at most;
//   - a placement is stood on the ground once; which instances are near is
//     worked out again only when the camera has moved or a few times a second;
//     a machine's matrix is written only while its plan moves it.
// Placements stand per docs/WORLD.md: the design's lowest point on the
// surface, a large one levelled over its footprint (it leans with the ground
// no more than a building may, and never hangs over a hollow); the Starship on
// the lowest ground under its legs; a machine on the plane through the ground
// under its corners.
import * as THREE from 'three';
import { stateAt } from '@shared/sim/index.js';
import { isAdf1 } from '@shared/v3/contract.js';
import { buildDesignObject, disposeDesignObject } from '../../design/buildMesh.js';
import { kitFor, soupGeometry } from './baseKits.js';
import { shipKits, createShipCraneRig } from './baseShip.js';
import { reactorQueries } from './reactorReads.js';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const noRaycast = () => {};
const QUALITY = { full: 1, phone: 0.75 };
const NEAR_M = 420, NEAR_MOST = 24, FAR_M = 3200, FAR_MOST = 200;
const ARTICULATED_M = 800, ARTICULATED_MOST = 32;
const MAX_OPEN_LANDED_SHIPS = 2;
const OPEN_SHIP_ENTER_M = 280, OPEN_SHIP_EXIT_M = 300, OPEN_SHIP_CYCLE_S = 36;
const LOAD_M = 2200, READ_GAP_MS = 1500, BURST_GAP_MS = 150, REREAD_MS = 300000, CHECK_S = 0.25;
const MAX_LEAN = { machine: Math.tan(22 * D2R), building: Math.tan(5 * D2R) };
const SLICE_INITIAL_MS = 24, SLICE_IDLE_MS = 4;
const DESIGN_BATCH_SIZE = 48, DESIGN_COALESCE_MS = 16;
const SOLAR_CLEARANCE_M = 0.28, FLAT_CLEARANCE_M = 0.10;

const isStarshipName = (name) => name === 'Starship' || name === 'Starship V3';
function hashId(id) {
  const s = String(id || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const _seatTilt = new THREE.Quaternion();
const _seatLean = new THREE.Vector3();
const _seatPt = new THREE.Vector3();

/**
 * Computes world Y translation and orientation quaternion for seating a thing
 * with design metadata `d` (`{ box, ship, machine, hasSolar }`) at `(x, z, yaw)`
 * on terrain height function `h(wx, wz)`.
 * Wide flat placements and solar-panel arrays sample a dense grid over their
 * rotated footprint, fit a clamped plane (<= MAX_LEAN.building), and lift so
 * every point of the bottom plane clears the terrain cleanly without clipping.
 */
export function computeSeat(d, x, z, yaw, h, outTurn = new THREE.Quaternion()) {
  const box = d.box, c = Math.cos(yaw), s = Math.sin(yaw);
  const world = (lx, lz) => [x + lx * c + lz * s, z - lx * s + lz * c];
  const sx = box.max.x - box.min.x, sy = box.max.y - box.min.y, sz = box.max.z - box.min.z;
  const lift = -box.min.y;
  outTurn.setFromAxisAngle(UP, yaw);
  if (d.ship) {
    let y = h(x, z);
    for (let k = 0; k < 6; k++) { const a = k * Math.PI / 3; y = Math.min(y, h(x + Math.cos(a) * 5.5, z + Math.sin(a) * 5.5)); }
    return { y: y + lift, turn: outTurn };
  }
  const isWideFlat = !d.machine && Math.max(sx, sz) >= 6 && sy <= 2.5;
  if (!d.machine && (d.hasSolar || isWideFlat)) {
    const clearance = d.hasSolar ? SOLAR_CLEARANCE_M : FLAT_CLEARANCE_M;
    const step = d.hasSolar ? 1.8 : 2.5;
    const nx = Math.max(5, Math.min(17, Math.ceil(sx / step) + 1));
    const nz = Math.max(5, Math.min(17, Math.ceil(sz / step) + 1));
    const mx = (box.min.x + box.max.x) / 2, mz = (box.min.z + box.max.z) / 2;
    const hs = new Float64Array(nx * nz);
    let sumX2 = 0, sumZ2 = 0, sumXH = 0, sumZH = 0;
    for (let ix = 0; ix < nx; ix++) {
      const lx = box.min.x + sx * (ix / (nx - 1)), dx = lx - mx;
      for (let iz = 0; iz < nz; iz++) {
        const lz = box.min.z + sz * (iz / (nz - 1)), dz = lz - mz;
        const [wx, wz] = world(lx, lz);
        const hi = h(wx, wz);
        hs[ix * nz + iz] = hi;
        sumX2 += dx * dx; sumZ2 += dz * dz;
        sumXH += dx * hi; sumZH += dz * hi;
      }
    }
    let gx = sumX2 > 1e-6 ? sumXH / sumX2 : 0;
    let gz = sumZ2 > 1e-6 ? sumZH / sumZ2 : 0;
    const g = Math.hypot(gx, gz);
    if (g > MAX_LEAN.building) { const k = MAX_LEAN.building / g; gx *= k; gz *= k; }
    if (Math.hypot(gx, gz) > 1e-4) outTurn.multiply(_seatTilt.setFromUnitVectors(UP, _seatLean.set(-gx, 1, -gz).normalize()));
    let maxTy = -Infinity;
    for (let ix = 0; ix < nx; ix++) {
      const lx = box.min.x + sx * (ix / (nx - 1));
      for (let iz = 0; iz < nz; iz++) {
        const lz = box.min.z + sz * (iz / (nz - 1));
        _seatPt.set(lx, box.min.y, lz).applyQuaternion(outTurn);
        const need = hs[ix * nz + iz] - _seatPt.y;
        if (need > maxTy) maxTy = need;
      }
    }
    return { y: maxTy + clearance, turn: outTurn };
  }
  let y;
  if (Math.max(sx, sz) < 2.5 && !d.machine) {
    y = h(x, z);
  } else {
    const hx = Math.max(0.3, sx / 2 * 0.86), hz = Math.max(0.3, sz / 2 * 0.86), mx = (box.min.x + box.max.x) / 2, mz = (box.min.z + box.max.z) / 2;
    const g4 = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => { const [wx, wz] = world(mx + i * hx, mz + j * hz); return h(wx, wz); });
    let gx = (g4[1] + g4[2] - g4[0] - g4[3]) / (4 * hx), gz = (g4[2] + g4[3] - g4[0] - g4[1]) / (4 * hz);
    const most = d.machine ? MAX_LEAN.machine : MAX_LEAN.building, g = Math.hypot(gx, gz);
    y = (g4[0] + g4[1] + g4[2] + g4[3]) / 4 - gx * mx - gz * mz;
    if (g > most) { gx *= most / g; gz *= most / g; y = Math.min(...g4) + most * Math.hypot(hx, hz) * 0.5 - gx * mx - gz * mz; }
    else if (!d.machine) { const [wx, wz] = world(mx, mz); y = Math.min(y, h(wx, wz) - gx * mx - gz * mz + 0.02); }
    if (g > 1e-4) outTurn.multiply(_seatTilt.setFromUnitVectors(UP, _seatLean.set(-gx, 1, -gz).normalize()));
  }
  return { y: y + lift, turn: outTurn };
}

/** A pause that hands the frame back once the current frame budget has been spent: kits are built without a hitch. */
function slicer(budgetMs) {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < budgetMs()) return;
    await new Promise((r) => (document.hidden ? setTimeout(r, 0) : requestAnimationFrame(() => r())));
    since = performance.now();
  };
}

export function createLanded({ site, terrain, base, time = () => null, light = () => null, v3 = () => null }) {
  const Q = QUALITY[terrain.quality] ?? 1;
  const things = new Map();          // id -> thing
  const designs = new Map();         // design_id -> { state: 'loading'|'ready'|'none', kit, far, box, near, farMesh, cap, members: Set, hasSolar, machine, ship, isAdf1, design }
  const plotRead = new Map();        // plot id -> { at, busy }
  const articulatedGroup = new THREE.Group();
  articulatedGroup.name = 'landed-adf1';
  base?.group?.add(articulatedGroup);
  let currentRig = light?.() ?? null;
  let plots = [], disposed = false, offset = null, reactorQueue = null, reactorBusy = false, nextRead = 0, checkIn = 0, version = 0, shadowAt = 0, frame = 0;
  let hiddenId = null;
  let landedState = 'loading', landedLoadedAt = 0; // 'loading' | 'done' | 'fallback'
  let initialSettled = false;
  let pendingFetch = new Set(), batchTimer = null, inFlightBatches = 0;
  const buildQueue = [];
  let building = false;
  const camHint = new THREE.Vector3(NaN, 0, NaN);
  const pause = slicer(() => (initialSettled ? SLICE_IDLE_MS : SLICE_INITIAL_MS));
  const lastCam = new THREE.Vector3(Infinity, 0, 0);
  const at = new THREE.Vector3(), turn = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);

  const serverNow = () => time() ?? (offset === null ? Date.now() : Date.now() + offset);
  const mine = (row) => row && row.owner?.name !== 'FOUNDER' && row.site === site && row.deployed !== false;

  function dressArticulated(art) {
    if (!art?.obj) return;
    const nextRig = currentRig ?? light?.() ?? null;
    if ((art.lit?.rig ?? null) === nextRig) return;
    if (art.lit) {
      art.lit.ink?.dispose();
      art.lit.undo(true);
      art.lit = null;
    }
    if (!nextRig) return;
    const undo = nextRig.adopt(art.obj.group, { cast: true });
    const movers = Object.values(art.obj.links || {}).filter(Boolean);
    const ink = nextRig.outlineObject(art.obj.group, { movers });
    art.lit = { rig: nextRig, undo, ink };
  }

  function ensureArticulated(t, d) {
    if (t.adf1) return t.adf1;
    if (!d?.design || disposed) return null;
    let obj;
    try {
      obj = buildDesignObject(d.design);
    } catch {
      return null;
    }
    obj.group.name = `adf1-${t.id}`;
    obj.group.traverse((o) => { o.raycast = noRaycast; });
    articulatedGroup.add(obj.group);
    const art = { obj, lit: null, attached: false };
    t.adf1 = art;
    dressArticulated(art);
    const m = v3();
    if (m?.attachV3Machine) {
      m.attachV3Machine(t.id, obj, obj.linkOrder);
      art.attached = true;
    }
    (currentRig ?? light?.())?.invalidate(true);
    return art;
  }

  function detachArticulated(t) {
    const art = t?.adf1;
    if (!art) return;
    t.adf1 = null;
    v3()?.detachV3Machine?.(t.id, art.obj);
    if (art.lit) {
      art.lit.ink?.dispose();
      art.lit.undo(true);
      art.lit = null;
    }
    art.obj.group.removeFromParent();
    disposeDesignObject(art.obj.group);
    (currentRig ?? light?.())?.invalidate(true);
  }

  function setLighting(nextRig) {
    currentRig = nextRig ?? null;
    for (const t of things.values()) if (t.adf1) dressArticulated(t.adf1);
  }

  let shipAnimTime = 0, lastOpenShipShadowMs = 0, landedCranePhase = null;

  function openShipScore(t) {
    const st = t.row?.state;
    const hasCargo = Boolean(
      st?.unloading
      || st?.cargo
      || (Number.isFinite(st?.pallets) && st.pallets > 0)
      || (Array.isArray(st?.manifest) && st.manifest.length > 0),
    );
    const landedAt = Date.parse(st?.landed_at || t.row?.created_at || '') || 0;
    const recentBoost = landedAt && (Date.now() - landedAt) < 3600_000 ? -60 : 0;
    const cargoBoost = hasCargo ? -120 : 0;
    const keepBoost = t.openShip ? -25 : 0;
    return t.dist + cargoBoost + recentBoost + keepBoost;
  }

  function applyOpenShipPhase(t) {
    const os = t?.openShip;
    if (!os) return;
    const u = landedCranePhase !== null
      ? landedCranePhase
      : ((shipAnimTime / OPEN_SHIP_CYCLE_S + os.phaseOffset) % 1 + 1) % 1;
    os.rig.setPhase(u, {
      keepDoorsOpen: landedCranePhase === null,
      dropY: os.apronDropY,
      forceDropY: landedCranePhase !== null,
    });
  }

  function ensureOpenShip(t, d) {
    if (t.openShip) return t.openShip;
    if (!d?.shipKits?.openBase || disposed || !base?.adopt) return null;
    if (!d.openGeo) d.openGeo = soupGeometry(d.shipKits.openBase.lit);
    const root = new THREE.Group();
    root.name = `landed-starship-open-${t.id}`;
    const hullMesh = new THREE.Mesh(d.openGeo);
    hullMesh.name = 'landed-starship-open-hull';
    hullMesh.raycast = noRaycast;
    const h = hashId(t.id);
    const rig = createShipCraneRig({ seed: (h % 97) + 11, keepDoorsOpen: true });
    root.add(hullMesh, rig.group);
    let apronDropY = 0;
    if (Number.isFinite(t.x) && Number.isFinite(t.z)) {
      root.position.set(t.x, t.y, t.z);
      root.quaternion.copy(t.turn);
      const reach = d.shipKits.bay?.reach ?? 9.3;
      const dropX = t.x + Math.cos(t.yaw || 0) * reach;
      const dropZ = t.z - Math.sin(t.yaw || 0) * reach;
      const dh = read(dropX, dropZ) - t.y;
      if (Number.isFinite(dh)) apronDropY = Math.max(-2.5, Math.min(2.5, dh));
    }
    const release = base.adopt(root, 'object', true);
    const os = { root, hullMesh, rig, release, apronDropY, phaseOffset: ((h % 1000) / 1000) };
    t.openShip = os;
    applyOpenShipPhase(t);
    (currentRig ?? light?.())?.invalidate(true);
    return os;
  }

  function detachOpenShip(t) {
    const os = t?.openShip;
    if (!os) return;
    t.openShip = null;
    os.release();
    os.rig.dispose();
    (currentRig ?? light?.())?.invalidate(true);
  }

  function checkSettled() {
    if (!initialSettled && landedState !== 'loading' && pendingFetch.size === 0 && inFlightBatches === 0 && buildQueue.length === 0 && !building) {
      initialSettled = true;
    }
  }

  function tagPlot(t) {
    if (!plots.length || t.kind === 'machine') return;
    const p = t.now?.pos ?? t.row?.state?.pos;
    if (!p) return;
    const found = plots.find((q) => p[0] >= q.rect[0] && p[0] <= q.rect[2] && p[1] >= q.rect[1] && p[1] <= q.rect[3]);
    if (found) t.plot = found.id;
  }

  // ---- rows
  function take(row, now) {
    if (!row?.id) return;
    if (!mine(row)) { if (things.has(row.id)) drop(row.id); return; }
    let t = things.get(row.id);
    const isNew = !t;
    if (!t) {
      t = { id: row.id, row, design_id: row.design_id, name: row.name, owner: row.owner, kind: row.kind, x: NaN, z: NaN, yaw: 0, y: 0, turn: new THREE.Quaternion(), matrix: new THREE.Matrix4(), seated: null, as: null, dist: Infinity, adf1: null, openShip: null };
      things.set(row.id, t);
      version++;
    }
    const designChanged = t.design_id !== row.design_id;
    if (designChanged) {
      detachArticulated(t);
      detachOpenShip(t);
      designOf(t.design_id)?.members.delete(t);
      t.design_id = row.design_id;
      t.as = null;
    }
    t.row = row; t.owner = row.owner; t.kind = row.kind; t.name = row.name;
    // (The state a /things read gives is now's; a row from the stream or a page has its own, and the old reading is dropped.)
    t.now = now?.pos ? now : null;
    t.seated = null;
    tagPlot(t);
    const d = designOf(row.design_id);
    d.members.add(t);
    if ((isNew || designChanged) && d.state === 'ready') {
      lastCam.x = Infinity;
      checkIn = 0;
    }
  }
  function drop(id) {
    const t = things.get(id);
    if (!t) return;
    detachArticulated(t);
    detachOpenShip(t);
    designs.get(t.design_id)?.members.delete(t);
    things.delete(id);
    version++;
  }
  /** Rows of things (machine pages, stream events, /things or /landed answers), whatever their owner: FOUNDER's are left out here. */
  function feed(rows) { for (const r of rows || []) take(r.thing ?? r, r.thing ? r.state : null); }

  // ---- designs and their kits (batched + prioritized: Starships first, then nearest to camera)
  function designPriority(d, design) {
    if (isStarshipName(design?.name)) return -1e9;
    let best = Infinity;
    for (const t of d.members) {
      if (isStarshipName(t.name) || isStarshipName(t.row?.name)) return -1e9;
      const p = Number.isFinite(t.x) ? [t.x, t.z] : (t.now?.pos ?? t.row?.state?.pos);
      if (p && Number.isFinite(camHint.x)) {
        const dist = Math.hypot(p[0] - camHint.x, p[1] - camHint.z);
        if (dist < best) best = dist;
      }
    }
    return best;
  }

  function enqueueBuild(d, design) {
    if (disposed) return;
    buildQueue.push({ d, design });
    drainBuildQueue();
  }

  async function drainBuildQueue() {
    if (building || disposed) return;
    building = true;
    try {
      while (buildQueue.length && !disposed) {
        let bestIdx = 0, bestPrio = Infinity;
        for (let i = 0; i < buildQueue.length; i++) {
          const p = designPriority(buildQueue[i].d, buildQueue[i].design);
          if (p < bestPrio) { bestPrio = p; bestIdx = i; }
        }
        const { d, design } = buildQueue.splice(bestIdx, 1)[0];
        try {
          const adf1 = isAdf1(design);
          const hasMultiLinks = Array.isArray(design?.links) && design.links.length > 1;
          d.isAdf1 = adf1 && (design?.kind === 'vehicle' || design?.kind === 'machine' || hasMultiLinks);
          d.design = d.isAdf1 ? design : null;
          d.machine = design?.kind === 'vehicle' || (d.isAdf1 && design?.kind === 'machine');
          // Only ground-mounted solar arrays (not tall beacons/towers with a small panel on top) get solar clearance and stanchions.
          const solarParts = (design?.parts ?? []).filter((p) => p.type === 'solar_panel');
          const solarArea = solarParts.reduce((s, p) => s + (Array.isArray(p.size) ? p.size[0] * p.size[1] : 0), 0);
          const minPartY = (design?.parts ?? []).reduce((m, p) => Math.min(m, p.pos?.[1] ?? Infinity), Infinity);
          const minSolarY = solarParts.reduce((m, p) => Math.min(m, p.pos?.[1] ?? Infinity), Infinity);
          d.hasSolar = !d.machine && (solarParts.length >= 4 || solarArea >= 20) && (minSolarY - minPartY <= 2.5);
          if (isStarshipName(design?.name)) {
            const ship = await shipKits(design, pause);
            if (ship) { d.kit = ship.closed.lit; d.far = ship.far.lit; d.box = ship.closed.box; d.ship = true; d.shipKits = ship; }
          }
          if (!d.kit && !disposed) {
            const solarStanchions = !d.machine && d.hasSolar;
            const kit = await kitFor(design, pause, { lines: false, solarStanchions }, solarStanchions ? 'landed-solar' : 'landed');
            if (kit) { d.kit = kit.lit; d.far = kit.far?.count ? kit.far : kit.lit; d.box = kit.box; }
          }
          if (d.isAdf1 && !d.box && !disposed) {
            try {
              const probe = buildDesignObject(design);
              d.box = probe.box.isEmpty()
                ? new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5))
                : probe.box.clone();
              disposeDesignObject(probe.group);
            } catch { /* fall through */ }
          }
          if (disposed) return;
          d.state = (d.kit || (d.isAdf1 && d.box)) ? 'ready' : 'none';
          for (const t of d.members) t.seated = null;
          lastCam.x = Infinity;
          checkIn = 0;
        } catch {
          d.state = 'none';
        }
      }
    } finally {
      building = false;
      checkSettled();
    }
  }

  function requeueDesigns(ids, delayMs) {
    if (disposed || !ids.length) return;
    const again = [];
    for (const id of ids) {
      const d = designs.get(id);
      if (!d || d.state !== 'loading') continue;
      d.tries = (d.tries ?? 0) + 1;
      if (d.tries <= 3) again.push(id);
      else d.state = 'none';
    }
    if (!again.length) return;
    const wait = Math.min(30000, Math.max(500, delayMs || 1500));
    setTimeout(() => {
      if (disposed) return;
      for (const id of again) {
        const d = designs.get(id);
        if (d && d.state === 'loading') pendingFetch.add(id);
      }
      if (pendingFetch.size) scheduleDesignBatch();
    }, wait);
  }

  async function fetchSingleDesign(id) {
    const d = designs.get(id);
    if (!d || disposed) return;
    try {
      const res = await fetch(`/api/designs/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(String(res.status));
      const { design } = await res.json();
      if (disposed) return;
      if (design) enqueueBuild(d, design);
      else d.state = 'none';
    } catch {
      d.state = 'none';
    }
  }

  async function fetchDesignChunk(chunk) {
    inFlightBatches++;
    try {
      const url = `/api/designs/batch?ids=${chunk.map(encodeURIComponent).join(',')}`;
      const res = await fetch(url);
      if (disposed) return;
      if (res.status === 404) {
        // Fallback for older servers without /api/designs/batch
        await Promise.all(chunk.map((id) => fetchSingleDesign(id)));
        return;
      }
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers.get('Retry-After')) || 0;
        requeueDesigns(chunk, retryAfter ? retryAfter * 1000 : 2000);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json();
      if (disposed) return;
      const records = body?.designs ?? {};
      const retrySet = new Set(Array.isArray(body?.retry) ? body.retry : []);
      for (const id of chunk) {
        const d = designs.get(id);
        if (!d) continue;
        if (retrySet.has(id)) continue;
        const design = records[id]?.design;
        if (design) enqueueBuild(d, design);
        else d.state = 'none';
      }
      if (retrySet.size) requeueDesigns([...retrySet], 1500);
    } catch {
      requeueDesigns(chunk, 2000);
    } finally {
      inFlightBatches--;
      checkSettled();
    }
  }

  function flushDesignBatch() {
    if (batchTimer !== null) { clearTimeout(batchTimer); batchTimer = null; }
    if (disposed || !pendingFetch.size) return;
    const ids = [...pendingFetch];
    pendingFetch.clear();
    ids.sort((a, b) => designPriority(designs.get(a), null) - designPriority(designs.get(b), null));
    for (let i = 0; i < ids.length; i += DESIGN_BATCH_SIZE) {
      fetchDesignChunk(ids.slice(i, i + DESIGN_BATCH_SIZE));
    }
  }

  function scheduleDesignBatch() {
    if (disposed) return;
    if (pendingFetch.size >= DESIGN_BATCH_SIZE) {
      if (batchTimer !== null) { clearTimeout(batchTimer); batchTimer = null; }
      queueMicrotask(flushDesignBatch);
      return;
    }
    if (batchTimer === null) {
      batchTimer = setTimeout(flushDesignBatch, DESIGN_COALESCE_MS);
    }
  }

  function designOf(id) {
    if (!id) return null;
    let d = designs.get(id);
    if (d) return d;
    d = { state: 'loading', members: new Set(), near: null, farMesh: null, cap: 0, kit: null, far: null, box: null, hasSolar: false, machine: false, ship: false, shipKits: null, openGeo: null, isAdf1: false, design: null };
    designs.set(id, d);
    pendingFetch.add(id);
    scheduleDesignBatch();
    return d;
  }
  function meshes(d) {
    const needNear = !d.isAdf1 && Boolean(d.kit);
    const needFar = Boolean(d.far);
    if (!needNear && !needFar) return;
    const want = Math.max(4, d.members.size);
    if (d.cap >= want) return;
    for (const m of [d.near, d.farMesh]) if (m) { m.release(); m.geometry.dispose(); m.dispose(); }
    d.near = null;
    d.farMesh = null;
    const make = (src, cast) => {
      const im = new THREE.InstancedMesh(soupGeometry(src), undefined, want);
      im.count = 0; im.matrixAutoUpdate = false; im.raycast = noRaycast; im.frustumCulled = false;
      im.release = base.adopt(im, 'object', cast);
      return im;
    };
    if (needNear) d.near = make(d.kit, true);
    if (needFar) d.farMesh = make(d.far, false);
    d.cap = want;
  }

  // ---- standing on the ground
  const read = terrain.heightOnce || terrain.heightAt;
  function seat(t, d, x, z, yaw, cheap) {
    // (A machine near the camera stands on the ground as drawn there, dug or not; far off on the cheap reading. A placement is read once, well.)
    const h = cheap ? terrain.heightApprox : d.machine ? terrain.heightAt : read;
    const { y } = computeSeat(d, x, z, yaw, h, turn);
    t.y = y;
    t.turn.copy(turn);
    t.matrix.compose(at.set(x, t.y, z), turn, one);
  }
  function planCoords(t, now) {
    const row = t.row;
    if (row.kind === 'machine' && row.plan?.length) {
      try { const s = stateAt(row, now); return { x: s.pos[0], z: s.pos[1], yaw: s.heading * D2R }; }
      catch {
        if (!row.state?.pos) return null;
        return { x: row.state.pos[0], z: row.state.pos[1], yaw: (row.state.heading ?? 0) * D2R };
      }
    }
    const p = t.now?.pos ?? row.state?.pos;
    if (!p) return null;
    return { x: p[0], z: p[1], yaw: (t.now?.heading ?? row.state?.heading ?? 0) * D2R };
  }
  /** Where a thing is now: its plan's word for a machine, its standing for a placement. True when it moved. */
  function place(t, d, now, cheap) {
    const c = planCoords(t, now);
    if (!c) return false;
    const { x, z, yaw } = c;
    if (t.seated && Math.abs(t.x - x) < 0.01 && Math.abs(t.z - z) < 0.01 && Math.abs(t.yaw - yaw) < 1e-3 && (cheap || t.seated === 'fine')) return false;
    t.x = x; t.z = z; t.yaw = yaw;
    seat(t, d, x, z, yaw, cheap);
    t.seated = cheap ? 'cheap' : 'fine';
    return true;
  }

  function syncArticulated(t, d, now, nowMs, vp) {
    const art = t.adf1;
    if (!art) return false;
    const grp = art.obj.group;
    if (t.id === hiddenId) {
      if (grp.visible) grp.visible = false;
      return false;
    }
    if (!grp.visible) grp.visible = true;
    if (!art.attached) {
      const m = v3();
      if (m?.attachV3Machine) {
        m.attachV3Machine(t.id, art.obj, art.obj.linkOrder);
        art.attached = true;
      }
    }
    if (vp?.isLive?.(t.id, nowMs)) {
      // Live MuJoCo poses drive every link in site world-space with grp at identity.
      const rp = vp.getRootPos?.(t.id);
      if (rp) { t.x = rp[0]; t.y = rp[1]; t.z = rp[2]; }
      return false;
    }
    if (vp?.hasPose?.(t.id)) {
      // Hibernated after live physics: preserve the final MuJoCo pose unless relocated > 0.75 m.
      const rp = vp.getRootPos?.(t.id);
      const coords = planCoords(t, now);
      if (rp) {
        const drift = coords ? Math.hypot(coords.x - rp[0], coords.z - rp[2]) : 0;
        if (drift <= 0.75) {
          t.x = rp[0]; t.y = rp[1]; t.z = rp[2];
          return false;
        }
      }
      vp.clearPose?.(t.id);
      place(t, d, now, false);
      if (Number.isFinite(t.x) && Number.isFinite(t.z)) {
        grp.position.set(t.x, t.y, t.z);
        grp.quaternion.copy(t.turn);
        grp.scale.set(1, 1, 1);
        return true;
      }
      return false;
    }
    // Parked / plan-driven mode: links stay in FK rest pose; group carries seated world transform.
    const moved = place(t, d, now, false);
    if (Number.isFinite(t.x) && Number.isFinite(t.z)) {
      const needApply = moved
        || Math.abs(grp.position.x - t.x) > 1e-4
        || Math.abs(grp.position.y - t.y) > 1e-4
        || Math.abs(grp.position.z - t.z) > 1e-4
        || grp.quaternion.angleTo(t.turn) > 1e-4;
      if (needApply) {
        grp.position.set(t.x, t.y, t.z);
        grp.quaternion.copy(t.turn);
        grp.scale.set(1, 1, 1);
        return true;
      }
    }
    return false;
  }

  // ---- reads: fast single-request initial colony load, falling back to plot/reactor reads
  (async function loadAllLanded() {
    try {
      const res = await fetch(`/api/sites/${site}/landed`);
      if (disposed) return;
      if (!res.ok) {
        if (res.status === 429 || res.status === 503) backoff(res);
        landedState = 'fallback';
        checkSettled();
        return;
      }
      const body = await res.json();
      if (disposed) return;
      clock(body.time);
      feed(body.things);
      landedLoadedAt = Date.now();
      reactorQueue = [];
      for (const p of plots) {
        if (!plotRead.has(p.id)) plotRead.set(p.id, { at: landedLoadedAt, busy: false });
      }
      landedState = 'done';
      // Flush coalesced design batch promptly once the full colony list arrives.
      if (pendingFetch.size) queueMicrotask(flushDesignBatch);
      checkSettled();
    } catch {
      if (!disposed) { landedState = 'fallback'; checkSettled(); }
    }
  })();

  async function readPlot(plot) {
    const [x0, z0, x1, z1] = plot.rect, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const r = plotRead.get(plot.id) ?? {};
    plotRead.set(plot.id, { ...r, busy: true });
    try {
      const res = await fetch(`/api/sites/${site}/things?x=${Math.round(cx)}&z=${Math.round(cz)}&radius_m=${Math.min(128, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 2))}`);
      if (!res.ok) throw Object.assign(new Error(String(res.status)), { status: res.status, retryAfter: Number(res.headers.get('Retry-After')) || 0 });
      const body = await res.json();
      if (disposed) return [];
      clock(body.time);
      const inside = (body.things ?? []).filter(({ thing, state }) => { const [x, z] = state?.pos ?? thing.state.pos; return x >= x0 && x <= x1 && z >= z0 && z <= z1; });
      // A thing that was on this plot and is not now has gone (sold off it, driven away): the stream or the machine page will say where.
      for (const t of [...things.values()]) if (t.plot === plot.id && !inside.some((r) => r.thing.id === t.id) && t.kind !== 'machine') drop(t.id);
      feed(inside);
      for (const { thing } of inside) { const t = things.get(thing.id); if (t) t.plot = plot.id; }
      plotRead.set(plot.id, { at: Date.now(), busy: false });
      return inside;
    } catch (err) {
      plotRead.set(plot.id, { at: r.at ?? 0, busy: false });
      if (err.status === 429 || err.status === 503) nextRead = performance.now() + Math.min(60000, Math.max(5000, err.retryAfter * 1000));
      throw err;
    }
  }
  function backoff(res) {
    const retryAfter = Number(res?.headers?.get('Retry-After')) || 0;
    nextRead = performance.now() + Math.min(60000, Math.max(5000, retryAfter * 1000));
  }
  async function loadReactorList(cam) {
    reactorBusy = true;
    try {
      let entries = null;
      const res = await fetch(`/api/sites/${site}/reactors`).catch(() => null);
      if (disposed) return;
      if (res?.ok) {
        // A 200 that is not JSON (a proxy's error page) is waited out like any failed read.
        const body = await res.json().catch(() => null);
        if (disposed) return;
        if (body) {
          clock(body.time);
          entries = body.reactors ?? [];
        }
      } else if (res && (res.status === 429 || res.status === 503)) {
        backoff(res);
        return;
      } else {
        // Founder mode has no /reactors book: fall back to the site's landing file.
        const file = await fetch(`/content/landing/${site}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (disposed) return;
        entries = file?.public_reactors?.positions ?? (res ? [] : null);
      }
      if (entries) reactorQueue = reactorQueries(entries, { cam });
      else nextRead = performance.now() + 5000;
    } finally {
      reactorBusy = false;
    }
  }
  async function readReactor(q) {
    reactorBusy = true;
    try {
      const res = await fetch(`/api/sites/${site}/things?x=${q.x}&z=${q.z}&radius_m=${q.radius_m}`).catch(() => null);
      if (disposed) return;
      if (!res) {
        if ((q.tries = (q.tries || 0) + 1) < 3) reactorQueue.push(q);
        nextRead = performance.now() + 5000;
        return;
      }
      if (res.status === 404) { reactorQueue = []; return; }
      if (res.status === 429 || res.status === 503) {
        reactorQueue.unshift(q);
        backoff(res);
        return;
      }
      if (!res.ok) {
        if ((q.tries = (q.tries || 0) + 1) < 3) reactorQueue.push(q);
        return;
      }
      const body = await res.json();
      if (disposed) return;
      clock(body.time);
      feed((body.things ?? []).filter((r) => r.thing.owner?.name === 'PUBLIC'));
    } finally {
      reactorBusy = false;
    }
  }
  function clock(serverTime) { if (Number.isFinite(serverTime)) offset = serverTime - Date.now(); }
  /** Fallback/refresh reads: skipped while initial /landed fetch is in flight; otherwise refreshes stale/changed plots or falls back to plot/reactor reads. */
  function readNext(cam) {
    if (landedState === 'loading') return;
    const now = performance.now();
    if (now < nextRead || document.hidden) return;
    const gap = landedState === 'fallback' ? BURST_GAP_MS : READ_GAP_MS;
    nextRead = now + gap;
    if (!reactorBusy) {
      if (reactorQueue === null) { loadReactorList(cam).catch(() => {}); return; }
      if (reactorQueue.length) {
        let bestIdx = 0, bestDist = Infinity;
        for (let i = 0; i < reactorQueue.length; i++) {
          const d = Math.hypot(reactorQueue[i].x - cam.x, reactorQueue[i].z - cam.z);
          if (d < bestDist) { bestDist = d; bestIdx = i; }
        }
        const [q] = reactorQueue.splice(bestIdx, 1);
        readReactor(q).catch(() => {});
        return;
      }
    }
    let best = null, bestD = LOAD_M;
    for (const p of plots) {
      const r = plotRead.get(p.id);
      if (r?.busy || r && Date.now() - r.at < REREAD_MS) continue;
      const d = Math.hypot((p.rect[0] + p.rect[2]) / 2 - cam.x, (p.rect[1] + p.rect[3]) / 2 - cam.z);
      if (d < bestD) { best = p; bestD = d; }
    }
    if (best) readPlot(best).catch(() => {});
  }

  // ---- each frame
  function update(dt, camera) {
    if (disposed) return;
    const cam = camera.position;
    camHint.copy(cam);
    readNext(cam);
    const now = serverNow();
    const nowMs = performance.now();
    const vp = v3()?.v3Poses ?? null;
    shipAnimTime += Math.min(Math.max(0, dt || 0), 0.1);
    // Machines move by their plans (or live V3 MuJoCo poses): those drawn are put where they are every frame.
    let moved = false, farMoved = false, openShipMoved = false;
    frame++;
    for (const d of designs.values()) {
      if (d.state !== 'ready') continue;
      let wroteNear = false, wroteFar = false;
      for (const t of d.members) {
        if (t.openShip) {
          if (t.id === hiddenId) {
            if (t.openShip.root.visible) t.openShip.root.visible = false;
          } else {
            if (!t.openShip.root.visible) t.openShip.root.visible = true;
            applyOpenShipPhase(t);
            if (landedCranePhase === null && t.dist < 250) openShipMoved = true;
          }
          continue;
        }
        if (t.adf1) {
          if (syncArticulated(t, d, now, nowMs, vp)) moved = true;
          continue;
        }
        if (t.id === hiddenId || t.kind !== 'machine' || !t.as) continue;
        if (t.as === 'near' && d.near) {
          if (place(t, d, now, false)) { d.near.setMatrixAt(t.slot, t.matrix); wroteNear = true; moved = true; }
        } else if (t.as === 'far' && d.farMesh) {
          if (place(t, d, now, true)) { d.farMesh.setMatrixAt(t.slot, t.matrix); wroteFar = true; farMoved = true; }
        }
      }
      if (wroteNear && d.near) d.near.instanceMatrix.needsUpdate = true;
      if (wroteFar && d.farMesh) d.farMesh.instanceMatrix.needsUpdate = true;
    }
    // Shadows follow what moves, as machines.js has them: a few times a second for machines seen close, now and then for the rest.
    if (moved && frame - shadowAt >= 4) { shadowAt = frame; (currentRig ?? light?.())?.invalidate(); }
    else if (farMoved && frame - shadowAt >= 90) { shadowAt = frame; (currentRig ?? light?.())?.invalidate(true); }
    if (openShipMoved && nowMs - lastOpenShipShadowMs >= 250) {
      lastOpenShipShadowMs = nowMs;
      (currentRig ?? light?.())?.invalidate(true);
    }
    // Which are near/articulated and which far: when the camera has moved, and a few times a second.
    checkIn -= dt;
    if (checkIn > 0 && lastCam.distanceToSquared(cam) < 25) return;
    checkIn = CHECK_S;
    lastCam.copy(cam);
    let changed = false;
    const shipDesigns = [];
    for (const d of designs.values()) {
      if (d.state !== 'ready' || !d.members.size) continue;
      meshes(d);
      const list = [];
      for (const t of d.members) {
        if (t.id === hiddenId) {
          if (t.adf1) t.adf1.obj.group.visible = false;
          if (t.openShip) t.openShip.root.visible = false;
          if (t.as !== null) { t.as = null; changed = true; }
          continue;
        }
        const rp = d.isAdf1 ? vp?.getRootPos?.(t.id) : null;
        if (rp && vp?.hasPose?.(t.id)) {
          t.x = rp[0]; t.y = rp[1]; t.z = rp[2];
        } else if (!t.seated || t.kind === 'machine') {
          place(t, d, now, t.kind === 'machine' && t.as !== 'near' && t.as !== 'adf1');
        }
        t.dist = Number.isFinite(t.x) ? Math.hypot(t.x - cam.x, t.y - cam.y, t.z - cam.z) : Infinity;
        list.push(t);
      }
      if (d.isAdf1) {
        list.sort((a, b) => {
          const aLive = vp?.isLive?.(a.id, nowMs) ? 0 : 1;
          const bLive = vp?.isLive?.(b.id, nowMs) ? 0 : 1;
          if (aLive !== bLive) return aLive - bLive;
          return a.dist - b.dist;
        });
        let aCount = 0, f = 0;
        for (const t of list) {
          const isV3Live = Boolean(vp?.isLive?.(t.id, nowMs));
          const as = (isV3Live || (t.dist < ARTICULATED_M * Q && aCount < ARTICULATED_MOST))
            ? 'adf1'
            : (d.farMesh && t.dist < FAR_M * Q && f < FAR_MOST ? 'far' : null);
          if ((as === null) !== (t.as === null)) changed = true;
          t.as = as;
          if (as === 'adf1') {
            aCount++;
            ensureArticulated(t, d);
            syncArticulated(t, d, now, nowMs, vp);
          } else {
            if (t.adf1) detachArticulated(t);
            if (as === 'far' && d.farMesh) {
              if (!t.seated) place(t, d, now, true);
              t.slot = f; d.farMesh.setMatrixAt(f++, t.matrix);
            }
          }
        }
        if (d.near) { d.near.count = 0; d.near.visible = false; }
        if (d.farMesh) {
          d.farMesh.count = f;
          d.farMesh.visible = f > 0;
          d.farMesh.instanceMatrix.needsUpdate = true;
        }
        continue;
      }
      if (d.ship && d.shipKits?.openBase) {
        shipDesigns.push({ d, list });
        continue;
      }
      list.sort((a, b) => a.dist - b.dist);
      let n = 0, f = 0;
      for (const t of list) {
        const as = d.near && t.dist < NEAR_M * Q && n < NEAR_MOST ? 'near' : d.farMesh && t.dist < FAR_M * Q && f < FAR_MOST ? 'far' : null;
        if ((as === null) !== (t.as === null)) changed = true;
        t.as = as;
        if (as === 'near') {
          if (t.kind === 'machine' && t.seated !== 'fine') place(t, d, now, false);
          t.slot = n; d.near.setMatrixAt(n++, t.matrix);
        }
        else if (as === 'far') { t.slot = f; d.farMesh.setMatrixAt(f++, t.matrix); }
      }
      if (d.near) {
        if (d.near.count !== n) (currentRig ?? light?.())?.invalidate(true);
        d.near.count = n;
        d.near.visible = n > 0;
        d.near.instanceMatrix.needsUpdate = true;
      }
      if (d.farMesh) {
        d.farMesh.count = f;
        d.farMesh.visible = f > 0;
        d.farMesh.instanceMatrix.needsUpdate = true;
      }
    }
    if (shipDesigns.length) {
      const candidates = [];
      for (const { d, list } of shipDesigns) {
        for (const t of list) {
          const lim = t.openShip ? OPEN_SHIP_EXIT_M : OPEN_SHIP_ENTER_M;
          if (t.dist < lim) candidates.push({ t, d, score: openShipScore(t) });
        }
      }
      candidates.sort((a, b) => a.score - b.score);
      const openSet = new Set();
      for (let i = 0; i < Math.min(MAX_OPEN_LANDED_SHIPS, candidates.length); i++) {
        openSet.add(candidates[i].t);
      }
      for (const { d, list } of shipDesigns) {
        list.sort((a, b) => a.dist - b.dist);
        let n = 0, f = 0;
        for (const t of list) {
          if (openSet.has(t)) {
            const os = ensureOpenShip(t, d);
            if (os) {
              if ((t.as === null)) changed = true;
              t.as = 'open';
              if (Number.isFinite(t.x) && Number.isFinite(t.z)) {
                os.root.position.set(t.x, t.y, t.z);
                os.root.quaternion.copy(t.turn);
              }
              os.root.visible = true;
              applyOpenShipPhase(t);
              continue;
            }
          }
          if (t.openShip) detachOpenShip(t);
          const as = d.near && t.dist < NEAR_M * Q && n < NEAR_MOST ? 'near' : d.farMesh && t.dist < FAR_M * Q && f < FAR_MOST ? 'far' : null;
          if ((as === null) !== (t.as === null)) changed = true;
          t.as = as;
          if (as === 'near') { t.slot = n; d.near.setMatrixAt(n++, t.matrix); }
          else if (as === 'far') { t.slot = f; d.farMesh.setMatrixAt(f++, t.matrix); }
        }
        if (d.near) {
          if (d.near.count !== n) (currentRig ?? light?.())?.invalidate(true);
          d.near.count = n;
          d.near.visible = n > 0;
          d.near.instanceMatrix.needsUpdate = true;
        }
        if (d.farMesh) {
          d.farMesh.count = f;
          d.farMesh.visible = f > 0;
          d.farMesh.instanceMatrix.needsUpdate = true;
        }
      }
    }
    if (changed) version++;
  }

  // ---- what a tap lands on
  const v = new THREE.Vector3();
  function pick(clientX, clientY, el, camera) {
    const r = el.getBoundingClientRect();
    const vp = v3()?.v3Poses ?? null;
    let best = null, bestD = Infinity;
    for (const t of things.values()) {
      if (!t.as || t.id === hiddenId) continue;
      const d = designs.get(t.design_id), box = d?.box;
      if (!box) continue;
      const mid = vp?.hasPose?.(t.id) ? t.y : (box.min.y + box.max.y) / 2 + t.y - box.min.y;
      v.set(t.x, mid, t.z).project(camera);
      if (v.z > 1) continue;
      const px = (v.x + 1) / 2 * r.width + r.left, py = (1 - v.y) / 2 * r.height + r.top;
      const span = Math.max(box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z);
      const size = span / Math.max(1, t.dist) / Math.tan(camera.fov * D2R / 2) * r.height / 2;
      const dd = Math.hypot(px - clientX, py - clientY);
      if (dd < Math.max(22, size * 0.6) && dd < bestD) { best = t; bestD = dd; }
    }
    return best ? best.id : null;
  }

  // ---- a copy of what machines.js reads: its machine page and its stream
  const tee = {
    get(url) {
      return fetch(url).then((res) => {
        if (res.ok && url.includes('/snapshot')) {
          res.clone().json().then((body) => { if (!disposed) { clock(body.time); feed(body.things); } }).catch(() => {});
        }
        return res;
      });
    },
    streamOf(url) {
      const es = new EventSource(url);
      es.addEventListener('change', (e) => {
        if (disposed) return;
        try {
          const ev = JSON.parse(e.data);
          feed(ev.things);
          if (ev.removed) drop(ev.removed);
          // A change on a plot (a thing sold onto it, a fabricator's new thing): the plot is read again soon.
          for (const row of ev.things ?? []) { const p = plots.find((q) => row.state?.pos && row.state.pos[0] >= q.rect[0] && row.state.pos[0] <= q.rect[2] && row.state.pos[1] >= q.rect[1] && row.state.pos[1] <= q.rect[3]); if (p && row.kind !== 'machine') plotRead.set(p.id, { at: 0, busy: false }); }
        } catch { /* a frame that cannot be read is skipped */ }
      });
      es.addEventListener('clock', (e) => { try { clock(JSON.parse(e.data).time); } catch { /* skipped */ } });
      return es;
    },
  };

  return {
    tee, feed, readPlot, update, pick, setLighting,
    /** Hide a single thing ID from rendering (or pass null/undefined to clear). */
    setHidden(id) {
      const next = id || null;
      if (hiddenId === next) return;
      const prev = hiddenId ? things.get(hiddenId) : null;
      hiddenId = next;
      if (prev?.adf1) prev.adf1.obj.group.visible = true;
      if (prev?.openShip) prev.openShip.root.visible = true;
      const cur = hiddenId ? things.get(hiddenId) : null;
      if (cur?.adf1) cur.adf1.obj.group.visible = false;
      if (cur?.openShip) cur.openShip.root.visible = false;
      lastCam.x = Infinity;
      checkIn = 0;
    },
    /** Freeze all open landed Starship cranes at a deterministic phase in [0, 1], or pass null to resume live cycling. */
    setCranePhase(phaseOrNull) {
      if (disposed) return;
      landedCranePhase = phaseOrNull === null || phaseOrNull === undefined
        ? null
        : ((Number(phaseOrNull) % 1) + 1) % 1;
      for (const t of things.values()) {
        if (t.openShip) applyOpenShipPhase(t);
      }
      (currentRig ?? light?.())?.invalidate(true);
    },
    /** Active open-bay landed Starships with live animated cranes (at most MAX_OPEN_LANDED_SHIPS). */
    openShips() {
      const out = [];
      for (const t of things.values()) {
        if (!t.openShip) continue;
        out.push({
          id: t.id,
          name: t.name,
          pos: [t.x, t.y, t.z],
          rot: t.yaw,
          dist: t.dist,
          phase: t.openShip.rig.state.phase,
          rig: t.openShip.rig,
        });
      }
      return out;
    },
    /** The site's plots (land parcels of kind plot), from the economy's read of the land. */
    setPlots(next) {
      plots = next || [];
      for (const t of things.values()) tagPlot(t);
      if (landedLoadedAt) {
        for (const p of plots) {
          if (!plotRead.has(p.id)) plotRead.set(p.id, { at: landedLoadedAt, busy: false });
        }
      }
    },
    /** Whether a thing is drawn (not only by its post). Changes as the camera moves: see version. */
    drawn: (id) => id === hiddenId || !!things.get(id)?.as,
    /** Every thing known here, as rows with where it stands now (for the economy's names and posts). */
    rows: () => [...things.values()].map((t) => ({ thing: t.row, pos: Number.isFinite(t.x) ? [t.x, t.z] : t.now?.pos ?? t.row.state?.pos, battery_Wh: t.now?.battery_Wh ?? t.row.state?.battery_Wh, drawn: t.id === hiddenId || !!t.as })),
    get version() { return version; },
    /** For checks: how much is drawn. */
    stats() {
      let near = 0, far = 0, articulated = 0, openShips = 0, calls = 0;
      for (const d of designs.values()) { if (d.near?.visible) { calls++; near += d.near.count; } if (d.farMesh?.visible) { calls++; far += d.farMesh.count; } }
      for (const t of things.values()) {
        if (t.adf1?.obj?.group?.visible) articulated++;
        if (t.openShip?.root?.visible) openShips++;
      }
      return { things: things.size, designs: designs.size, near, far, articulated, openShips, calls, plotsRead: [...plotRead.values()].filter((r) => r.at).length };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (batchTimer !== null) { clearTimeout(batchTimer); batchTimer = null; }
      pendingFetch.clear();
      buildQueue.length = 0;
      for (const t of things.values()) {
        detachArticulated(t);
        detachOpenShip(t);
      }
      articulatedGroup.removeFromParent();
      for (const d of designs.values()) {
        for (const m of [d.near, d.farMesh]) if (m) { m.release(); m.geometry.dispose(); m.dispose(); }
        if (d.openGeo) { d.openGeo.dispose(); d.openGeo = null; }
      }
      designs.clear(); things.clear();
    },
  };
}
