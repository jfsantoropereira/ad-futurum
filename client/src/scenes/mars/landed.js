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
import { kitFor, soupGeometry } from './baseKits.js';
import { shipKits } from './baseShip.js';
import { reactorQueries } from './reactorReads.js';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const noRaycast = () => {};
const QUALITY = { full: 1, phone: 0.75 };
const NEAR_M = 420, NEAR_MOST = 24, FAR_M = 3200, FAR_MOST = 200;
const LOAD_M = 2200, READ_GAP_MS = 1500, REREAD_MS = 300000, CHECK_S = 0.25;
const MAX_LEAN = { machine: Math.tan(22 * D2R), building: Math.tan(5 * D2R) };
const SLICE_MS = 4;

/** A pause that hands the frame back once SLICE_MS of work has been done: kits are built without a hitch. */
function slicer() {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < SLICE_MS) return;
    await new Promise((r) => (document.hidden ? setTimeout(r, 0) : requestAnimationFrame(() => r())));
    since = performance.now();
  };
}

export function createLanded({ site, terrain, base, time = () => null, light = () => null }) {
  const Q = QUALITY[terrain.quality] ?? 1;
  const things = new Map();          // id -> thing
  const designs = new Map();         // design_id -> { state: 'loading'|'ready'|'none', kit, far, box, near, farMesh, cap, members: Set }
  const plotRead = new Map();        // plot id -> { at, busy }
  let plots = [], disposed = false, offset = null, reactorQueue = null, reactorBusy = false, nextRead = 0, checkIn = 0, version = 0, shadowAt = 0, frame = 0;
  const pause = slicer();
  const lastCam = new THREE.Vector3(Infinity, 0, 0);
  const at = new THREE.Vector3(), turn = new THREE.Quaternion(), tilt = new THREE.Quaternion(), lean = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1);

  const serverNow = () => time() ?? (offset === null ? Date.now() : Date.now() + offset);
  const mine = (row) => row && row.owner?.name !== 'FOUNDER' && row.site === site && row.deployed !== false;

  // ---- rows
  function take(row, now) {
    if (!row?.id) return;
    if (!mine(row)) { if (things.has(row.id)) drop(row.id); return; }
    let t = things.get(row.id);
    if (!t) {
      t = { id: row.id, row, design_id: row.design_id, name: row.name, owner: row.owner, kind: row.kind, x: NaN, z: NaN, yaw: 0, y: 0, matrix: new THREE.Matrix4(), seated: null, as: null, dist: Infinity };
      things.set(row.id, t);
      version++;
    }
    if (t.design_id !== row.design_id) { designOf(t.design_id)?.members.delete(t); t.design_id = row.design_id; t.as = null; }
    t.row = row; t.owner = row.owner; t.kind = row.kind; t.name = row.name;
    // (The state a /things read gives is now's; a row from the stream or a page has its own, and the old reading is dropped.)
    t.now = now?.pos ? now : null;
    t.seated = null;
    const d = designOf(row.design_id);
    d.members.add(t);
  }
  function drop(id) {
    const t = things.get(id);
    if (!t) return;
    designs.get(t.design_id)?.members.delete(t);
    things.delete(id);
    version++;
  }
  /** Rows of things (machine pages, stream events, /things answers), whatever their owner: FOUNDER's are left out here. */
  function feed(rows) { for (const r of rows || []) take(r.thing ?? r, r.thing ? r.state : null); }

  // ---- designs and their kits
  function designOf(id) {
    if (!id) return null;
    let d = designs.get(id);
    if (d) return d;
    d = { state: 'loading', members: new Set(), near: null, farMesh: null, cap: 0, kit: null, far: null, box: null };
    designs.set(id, d);
    (async () => {
      const res = await fetch(`/api/designs/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(String(res.status));
      const { design } = await res.json();
      if (disposed) return;
      if (design?.name === 'Starship') {
        const ship = await shipKits(design, pause);
        if (ship) { d.kit = ship.closed.lit; d.far = ship.far.lit; d.box = ship.closed.box; d.ship = true; }
      }
      if (!d.kit) {
        const kit = await kitFor(design, pause, { lines: false });
        if (kit) { d.kit = kit.lit; d.far = kit.far?.count ? kit.far : kit.lit; d.box = kit.box; }
      }
      if (disposed) return;
      d.machine = design?.kind === 'vehicle';
      d.state = d.kit ? 'ready' : 'none';
      for (const t of d.members) t.seated = null;
      lastCam.x = Infinity;
    })().catch(() => { d.state = 'none'; });
    return d;
  }
  function meshes(d) {
    const want = Math.max(4, d.members.size);
    if (d.cap >= want) return;
    for (const m of [d.near, d.farMesh]) if (m) { m.release(); m.geometry.dispose(); m.dispose(); }
    const make = (src, cast) => {
      const im = new THREE.InstancedMesh(soupGeometry(src), undefined, want);
      im.count = 0; im.matrixAutoUpdate = false; im.raycast = noRaycast; im.frustumCulled = false;
      im.release = base.adopt(im, 'object', cast);
      return im;
    };
    d.near = make(d.kit, true);
    d.farMesh = make(d.far, false);
    d.cap = want;
  }

  // ---- standing on the ground
  const read = terrain.heightOnce || terrain.heightAt;
  function seat(t, d, x, z, yaw, cheap) {
    // (A machine near the camera stands on the ground as drawn there, dug or not; far off on the cheap reading. A placement is read once, well.)
    const box = d.box, c = Math.cos(yaw), s = Math.sin(yaw), h = cheap ? terrain.heightApprox : d.machine ? terrain.heightAt : read;
    const world = (lx, lz) => [x + lx * c + lz * s, z - lx * s + lz * c];
    const sx = box.max.x - box.min.x, sz = box.max.z - box.min.z, lift = -box.min.y;
    turn.setFromAxisAngle(UP, yaw);
    let y;
    if (d.ship) {
      y = h(x, z);
      for (let k = 0; k < 6; k++) { const a = k * Math.PI / 3; y = Math.min(y, h(x + Math.cos(a) * 5.5, z + Math.sin(a) * 5.5)); }
    } else if (Math.max(sx, sz) < 2.5 && !d.machine) {
      y = h(x, z);
    } else {
      const hx = Math.max(0.3, sx / 2 * 0.86), hz = Math.max(0.3, sz / 2 * 0.86), mx = (box.min.x + box.max.x) / 2, mz = (box.min.z + box.max.z) / 2;
      const g4 = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => { const [wx, wz] = world(mx + i * hx, mz + j * hz); return h(wx, wz); });
      let gx = (g4[1] + g4[2] - g4[0] - g4[3]) / (4 * hx), gz = (g4[2] + g4[3] - g4[0] - g4[1]) / (4 * hz);
      const most = d.machine ? MAX_LEAN.machine : MAX_LEAN.building, g = Math.hypot(gx, gz);
      y = (g4[0] + g4[1] + g4[2] + g4[3]) / 4 - gx * mx - gz * mz;
      if (g > most) { gx *= most / g; gz *= most / g; y = Math.min(...g4) + most * Math.hypot(hx, hz) * 0.5 - gx * mx - gz * mz; }
      else if (!d.machine) { const [wx, wz] = world(mx, mz); y = Math.min(y, h(wx, wz) - gx * mx - gz * mz + 0.02); }
      if (g > 1e-4) turn.multiply(tilt.setFromUnitVectors(UP, lean.set(-gx, 1, -gz).normalize()));
    }
    t.y = y + lift;
    t.matrix.compose(at.set(x, t.y, z), turn, one);
  }
  /** Where a thing is now: its plan's word for a machine, its standing for a placement. True when it moved. */
  function place(t, d, now, cheap) {
    const row = t.row;
    let x, z, yaw;
    if (row.kind === 'machine' && row.plan?.length) {
      try { const s = stateAt(row, now); x = s.pos[0]; z = s.pos[1]; yaw = s.heading * D2R; } catch { x = row.state.pos[0]; z = row.state.pos[1]; yaw = row.state.heading * D2R; }
    } else {
      const p = t.now?.pos ?? row.state?.pos;
      if (!p) return false;
      x = p[0]; z = p[1]; yaw = (t.now?.heading ?? row.state.heading ?? 0) * D2R;
    }
    if (t.seated && Math.abs(t.x - x) < 0.01 && Math.abs(t.z - z) < 0.01 && Math.abs(t.yaw - yaw) < 1e-3 && (cheap || t.seated === 'fine')) return false;
    t.x = x; t.z = z; t.yaw = yaw;
    seat(t, d, x, z, yaw, cheap);
    t.seated = cheap ? 'cheap' : 'fine';
    return true;
  }

  // ---- reads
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
  /** The next reactor or plot to read: public reactors once (nearest first), then the nearest unread or stale plot within LOAD_M. */
  function readNext(cam) {
    const now = performance.now();
    if (now < nextRead || document.hidden) return;
    nextRead = now + READ_GAP_MS;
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
    readNext(cam);
    const now = serverNow();
    // Machines move by their plans: those drawn are put where they are every frame.
    let moved = false, farMoved = false;
    frame++;
    for (const d of designs.values()) {
      if (d.state !== 'ready' || !d.near) continue;
      let wrote = false;
      for (const t of d.members) {
        if (t.kind !== 'machine' || !t.as) continue;
        if (place(t, d, now, t.as === 'far')) {
          (t.as === 'near' ? d.near : d.farMesh).setMatrixAt(t.slot, t.matrix);
          wrote = true;
          if (t.as === 'near') moved = true; else farMoved = true;
        }
      }
      if (wrote) { d.near.instanceMatrix.needsUpdate = true; d.farMesh.instanceMatrix.needsUpdate = true; }
    }
    // Shadows follow what moves, as machines.js has them: a few times a second for machines seen close, now and then for the rest.
    if (moved && frame - shadowAt >= 4) { shadowAt = frame; light()?.invalidate(); }
    else if (farMoved && frame - shadowAt >= 90) { shadowAt = frame; light()?.invalidate(true); }
    // Which are near and which far: when the camera has moved, and a few times a second.
    checkIn -= dt;
    if (checkIn > 0 && lastCam.distanceToSquared(cam) < 25) return;
    checkIn = CHECK_S;
    lastCam.copy(cam);
    let changed = false;
    for (const d of designs.values()) {
      if (d.state !== 'ready' || !d.members.size) continue;
      meshes(d);
      const list = [];
      for (const t of d.members) {
        if (!t.seated || t.kind === 'machine') place(t, d, now, t.kind === 'machine');
        t.dist = Math.hypot(t.x - cam.x, t.y - cam.y, t.z - cam.z);
        list.push(t);
      }
      list.sort((a, b) => a.dist - b.dist);
      let n = 0, f = 0;
      for (const t of list) {
        const as = t.dist < NEAR_M * Q && n < NEAR_MOST ? 'near' : t.dist < FAR_M * Q && f < FAR_MOST ? 'far' : null;
        if ((as === null) !== (t.as === null)) changed = true;
        t.as = as;
        if (as === 'near') { t.slot = n; d.near.setMatrixAt(n++, t.matrix); }
        else if (as === 'far') { t.slot = f; d.farMesh.setMatrixAt(f++, t.matrix); }
      }
      if (d.near.count !== n) light()?.invalidate(true);
      d.near.count = n; d.farMesh.count = f;
      d.near.visible = n > 0; d.farMesh.visible = f > 0;
      d.near.instanceMatrix.needsUpdate = true; d.farMesh.instanceMatrix.needsUpdate = true;
    }
    if (changed) version++;
  }

  // ---- what a tap lands on
  const v = new THREE.Vector3();
  function pick(clientX, clientY, el, camera) {
    const r = el.getBoundingClientRect();
    let best = null, bestD = Infinity;
    for (const t of things.values()) {
      if (!t.as) continue;
      const d = designs.get(t.design_id), box = d?.box;
      if (!box) continue;
      const mid = (box.min.y + box.max.y) / 2 + t.y - box.min.y;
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
    tee, feed, readPlot, update, pick,
    /** The site's plots (land parcels of kind plot), from the economy's read of the land. */
    setPlots(next) { plots = next || []; },
    /** Whether a thing is drawn (not only by its post). Changes as the camera moves: see version. */
    drawn: (id) => !!things.get(id)?.as,
    /** Every thing known here, as rows with where it stands now (for the economy's names and posts). */
    rows: () => [...things.values()].map((t) => ({ thing: t.row, pos: Number.isFinite(t.x) ? [t.x, t.z] : t.now?.pos ?? t.row.state?.pos, battery_Wh: t.now?.battery_Wh ?? t.row.state?.battery_Wh, drawn: !!t.as })),
    get version() { return version; },
    /** For checks: how much is drawn. */
    stats() {
      let near = 0, far = 0, calls = 0;
      for (const d of designs.values()) { if (d.near?.visible) { calls++; near += d.near.count; } if (d.farMesh?.visible) { calls++; far += d.farMesh.count; } }
      return { things: things.size, designs: designs.size, near, far, calls, plotsRead: [...plotRead.values()].filter((r) => r.at).length };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const d of designs.values()) for (const m of [d.near, d.farMesh]) if (m) { m.release(); m.geometry.dispose(); m.dispose(); }
      designs.clear(); things.clear();
    },
  };
}
