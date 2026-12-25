// The founder's machines at a Mars site, drawn where the machine engine says
// they are (docs/WORLD.md).
//
// Following the server. One regional page of machine rows is read
// (snapshot with kind=machine, a kilometre round the place the camera looks
// at) and its stream followed from the page's sequence number and epoch. A
// row holds a plan; where the machine is at any moment is stateAt(row, t) from
// shared/sim, with t the server's clock (the offset to this device's own is
// taken from the snapshot's X-World-Time at the middle of the round trip, and
// kept by the stream's clock frames). Nothing here predicts or eases a
// position: a machine is where its plan puts it, and when it has no plan that
// covers the present it stands where its last one ended.
//
// The page is a kilometre round its middle, a base is three to five across,
// and the server counts what an address asks (docs/API.md, Limits on public
// reads), so the feed is moved as seldom as the picture allows:
//   - While what the camera looks at is inside the page with room round it
//     (more room from far off), nothing is asked: the stream stays open.
//   - When the camera leaves, the page is read once where it is coming to
//     rest (a flight is read ahead of, at the place it is slowing to; a camera
//     that keeps moving, every few seconds). The rows in hand and the open
//     stream are kept until that page has answered.
//   - A stream is opened only once the camera has come to rest in the page,
//     from the page's own sequence number, and never sooner than a few seconds
//     after the last one. Until then the rows in hand are played: a row is a
//     plan, and a machine moves by it whether a stream is open or not.
//   - A stream that is refused (429 on an address shared with other viewers)
//     or lost is not asked for again for a minute, then two, then four; the
//     machine page is read every five or six seconds meanwhile.
//   - A page that is refused is asked for again when the server says
//     (Retry-After), a minute at most, and what is in hand is played on.
//
// One thing is not taken from the plan as it stands: a jump. News can come
// late (a stream that dropped and came back, a server that was away, an engine
// started again), and the plan then has the machine somewhere it was not being
// drawn. A machine in the frame is never moved there at once: it turns to the
// way and drives it, in a hurry, wheels turning, and is back on its plan in a
// few seconds. Out of the frame it is simply put there.
//
// The ground they change. Near a place being looked at closely, the stored
// tiles of a 128 m region are read once and given to the terrain
// (terrain.setTiles); the bites of running plans, from that read and from
// every row the stream brings, are applied at their own times with the
// terrain's own instance of the engine's ground, so a pit or a heap changes
// here by the same rule at the same moment as on the server. Nodes the engine
// has marked graded or paved are drawn as paint on the ground. The last four
// regions read are kept: looking from the quarry to the feed bins and back
// reads nothing again and nothing is put back to bare ground on the way. A
// region kept through a gap in the stream is shown as it was and read again
// when it is next looked at; the fifth region puts back the oldest. Ground is
// read only where the camera has come to rest, and a page of it that the
// server refuses is asked for again after a wait, never at once.
//
// Work lights. By night a machine that is driving or working throws a pool of
// light on the ground ahead of its tool and on the tool itself (the four
// nearest the camera: terrain.setWorkLights, base.setWorkLights), and its
// lamps are drawn large enough to be seen.
//
// With the engine off or on other ground than this client draws (the terrain
// versions differ), every machine stands where the layout parks it and
// nothing is asked again for half a minute. When the engine was being followed
// and is lost (the server away, the stream shut for good), nothing is put back:
// each machine runs out the plan it has and stands where that ends, tool up,
// until the engine answers again. No message is shown. Until the first answer
// (or its failure) the machines are not drawn at all: they are never seen
// leaving a place they were not in.
//
// Cost. A design is cut into a body, a wheel and a tool once (baseKits.js).
// Machines near the camera, ten at most, are drawn from those as instances:
// two or three draw calls a design. All the others are a few boxes each in one
// mesh that is rewritten only where a machine has moved. A machine out of the
// frame is not worked out at all. Lamps and the sinter glow are one more
// instanced mesh, hopper loads one, a carrier's pallet one, dust one.
// An adf/1 vehicle is built once a design (acquireAdf1Template): a dozen of
// the nearest (six on a phone) are drawn link by link on copies sharing its
// buffers, taken from and given back to a pool; out to a few hundred metres
// each design is one instanced mesh of rigid copies, with no shadow or ink;
// beyond that it is a stand-in in the same mesh as everything else's.
import * as THREE from 'three';
import { stateAt } from '@shared/sim/index.js';
import { unpackPlan } from '@shared/sim/state.js';
import { biteBounds, GRADED, PAVED } from '@shared/ground.js';
import { expandParts, computeDesign } from '@shared/design.js';
import { isAdf1 } from '@shared/v3/contract.js';
import { openPoseSocket } from '../../poseSocket.js';
import { disposeDesignObject, acquireAdf1Template, cloneAdf1Instance, releaseAdf1Template } from '../../design/buildMesh.js';
import { buildOutlineHulls } from '../../gfx/light.js';
import { makeKit, soup, soupGeometry } from './baseKits.js';
import { palletKit } from './baseShip.js';
import { palletRun } from './carrierRun.js';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const noRaycast = () => {};
const REGION_M = 1024;                // the machine page and its stream
// The ground round the camera's target that the page must hold: from 320 m looked at closely to 640 m from far off.
const COVER = { least: 320, most: 640, per_dist: 1.25 };
const REST_SPEED = 20;                // m/s of the camera's target: slower is at rest (a machine being followed is)
const REST_S = 0.4;                   // at rest this long before a stream is opened
const LEAD_M = 600;                   // a page is read this far ahead of a moving camera at most
const MOVE_WAIT_S = 3;                // a camera that neither rests nor slows: the page is moved after this long outside it
const ASK_GAP_MS = 1000;              // between two reads of the page
const STREAM_GAP_MS = 4000;           // between two openings of the stream
const STREAM_RETRY_MOST_MS = 300000;
// The server sends a clock frame on opening and every 15 s (server/world-stream.js, STREAM.clock_ms). A stream
// that says nothing for this long is held up on the way (a proxy that buffers it) and is left for polling.
const STREAM_SILENT_MS = 40000;
const BACKOFF_MOST_MS = 60000;        // the longest a refused page is left before it is asked for again
const GROUND_M = 128;                 // the ground region (server /tiles caps radius_m at 128)
const GROUND_FROM_M = 1200;           // the camera this near its target before the ground is read
const GROUND_KEEP = 32;               // regions held at once
const VOXEL_RADIUS_M = Math.min(512, Math.max(GROUND_M, 256)); // voxel chunk fetch radius
const TILE_M = 8;                     // the engine's tiles (shared/ground.js: 32 cells of 0.25 m)
const DETAIL = { reach: 230, most: 10 };
// adf/1 vehicles (effective metres, times the quality): every link drawn and posed inside `near` (a dozen at most,
// six on a phone); one rigid copy in an instanced mesh a design out to `mid`; the shared stand-ins beyond.
// The second number of each is where one already that close lets go of it.
const ADF1_LOD = { nearIn: 55, nearOut: 64, midIn: 250, midOut: 270 };
const ADF1_STAND_MOVE = 0.35;         // m: a far adf/1 stand-in is written again once it has moved this far
const QUALITY = { full: 1, phone: 0.75 };
const RETRY_MS = 30000;
const POLL_MS = 5000;
const STREAM_RETRY_MS = 60000;
const REGION_GRID_M = 128;
const SOIL = [150, 98, 66, 0], GLOW = new THREE.Color('#ff7a2a'), LAMP = new THREE.Color('#ffe2b0'), LAMP_DIM = new THREE.Color('#6b5a4a');
const PAINT = { [GRADED]: [156, 132, 110], [PAVED]: [172, 170, 168] };
// What a machine is doing when its work lights are on.
const BUSY = new Set(['drive', 'dig', 'dump', 'transfer', 'load', 'grade', 'sinter']);
const WORD = { drive: 'DRIVING', dig: 'DIGGING', dump: 'TIPPING', transfer: 'LOADING', load: 'LOADING', grade: 'GRADING', sinter: 'SINTERING', charge: 'CHARGING', wait: 'WAITING', waiting: 'WAITING', paused: 'PAUSED', idle: 'PARKED' };

/** The parts of a design that move by themselves: its tool (a scoop or blade; a paver's sinter head). */
function toolPart(file, part) {
  if (part.type === 'scoop') return true;
  return file === 'paver.json' && part.type === 'box' && part.pos[0] > 2.5 && part.pos[1] < 0.7;
}

// A design as the pieces a working machine is drawn from. Kept between sites.
const sets = new Map();
function kitSet(file, design) {
  if (!sets.has(file)) sets.set(file, (async () => {
    const pause = async () => {};
    const parts = expandParts(design), wheels = parts.map((p, i) => ({ p, i })).filter(({ p }) => p.type === 'wheel');
    const first = wheels[0]?.i ?? -1;
    const body = await makeKit(design, pause, { keep: (p) => p.type !== 'wheel' && !toolPart(file, p), lines: false, far: true });
    const wheel = first >= 0 ? await makeKit(design, pause, { keep: (_p, i) => i === first, lines: false, far: false, hide: false }) : null;
    const tool = parts.some((p) => toolPart(file, p)) ? await makeKit(design, pause, { keep: (p) => toolPart(file, p), lines: false, far: false, hide: false }) : null;
    // (The stand-ins of all the machines are one mesh, written again wherever one moves: kept small.)
    const whole = await makeKit(design, pause, { lines: false, detail: 0.35, farTris: 110 });
    if (!body || !whole) return null;
    const hopper = parts.find((p) => p.type === 'hopper');
    const scoop = parts.find((p) => p.type === 'scoop');
    const head = file === 'paver.json' ? parts.find((p) => toolPart(file, p)) : null;
    const xs = wheels.map(({ p }) => p.pos[0]), zs = wheels.map(({ p }) => Math.abs(p.pos[2]));
    return {
      body, wheel, tool, far: whole.far, box: whole.box, bulbs: whole.bulbs,
      wheels: wheels.map(({ p }) => ({ x: p.pos[0], y: p.pos[1], z: p.pos[2], r: p.radius, w: p.width })),
      hub: first >= 0 ? parts[first] : null,
      axles: wheels.length ? [Math.min(...xs), Math.max(...xs)] : [whole.box.min.x * 0.8, whole.box.max.x * 0.8],
      half: wheels.length ? Math.max(...zs) : (whole.box.max.z - whole.box.min.z) * 0.4,
      hopper: hopper ? { pos: hopper.pos, size: hopper.size ?? [1, 0.5, 1] } : null,
      // Where the blade meets the ground, and where a sinter head heats it.
      blade: scoop ? [scoop.pos[0] + (scoop.depth ?? 0.5), 0, 0] : null,
      head: head ? [head.pos[0], 0.03, 0, (head.size?.[0] ?? 1) / 2, 1.9] : null,
      radius: whole.box.getBoundingSphere(new THREE.Sphere()).radius,
      capacity: computeDesign(design).perf?.battery_Wh ?? 0,
    };
  })().catch(() => null));
  return sets.get(file);
}
/** Lets go of the cut-up designs: for a scene that has been left. */
export function forgetMachines() { sets.clear(); }

function softDot() {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d'), grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255,255,255,0.9)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 32, 32);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Shared by every site, as the base's own are, so that the lighting rig keeps one lit copy of each however often the site changes.
let mats = null;
function shared() {
  return mats ??= {
    bulbMat: new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }),
    dustMat: new THREE.PointsMaterial({ color: new THREE.Color('#c98a5e'), map: softDot(), size: 1.1, transparent: true, opacity: 0.5, depthWrite: false, vertexColors: true, sizeAttenuation: true }),
  };
}

/**
 * Lightweight V3 pose-streaming player for `/ws/v3/poses/:site` (Orchestrator 2).
 *
 * Subscribes to 20 Hz link pose frames (`[px, py, pz, qw, qx, qy, qz]` in site
 * ADF Y-up frame, `design.links[]` order) and smoothly interpolates transforms
 * directly onto `obj.links[linkId]` (from `buildDesignObject(adf1)`) with zero
 * browser physics.
 */
export function createV3PosePlayer({
  site,
  url = null,
  socketOf = (wsUrl) => (typeof WebSocket !== 'undefined' ? openPoseSocket(wsUrl) : null),
  interpWindowMs = 50,
  liveTimeoutMs = 2500,
  eagerConnect = false,
} = {}) {
  const targets = new Map(); // machineId -> { obj, linkOrder, ref: Float32Array | null (the pose last counted as a move) }
  const buffers = new Map(); // machineId -> { prev, next, recvMs, intervalMs, linkIds, status, seq, appliedSeq, settled, moving, rootPos }
  // What apply() hands back: the same object every frame.
  const movedIds = new Set();
  const applied = { liveCount: 0, movedCount: 0, movedIds };
  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();
  const qA = new THREE.Quaternion();
  const qB = new THREE.Quaternion();
  const wp = new THREE.Vector3();
  const wq = new THREE.Quaternion();

  let ws = null;
  let active = false;
  let disposed = false;
  let retryTimer = null;
  let retryMs = 1500;
  let framesReceived = 0;
  let lastFrameMs = 0;

  function resolveUrl() {
    if (url) return url;
    if (typeof window !== 'undefined' && window.location) {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}/ws/v3/poses/${encodeURIComponent(site)}`;
    }
    return `/ws/v3/poses/${encodeURIComponent(site)}`;
  }

  function posesDiffer(prevLinks, nextLinks) {
    if (!Array.isArray(prevLinks) || prevLinks.length !== nextLinks.length) return true;
    for (let i = 0; i < nextLinks.length; i++) {
      const a = prevLinks[i], b = nextLinks[i];
      if (!Array.isArray(a) || !Array.isArray(b) || a.length < 7 || b.length < 7) return true;
      for (let k = 0; k < 7; k++) {
        if (Math.abs(a[k] - b[k]) > 1e-4) return true;
      }
    }
    return false;
  }

  function restoreRestPose(obj) {
    const linksMap = obj?.links;
    if (!linksMap) return;
    for (const linkObj of Object.values(linksMap)) {
      if (!linkObj) continue;
      if (linkObj.userData?.restPos) linkObj.position.copy(linkObj.userData.restPos);
      if (linkObj.userData?.restQuat) linkObj.quaternion.copy(linkObj.userData.restQuat);
    }
    obj.updateDampers?.();
  }

  function rootIndexOf(buf, order, rootLinkId) {
    const id = rootLinkId ?? buf?.rootLinkId ?? null;
    if (id && Array.isArray(order)) {
      const idx = order.indexOf(id);
      if (idx >= 0) return idx;
    }
    return 0;
  }

  function ingestFrame(frame, recvMs = performance.now()) {
    if (!frame || frame.type !== 'pose_frame' || !Array.isArray(frame.machines)) return;
    if (frame.site && site && frame.site !== site) return;
    framesReceived += 1;
    lastFrameMs = recvMs;
    for (const m of frame.machines) {
      if (!m || typeof m.id !== 'string' || !Array.isArray(m.links)) continue;
      const existing = buffers.get(m.id);
      const target = targets.get(m.id);
      const continuous = Boolean(existing && (recvMs - existing.recvMs) <= liveTimeoutMs);
      const dt = continuous ? Math.max(16, Math.min(250, recvMs - existing.recvMs)) : interpWindowMs;
      const prev = continuous ? existing.next : m.links;
      const moving = !continuous || posesDiffer(prev, m.links);
      const linkIds = Array.isArray(m.link_ids) ? m.link_ids : existing?.linkIds ?? null;
      const rootLinkId = target?.rootLinkId ?? existing?.rootLinkId ?? null;
      const rIdx = rootIndexOf({ rootLinkId }, linkIds ?? target?.linkOrder, rootLinkId);
      const rLink = m.links[rIdx] ?? m.links[0];
      const root0 = Array.isArray(rLink) && rLink.length >= 3
        ? [rLink[0], rLink[1], rLink[2]]
        : (existing?.rootPos ?? null);
      buffers.set(m.id, {
        prev,
        next: m.links,
        recvMs,
        intervalMs: dt,
        linkIds,
        rootLinkId,
        status: typeof m.status === 'string' ? m.status : existing?.status ?? null,
        seq: (existing?.seq ?? 0) + 1,
        appliedSeq: 0,
        settled: false,
        moving,
        rootPos: root0,
      });
    }
  }

  // A shadow is worth drawing again once a link has gone this far from where it last counted as moved.
  const SHADOW_MOVE_M = 0.015, SHADOW_TURN = 1.25e-5;      // (1 - |q.q'|: about 0.01 rad)
  const one = { live: false, moved: false, shadowMoved: false };
  function applyOne(machineId, target, nowMs) {
    const buf = buffers.get(machineId);
    const linksMap = target.obj?.links;
    one.live = one.moved = one.shadowMoved = false;
    if (!buf || !linksMap) return one;
    const age = nowMs - buf.recvMs;
    const live = age <= liveTimeoutMs;
    if (!live && buf.settled) return one;

    // MuJoCo streams site world-space ADF Y-up transforms for every link, so the
    // parent group must stay at identity to avoid double-transforming link poses.
    const grp = target.obj?.group;
    if (grp) {
      grp.position.set(0, 0, 0);
      grp.quaternion.identity();
      grp.scale.set(1, 1, 1);
    }

    const alpha = Math.max(0, Math.min(1, age / Math.max(1, buf.intervalMs)));
    const order = buf.linkIds ?? target.linkOrder ?? Object.keys(linksMap);
    const n = Math.min(order.length, buf.next.length);
    if (target.rootLinkId && !buf.rootLinkId) buf.rootLinkId = target.rootLinkId;
    const rootIdx = rootIndexOf(buf, order, target.rootLinkId);
    // (A first pose, or one with another number of links, is a move: the reference is laid down afresh.)
    let shadowMoved = false;
    if (!target.ref || target.ref.length !== n * 7) { target.ref = new Float32Array(n * 7).fill(NaN); shadowMoved = true; }
    const ref = target.ref;
    for (let i = 0; i < n; i++) {
      const linkObj = linksMap[order[i]];
      const b = buf.next[i];
      if (!linkObj || !Array.isArray(b) || b.length < 7) continue;
      const a = (Array.isArray(buf.prev?.[i]) && buf.prev[i].length >= 7) ? buf.prev[i] : b;
      // Contract pose format: [px, py, pz, qw, qx, qy, qz] in ADF Y-up;
      // THREE.Quaternion stores (x, y, z, w).
      pA.set(a[0], a[1], a[2]);
      pB.set(b[0], b[1], b[2]);
      linkObj.position.copy(pA).lerp(pB, alpha);
      qA.set(a[4], a[5], a[6], a[3]).normalize();
      qB.set(b[4], b[5], b[6], b[3]).normalize();
      linkObj.quaternion.copy(qA).slerp(qB, alpha);
      if (i === rootIdx) setRoot(buf, linkObj.position);
      if (!shadowMoved) {
        const p = linkObj.position, q = linkObj.quaternion, k = i * 7;
        if (!(Math.abs(p.x - ref[k]) <= SHADOW_MOVE_M && Math.abs(p.y - ref[k + 1]) <= SHADOW_MOVE_M && Math.abs(p.z - ref[k + 2]) <= SHADOW_MOVE_M
          && 1 - Math.abs(q.x * ref[k + 3] + q.y * ref[k + 4] + q.z * ref[k + 5] + q.w * ref[k + 6]) <= SHADOW_TURN)) shadowMoved = true;
      }
    }
    if (shadowMoved) {
      for (let i = 0; i < n; i++) {
        const linkObj = linksMap[order[i]], k = i * 7;
        if (!linkObj) continue;
        const p = linkObj.position, q = linkObj.quaternion;
        ref[k] = p.x; ref[k + 1] = p.y; ref[k + 2] = p.z; ref[k + 3] = q.x; ref[k + 4] = q.y; ref[k + 5] = q.z; ref[k + 6] = q.w;
      }
    }

    target.obj?.updateDampers?.();
    if (!live && alpha >= 1) buf.settled = true;
    one.live = live;
    one.moved = live && (buf.moving || buf.appliedSeq !== buf.seq);
    one.shadowMoved = shadowMoved;
    buf.appliedSeq = buf.seq;
    return one;
  }

  function setRoot(buf, p) {
    if (buf.rootPos) { buf.rootPos[0] = p.x; buf.rootPos[1] = p.y; buf.rootPos[2] = p.z; }
    else buf.rootPos = [p.x, p.y, p.z];
  }

  /**
   * Poses every attached machine. Returns { liveCount, movedCount, movedIds }:
   * movedIds holds the attached machines whose links moved enough to show in a
   * shadow (1.5 cm, or about 0.01 rad, since they last did). The object and the
   * set are the same each call: read them before the next.
   */
  function apply(nowMs = performance.now()) {
    applied.liveCount = applied.movedCount = 0;
    movedIds.clear();
    if (disposed || targets.size === 0) return applied;
    for (const [machineId, target] of targets) {
      const res = applyOne(machineId, target, nowMs);
      if (res.live) applied.liveCount++;
      if (res.moved) applied.movedCount++;
      if (res.shadowMoved) movedIds.add(machineId);
    }
    return applied;
  }

  /**
   * The root link of a machine as drawn at nowMs, attached or not: into outPos
   * and outQuat. False when there is no pose for it. Allocates nothing.
   */
  function getRootTransform(machineId, nowMs, outPos, outQuat, rootLinkId = null) {
    const buf = buffers.get(machineId);
    if (!buf?.next?.length) return false;
    const target = targets.get(machineId);
    if (rootLinkId && !buf.rootLinkId) buf.rootLinkId = rootLinkId;
    const order = buf.linkIds ?? target?.linkOrder;
    const idx = rootIndexOf(buf, order, rootLinkId ?? target?.rootLinkId);
    const b = buf.next[idx] ?? buf.next[0];
    if (!Array.isArray(b) || b.length < 7) return false;
    const a = (Array.isArray(buf.prev?.[idx]) && buf.prev[idx].length >= 7) ? buf.prev[idx] : b;
    const alpha = Math.max(0, Math.min(1, (nowMs - buf.recvMs) / Math.max(1, buf.intervalMs)));
    outPos.set(a[0], a[1], a[2]).lerp(pB.set(b[0], b[1], b[2]), alpha);
    qA.set(a[4], a[5], a[6], a[3]).normalize();
    qB.set(b[4], b[5], b[6], b[3]).normalize();
    outQuat.copy(qA).slerp(qB, alpha);
    setRoot(buf, outPos);
    return true;
  }

  function isLive(machineId, nowMs = performance.now()) {
    const buf = buffers.get(machineId);
    return Boolean(buf && (nowMs - buf.recvMs) <= liveTimeoutMs);
  }

  function hasPose(machineId) {
    return buffers.has(machineId);
  }

  function clearPose(machineId) {
    buffers.delete(machineId);
    const target = targets.get(machineId);
    if (target?.obj) restoreRestPose(target.obj);
  }

  function getRootPos(machineId, rootLinkId = null) {
    const buf = buffers.get(machineId);
    if (!buf) return null;
    const target = targets.get(machineId);
    const want = rootLinkId ?? target?.rootLinkId ?? buf.rootLinkId ?? null;
    if (want && want !== buf.rootLinkId) {
      buf.rootLinkId = want;
      const order = buf.linkIds ?? target?.linkOrder;
      const idx = rootIndexOf(buf, order, want);
      const rLink = buf.next?.[idx];
      if (Array.isArray(rLink) && rLink.length >= 3) buf.rootPos = [rLink[0], rLink[1], rLink[2]];
    }
    return buf.rootPos ? [...buf.rootPos] : null;
  }

  function getMachineInfo(machineId, nowMs = performance.now()) {
    const target = targets.get(machineId);
    if (!target) return null;
    const buf = buffers.get(machineId);
    const grp = target.obj?.group;
    if (grp) grp.updateMatrixWorld(true);
    const linksMap = target.obj?.links ?? {};
    const order = buf?.linkIds ?? target.linkOrder ?? Object.keys(linksMap);
    const links = {};
    for (const id of order) {
      const linkObj = linksMap[id];
      if (!linkObj) continue;
      linkObj.getWorldPosition(wp);
      linkObj.getWorldQuaternion(wq);
      links[id] = {
        pos: [wp.x, wp.y, wp.z],
        quat: [wq.x, wq.y, wq.z, wq.w],
      };
    }
    return {
      id: machineId,
      attached: true,
      live: isLive(machineId, nowMs),
      hasPose: Boolean(buf),
      status: buf?.status ?? null,
      lastRecvMs: buf?.recvMs ?? null,
      groupPos: grp ? [grp.position.x, grp.position.y, grp.position.z] : [0, 0, 0],
      linkOrder: [...order],
      links,
    };
  }

  function closeSocket() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (ws) {
      const sock = ws;
      ws = null;
      try { sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null; sock.close(); } catch { /* ignore */ }
    }
  }

  function connect() {
    if (!active || disposed || ws) return;
    let sock;
    try {
      sock = socketOf(resolveUrl());
    } catch {
      sock = null;
    }
    if (!sock) return;
    ws = sock;
    sock.onopen = () => { retryMs = 1500; };
    sock.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        ingestFrame(msg, performance.now());
      } catch { /* ignore malformed pose frame */ }
    };
    const scheduleReconnect = () => {
      if (ws === sock) ws = null;
      if (!active || disposed || retryTimer !== null) return;
      const wait = retryMs;
      retryMs = Math.min(30000, retryMs * 2);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, wait);
    };
    sock.onclose = scheduleReconnect;
    sock.onerror = () => { try { sock.close(); } catch { /* ignore */ } };
  }

  return {
    attach(machineId, obj, linkOrder = null, rootLinkId = null) {
      const order = Array.isArray(linkOrder)
        ? [...linkOrder]
        : (Array.isArray(obj?.linkOrder) ? [...obj.linkOrder] : null);
      const resolvedRoot = rootLinkId ?? obj?.rootLinkId ?? order?.[0] ?? null;
      let radius = 4;
      if (obj?.box && !obj.box.isEmpty()) {
        const dx = obj.box.max.x - obj.box.min.x;
        const dy = obj.box.max.y - obj.box.min.y;
        const dz = obj.box.max.z - obj.box.min.z;
        const span = Math.hypot(dx, dy, dz) * 0.5 + 1;
        if (Number.isFinite(span) && span > radius) radius = span;
      }
      const entry = { obj, linkOrder: order, rootLinkId: resolvedRoot, radius, ref: null };
      targets.set(machineId, entry);
      const buf = buffers.get(machineId);
      // (A copy taken from a pool has never been posed: a pose that has settled is put on it once more.)
      if (buf) { buf.settled = false; applyOne(machineId, entry, performance.now()); }
      if (active && !ws) connect();
    },
    /** keepBuffer: stop posing its links but keep its pose, so where it is can still be read (getRootTransform). */
    detach(machineId, { keepBuffer = false } = {}) {
      targets.delete(machineId);
      if (!keepBuffer) buffers.delete(machineId);
    },
    ingestFrame,
    apply,
    isLive,
    hasPose,
    clearPose,
    getRootPos,
    getRootTransform,
    getRadius(machineId) {
      return targets.get(machineId)?.radius ?? 4;
    },
    getRootLinkId(machineId) {
      return targets.get(machineId)?.rootLinkId ?? buffers.get(machineId)?.rootLinkId ?? null;
    },
    getMachineInfo,
    listAttached() {
      return [...targets.keys()];
    },
    start() {
      if (disposed) return;
      active = true;
      if (targets.size > 0 || url || eagerConnect) connect();
    },
    stop() {
      active = false;
      closeSocket();
    },
    dispose() {
      disposed = true;
      active = false;
      closeSocket();
      targets.clear();
      buffers.clear();
    },
    get stats() {
      const nowMs = performance.now();
      let live = 0;
      for (const id of targets.keys()) if (isLive(id, nowMs)) live++;
      return {
        active,
        connected: ws?.readyState === 1,
        attached: targets.size,
        live,
        framesReceived,
        lastFrameMs,
      };
    },
  };
}

/**
 * The machines of one site. `base` is the base they belong to (base.js): it
 * lists them and lends its material. Call start() when the site is on show,
 * update() every frame, stop() when it is left and dispose() when it is dropped.
 */
export function createMachines({
  site,
  terrain,
  base,
  get = (url) => fetch(url),
  streamOf = (url) => new EventSource(url),
  socketOf,
  enableV3Poses = false,
}) {
  const Q = QUALITY[terrain.quality] ?? 1;
  const list = base.machines.map((m, index) => ({
    ...m, index, id: `season0-${site}-machine-${m.key}`, set: null, row: null, known: false, removed: false,
    isAdf1: isAdf1(m.design), adf1: null, tier: null, wantTier: null, rig: null, posed: false, lodDist: Infinity,
    rootPos: new THREE.Vector3(), rootQuat: new THREE.Quaternion(), standAt: new Float64Array(8).fill(NaN),
    lastCast: [NaN, NaN, NaN, 0],
    x: m.pos[0], z: m.pos[1], y: m.y, yaw: m.heading, turn: new THREE.Quaternion().setFromRotationMatrix(m.matrix), matrix: m.matrix.clone(),
    activity: 'idle', load: 0, spin: 0, near: false, drawn: false, seen: false, dirty: true, seatAt: [NaN, NaN], moving: false, tool: 0, carrying: false,
    cargo: base.layout.machines?.find((x) => x.key === m.key)?.cargo ?? null, far0: 0, farN: 0, at: new THREE.Vector3(m.pos[0], m.y, m.pos[1]),
    run: null, legOf: null, planAt: null, stale: true,
  }));
  for (const m of list) if (m.cargo) m.run = palletRun(base.layout.machines.find((x) => x.key === m.key)?.program, m.cargo);
  const byId = new Map(list.map((m) => [m.id, m]));
  // Plans for ALL machines (both player and founder) so player digs apply to terrain even without a founder mesh in byId.
  const knownPlans = new Map();
  const group = new THREE.Group();
  group.name = 'machines';
  const v3Poses = createV3PosePlayer({ site, eagerConnect: enableV3Poses, ...(socketOf ? { socketOf } : {}) });
  const drops = [];                      // what gives back each mesh lent to the base
  let disposed = false, running = false, rig = null, lampsOn = 0, ready = false;

  // ---- what is drawn
  const designs = new Map();             // file -> { set, body, wheel, tool: InstancedMesh, members }
  const geometries = [];
  const adopt = (mesh, role, cast) => { mesh.matrixAutoUpdate = false; mesh.raycast = noRaycast; mesh.frustumCulled = false; drops.push(base.adopt(mesh, role, cast)); return mesh; };
  const instanced = (kit, n) => {
    const g = soupGeometry(kit.lit);
    geometries.push(g);
    const im = new THREE.InstancedMesh(g, undefined, n);
    im.count = 0; im.visible = false;
    return adopt(im, 'object', true);
  };
  let standIns = null, soil = null, pallets = null, bulbs = null, dust = null, paint = null;
  const { bulbMat, dustMat } = shared();
  const DUST = 96, dustPos = new Float32Array(DUST * 3), dustCol = new Float32Array(DUST * 4), dustAge = new Float32Array(DUST).fill(9), dustVel = new Float32Array(DUST * 3);
  let dustNext = 0;

  // ---- adf/1 vehicles: one template a design, a few posed copies near the camera, the rest rigid
  // design key -> { key, template, midLit, far, box, radius, capacity, members, rigs (every copy made), pool (copies not in use), midMesh, midN, hulls }
  const adf1Designs = new Map();
  const ADF1_NEAR_MAX = terrain.quality === 'phone' ? 6 : 12;
  const adf1Key = (m) => m.file || m.design?.name || 'adf1';
  const adf1Cands = [];

  /** Puts a copy in the rig's materials and hangs the design's ink hulls on it (made once a design, shared by every copy). */
  function dressNear(r) {
    if ((r.lit?.rig ?? null) === (rig ?? null)) return;
    if (r.lit) { r.lit.ink?.dispose(); r.lit.undo(true); r.lit = null; }
    if (!rig) return;
    const undo = rig.adopt(r.obj.group, { cast: true });
    const movers = Object.values(r.obj.links).filter(Boolean);
    let ink;
    if (rig.attachOutlineHulls) {
      const t = r.d.template.template;
      r.d.hulls ??= buildOutlineHulls(t.group, { movers: Object.values(t.links).filter(Boolean) });
      ink = rig.attachOutlineHulls(r.obj.group, r.d.hulls, { movers });
    } else ink = rig.outlineObject(r.obj.group, { movers });
    r.lit = { rig, undo, ink };
  }
  function destroyNearRig(r) {
    if (r.lit) { r.lit.ink?.dispose(); r.lit.undo(true); r.lit = null; }
    r.obj.group.removeFromParent();
    disposeDesignObject(r.obj.group);
    const idx = r.d.rigs.indexOf(r);
    if (idx >= 0) r.d.rigs.splice(idx, 1);
    if (r.d.rigs.length === 0 && r.d.hulls) { r.d.hulls.dispose(); r.d.hulls = null; }
  }
  /** Bounds total idle pooled rigs across all designs so traversing many distinct designs does not grow retained rigs unboundedly. */
  function trimAdf1Pools() {
    let idle = 0;
    for (const d of adf1Designs.values()) idle += d.pool.length;
    if (idle <= ADF1_NEAR_MAX) return;
    for (const d of adf1Designs.values()) {
      while (idle > ADF1_NEAR_MAX && d.pool.length > 0) {
        const r = d.pool.shift();
        destroyNearRig(r);
        idle--;
      }
      if (idle <= ADF1_NEAR_MAX) break;
    }
  }
  /** A posed copy for a machine coming close: from its design's pool, or a new one (no new buffers: cloneAdf1Instance). */
  function acquireNear(m) {
    const d = m.adf1;
    let r = d.pool.pop();
    if (!r) {
      const obj = cloneAdf1Instance(d.template);
      obj.group.name = `adf1-${d.key}`;
      group.add(obj.group);
      r = { obj, d, lit: null, owner: null };
      d.rigs.push(r);
      dressNear(r);
    }
    const obj = r.obj;
    // (A copy last posed for another machine: back to its rest pose before it is put anywhere.)
    for (const id of obj.linkOrder) {
      const l = obj.links[id];
      if (!l?.userData.restPos) continue;
      l.position.copy(l.userData.restPos); l.quaternion.copy(l.userData.restQuat);
    }
    obj.group.position.set(0, 0, 0); obj.group.quaternion.identity();
    obj.updateDampers?.();
    obj.group.visible = true;
    r.owner = m; m.rig = r;
    v3Poses.attach(m.id, obj, obj.linkOrder, obj.rootLinkId);
  }
  /** Back to the pool. Its pose is kept, so the rigid copy that takes over stands where it stood. */
  function releaseNear(m, { keepBuffer = true } = {}) {
    const r = m.rig;
    if (!r) return;
    v3Poses.detach(m.id, { keepBuffer });
    r.obj.group.visible = false; r.owner = null; m.rig = null;
    r.d.pool.push(r);
  }
  function midOf(d) {
    if (d.midMesh || !d.midLit) return d.midMesh;
    const g = soupGeometry(d.midLit);
    geometries.push(g);
    const im = new THREE.InstancedMesh(g, undefined, Math.max(1, d.members.length));
    im.count = 0; im.visible = false;
    // (No shadow and no ink: one draw call a design, and nothing in the shadow passes.)
    d.midMesh = adopt(im, 'object', false);
    return im;
  }
  /** Out of the picture (not shown, or out of the frame): no posed copy, no stand-in. */
  function adf1Off(m, { keepBuffer = true } = {}) {
    if (m.rig) releaseNear(m, { keepBuffer });
    if (m.tier !== null && m.set) clearCast(m, MOTION);
    m.tier = null; m.near = false;
    if (m.drawn) writeStandIn(m, false);
  }
  function setTier(m, tier) {
    if (m.tier === tier) return;
    const wasCasting = m.tier === 'near' || m.tier === 'far';
    if (m.tier === 'near') releaseNear(m);
    if (tier === 'near') acquireNear(m);
    m.tier = tier; m.near = tier === 'near';
    // (What casts changes here: a posed copy and a stand-in cast, the rigid middle copy does not.)
    if (tier === 'mid' && wasCasting) clearCast(m, MOTION);
    else castAt(m, MOTION);
  }

  const build = (async () => {
    // One template and one rigid kit (with its stand-in) a design, however many machines are of it.
    const adf1Firsts = new Map();
    for (const m of list) if (m.isAdf1 && m.design && !adf1Firsts.has(adf1Key(m))) adf1Firsts.set(adf1Key(m), m);
    const adf1Build = Promise.all([...adf1Firsts].map(async ([key, m0]) => {
      let template;
      try { template = acquireAdf1Template(m0.design, key); } catch { return; }
      const kit = await makeKit(m0.design, async () => {}, { lines: false, detail: 0.45, far: true, farTris: 110, hide: false }).catch(() => null);
      if (disposed) { releaseAdf1Template(template); return; }
      const box = template.box;
      adf1Designs.set(key, {
        key, template, box, radius: box.getBoundingSphere(new THREE.Sphere()).radius,
        midLit: kit?.lit?.count ? kit.lit : null, far: kit?.far?.count ? kit.far : kit?.lit?.count ? kit.lit : null,
        capacity: computeDesign(m0.design).perf?.battery_Wh ?? 0,
        members: [], rigs: [], pool: [], midMesh: null, midN: 0, hulls: null,
      });
    }));
    const [found] = await Promise.all([Promise.all(list.map((m) => (m.isAdf1 ? null : kitSet(m.file, m.design)))), adf1Build]);
    if (disposed) return;
    let farVerts = 0;
    list.forEach((m, i) => {
      if (m.isAdf1) {
        const d = m.design ? adf1Designs.get(adf1Key(m)) : null;
        if (!d) return;
        m.adf1 = d; d.members.push(m);
        const box = d.box;
        m.set = {
          box, radius: d.radius, far: d.far,
          axles: [Math.min(-0.3, box.min.x * 0.8), Math.max(0.3, box.max.x * 0.8)],
          half: Math.max(0.3, (box.max.z - box.min.z) * 0.4),
          wheels: [], bulbs: [],
          capacity: d.capacity,
        };
        m.far0 = farVerts; m.farN = d.far?.count ?? 0; farVerts += m.farN;
        return;
      }
      m.set = found[i];
      if (!m.set) return;
      let d = designs.get(m.file);
      if (!d) designs.set(m.file, d = { set: m.set, members: [], body: null, wheel: null, tool: null });
      d.members.push(m);
      m.far0 = farVerts; m.farN = m.set.far?.count ?? 0; farVerts += m.farN;
    });
    // Every stand-in in one mesh: a machine's corners are written where it stands, or all to one point while it is drawn in full.
    if (farVerts) {
      const g = new THREE.BufferGeometry();
      const pos = new Float32Array(farVerts * 3), nrm = new Int8Array(farVerts * 3), col = new Uint8Array(farVerts * 4), thin = new Uint8Array(farVerts);
      for (const m of list) if (m.set?.far) { col.set(m.set.far.col, m.far0 * 4); }
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3, true).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute('color', new THREE.BufferAttribute(col, 4, true));
      g.setAttribute('adfThin', new THREE.BufferAttribute(thin, 1, true));
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
      geometries.push(g);
      standIns = adopt(new THREE.Mesh(g), 'object', true);
    }
    // Hopper loads: one box of soil a machine, scaled to what it carries.
    {
      const s = soup();
      s.box([0, 0.5, 0], [0.5, 0.5, 0.5], [[1, 0, 0], [0, 1, 0], [0, 0, 1]], SOIL);
      const g = soupGeometry(s.finish());
      geometries.push(g);
      soil = adopt(new THREE.InstancedMesh(g, undefined, Math.max(1, list.filter((m) => m.set?.hopper).length)), 'object', false);
      soil.count = 0; soil.visible = false;
    }
    if (list.some((m) => m.cargo)) {
      const g = soupGeometry(palletKit()[4].lit);
      geometries.push(g);
      pallets = adopt(new THREE.InstancedMesh(g, undefined, list.filter((m) => m.cargo).length), 'object', true);
      pallets.count = 0; pallets.visible = false;
    }
    {
      const g = new THREE.IcosahedronGeometry(1, 0);
      geometries.push(g);
      const n = list.reduce((sum, m) => sum + (m.set ? m.set.bulbs.length + 1 : 0), 0);
      bulbs = new THREE.InstancedMesh(g, bulbMat, Math.max(1, n));
      bulbs.count = 0; bulbs.matrixAutoUpdate = false; bulbs.raycast = noRaycast; bulbs.frustumCulled = false; bulbs.userData.adfSkip = true;
      group.add(bulbs);
    }
    {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(dustPos, 3).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute('color', new THREE.BufferAttribute(dustCol, 4).setUsage(THREE.DynamicDrawUsage));
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
      geometries.push(g);
      dust = new THREE.Points(g, dustMat);
      dust.visible = false; dust.frustumCulled = false; dust.raycast = noRaycast; dust.userData.adfSkip = true; dust.renderOrder = 4;
      group.add(dust);
    }
    dress();
    ready = true;
  })();

  function dress() {
    if (bulbs) bulbs.material = rig ? rig.lit(bulbMat, 'unlit') : bulbMat;
    if (dust) dust.material = rig ? rig.lit(dustMat, 'points') : dustMat;
    for (const d of adf1Designs.values()) for (const r of d.rigs) dressNear(r);
  }
  function meshesOf(d) {
    if (d.body) return d;
    const n = d.members.length;
    d.body = instanced(d.set.body, n);
    if (d.set.wheel) d.wheel = instanced(d.set.wheel, n * d.set.wheels.length);
    if (d.set.tool) d.tool = instanced(d.set.tool, n);
    return d;
  }

  // ---- where a machine is
  let offset = null, offsetTrip = Infinity;       // server time minus this device's clock
  const serverNow = () => (offset === null ? null : performance.now() + offset);
  const M = new THREE.Matrix4(), T = new THREE.Matrix4(), R = new THREE.Matrix4(), S = new THREE.Matrix4(), q = new THREE.Quaternion(), tilt = new THREE.Quaternion(), v = new THREE.Vector3(), w = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1);
  const frustum = new THREE.Frustum(), sphere = new THREE.Sphere(), view = new THREE.Matrix4();
  // Shadows follow what moves, and only where a map covers it (rig.invalidateAt): at the rig's capped rate for
  // what is seen close, lazily for stand-ins far off. Previous footprints are invalidated too so a teleport or
  // frustum exit never leaves a stale shadow behind.
  const MOTION = { motion: true, lazy: false, y: 0 }, LAZY = { motion: true, lazy: true, y: 0 };
  const posedCast = new Map(); // external attached V3 id -> [x, y, z, r]
  function invalidatePoint(x, y, z, r, how) {
    if (!rig || !Number.isFinite(x) || !Number.isFinite(z)) return;
    if (!rig.invalidateAt) { rig.invalidate(how.lazy); return; }
    how.y = Number.isFinite(y) ? y : 0;
    rig.invalidateAt(x, z, r, how);
  }
  function castAt(m, how, x = m?.x, y = m?.y, z = m?.z, r = (m?.set?.radius ?? 2) + 1) {
    if (!rig) return;
    if (m?.lastCast && Number.isFinite(m.lastCast[0])) {
      const [px, py, pz, pr] = m.lastCast;
      if (Math.hypot(x - px, z - pz) > 0.5) invalidatePoint(px, py, pz, pr, how);
    }
    invalidatePoint(x, y, z, r, how);
    if (m?.lastCast && Number.isFinite(x) && Number.isFinite(z)) {
      m.lastCast[0] = x; m.lastCast[1] = Number.isFinite(y) ? y : 0; m.lastCast[2] = z; m.lastCast[3] = r;
    }
  }
  function clearCast(m, how = MOTION) {
    if (!m?.lastCast) return;
    if (Number.isFinite(m.lastCast[0])) {
      invalidatePoint(m.lastCast[0], m.lastCast[1], m.lastCast[2], m.lastCast[3], how);
      m.lastCast[0] = NaN;
    } else if (Number.isFinite(m.x) && Number.isFinite(m.z)) {
      invalidatePoint(m.x, m.y, m.z, (m.set?.radius ?? 2) + 1, how);
    }
  }

  /** Stands a machine on the ground under its wheels, at (m.x, m.z) heading m.yaw. Near the camera on the ground as it is dug; far off on a cheaper reading. */
  function seat(m, near) {
    const step = near ? 0.04 : 0.6;
    if (Math.abs(m.x - m.seatAt[0]) < step && Math.abs(m.z - m.seatAt[1]) < step && m.seatAt[2] === m.yaw && m.seatAt[3] === near) { m.at.set(m.x, m.y, m.z); return; }
    const read = near ? terrain.heightAt : terrain.heightOnce || terrain.heightAt;
    const c = Math.cos(m.yaw), s = Math.sin(m.yaw), [rear, front] = m.set.axles, half = m.set.half;
    const h = (lx, lz) => read(m.x + lx * c + lz * s, m.z - lx * s + lz * c);
    const fl = h(front, -half), fr = h(front, half), rl = h(rear, -half), rr = h(rear, half);
    const pitch = (fl + fr - rl - rr) / (2 * (front - rear)), roll = (fr + rr - fl - rl) / (4 * half), mid = (front + rear) / 2;
    m.y = (fl + fr + rl + rr) / 4 - pitch * mid;
    q.setFromAxisAngle(UP, m.yaw);
    // The plane through the wheel contacts, in the machine's own frame: +X forward, +Z right.
    tilt.setFromUnitVectors(UP, v.set(-pitch, 1, -roll).normalize());
    m.turn.copy(q).multiply(tilt);
    m.at.set(m.x, m.y, m.z);
    m.matrix.compose(m.at, m.turn, one);
    m.seatAt = [m.x, m.z, m.yaw, near];
    m.dirty = true;
  }

  function writeStandIn(m, show) {
    if (!standIns || !m.farN) return;
    const P = standIns.geometry.attributes.position.array, N = standIns.geometry.attributes.normal.array, src = m.set.far, e = m.matrix.elements;
    const o = m.far0 * 3;
    if (!show) { P.fill(0, o, o + m.farN * 3); m.drawn = false; }
    else {
      for (let i = 0; i < m.farN * 3; i += 3) {
        const x = src.pos[i], y = src.pos[i + 1], z = src.pos[i + 2], a = src.nrm[i], b = src.nrm[i + 1], c = src.nrm[i + 2];
        P[o + i] = e[0] * x + e[4] * y + e[8] * z + e[12]; P[o + i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]; P[o + i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
        N[o + i] = e[0] * a + e[4] * b + e[8] * c; N[o + i + 1] = e[1] * a + e[5] * b + e[9] * c; N[o + i + 2] = e[2] * a + e[6] * b + e[10] * c;
      }
      m.drawn = true;
    }
    standIns.geometry.attributes.position.needsUpdate = true;
    standIns.geometry.attributes.normal.needsUpdate = true;
  }

  // ---- the engine: rows, the stream, the clock
  // decided: the first read has been answered, or has failed. held: there are rows in hand, from the engine now or from before it was lost.
  // fresh: the rows are a page as the server gave it, with nothing lost since (a stream may be opened from its sequence number).
  // busy: a page is being read. askAt, pollAt, checkAt, streamAt: nothing of that kind is asked before then.
  const link = { state: 'off', centre: null, seq: 0, epoch: null, stream: null, reading: 0, busy: false, fresh: false, retryAt: 0, askAt: 0, checkAt: 0, pollAt: 0, streamAt: 0,
    fails: 0, refused: 0, decided: false, held: false, heardAt: 0, opened: false };
  // What has been asked of the server since the site was made (for checks: tools/leftovers/feed.mjs).
  const asked = { pages: 0, streams: 0, refusedPages: 0, refusedStreams: 0, silentStreams: 0, moves: 0 };
  // regions: [{ centre, box, range (of the engine's tiles), live, at }]. live: read since the stream last had a gap, and kept up by it.
  // want: the place whose ground is wanted just now, or null. askAt: no ground is asked for before then.
  const ground = { regions: [], token: 0, pending: [], done: new Set(), loading: false, marks: false, paintAt: 0, want: null, askAt: 0, pollRefreshAt: 0, fails: 0 };
  const groundAsked = { tiles: 0, refusedTiles: 0, voxels: 0 };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const tileKey = (tx, tz) => tx + ':' + tz;
  const inBox = (b, box) => !(b[2] < box[0] || b[0] > box[2] || b[3] < box[1] || b[1] > box[3]);
  const liveAt = (b) => ground.regions.some((r) => r.live && inBox(b, r.box));

  function takeRow(row) {
    if (!row || row.kind !== 'machine') return;
    knownPlans.set(row.id, row);
    if (ground.regions.length && row.plan_seq != null && row.plan?.length) queueBites(row);
    const m = byId.get(row.id);
    if (!m) return;
    m.row = row; m.known = true; m.removed = false; m.dirty = true; m.legOf = null;
  }
  function queueBites(row) {
    let plan;
    try { plan = unpackPlan(row.plan, row.state); } catch { return; }
    for (const s of plan) {
      if (!s.bite) continue;
      if (!liveAt(biteBounds(s.bite))) continue;
      addBite({ ...s.bite, time: s.t1, thing_id: row.id, plan_seq: row.plan_seq });
    }
  }
  function addBite(bite) {
    const key = bite.plan_seq + ':' + bite.time + ':' + bite.x + ':' + bite.z;
    if (ground.done.has(key)) return;
    ground.done.add(key);
    bite.key = key;
    let i = ground.pending.length;
    while (i > 0 && ground.pending[i - 1].time > bite.time) i--;
    ground.pending.splice(i, 0, bite);
  }
  function applyBites(until) {
    let n = 0;
    while (ground.pending.length && ground.pending[0].time <= until && n < 6) {
      const { key: _key, time: _time, thing_id: _id, plan_seq: _seq, ...bite } = ground.pending.shift();
      try {
        terrain.ground.apply(bite);
        terrain.syncVoxelBite?.(bite);
      } catch { /* a bite this ground cannot take is left out */ }
      if (bite.kind === 'grade' || bite.kind === 'pave') ground.marks = true;
      n++;
    }
  }
  function takeEvent(event) {
    if (!(event.seq > link.seq)) return;
    link.seq = event.seq;
    if (event.prev && ground.regions.length) {
      // That plan is over: what it had cut by then stands, the rest never happens.
      const now = serverNow() ?? event.time;
      ground.pending = ground.pending.filter((b) => b.plan_seq !== event.prev.plan_seq || b.time <= event.prev.end);
      applyBites(Math.max(now, event.prev.end));
    }
    for (const row of event.things ?? []) takeRow(row);
    if (Array.isArray(event.voxels) && event.voxels.length) {
      try { terrain.applyVoxelChunks?.(event.voxels); } catch { /* skip malformed voxel delta */ }
    }
    if (event.removed) {
      knownPlans.delete(event.removed);
      const m = byId.get(event.removed);
      if (m) {
        if (m.adf1) adf1Off(m, { keepBuffer: false });
        else clearCast(m, MOTION);
        v3Poses.clearPose(m.id);
        m.posed = false;
        m.row = null; m.known = false; m.removed = true; m.dirty = true;
      } else {
        v3Poses.clearPose(event.removed);
        posedCast.delete(event.removed);
      }
    }
  }

  const closeStream = () => { link.stream?.close(); link.stream = null; };
  function park(wait = RETRY_MS) {
    link.reading++; link.busy = false;
    closeStream();
    link.state = 'parked'; link.retryAt = performance.now() + wait; link.decided = true; link.fresh = false;
    // What was being followed is played out, with what its plans cut and tip on the way: nothing jumps back to where
    // the layout parks it. (When the engine answers again the ground is read again if anything was missed: read().)
    link.held = offset !== null && (list.some((m) => m.known) || knownPlans.size > 0);
    if (link.held) { ground.token++; ground.loading = false; } else dropGround();
  }
  const following = () => link.state === 'live' || link.state === 'polling';
  /** No stream: the machine page is read on a beat instead. */
  function poll(wait = POLL_MS) {
    closeStream();
    link.state = 'polling';
    link.pollAt = performance.now() + wait + Math.random() * 1000;
  }
  /** A machine whose plan ran out long ago and has not been asked after: it has left the page, or an event was missed. */
  const overdue = (m, now) => m.known && m.row.plan?.length && m.row.plan.at(-1).t1 < now - 45000 && m.asked !== m.row.plan_seq;

  /**
   * Reads the machine page round a place. What is in hand, rows and stream, is kept until it has answered; a page of
   * the place already held, read under an open stream, only settles what the stream may have missed.
   */
  async function read(centre) {
    const token = ++link.reading;
    link.busy = true;
    if (!following()) link.state = 'reading';
    centre = centre.map((value) => Math.round(value / REGION_GRID_M) * REGION_GRID_M);
    const rows = [];
    let head = null, after = '', whole = false;
    asked.pages++;
    try {
      for (let page = 0; page < 4; page++) {
        const sent = performance.now();
        const res = await get(`/api/sites/${site}/snapshot?x=${centre[0]}&z=${centre[1]}&radius_m=${REGION_M}&kind=machine${after ? '&after=' + encodeURIComponent(after) : ''}`);
        if (token !== link.reading || disposed) return;
        if (!res.ok) throw Object.assign(new Error(String(res.status)), { status: res.status, retryAfter: Number(res.headers.get('Retry-After')) || 0 });
        const trip = performance.now() - sent;
        const age = Number(res.headers.get('Age')) * 1000;
        const at = Number(res.headers.get('X-World-Time')) + age;
        const body = await res.json();
        if (token !== link.reading || disposed) return;
        // The ground the server's machines stand on must be the ground drawn here.
        if (body.terrain?.version !== terrain.model.version) throw Object.assign(new Error('terrain'), { status: 0, other: true });
        if (at > 0 && trip < offsetTrip) { offsetTrip = trip; offset = at - (sent + trip / 2); }
        else if (offset === null) offset = body.time - (sent + trip / 2);
        head ??= body;
        rows.push(...body.things);
        if (!body.after) { whole = true; break; }
        after = body.after;
      }
    } catch (error) {
      if (token === link.reading) { link.busy = false; failed(error); }
      return;
    }
    const clock = performance.now();
    link.busy = false; link.fails = 0; link.askAt = clock + ASK_GAP_MS;
    const moved = !link.centre || head.center[0] !== link.centre[0] || head.center[1] !== link.centre[1];
    if (link.stream && !moved && head.epoch === link.epoch) {
      // The stream is being followed and is the better word on every machine it tells of. The page settles the rest:
      // a machine that is no longer in it has left, one that was not known has come, and one whose plan ran out long
      // ago is standing there if the page has the same plan for it. A different plan there is one the stream lost.
      const now = serverNow(), by = new Map(rows.map((row) => [row.id, row]));
      let lost = false;
      for (const m of list) {
        if (!m.known) continue;
        const row = by.get(m.id);
        if (!row) { if (whole) { m.known = false; m.row = null; m.dirty = true; } continue; }
        if (overdue(m, now)) { if ((row.plan_seq ?? null) === (m.row.plan_seq ?? null)) m.asked = m.row.plan_seq; else lost = true; }
      }
      if (!lost) {
        if (whole) {
          for (const id of [...knownPlans.keys()]) if (!by.has(id)) knownPlans.delete(id);
        }
        for (const row of rows) {
          if (row.kind !== 'machine') continue;
          const m = byId.get(row.id);
          if (m) {
            if (!m.known) takeRow(row);
          } else {
            const prev = knownPlans.get(row.id);
            if (!prev || (row.plan_seq ?? 0) > (prev.plan_seq ?? 0)) takeRow(row);
          }
        }
        return;
      }
    }
    if (moved) asked.moves++;
    for (const m of list) { m.known = false; m.row = null; m.dirty = true; }
    knownPlans.clear();
    // The ground held is good only if nothing was missed: the same engine, the same page, and no event between the last one heard and this page.
    if (head.epoch !== link.epoch || moved) {
      staleGround();
    } else if (head.seq !== link.seq) {
      if (link.state !== 'polling' || clock >= ground.pollRefreshAt) {
        if (link.state === 'polling') ground.pollRefreshAt = clock + 15000;
        staleGround();
      }
    }
    link.seq = head.seq; link.epoch = head.epoch; link.centre = head.center;
    for (const row of rows) takeRow(row);
    link.decided = true; link.held = true; link.fresh = true;
    if (!running) return;
    // (A stream of the page before, or one that lost an event, is done with. The next is opened when the camera is at rest: update().)
    poll();
  }

  /** A page could not be read. What is in hand is played on, and it is asked for again: when the server says, or on a slowing beat. */
  function failed(error) {
    const clock = performance.now(), refused = error.status === 429 || error.status === 503;
    link.fails++;
    if (refused) asked.refusedPages++;
    // (Retry-After is for a count that fills again within the minute, or a budget that may take far longer: a minute at most.)
    const said = refused ? Math.max(2000, Math.min(BACKOFF_MOST_MS, error.retryAfter * 1000)) : POLL_MS;
    const wait = Math.min(refused ? BACKOFF_MOST_MS : RETRY_MS, Math.max(said, POLL_MS * 1.6 ** (link.fails - 1))) + Math.random() * 1000;
    link.askAt = clock + wait;
    // An open stream still tells of the page it is of: nothing changes but when the page is asked for again.
    if (link.stream) { link.checkAt = clock + wait; return; }
    if (refused) {
      // The server is there and has said when: nothing is decided about the machines on a refusal or two.
      if (link.held) poll(wait - 500);
      else if (link.fails < 3) { link.state = 'parked'; link.retryAt = clock + wait; }
      else park(wait);
    } else if (link.held && !error.other && link.fails < 3) poll(wait - 500);
    // The engine is off, or on other ground, or has been away for some time.
    else park();
  }

  /** Opens the stream of the page in hand, from its sequence number: the server sends what has happened since. */
  function follow() {
    const clock = performance.now();
    link.streamAt = clock + STREAM_GAP_MS;
    link.state = 'live'; link.checkAt = clock + 20000; link.heardAt = clock; link.opened = false;
    asked.streams++;
    let es;
    try {
      es = streamOf(`/api/sites/${site}/events?since=${link.seq}&epoch=${encodeURIComponent(link.epoch)}&x=${link.centre[0]}&z=${link.centre[1]}&radius_m=${REGION_M}`);
    } catch { unfollow(false); return; }
    link.stream = es;
    // (A stream is counted good when it says something, not when it opens: one that opens and stays silent backs off.)
    const mine = () => link.stream === es, heard = () => { link.heardAt = performance.now(); link.refused = 0; };
    es.addEventListener('open', () => { if (mine()) link.opened = true; });
    es.addEventListener('change', (e) => { if (mine()) { heard(); try { takeEvent(JSON.parse(e.data)); } catch { /* a frame that cannot be read is skipped */ } } });
    es.addEventListener('clock', (e) => {
      if (!mine()) return;
      heard();
      try {
        const { time, epoch } = JSON.parse(e.data), est = time - performance.now();
        // A frame is late by its trip, never early: the clock is only ever pulled back to it, or forward when it has fallen far behind.
        if (offset === null || est > offset + 50 || est < offset - 1500) { offset = est; offsetTrip = Infinity; }
        if (epoch !== link.epoch) again();
      } catch { /* skipped */ }
    });
    es.addEventListener('reset', () => { if (mine()) again(); });
    es.onerror = () => { if (mine()) unfollow(link.opened); };
  }
  /**
   * The stream has been refused (it never opened), lost, or has gone silent: the page is read on a beat, and the
   * stream left alone for a while.
   */
  function unfollow(opened, silent = false) {
    if (!opened) { link.refused++; asked.refusedStreams++; }
    else if (silent) { link.refused++; asked.silentStreams++; }
    link.fresh = false;
    // A minute; for one refused again, two, then four, five at most. (Spread, so that viewers a server drops do not all come back at once.)
    link.streamAt = performance.now() + Math.min(STREAM_RETRY_MOST_MS, STREAM_RETRY_MS * 2 ** Math.max(0, link.refused - 1)) + Math.random() * 15000;
    poll(POLL_MS * 0.4);
  }
  /** The server has said the stream cannot go on from where it was (a reset, another engine): the page is read again now. */
  function again() {
    link.fresh = false;
    poll(-1000);
  }

  // ---- the ground near the camera
  // ---- the ground near the camera
  function dropGround() {
    ground.token++;
    ground.pending = []; ground.done.clear(); ground.regions = []; ground.loading = false;
    terrain.clearDig?.();
    terrain.voxels?.clear();
    dropPaint();
  }
  /** The stream had a gap: what is held stays drawn, takes no more bites, and is read again when looked at. */
  function staleGround() {
    ground.token++; ground.loading = false;
    ground.pending = []; ground.done.clear();
    for (const r of ground.regions) r.live = false;
  }
  async function readGround(centre) {
    const token = ++ground.token;
    ground.loading = true;
    const tiles = [];
    let bites = [], after = '';
    // Fetch 3D voxel chunks alongside ground tiles (graceful on 404 or older server).
    const voxPromise = (async () => {
      groundAsked.voxels++;
      try {
        const vres = await get(`/api/sites/${site}/voxels?x=${centre[0]}&z=${centre[1]}&radius_m=${VOXEL_RADIUS_M}`);
        if (vres?.ok) {
          const vbody = await vres.json();
          if (Array.isArray(vbody?.chunks)) return { chunks: vbody.chunks, truncated: !!vbody.truncated };
        }
      } catch { /* optional endpoint or offline: fall back to synced ground tiles */ }
      return null;
    })();
    // A region is some pages (more of them the more of its tiles have changed lately), and they count with the
    // stream's opening against what an address may read in a minute. A page that is refused or lost is asked for
    // again, when the server says or on a slowing beat, and the pages already read are kept: never at once, which
    // from a view that is drawn sixty times a second would use up the minute's count for everyone at that address.
    let page = 0, tries = 0;
    while (page < 24) {
      let res = null, body = null;
      groundAsked.tiles++;
      try {
        res = await get(`/api/sites/${site}/tiles?x=${centre[0]}&z=${centre[1]}&radius_m=${GROUND_M}${after ? '&after=' + after : ''}`);
        if (res.ok) body = await res.json();
      } catch { /* lost: as refused, below */ }
      if (token !== ground.token || disposed) return;
      if (body) {
        tries = 0;
        tiles.push(...body.tiles);
        if (!page) bites = body.bites;
        if (!body.more) break;
        after = body.after; page++;
        continue;
      }
      const refused = res?.status === 429 || res?.status === 503;
      if (refused) groundAsked.refusedTiles++;
      tries++;
      const said = refused ? Math.max(2000, Math.min(BACKOFF_MOST_MS, (Number(res.headers.get('Retry-After')) || 0) * 1000)) : POLL_MS;
      const wait = Math.min(BACKOFF_MOST_MS, Math.max(said, POLL_MS * 1.6 ** (tries - 1))) + Math.random() * 1000;
      // Given up: a request the server will not take as it is, or one refused four times running. Not asked again for a while.
      if (tries > 4 || res && !refused && res.status < 500) { ground.loading = false; ground.askAt = performance.now() + Math.max(wait, RETRY_MS); return; }
      await pause(wait);
      if (token !== ground.token || disposed) return;
      // (The camera has gone to look at other ground meanwhile: that is what is read, as soon as it is asked for.)
      if (!ground.want || Math.hypot(ground.want[0] - centre[0], ground.want[1] - centre[1]) > GROUND_M * 0.6) { ground.loading = false; ground.askAt = performance.now() + ASK_GAP_MS; return; }
    }
    const voxRes = await voxPromise;
    if (token !== ground.token || disposed) return;
    const box = [centre[0] - GROUND_M, centre[1] - GROUND_M, centre[0] + GROUND_M, centre[1] + GROUND_M];
    const voxBox = [centre[0] - VOXEL_RADIUS_M, centre[1] - VOXEL_RADIUS_M, centre[0] + VOXEL_RADIUS_M, centre[1] + VOXEL_RADIUS_M];
    // The engine's tiles this read covers (the server answers for these, dug or not).
    const range = box.map((v) => Math.floor(v / TILE_M));
    const within = (r, tx, tz, pad = 0) => tx >= r.range[0] - pad && tx <= r.range[2] + pad && tz >= r.range[1] - pad && tz <= r.range[3] + pad;
    // A tile a region still kept up already holds is as the server has it, with the bites since: left alone.
    const keptUp = (tx, tz) => ground.regions.some((r) => r.live && within(r, tx, tz));
    const hadStale = ground.regions.some((r) => !r.live);
    // Apply authoritative voxel chunks BEFORE setTiles so authoritative columns skip redundant tile-to-voxel sync.
    if (voxRes) {
      terrain.applyVoxelChunks?.(voxRes.chunks, {
        replaceBox: hadStale && !voxRes.truncated ? voxBox : null,
        forceReplace: hadStale,
      });
    }
    // What a region read before the gap still shows here is put back; then the tiles as the server has them now.
    const old = [];
    if (hadStale) {
      const have = new Set(tiles.map((t) => tileKey(t.tx, t.tz)));
      for (let tx = range[0]; tx <= range[2]; tx++) for (let tz = range[1]; tz <= range[3]; tz++) if (!have.has(tileKey(tx, tz)) && !keptUp(tx, tz)) old.push({ tx, tz });
    }
    if (old.length) terrain.dropTiles(old);
    const fresh = tiles.filter((t) => !keptUp(t.tx, t.tz));
    if (fresh.length) terrain.setTiles(fresh);
    // (A region from before the gap that this one takes the place of is this one now.)
    ground.regions = ground.regions.filter((r) => r.live || Math.hypot(r.centre[0] - centre[0], r.centre[1] - centre[1]) > 16);
    ground.regions.push({ centre, box, range, live: true, at: performance.now() });
    // Evict oldest regions beyond GROUND_KEEP back to the site's own ground, except where other regions overlap.
    while (ground.regions.length > GROUND_KEEP) {
      const out = ground.regions.reduce((a, r) => (r.at < a.at ? r : a));
      ground.regions.splice(ground.regions.indexOf(out), 1);
      const gone = [];
      // (two tiles wider: a bite at the region's edge slumps a little way past it)
      for (let tx = out.range[0] - 2; tx <= out.range[2] + 2; tx++) for (let tz = out.range[1] - 2; tz <= out.range[3] + 2; tz++) if (!ground.regions.some((r) => within(r, tx, tz))) gone.push({ tx, tz });
      terrain.dropTiles(gone);
      terrain.dropVoxelColumns?.(gone);
      ground.pending = ground.pending.filter((bite) => liveAt(biteBounds(bite)));
    }
    for (const bite of bites) if (liveAt(biteBounds(bite))) addBite(bite);
    // Plans the stream or snapshot has brought (for ALL machines: player + founder).
    for (const row of knownPlans.values()) if (row?.plan_seq != null && row.plan?.length) queueBites(row);
    ground.marks = true;
    ground.loading = false;
  }

  // Graded and sintered ground the engine has made, as paint: a strip for each run of marked nodes in a row.
  function dropPaint() {
    if (!paint) return;
    paint.drop(); paint.mesh.geometry.dispose(); paint = null;
  }
  function drawPaint() {
    ground.marks = false;
    const g = terrain.ground, pos = [], col = [], nrm = [], c = terrain.cell;
    for (const tile of g.tileRefs()) {
      let any = false;
      for (const cell of tile.cells.values()) if (cell[4]) { any = true; break; }
      if (!any) continue;
      for (let j = 0; j < 32; j++) {
        let run = -1, kind = 0;
        for (let i = 0; i <= 32; i++) {
          const cell = i < 32 ? tile.cells.get(j * 32 + i) : null;
          // A mark shows while the surface it was made on still stands.
          const k = cell && cell[4] && Math.abs(cell[0] - cell[3]) <= 0.02 ? cell[4] : 0;
          if (k === kind) continue;
          if (kind && run >= 0) {
            const x0 = (tile.tx * 32 + run - 0.5) * c, x1 = (tile.tx * 32 + i - 0.5) * c, z0 = (tile.tz * 32 + j - 0.5) * c, z1 = z0 + c;
            const y = (x, z) => terrain.heightAt(x, z) + 0.025;
            const quad = [x0, y(x0, z0), z0, x0, y(x0, z1), z1, x1, y(x1, z0), z0, x1, y(x1, z0), z0, x0, y(x0, z1), z1, x1, y(x1, z1), z1];
            pos.push(...quad);
            for (let n = 0; n < 6; n++) { nrm.push(0, 127, 0); col.push(...PAINT[kind], 0); }
          }
          run = i; kind = k;
        }
      }
    }
    dropPaint();
    if (!pos.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Int8Array(nrm), 3, true));
    geo.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(col), 4, true));
    geo.setAttribute('adfThin', new THREE.BufferAttribute(new Uint8Array(pos.length / 3), 1, true));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo);
    mesh.matrixAutoUpdate = false; mesh.raycast = noRaycast;
    paint = { mesh, drop: base.adopt(mesh, 'paint', false) };
  }

  /** Whether a carrier has its pallet on: by the stand it is making or driving to, or the leg of its program its plan ends on (palletRun). */
  function loadOf(m, now) {
    if (now === null || !m.known || !m.run) { m.carrying = false; return; }      // (parked where the layout puts it: unloaded)
    if (!m.legOf) { try { m.legOf = unpackPlan(m.row.plan, m.row.state); } catch { m.legOf = []; } }
    const plan = m.legOf, near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 8;
    let i = 0;
    while (i < plan.length && plan[i].t1 <= now) i++;
    // What the plan itself says first: a charge ahead (it is on its way to the banks, unloaded), or a stand of
    // minutes at the ship or in the yard (the pallet goes on, or comes off, half way through it).
    for (let k = i; k < plan.length; k++) {
      const seg = plan[k], at = seg.end?.pos ?? seg.start?.pos;
      if (seg.kind === 'charge') { m.carrying = false; return; }
      if (seg.kind === 'wait' && at && seg.t1 - seg.t0 > 60000 && (near(at, m.cargo.from) || near(at, m.cargo.to))) {
        const ship = near(at, m.cargo.from), here = k === i, past = here && now > (seg.t0 + seg.t1) / 2;
        // (Standing there now, what has been done is not undone by a second stand: on stays on at the ship, off stays off in the yard.)
        m.carrying = ship ? past || here && m.carrying && near([m.x, m.z], m.cargo.from) : !past && !(here && !m.carrying && m.stood);
        m.stood = here;
        return;
      }
    }
    m.stood = false;
    // Then where its drive ends: a place of the way out or of the way back.
    for (let k = i; k < plan.length; k++) {
      const seg = plan[k], at = seg.end?.pos;
      if (seg.legs?.length && at) { const leg = m.run.leg(at, m.set.capacity > 0 && m.battery < m.run.reserve * m.set.capacity); if (leg) { m.carrying = leg > 0; return; } }
    }
    // (A plan that ends where both ways pass: as it was.)
  }

  // ---- every frame
  const lightPool = [], workLights = [];
  let followed = null;
  // How the camera's target is moving, in the scene's own seconds: its speed, how long it has been at rest, how far
  // ahead it will stop if it goes on slowing as it is (Infinity when it is not slowing), how long it has been outside the page.
  // slowing: for how many frames running it has been (one long frame is not a camera slowing). led: the page was last moved ahead of it.
  const motion = { x: NaN, z: NaN, vx: 0, vz: 0, speed: 0, rest: 0, stop: Infinity, slowing: 0, outside: 0, led: false };
  function track(look, dt) {
    if (!(dt > 0) || Number.isNaN(motion.x)) { Object.assign(motion, { x: look.x, z: look.z, vx: 0, vz: 0, speed: 0, stop: 0, slowing: 0 }); return; }
    const vx = (look.x - motion.x) / dt, vz = (look.z - motion.z) / dt, speed = Math.hypot(vx, vz), less = (motion.speed - speed) / dt;
    motion.stop = speed < REST_SPEED ? 0 : less > 1 ? speed * speed / (2 * less) : Infinity;
    motion.slowing = speed >= REST_SPEED && less > 1 ? motion.slowing + 1 : 0;
    motion.rest = speed < REST_SPEED ? motion.rest + dt : 0;
    if (motion.rest > 0) motion.led = false;
    Object.assign(motion, { x: look.x, z: look.z, vx, vz, speed });
  }
  const picks = [];
  const stats = { state: 'off', known: 0, near: 0, far: 0, moving: 0, bites: 0, regions: 0 };

  function update(dt, camera, look) {
    if (disposed) return;
    const clock = performance.now();
    // Apply lightweight V3 streamed link poses every frame (zero browser physics), even while Season 0 kits build.
    const v3Applied = v3Poses.apply(clock);
    if (!ready) {
      castPosed(v3Applied.movedIds);
      return;
    }
    // Where to follow: the place the camera looks at.
    if (running && look) {
      track(look, dt);
      const centre = [look.x, look.z];
      if (link.busy || clock < link.askAt && !following()) { /* a page is on its way, or was refused and is not asked for yet */ }
      else if (link.state === 'off' || link.state === 'parked' && clock > link.retryAt) read(centre);
      else if (link.state === 'live' && link.stream && clock - link.heardAt > STREAM_SILENT_MS) unfollow(link.opened, true);
      else if (following()) {
        // Outside the page: what is looked at, with the room round it that this distance needs, is not all in it.
        const cover = Math.max(COVER.least, Math.min(COVER.most, look.dist * COVER.per_dist));
        const outside = Math.hypot(centre[0] - link.centre[0], centre[1] - link.centre[1]) + cover > REGION_M;
        motion.outside = outside ? motion.outside + dt : 0;
        // The page is moved once in a flight, to where the camera is coming to rest: ahead of it when it has been
        // slowing for a few frames, and where it is when it rests (or has neither rested nor slowed for some seconds).
        // After a move ahead, the next is not till it rests: it is still on its way to the place that page is round.
        const ahead = motion.slowing >= 3 && motion.stop <= LEAD_M && !motion.led;
        if (outside && clock > link.askAt && (motion.rest > 0 || ahead || motion.outside > MOVE_WAIT_S * (motion.led ? 2 : 1))) {
          const lead = motion.speed > 1 ? Math.min(LEAD_M, Number.isFinite(motion.stop) ? motion.stop : motion.speed * 0.3) / motion.speed : 0;
          motion.outside = 0; motion.led = lead > 0;
          read([centre[0] + motion.vx * lead, centre[1] + motion.vz * lead]);
        } else if (link.state === 'polling') {
          if (link.fresh && !outside && motion.rest >= REST_S && clock > link.streamAt) follow();
          // (Not of a page the camera is leaving: the next one is read as soon as it is known where.)
          else if (!outside && clock > link.pollAt && clock > link.askAt) read(link.centre);
        } else if (clock > link.checkAt) {
          // A machine whose plan ran out long ago has left the region, or an event was missed: the page is looked at again (the stream stays).
          const now = serverNow();
          link.checkAt = clock + 20000;
          if (list.some((m) => overdue(m, now))) read(link.centre);
        }
      }
      ground.want = look.dist < GROUND_FROM_M ? [Math.round(look.x / 16) * 16, Math.round(look.z / 16) * 16] : null;
      // (Read where the camera has come to rest, or is going slowly: not every stretch of ground a flight passes over.)
      if (following() && !ground.loading && ground.want && motion.rest >= REST_S && clock > ground.askAt) {
        const snapped = ground.want;
        // The region being looked at: one that is kept up and has this place well inside it, or it is read.
        let held = null;
        for (const r of ground.regions) if (r.live && Math.hypot(snapped[0] - r.centre[0], snapped[1] - r.centre[1]) <= GROUND_M * 0.6) held = r;
        if (held) held.at = clock; else readGround(snapped);
      }
    }
    // (Rows in hand are played by the server's clock whether or not the engine is answering just now.)
    // (Not on the test range, where nothing is followed: there they stand where the layout parks them.)
    const now = running && link.held && offset !== null ? serverNow() : null;
    if (now !== null && ground.regions.length) {
      applyBites(now);
      if (ground.marks && clock > ground.paintAt) { ground.paintAt = clock + 1500; drawPaint(); }
    }

    const p = camera.position;
    const wide = camera.aspect < 1 ? Math.min(72, 52 + (1 - camera.aspect) * 40) : 52;
    const lens = Math.min(1, Math.tan(camera.fov * Math.PI / 360) / Math.tan(wide * Math.PI / 360));
    frustum.setFromProjectionMatrix(view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));

    // Pass 1: where each machine in the frame is, and which few are near.
    picks.length = 0;
    let moving = 0, known = 0;
    const wrap = (a) => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    for (const m of list) {
      if (!m.set) continue;
      let x = m.pos[0], z = m.pos[1], yaw = m.heading, activity = 'idle', load = 0, shown = !m.removed && (link.decided || !running);
      if (now !== null) {
        if (!m.known) shown = false;
        else {
          const s = stateAt(m.row, now);
          x = s.pos[0]; z = s.pos[1]; yaw = s.heading * D2R; activity = m.row.deployed === false ? 'idle' : s.activity; load = s.load_m3; m.battery = s.battery_Wh;
          // (An engine that is not answering gives no more plans: one that has run out is a machine standing, not one waiting to be told.)
          if (link.state === 'parked' && (activity === 'waiting' || activity === 'wait')) activity = 'idle';
          known++;
        }
      }
      // (Live or hibernated physics: the declared root link as drawn this frame, whether a posed copy is attached or not.)
      m.posed = (!m.removed && m.adf1) ? v3Poses.getRootTransform(m.id, clock, m.rootPos, m.rootQuat, m.adf1.template.rootLinkId) : false;
      if (m.posed) {
        if (v3Poses.isLive(m.id, clock)) {
          shown = true;
          x = m.rootPos.x; m.y = m.rootPos.y; z = m.rootPos.z; m.x = x; m.z = z; m.at.copy(m.rootPos);
        } else if (Math.hypot(x - m.rootPos.x, z - m.rootPos.z) > 0.75) {
          // Hibernated, and the plan/layout target moved past the cutoff: release the pose BEFORE easing so travel accumulates cleanly.
          v3Poses.clearPose(m.id);
          m.posed = false;
          m.seatAt[0] = NaN;
        } else {
          // Hibernated within cutoff: hold the last physics root pose without fighting plan easing.
          x = m.rootPos.x; m.y = m.rootPos.y; z = m.rootPos.z; m.x = x; m.z = z; m.at.copy(m.rootPos);
        }
      }
      m.shown = shown;
      if (!shown) {
        if (m.adf1) adf1Off(m);
        else if (m.near || m.drawn) clearCast(m, MOTION);
        if (m.drawn) writeStandIn(m, false);
        m.near = false; m.planAt = null; m.stale = true;
        continue;
      }
      // In the frame where the plan has it, or where it is drawn (it may be on its way from one to the other).
      sphere.center.set(x, m.y + 1.5, z); sphere.radius = m.set.radius + 2;
      m.seen = frustum.intersectsSphere(sphere);
      if (!m.seen && !m.stale && (Math.abs(m.x - x) > 1 || Math.abs(m.z - z) > 1)) { sphere.center.set(m.x, m.y + 1.5, m.z); m.seen = frustum.intersectsSphere(sphere); }
      // What the plan moved it by since the last frame, and how far that leaves it from where it is drawn.
      const step = m.planAt ? Math.hypot(x - m.planAt[0], z - m.planAt[1]) : 0;
      (m.planAt ??= [0, 0])[0] = x; m.planAt[1] = z;
      if (!m.seen && m !== followed) {
        if (m.adf1) adf1Off(m);
        else if (m.near) clearCast(m, MOTION);
        m.moving = step > 1e-4; if (m.moving) moving++; m.x = x; m.z = z; m.activity = activity; m.load = load; m.stale = true;
        continue;
      }
      if (m.stale) { m.x = x; m.z = z; m.yaw = yaw; m.stale = false; m.seatAt[0] = NaN; }
      const gx = x - m.x, gz = z - m.z, gap = Math.hypot(gx, gz), most = 1.6 * dt + 1e-3;
      // The ground it may cover in this frame: the plan's own step, and a hurry when it is behind (never faster than a machine could be believed to go).
      const reach = step + Math.min(30, 3 + 0.6 * gap) * dt;
      let nx = m.x, nz = m.z;
      if (gap > 0.02) {
        // It goes where its plan has it by turning to the way and driving it, forward or backing. A plan turns a machine at once where a leg begins; it is shown
        // swinging round on the spot, and then makes up the ground. It never moves across its wheels.
        // (Which of the two the plan says: it faces the way it is going, or away from it.)
        const way = Math.atan2(-gz, gx);
        let turn = wrap((Math.abs(wrap(way - yaw)) <= Math.PI / 2 ? way : way + Math.PI) - m.yaw);
        // (Within a step of its place the plan's own heading is the one to take: the last of a leg is not steered.)
        if (gap < 0.3) turn = wrap(yaw - m.yaw);
        m.yaw += Math.max(-most, Math.min(most, turn));
        if (Math.abs(turn) < 0.4 || gap < 0.3) { const k = Math.min(1, reach / gap); nx = m.x + gx * k; nz = m.z + gz * k; }
        // (News that came late: it is driving, whatever the plan has it doing by now.)
        if (gap > reach + 0.5) activity = 'drive';
      } else {
        nx = x; nz = z;
        if (activity !== 'drive') m.yaw += Math.max(-most, Math.min(most, wrap(yaw - m.yaw)));
      }
      const moved = Math.hypot(nx - m.x, nz - m.z);
      m.moving = moved > 1e-4;
      if (m.moving) {
        moving++;
        // Wheels turn by the ground covered, forward or back along the heading.
        m.spin += (Math.sign((nx - m.x) * Math.cos(m.yaw) - (nz - m.z) * Math.sin(m.yaw)) || 1) * moved;
      }
      m.x = nx; m.z = nz; m.activity = activity; m.load = load;
      const d = Math.hypot(nx - p.x, m.y - p.y, nz - p.z) * lens;
      if (m.adf1) { m.lodDist = d; adf1Cands.push(m); continue; }
      if (d < DETAIL.reach * Q * (m.near ? 1.12 : 1)) picks.push([d, m]);
      else m.wantNear = false;
    }
    picks.sort((a, b) => a[0] - b[0]);
    picks.forEach(([, m], i) => { m.wantNear = i < DETAIL.most; });
    // adf/1: the nearest few are posed in full (the one being followed first, always), the rest of the middle
    // distance is the rigid copy, and beyond that the stand-in. Demote leaving Near rigs first so same-design
    // handoffs reuse pooled rigs immediately before trimming excess idle pools.
    adf1Cands.sort((a, b) => (a === followed ? -1 : b === followed ? 1 : a.lodDist - b.lodDist));
    let granted = 0;
    for (const m of adf1Cands) {
      const was = m.tier, dd = m.lodDist, d = m.adf1;
      if ((m === followed || dd < (was === 'near' ? ADF1_LOD.nearOut : ADF1_LOD.nearIn) * Q) && granted < ADF1_NEAR_MAX) { m.wantTier = 'near'; granted++; }
      else if (dd < (was === 'near' || was === 'mid' ? ADF1_LOD.midOut : ADF1_LOD.midIn) * Q) m.wantTier = d.midLit ? 'mid' : 'far';
      else m.wantTier = d.far ? 'far' : 'mid';
    }
    for (const m of adf1Cands) if (m.tier === 'near' && m.wantTier !== 'near') setTier(m, m.wantTier);
    for (const m of adf1Cands) if (m.tier !== m.wantTier) setTier(m, m.wantTier);
    adf1Cands.length = 0;
    trimAdf1Pools();

    // Pass 2: seat and draw.
    for (const d of designs.values()) d.n = d.w = d.t = 0;
    for (const d of adf1Designs.values()) d.midN = 0;
    let soils = 0, loads = 0, lamps = 0, lit = 0, dusty = false, near = 0, far = 0, adf1Near = 0, adf1Mid = 0, adf1Far = 0;
    const tint = new THREE.Color();
    for (const m of list) {
      if (!m.set || !m.shown || !m.seen && m !== followed) {
        if (m.set && m.shown && m.near) { m.near = false; m.dirty = true; }
        continue;
      }
      if (m.adf1) {
        drawAdf1(m, clock);
        if (m.tier === 'near') adf1Near++; else if (m.tier === 'mid') adf1Mid++; else if (m.tier === 'far') adf1Far++;
        m.dirty = false;
        continue;
      }
      const wasNear = m.near;
      m.near = !!m.wantNear;
      seat(m, m.near);
      if (m.near) {
        near++;
        if (m.drawn) writeStandIn(m, false);
        const d = meshesOf(designs.get(m.file)), set = m.set;
        d.body.setMatrixAt(d.n++, m.matrix);
        // The tool: down in the ground while it cuts or heats, carried clear otherwise.
        const working = m.activity === 'dig' || m.activity === 'grade' || m.activity === 'sinter';
        m.tool += ((working ? 0 : 1) - m.tool) * Math.min(1, dt * 3);
        if (d.tool) d.tool.setMatrixAt(d.t++, M.copy(m.matrix).multiply(T.makeTranslation(0, (set.head ? 0.1 : 0.3) * m.tool, 0)));
        if (d.wheel) {
          const hub = set.hub;
          for (const wheel of set.wheels) {
            // The one wheel that was cut out, moved to each hub and turned; on the far side it is turned about.
            const flip = Math.sign(wheel.z) !== Math.sign(hub.pos[2]) && wheel.z !== 0;
            M.copy(m.matrix).multiply(T.makeTranslation(wheel.x, wheel.y, wheel.z));
            if (flip) M.multiply(R.makeRotationY(Math.PI));
            M.multiply(R.makeRotationZ((flip ? 1 : -1) * m.spin / wheel.r));
            if (wheel.r !== hub.radius || wheel.w !== hub.width) M.multiply(S.makeScale(wheel.r / hub.radius, wheel.r / hub.radius, wheel.w / hub.width));
            d.wheel.setMatrixAt(d.w++, M.multiply(T.makeTranslation(-hub.pos[0], -hub.pos[1], -hub.pos[2])));
          }
        }
        if (set.hopper && m.load > 0.02) {
          const [sx, sy, sz] = set.hopper.size, f = Math.min(1, m.load / (sx * sy * sz));
          soil.setMatrixAt(soils++, M.copy(m.matrix).multiply(T.makeTranslation(set.hopper.pos[0], set.hopper.pos[1] + 0.04, set.hopper.pos[2])).multiply(S.makeScale(sx * 0.92, Math.max(0.05, sy * f * 1.05), sz * 0.92)));
        }
        if (m.moving) castAt(m, MOTION);
        // Dust where a blade is in the ground, and a little behind a machine driving on soil.
        if (set.blade && (m.activity === 'dig' || m.activity === 'grade') && m.moving) { dusty = true; puff(m, set.blade, 3, dt); }
      } else {
        far++;
        if (!m.drawn || m.dirty || wasNear) { writeStandIn(m, true); castAt(m, LAZY); }
      }
      m.dirty = false;
      // A carrier's pallet: on it from its stand at the ship to its stand in the yard.
      if (m.cargo) {
        loadOf(m, now);
        if (m.carrying && pallets) pallets.setMatrixAt(loads++, M.copy(m.matrix).multiply(T.makeTranslation(-0.3, 1.66, 0)));
      }
      // Its work lights, by night: a pool on the ground ahead of the tool (the nearest few are lit: below).
      if (lampsOn > 0.05 && BUSY.has(m.activity)) {
        const set = m.set, driving = m.activity === 'drive', ahead = (set.blade?.[0] ?? set.head?.[0] ?? set.box.max.x) + (driving ? 4.5 : 2.4);
        v.set(ahead, 0, 0).applyMatrix4(m.matrix);
        const l = lightPool[lit] ??= { x: 0, y: 0, z: 0, range: 0, d: 0 };
        l.x = v.x; l.y = m.y + 2.2; l.z = v.z; l.range = driving ? 7.5 : 6.5; l.d = (v.x - p.x) ** 2 + (v.z - p.z) ** 2;
        lit++;
      }
      // Lamps, and under a paver at work the glow of its head.
      if (bulbs && (m.near || lampsOn > 0.05)) {
        for (const b of m.set.bulbs) {
          v.set(b.x, b.y, b.z).applyMatrix4(m.matrix);
          // (By night a working machine is a point of light from as far as it can be seen, and its lamps are plain to see close to.)
          const busy = BUSY.has(m.activity), r = Math.max(b.r * (1 + (busy ? 1.5 : 0.4) * lampsOn), lampsOn * (busy ? 0.0046 : 0.003) * v.distanceTo(p));
          bulbs.setMatrixAt(lamps, M.makeScale(r, r, r).setPosition(v));
          bulbs.setColorAt(lamps++, tint.copy(LAMP_DIM).lerp(LAMP, (busy ? 0.25 : 0.1) + (busy ? 0.75 : 0.5) * lampsOn));
        }
      }
      if (bulbs && m.set.head && m.activity === 'sinter') {
        const [hx, hy, hz, sx, sz] = m.set.head, pulse = 0.85 + 0.15 * Math.sin(clock * 0.004 + m.index);
        v.set(hx, hy, hz).applyMatrix4(m.matrix);
        // The hot ground shows round the head's edges; from far off it is kept a spark.
        const grow = Math.max(1, 0.004 * v.distanceTo(p));
        bulbs.setMatrixAt(lamps, M.compose(v, m.turn, w.set((sx + 0.55) * grow, 0.07 * grow, (sz + 0.25) * grow)));
        bulbs.setColorAt(lamps++, tint.copy(GLOW).multiplyScalar(pulse));
      }
    }
    for (const d of designs.values()) {
      if (!d.body) continue;
      for (const [mesh, n] of [[d.body, d.n], [d.wheel, d.w], [d.tool, d.t]]) {
        if (!mesh) continue;
        if (mesh.count !== n) mesh.count = n;
        mesh.visible = n > 0;
        if (n) mesh.instanceMatrix.needsUpdate = true;
      }
    }
    for (const d of adf1Designs.values()) {
      const mesh = d.midMesh;
      if (!mesh) continue;
      if (mesh.count !== d.midN) mesh.count = d.midN;
      mesh.visible = d.midN > 0;
      if (d.midN) mesh.instanceMatrix.needsUpdate = true;
    }
    near += adf1Near; far += adf1Mid + adf1Far;
    if (soil) { soil.count = soils; soil.visible = soils > 0; if (soils) soil.instanceMatrix.needsUpdate = true; }
    if (pallets) { pallets.count = loads; pallets.visible = loads > 0; if (loads) pallets.instanceMatrix.needsUpdate = true; }
    if (bulbs) {
      bulbs.count = lamps; bulbs.visible = lamps > 0;
      if (lamps) { bulbs.instanceMatrix.needsUpdate = true; if (bulbs.instanceColor) bulbs.instanceColor.needsUpdate = true; }
    }
    // The four work lights nearest the camera.
    workLights.length = 0;
    if (lit) { lightPool.length = lit; lightPool.sort((a, b) => a.d - b.d); for (let i = 0; i < Math.min(4, lit); i++) workLights.push(lightPool[i]); }
    stepDust(dt, dusty);
    // Posed copies (these machines', and any other attached here) that moved enough to show in a shadow.
    castPosed(v3Applied.movedIds);
    Object.assign(stats, { state: link.state, known, near, far, moving, adf1Near, adf1Mid, adf1Far, bites: ground.pending.length, regions: ground.regions.length, ...asked, ...groundAsked });
  }

  function castPosed(ids) {
    if (!rig || !ids.size) return;
    for (const id of ids) {
      const m = byId.get(id);
      const rp = v3Poses.getRootPos(id, m?.adf1?.template?.rootLinkId ?? null);
      if (!rp) continue;
      if (m) {
        castAt(m, MOTION, rp[0], rp[1], rp[2], m.set ? m.set.radius + 1 : v3Poses.getRadius(id));
      } else {
        const r = v3Poses.getRadius(id);
        const prev = posedCast.get(id);
        if (prev && Math.hypot(rp[0] - prev[0], rp[2] - prev[2]) > 0.5) {
          invalidatePoint(prev[0], prev[1], prev[2], prev[3], MOTION);
        }
        invalidatePoint(rp[0], rp[1], rp[2], r, MOTION);
        if (prev) { prev[0] = rp[0]; prev[1] = rp[1]; prev[2] = rp[2]; prev[3] = r; }
        else posedCast.set(id, [rp[0], rp[1], rp[2], r]);
      }
    }
  }

  /**
   * Where an adf/1 machine is drawn, in its tier. Posed (live or hibernated physics): the declared root link as
   * streamed, the rigid copies at M_root * rootRestInvMatrix. Otherwise seated on the ground as the layout or its
   * plan has it, lifted by its lowest point: the posed copy, the rigid one and the stand-in all stand at the same place.
   */
  function drawAdf1(m) {
    const d = m.adf1;
    if (m.posed) {
      m.x = m.rootPos.x; m.y = m.rootPos.y; m.z = m.rootPos.z; m.at.copy(m.rootPos);
      m.matrix.compose(m.rootPos, m.rootQuat, one).multiply(d.template.rootRestInvMatrix);
    } else {
      seat(m, m.tier === 'near');
      const lift = Number.isFinite(m.set.box?.min?.y) ? -m.set.box.min.y : 0;
      m.matrix.compose(w.set(m.at.x, m.at.y + lift, m.at.z), m.turn, one);
    }
    if (m.tier === 'near') {
      // (Posed, the links are placed in the world and the group stays put: createV3PosePlayer.)
      if (!m.posed && m.rig) { const g = m.rig.obj.group; m.matrix.decompose(g.position, g.quaternion, g.scale); }
      if (m.drawn) writeStandIn(m, false);
      if (m.moving && !m.posed) castAt(m, MOTION);
    } else if (m.tier === 'mid') {
      if (m.drawn) writeStandIn(m, false);
      const mesh = midOf(d);
      if (mesh) mesh.setMatrixAt(d.midN++, m.matrix);
    } else if (m.tier === 'far') {
      // (Written again only when it has moved or turned—yaw, pitch, or roll—enough to see: the stand-ins are one buffer for every machine.)
      const e = m.matrix.elements, a = m.standAt;
      if (!m.drawn
        || Math.hypot(e[12] - a[0], e[13] - a[1], e[14] - a[2]) > ADF1_STAND_MOVE
        || Math.abs(e[0] - a[3]) + Math.abs(e[2] - a[4]) + Math.abs(e[4] - a[5]) + Math.abs(e[5] - a[6]) + Math.abs(e[6] - a[7]) > 0.05) {
        const first = !m.drawn;
        writeStandIn(m, true);
        a[0] = e[12]; a[1] = e[13]; a[2] = e[14]; a[3] = e[0]; a[4] = e[2]; a[5] = e[4]; a[6] = e[5]; a[7] = e[6];
        if (!first) castAt(m, LAZY);
      }
    }
  }

  function puff(m, at, n, dt) {
    if (Math.random() > dt * 30) return;
    for (let k = 0; k < n; k++) {
      const i = dustNext++ % DUST;
      v.set(at[0] + (Math.random() - 0.5) * 0.6, 0.15, (Math.random() - 0.5) * (m.set.half * 2)).applyMatrix4(m.matrix);
      dustPos[i * 3] = v.x; dustPos[i * 3 + 1] = v.y; dustPos[i * 3 + 2] = v.z;
      dustVel[i * 3] = (Math.random() - 0.5) * 0.5; dustVel[i * 3 + 1] = 0.35 + Math.random() * 0.5; dustVel[i * 3 + 2] = (Math.random() - 0.5) * 0.5;
      dustAge[i] = 0;
    }
  }
  function stepDust(dt, any) {
    if (!dust) return;
    let alive = 0;
    for (let i = 0; i < DUST; i++) {
      const age = (dustAge[i] += dt), life = 2.4;
      if (age > life) { dustCol[i * 4 + 3] = 0; continue; }
      alive++;
      for (let k = 0; k < 3; k++) dustPos[i * 3 + k] += dustVel[i * 3 + k] * dt;
      dustVel[i * 3 + 1] -= 0.25 * dt;             // (thin air: it hangs, and falls slowly)
      dustCol[i * 4] = dustCol[i * 4 + 1] = dustCol[i * 4 + 2] = 1;
      dustCol[i * 4 + 3] = Math.sin(Math.PI * Math.min(1, age / life)) * 0.8;
    }
    dust.visible = alive > 0 || any;
    if (dust.visible) { dust.geometry.attributes.position.needsUpdate = true; dust.geometry.attributes.color.needsUpdate = true; }
  }

  return {
    group, stats, list, v3Poses,
    get ready() { return ready; }, built: build,
    /** Attach an articulated `adf/1` object (`{ group, links }` from `buildDesignObject`) to `/ws/v3/poses/:site`. */
    attachV3Machine(id, obj, linkOrder = null, rootLinkId = null) {
      if (obj?.group && !obj.group.parent) group.add(obj.group);
      v3Poses.attach(id, obj, linkOrder ?? obj?.linkOrder ?? null, rootLinkId ?? obj?.rootLinkId ?? null);
      if (running) v3Poses.start();
    },
    /** Detach a V3 pose-streamed machine. */
    detachV3Machine(id, obj = null, opts = {}) {
      const prev = posedCast.get(id);
      if (prev) {
        invalidatePoint(prev[0], prev[1], prev[2], prev[3], MOTION);
        posedCast.delete(id);
      }
      v3Poses.detach(id, opts);
      if (obj?.group?.parent === group) group.remove(obj.group);
    },
    /** The site is on show: follow its machines. */
    start() {
      if (disposed) return;
      running = true;
      if (enableV3Poses || v3Poses.stats.attached > 0) v3Poses.start();
    },
    /** The site has been left: the stream is closed and nothing more is asked. The machines stay where they were. */
    stop() {
      running = false;
      v3Poses.stop();
      link.reading++; link.busy = false; closeStream(); link.state = 'off'; link.fresh = false; link.fails = 0;
      motion.x = NaN; motion.rest = 0; motion.outside = 0; motion.led = false;
      ground.token++; ground.loading = false;
      followed = null;
      for (const m of list) m.stale = true;          // (on coming back each is put where it then is: nobody saw the way)
    },
    update,
    setLighting(next) { rig = next; dress(); },
    setLight(on) { lampsOn = on; },
    /** The work lights of the machines nearest the camera, by night: [{ x, y, z, range }], four at most, made new every update. */
    workLights,
    /** The ground held from the engine is gone (the test range has put the site's own back): read it again when it is looked at. */
    forgetGround() { ground.token++; ground.loading = false; ground.pending = []; ground.done.clear(); ground.regions = []; dropPaint(); },
    /** The engine's epoch the rows in hand belong to (for checks). */
    get epoch() { return link.epoch; },
    /** The server's time now as this device reckons it, or null while the machines are parked. */
    time: () => (following() ? serverNow() : null),
    /** The middle of the machines at work within r metres of a place (driving, digging, loading, grading, sintering there), or null. */
    crewAt(x, z, r) {
      let n = 0, sx = 0, sz = 0;
      for (const m of list) if (m.shown && m.known && BUSY.has(m.activity) && Math.hypot(m.x - x, m.z - z) < r) { n++; sx += m.x; sz += m.z; }
      return n ? [sx / n, sz / n] : null;
    },
    /** The working machine under a point of the screen (x, y from -1 to 1), or null. */
    pick(ndc, camera) {
      let best = null, bestD = Infinity;
      for (const m of list) {
        if (!m.set || !m.shown || !m.seen) continue;
        v.copy(m.at).setY(m.y + 1.2).project(camera);
        if (v.z > 1) continue;
        // Within a thumb's width of it on the screen, or within its own size if that is larger.
        const d = Math.hypot((v.x - ndc.x) * camera.aspect, v.y - ndc.y), size = m.set.radius / Math.max(1, m.at.distanceTo(camera.position)) / Math.tan(camera.fov * Math.PI / 360);
        if (d < Math.max(0.07, size) && d < bestD) { best = m; bestD = d; }
      }
      return best && following() && best.known ? best : null;
    },
    /** Keep a machine in the frame as it works: the returned function gives where it is and what it is doing. */
    follow(m) {
      followed = m;
      return m ? () => (m.shown ? { x: m.x, z: m.z, label: [m.name.toUpperCase().split(' ')[0], WORD[m.activity] ?? ''] } : null) : null;
    },
    dispose() {
      if (disposed) return;
      disposed = true; running = false;
      v3Poses.dispose();
      posedCast.clear();
      link.reading++; closeStream();
      ground.token++;
      dropPaint();
      for (const d of adf1Designs.values()) {
        for (const r of d.rigs) {
          if (r.lit) { r.lit.ink?.dispose(); r.lit.undo(true); r.lit = null; }
          r.obj.group.removeFromParent(); disposeDesignObject(r.obj.group);
        }
        d.rigs.length = 0; d.pool.length = 0;
        d.hulls?.dispose(); d.hulls = null;
        d.midMesh?.dispose(); d.midMesh = null;
        releaseAdf1Template(d.template);
      }
      adf1Designs.clear();
      for (const m of list) { m.rig = null; m.adf1 = null; }
      for (const drop of drops) drop();
      drops.length = 0;
      for (const d of designs.values()) for (const mesh of [d.body, d.wheel, d.tool]) mesh?.dispose();
      soil?.dispose(); pallets?.dispose(); bulbs?.dispose();
      for (const g of geometries) g.dispose();
      geometries.length = 0;
      group.clear(); designs.clear(); list.length = 0; byId.clear(); knownPlans.clear();
    },
  };
}
