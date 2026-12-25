// Interactive Web UI "Proving Ground" scene (#/proving and #/proving/<designId>).
// Reuses 100% Stage 1 Mars visuals (surface.js, voxels.js, rocks.js, sky.js,
// MARS_AC lighting rig) and streams live 20 Hz MuJoCo poses + SDF edits or
// replays headless proof traces on the 64 m x 64 m Mars proving course.
import * as THREE from 'three';
import './proving.css';
import { createSky, SKY_LOOK_GLSL } from '../mars/sky.js';
import { createLighting } from '../../gfx/light.js';
import { MARS_AC } from '../../gfx/looks.js';
import { openPoseSocket } from '../../poseSocket.js';
import { buildDesignObject, disposeDesignObject } from '../../design/buildMesh.js';
import { createProvingTerrain, normalizeZones } from './terrain.js';

const STICK_RADIUS = 39;
const CTRL_HZ = 25;
const CTRL_INTERVAL_MS = 1000 / CTRL_HZ;
const GROUND_TONE = new THREE.Color('#d08a5e');

// Crisp Mars daylight (38 deg elevation) so moguls, ramps, boulders, and SDF banks read clearly.
const SUN_ELEV_DEG = 38;
const SUN_AZ_DEG = 228;
const SUN_STATE = (() => {
  const el = SUN_ELEV_DEG * Math.PI / 180;
  const az = SUN_AZ_DEG * Math.PI / 180;
  return {
    dir: [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)],
    elevation: SUN_ELEV_DEG,
    ltst: 14.2,
    Ls: 110,
  };
})();

const ZONE_BUTTONS = [
  { key: 'pad', label: 'PAD', apiDefault: 'settle_pad', match: /settle|pad|start/i, fallback: [0, 0] },
  { key: 'moguls', label: 'MOGULS', apiDefault: 'boulders_moguls', match: /mogul|boulder|rock/i, fallback: [7, 0] },
  { key: 'ramp15', label: '15°', apiDefault: 'ramp_15', match: /ramp_15|slope_15|15/i, fallback: [-9, -6] },
  { key: 'ramp25', label: '25°', apiDefault: 'ramp_25', match: /ramp_25|slope_25|25/i, fallback: [-9, 6] },
  { key: 'dig', label: 'DIG', apiDefault: 'regolith_bank', match: /regolith_bank|dig|ice_bank|bank/i, fallback: [-4, 13] },
];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function wsUrlFor(path) {
  if (!path) return null;
  if (/^wss?:\/\//i.test(path)) return path;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const clean = path.startsWith('/') ? path : '/' + path;
  return `${proto}//${location.host}${clean}`;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function resolveZoneSpecs(terrainZones, courseZones) {
  const source = [
    ...(courseZones ? normalizeZones(courseZones) : []),
    ...(terrainZones || []),
  ];

  return ZONE_BUTTONS.map((btn) => {
    const found = source.find((z) => btn.match.test(String(z.id || z.name || '')));
    const spawn = Array.isArray(found?.spawn)
      ? [Number(found.spawn[0]) || 0, Number(found.spawn[1]) || 0]
      : btn.fallback;
    return {
      key: btn.key,
      apiZone: String(found?.id || btn.apiDefault),
      label: btn.label,
      spawn,
      heading: Number.isFinite(found?.heading) ? found.heading : 0,
    };
  });
}

function formatCheckLabel(key) {
  const k = String(key || '').toUpperCase();
  if (k.includes('SETTLE')) return 'SETTLE';
  if (k.includes('MOGUL') || k.includes('BOULDER')) return 'MOGULS';
  if (k.includes('SLOPE') || k.includes('HANDLING') || k.includes('RAMP')) return 'SLOPES';
  if (k.includes('DIG') || k.includes('BANK') || k.includes('EXCAV')) return 'DIG';
  return k.replace(/_/g, ' ').slice(0, 10);
}

function formatStageLabel(stage) {
  const s = String(stage || '').toLowerCase();
  if (s.includes('settle')) return 'SETTLE';
  if (s.includes('boulder') || s.includes('mogul')) return 'MOGULS';
  if (s.includes('ramp_15')) return '15° RAMP';
  if (s.includes('ramp_25')) return '25° RAMP';
  if (s.includes('turn')) return 'HANDLING';
  if (s.includes('regolith')) return 'DIG REGOLITH';
  if (s.includes('ice')) return 'DIG ICE';
  if (s.includes('dig')) return 'DIG';
  return 'REPLAY';
}

function designHasArm(design) {
  if (!design || typeof design !== 'object') return false;
  if (Array.isArray(design.components) && design.components.some((c) => c?.type === 'scoop_edge' || c?.type === 'drill' || c?.type === 'dozer_blade')) {
    return true;
  }
  if (Array.isArray(design.joints) && design.joints.some((j) => /boom|stick|bucket|scoop|arm/i.test(String(j?.id || '')))) {
    return true;
  }
  return false;
}

export async function create(ctx) {
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2('#e8c39b', 1 / 32000);
  const camera = new THREE.PerspectiveCamera(48, 1, 0.2, 12000);

  const sky = createSky();
  scene.add(sky.group);
  sky.group.traverse((o) => { if (o.isGroup) o.renderOrder = -10; });

  const rig = createLighting({ hazeGLSL: SKY_LOOK_GLSL, hazeUniforms: sky.uniforms });
  rig.setLook(MARS_AC);
  sky.setLighting(rig);

  ctx.progress(0.25);
  let terrain = createProvingTerrain({ renderer: ctx.renderer, skyUniforms: sky.uniforms });
  scene.add(terrain.group);
  terrain.setLighting(rig);
  rig.setGround((x, z) => terrain.heightAt(x, z));

  ctx.progress(0.65);

  let zoneSpecs = resolveZoneSpecs(terrain.zones, null);
  let activeZoneKey = zoneSpecs[0]?.key || 'pad';

  // ---- state
  let entered = false;
  let disposed = false;
  let navToken = 0;
  let vehicles = [];
  let selectedId = null;
  let selectedMeta = null;
  let selectedDesign = null;
  let pickerOpen = true;
  let mode = 'idle'; // 'idle' | 'live' | 'replay' | 'proving'
  let provingBusy = false;

  // Live MuJoCo session state
  let liveSession = null; // { bubble_id, site, machine_id, design_id, link_ids, ws_pose_path, ws_ctrl_path }
  let poseWs = null;
  let ctrlWs = null;
  let ctrlTimer = 0;
  let lastCtrlZero = true;

  // Vehicle 3D representation
  let vehicleObj = null; // buildDesignObject result
  let vehicleLit = null; // { undo, ink }
  let vehicleRadius = 2.0;
  const vehicleAnchor = new THREE.Vector3(0, 0, 0);
  let vehicleHeading = 0;
  let hasVehiclePose = false;

  // 20 Hz pose interpolation buffer
  let poseBuf = null; // { prev, next, recvMs, intervalMs, linkIds, status, telemetry }
  let latestTelemetry = null;
  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();
  const qA = new THREE.Quaternion();
  const qB = new THREE.Quaternion();
  const tmpFwd = new THREE.Vector3();

  // Proof & replay state
  let currentProof = null;
  let replayTime = 0;
  let replayPaused = false;
  let layoutRaf = 0;

  // Camera state (follow + pointer drag orbit + zoom)
  const cam = {
    tx: 0, ty: 1.0, tz: 0,
    yaw: 2.35, pitch: 0.34, dist: 16,
    targetTx: 0, targetTy: 1.0, targetTz: 0,
    followOffsetYaw: 0.25,
    userOrbited: false,
  };
  const lookFocus = new THREE.Vector3();

  // Input state
  let inputAbort = null;
  const keys = new Set();
  const pointers = new Map();
  const touchState = { dig: 0, brake: 0, arm: 0, scoop: 0 };

  // ---- minimal hairline UI (only what ctx.hud.set cannot show)
  const uiRoot = ctx.ui;
  const colEl = el('div', 'pg-col');
  const zonesEl = el('div', 'pg-zones');
  const listEl = el('div', 'pg-list');
  colEl.append(zonesEl, listEl);

  const telemEl = el('div', 'pg-telem');
  const wheelsEl = el('div', 'pg-wheels');
  const proofEl = el('div', 'pg-proof');
  const replayBarEl = el('div', 'pg-replay');
  replayBarEl.hidden = true;
  const replayPlayBtn = el('button', 'btn quiet pg-replay-btn', 'PAUSE');
  replayPlayBtn.type = 'button';
  replayPlayBtn.onclick = () => {
    replayPaused = !replayPaused;
    replayPlayBtn.textContent = replayPaused ? 'PLAY' : 'PAUSE';
  };
  const replayScrubEl = el('input', 'pg-scrub');
  replayScrubEl.type = 'range';
  replayScrubEl.min = '0';
  replayScrubEl.max = '0';
  replayScrubEl.step = '1';
  replayScrubEl.value = '0';
  replayScrubEl.setAttribute('aria-label', 'Replay timeline');
  replayScrubEl.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  replayScrubEl.addEventListener('input', () => {
    const idx = Number(replayScrubEl.value);
    if (Number.isFinite(idx)) {
      replayTime = idx;
      applyReplayFrameAt(replayTime);
    }
  });
  const replayMetaEl = el('span', 'pg-replay-meta num', '0.0s');
  replayBarEl.append(replayPlayBtn, replayScrubEl, replayMetaEl);

  telemEl.append(wheelsEl, proofEl, replayBarEl);
  telemEl.hidden = true;

  const touchEl = el('div', 'pg-touch');
  touchEl.hidden = true;

  const stickEl = el('div', 'pg-stick');
  const stickCross = el('div', 'pg-stick-cross');
  stickCross.append(el('div', 'pg-stick-h'), el('div', 'pg-stick-v'));
  stickEl.append(stickCross);
  stickEl.hidden = true;

  uiRoot.append(colEl, telemEl, touchEl, stickEl);

  // Build touch buttons (40px min targets, hairlines only)
  function makeHoldBtn(label, onChange) {
    const b = el('button', 'btn', label);
    b.type = 'button';
    let downId = null;
    const set = (on) => {
      b.classList.toggle('on', on);
      onChange(on);
    };
    b.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      downId = ev.pointerId;
      b.setPointerCapture(ev.pointerId);
      set(true);
    });
    const end = (ev) => {
      if (ev.pointerId !== downId) return;
      downId = null;
      set(false);
    };
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
    b.addEventListener('lostpointercapture', end);
    return b;
  }

  const rowTools = el('div', 'pg-touch-row');
  rowTools.append(
    makeHoldBtn('BOOM+', (on) => { touchState.arm = on ? 1 : 0; }),
    makeHoldBtn('BOOM-', (on) => { touchState.arm = on ? -1 : 0; }),
    makeHoldBtn('SCOOP+', (on) => { touchState.scoop = on ? 1 : 0; }),
    makeHoldBtn('SCOOP-', (on) => { touchState.scoop = on ? -1 : 0; }),
  );
  const rowMain = el('div', 'pg-touch-row');
  rowMain.append(
    makeHoldBtn('BRAKE', (on) => { touchState.brake = on ? 1 : 0; }),
    makeHoldBtn('DIG', (on) => { touchState.dig = on ? 1 : 0; }),
  );
  touchEl.append(rowTools, rowMain);

  // ---- helpers: lighting & sky
  function applyMarsDaylight() {
    camera.userData.px = ctx.renderer.getPixelRatio();
    sky.update(SUN_STATE, camera, 18.4, MARS_AC);
    rig.setEnv({
      sunDir: sky.uniforms.uSunDir.value,
      elevation: SUN_STATE.elevation,
      zenith: sky.uniforms.uZenith.value,
      horizon: sky.uniforms.uHorizon.value,
      ground: GROUND_TONE,
      day: sky.state.day,
    });
    lookFocus.set(cam.tx, cam.ty, cam.tz);
    rig.frame(lookFocus, clamp(cam.dist * 1.4 + 26, 36, 90));
  }

  // ---- helpers: vehicle lifecycle
  function disposeVehicle() {
    if (vehicleLit) {
      vehicleLit.ink?.dispose();
      vehicleLit.undo?.(true);
      vehicleLit = null;
    }
    if (vehicleObj) {
      scene.remove(vehicleObj.group);
      disposeDesignObject(vehicleObj.group);
      vehicleObj = null;
    }
    poseBuf = null;
    latestTelemetry = null;
    hasVehiclePose = false;
    rig.invalidate();
  }

  function restoreRestPose(obj) {
    if (!obj?.links || Array.isArray(obj.links)) return;
    for (const linkObj of Object.values(obj.links)) {
      if (!linkObj) continue;
      if (linkObj.userData?.restPos) linkObj.position.copy(linkObj.userData.restPos);
      if (linkObj.userData?.restQuat) linkObj.quaternion.copy(linkObj.userData.restQuat);
    }
  }

  function placeVehicleStatic(zoneSpec) {
    if (!vehicleObj) return;
    restoreRestPose(vehicleObj);
    const [sx, sz] = zoneSpec?.spawn || [0, 0];
    const sy = terrain.heightAt(sx, sz);
    const minY = Number.isFinite(vehicleObj.box?.min?.y) ? vehicleObj.box.min.y : 0;
    vehicleObj.group.position.set(sx, sy - minY + 0.015, sz);
    vehicleObj.group.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), zoneSpec?.heading || 0);
    vehicleObj.group.scale.set(1, 1, 1);
    vehicleAnchor.set(sx, sy + Math.max(0.5, (vehicleObj.box?.max?.y - minY || 1.2) * 0.45), sz);
    vehicleHeading = zoneSpec?.heading || 0;
    hasVehiclePose = true;
    rig.invalidate();
  }

  function mountVehicle(design) {
    disposeVehicle();
    if (!design || typeof design !== 'object') return false;
    try {
      const obj = buildDesignObject(design);
      obj.group.traverse((o) => { o.raycast = () => {}; });
      scene.add(obj.group);
      const undo = rig.adopt(obj.group, { cast: true });
      const movers = obj.isAdf1 && obj.links && !Array.isArray(obj.links)
        ? Object.values(obj.links).filter(Boolean)
        : [];
      const ink = rig.outlineObject(obj.group, { movers });
      vehicleObj = obj;
      vehicleLit = { undo, ink };

      const size = obj.box && !obj.box.isEmpty()
        ? obj.box.getSize(new THREE.Vector3())
        : new THREE.Vector3(2, 1.2, 1.6);
      vehicleRadius = clamp(Math.max(size.x, size.y * 1.3, size.z), 1.2, 8.0);
      placeVehicleStatic(getActiveZone());
      focusOnVehicle(true);
      return true;
    } catch {
      return false;
    }
  }

  function getActiveZone() {
    return zoneSpecs.find((z) => z.key === activeZoneKey) || zoneSpecs[0] || { key: 'pad', apiZone: 'settle', label: 'PAD', spawn: [0, 0], heading: 0 };
  }

  function focusOnVehicle(snap = false) {
    if (!hasVehiclePose) {
      const z = getActiveZone();
      const [sx, sz] = z.spawn;
      cam.targetTx = sx;
      cam.targetTz = sz;
      cam.targetTy = terrain.heightAt(sx, sz) + 1.0;
      if (snap) {
        cam.tx = cam.targetTx; cam.ty = cam.targetTy; cam.tz = cam.targetTz;
        cam.dist = 18;
      }
      return;
    }
    cam.targetTx = vehicleAnchor.x;
    cam.targetTy = vehicleAnchor.y;
    cam.targetTz = vehicleAnchor.z;
    if (snap) {
      cam.tx = cam.targetTx;
      cam.ty = cam.targetTy;
      cam.tz = cam.targetTz;
      cam.dist = clamp(vehicleRadius * 3.1, 6.5, 22);
      cam.pitch = 0.34;
    }
  }

  // ---- helpers: pose application (live + replay)
  function applyLinksPose(prevLinks, nextLinks, alpha, linkIds) {
    if (!vehicleObj) return;
    if (!vehicleObj.isAdf1 || !vehicleObj.links || Array.isArray(vehicleObj.links)) {
      const b = nextLinks?.[0];
      if (!Array.isArray(b) || b.length < 7) return;
      const a = Array.isArray(prevLinks?.[0]) && prevLinks[0].length >= 7 ? prevLinks[0] : b;
      pA.set(a[0], a[1], a[2]);
      pB.set(b[0], b[1], b[2]);
      vehicleObj.group.position.copy(pA).lerp(pB, alpha);
      qA.set(a[4], a[5], a[6], a[3]).normalize();
      qB.set(b[4], b[5], b[6], b[3]).normalize();
      vehicleObj.group.quaternion.copy(qA).slerp(qB, alpha);
      vehicleAnchor.copy(vehicleObj.group.position);
      vehicleAnchor.y += 0.5;
      tmpFwd.set(1, 0, 0).applyQuaternion(vehicleObj.group.quaternion);
      if (tmpFwd.x * tmpFwd.x + tmpFwd.z * tmpFwd.z > 0.04) {
        vehicleHeading = Math.atan2(-tmpFwd.z, tmpFwd.x);
      }
      hasVehiclePose = true;
      rig.invalidate();
      return;
    }

    // MuJoCo streams site world-space ADF Y-up link transforms -> parent group stays identity.
    vehicleObj.group.position.set(0, 0, 0);
    vehicleObj.group.quaternion.identity();
    vehicleObj.group.scale.set(1, 1, 1);

    const order = Array.isArray(linkIds) && linkIds.length
      ? linkIds
      : (vehicleObj.linkOrder || Object.keys(vehicleObj.links));
    const n = Math.min(order.length, nextLinks.length);
    for (let i = 0; i < n; i++) {
      const linkObj = vehicleObj.links[order[i]];
      const b = nextLinks[i];
      if (!linkObj || !Array.isArray(b) || b.length < 7) continue;
      const a = (Array.isArray(prevLinks?.[i]) && prevLinks[i].length >= 7) ? prevLinks[i] : b;
      pA.set(a[0], a[1], a[2]);
      pB.set(b[0], b[1], b[2]);
      linkObj.position.copy(pA).lerp(pB, alpha);
      qA.set(a[4], a[5], a[6], a[3]).normalize();
      qB.set(b[4], b[5], b[6], b[3]).normalize();
      linkObj.quaternion.copy(qA).slerp(qB, alpha);
      if (i === 0) {
        vehicleAnchor.copy(linkObj.position);
        vehicleAnchor.y += 0.35;
        tmpFwd.set(1, 0, 0).applyQuaternion(linkObj.quaternion);
        if (tmpFwd.x * tmpFwd.x + tmpFwd.z * tmpFwd.z > 0.04) {
          vehicleHeading = Math.atan2(-tmpFwd.z, tmpFwd.x);
        }
        hasVehiclePose = true;
      }
    }
    vehicleObj.updateDampers?.();
    rig.invalidate();
  }

  // ---- helpers: WebSocket & session teardown
  function closeSockets() {
    if (poseWs) {
      const s = poseWs;
      poseWs = null;
      try { s.onopen = s.onmessage = s.onclose = s.onerror = null; s.close(); } catch { /* ignore */ }
    }
    if (ctrlWs) {
      const s = ctrlWs;
      ctrlWs = null;
      try { s.onopen = s.onmessage = s.onclose = s.onerror = null; s.close(); } catch { /* ignore */ }
    }
  }

  function deleteSession(sessionObj, { keepalive = false } = {}) {
    const bid = sessionObj?.bubble_id;
    if (!bid) return;
    const headers = {};
    if (ctx.session.token) headers.Authorization = `Bearer ${ctx.session.token}`;
    fetch(`/api/v3/proving/session/${encodeURIComponent(bid)}`, {
      method: 'DELETE',
      headers,
      keepalive,
    }).catch(() => {});
  }

  function teardownLiveSession({ keepalive = false } = {}) {
    closeSockets();
    const prev = liveSession;
    liveSession = null;
    poseBuf = null;
    if (prev) deleteSession(prev, { keepalive });
    if (mode === 'live') mode = 'idle';
    touchEl.hidden = true;
  }

  // ---- UI rendering (strictly minimal hairlines)
  function renderZones() {
    zonesEl.replaceChildren();
    for (const z of zoneSpecs) {
      const b = el('button', 'btn quiet pg-zone' + (z.key === activeZoneKey ? ' on' : ''), z.label);
      b.type = 'button';
      b.onclick = () => {
        activeZoneKey = z.key;
        renderZones();
        if (selectedId) {
          void spawnLiveSession(selectedId, z).then((ok) => {
            if (!ok && entered && activeZoneKey === z.key) {
              if (vehicleObj) placeVehicleStatic(z);
              focusOnVehicle(true);
            }
          });
        } else {
          focusOnVehicle(true);
        }
      };
      zonesEl.append(b);
    }
  }

  function renderVehicleList() {
    listEl.replaceChildren();
    if (!vehicles.length) {
      listEl.append(el('div', 'pg-empty', 'NO ADF/1 VEHICLES'));
      return;
    }
    for (const v of vehicles) {
      const isSelected = v.id === selectedId;
      const proved = Boolean(v.proved || v.can_ship);
      const b = el('button', 'btn pg-item' + (isSelected ? ' on' : ''));
      b.type = 'button';
      const nameSpan = el('span', 'pg-vname', (v.name || v.id).toUpperCase());
      const statSpan = el('span', 'pg-vstat' + (proved ? ' ok' : ''), proved ? 'PROVED' : 'UNPROVED');
      b.append(nameSpan, statSpan);
      b.onclick = () => { void selectVehicle(v.id); };
      listEl.append(b);
    }
  }

  function jumpToReplayStage(stageKey) {
    const frames = currentProof?.replay?.frames;
    if (!Array.isArray(frames) || !frames.length) return;
    const key = String(stageKey || '').toLowerCase();
    const idx = frames.findIndex((f) => String(f?.stage || '').toLowerCase().includes(key));
    if (idx >= 0) {
      replayTime = idx;
      applyReplayFrameAt(replayTime);
    }
  }

  function renderProofStrip() {
    proofEl.replaceChildren();
    if (!currentProof) {
      updateTelemVisibility();
      return;
    }
    const checks = currentProof.checks ?? currentProof.metrics?.checks;
    const failures = currentProof.failures ?? currentProof.metrics?.failures;
    const items = [];
    if (Array.isArray(checks)) {
      for (const c of checks) {
        const key = String(c.name || c.id || c.zone || 'CHECK');
        const label = formatCheckLabel(key);
        const ok = Boolean(c.passed ?? c.ok);
        items.push({ key, text: `${label} ${ok ? 'OK' : 'FAIL'}`, ok });
      }
    } else if (checks && typeof checks === 'object') {
      for (const [k, v] of Object.entries(checks)) {
        const ok = typeof v === 'boolean' ? v : Boolean(v?.passed ?? v?.ok);
        items.push({ key: k, text: `${formatCheckLabel(k)} ${ok ? 'OK' : 'FAIL'}`, ok });
      }
    }

    const canJump = mode === 'replay' && hasReplayFrames();
    if (items.length) {
      items.forEach((item, i) => {
        if (i > 0) proofEl.append(el('span', 'dim', '·'));
        const span = el('span', 'pg-chk ' + (item.ok ? 'pass' : 'fail') + (canJump ? ' jump' : ''), item.text);
        if (canJump) {
          span.onclick = () => jumpToReplayStage(item.key);
        }
        proofEl.append(span);
      });
    } else if (typeof currentProof.passed === 'boolean') {
      proofEl.append(el('span', 'pg-chk ' + (currentProof.passed ? 'pass' : 'fail'), currentProof.passed ? 'PROOF OK' : 'PROOF FAIL'));
    }

    if (Number.isFinite(currentProof.wall_ms)) {
      proofEl.append(el('span', 'dim', '·'));
      proofEl.append(el('span', 'num', `${Math.round(currentProof.wall_ms)}ms`));
    }

    if (Array.isArray(failures) && failures.length > 0) {
      const codes = failures
        .slice(0, 3)
        .map((f) => String(typeof f === 'string' ? f : (f.code || f.reason || 'FAIL')).replace(/_/g, ' ').toUpperCase());
      proofEl.append(el('span', 'dim', '·'));
      proofEl.append(el('span', 'pg-chk fail', codes.join(' · ')));
    }
    updateTelemVisibility();
  }

  let wheelNodes = [];
  function ensureWheelPips(count) {
    const n = clamp(count, 0, 12);
    if (wheelNodes.length === n) return;
    wheelsEl.replaceChildren();
    wheelNodes = [];
    for (let i = 0; i < n; i++) {
      const wrap = el('div', 'pg-w');
      const lbl = el('div', 'pg-w-lbl');
      const idEl = el('span', null, `W${i + 1}`);
      lbl.append(idEl);
      const pip = el('div', 'pg-w-pip');
      const track = el('div', 'pg-w-track');
      const fill = el('div', 'pg-w-fill');
      track.append(fill);
      wrap.append(lbl, pip, track);
      wheelsEl.append(wrap);
      wheelNodes.push({ wrap, fill });
    }
    updateTelemVisibility();
  }

  function renderTelemetry(telem, status) {
    const speed = Number.isFinite(telem?.speed_mps) ? telem.speed_mps : 0;
    const tilt = Number.isFinite(telem?.tilt_deg) ? telem.tilt_deg : 0;
    const power = Number.isFinite(telem?.power_w) ? telem.power_w : 0;
    const torque = Number.isFinite(telem?.torque_nm) ? telem.torque_nm : 0;
    const statusLabel = telem?.belly_contact
      ? 'BELLY'
      : status
        ? String(status).replace(/_/g, ' ').toUpperCase()
        : mode.toUpperCase();

    ctx.hud.stat('SPEED', `${speed.toFixed(1)} m/s`);
    ctx.hud.stat('TILT', `${tilt.toFixed(1)}°`);
    ctx.hud.stat('POWER', `${Math.round(power)} W`);
    ctx.hud.stat('TORQUE', `${Math.round(torque)} Nm`);
    ctx.hud.stat('STATUS', statusLabel);

    const contacts = Array.isArray(telem?.wheel_contacts) ? telem.wheel_contacts : [];
    const travel = Array.isArray(telem?.susp_travel) ? telem.susp_travel : [];
    const n = Math.max(contacts.length, travel.length);
    ensureWheelPips(n);
    for (let i = 0; i < wheelNodes.length; i++) {
      const hit = Boolean(contacts[i]);
      wheelNodes[i].wrap.classList.toggle('hit', hit);
      const raw = Number(travel[i]);
      // Support normalized 0..1 OR metre travel (-0.25..+0.25) gracefully
      const frac = Number.isFinite(raw)
        ? (raw >= 0 && raw <= 1 ? raw : clamp(0.5 + raw * 2.5, 0, 1))
        : (hit ? 0.5 : 0);
      wheelNodes[i].fill.style.width = `${Math.round(frac * 100)}%`;
    }
  }

  function layoutBottomPanels() {
    if (!entered || disposed) return;
    const hudEl = ctx.hud.el;
    if (!hudEl) return;
    const hudRect = hudEl.getBoundingClientRect();
    if (!(hudRect.height > 0)) return;

    const bl = hudEl.querySelector('.bl');
    const br = hudEl.querySelector('.br:not(.up)');
    const up = hudEl.querySelector('.br.up');
    const blTop = bl?.childElementCount ? bl.getBoundingClientRect().top : hudRect.bottom;
    const brTop = br?.childElementCount ? br.getBoundingClientRect().top : hudRect.bottom;
    const upTop = up?.childElementCount ? up.getBoundingClientRect().top : hudRect.bottom;

    // Position touch buttons directly above the highest bottom-right HUD row (br / br.up).
    const rightFloorTop = Math.min(brTop, upTop);
    const touchBottom = Math.max(56, Math.round(hudRect.bottom - rightFloorTop + 10));
    touchEl.style.bottom = `${touchBottom}px`;

    // Position wheel pips + proof strip + replay scrubber directly above bottom-left stats.
    let telemBottom = Math.max(96, Math.round(hudRect.bottom - blTop + 10));

    // If touch buttons are visible and share horizontal space with telemEl (e.g. mobile 390px),
    // lift telemEl cleanly above touchEl so zero overlap occurs.
    const touchVisible = !touchEl.hidden && getComputedStyle(touchEl).display !== 'none';
    if (touchVisible && !telemEl.hidden) {
      const tRect = touchEl.getBoundingClientRect();
      const lRect = telemEl.getBoundingClientRect();
      if (tRect.height > 0 && (lRect.right + 12 > tRect.left || window.innerWidth <= 680)) {
        telemBottom = Math.max(telemBottom, Math.round(hudRect.bottom - tRect.top + 10));
      }
    }
    telemEl.style.bottom = `${telemBottom}px`;
  }

  function scheduleBottomLayout() {
    if (layoutRaf) return;
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = 0;
      layoutBottomPanels();
    });
  }

  function updateTelemVisibility() {
    const showReplayBar = mode === 'replay' && hasReplayFrames();
    replayBarEl.hidden = !showReplayBar;
    telemEl.hidden = wheelNodes.length === 0 && proofEl.childElementCount === 0 && !showReplayBar;
    telemEl.classList.toggle('stack', ctx.hud.el.classList.contains('stack'));
    rowTools.hidden = !designHasArm(selectedDesign);
    layoutBottomPanels();
    scheduleBottomLayout();
  }

  function subText() {
    if (provingBusy) return 'TESTING';
    const proved = currentProof
      ? (currentProof.passed ? 'PROVED' : 'UNPROVED')
      : selectedMeta
        ? ((selectedMeta.proved || selectedMeta.can_ship) ? 'PROVED' : 'UNPROVED')
        : '';
    if (mode === 'live') return proved ? `LIVE · ${proved}` : 'LIVE';
    if (mode === 'replay') return proved ? `REPLAY · ${proved}` : 'REPLAY';
    return proved || 'TRACK';
  }

  function hasReplayFrames() {
    return Boolean(currentProof?.replay && Array.isArray(currentProof.replay.frames) && currentProof.replay.frames.length > 0);
  }

  function updateHud() {
    if (!entered) return;
    const vName = (selectedMeta?.name || selectedDesign?.name || selectedId || 'TRACK').toUpperCase();
    const replaying = mode === 'replay';
    ctx.hud.set({
      theme: 'light',
      back: '#/space',
      crumb: ['PROVING', vName],
      sub: subText(),
      stats: [
        ['SPEED', '0.0 m/s'],
        ['TILT', '0.0°'],
        ['POWER', '0 W'],
        ['TORQUE', '0 Nm'],
        ['STATUS', mode.toUpperCase()],
      ],
      actions: [
        {
          label: provingBusy ? 'PROVING' : 'RUN PROOF',
          primary: true,
          disabled: !selectedId || provingBusy,
          onClick: () => { void runProof(); },
        },
        {
          label: replaying ? 'LIVE' : 'REPLAY',
          disabled: !selectedId || provingBusy || (!replaying && !hasReplayFrames()),
          onClick: () => {
            if (mode === 'replay') {
              void spawnLiveSession(selectedId, getActiveZone());
            } else {
              startReplay();
            }
          },
        },
        {
          label: 'VEHICLES',
          onClick: () => {
            pickerOpen = !pickerOpen;
            colEl.hidden = !pickerOpen;
          },
        },
        {
          label: 'RESET',
          disabled: provingBusy,
          onClick: () => { void resetCourse(); },
        },
      ],
    });
    if (latestTelemetry) renderTelemetry(latestTelemetry, mode === 'replay' ? 'REPLAY' : poseBuf?.status);
    touchEl.hidden = mode !== 'live';
    renderProofStrip();
  }

  // ---- API & WebSocket workflows
  async function loadCourseAndVehicles(token) {
    const [courseRes, vehRes] = await Promise.all([
      ctx.session.get('/api/v3/proving/course').catch(() => null),
      ctx.session.get('/api/v3/proving/vehicles').catch(() => null),
    ]);
    if (token !== navToken || !entered) return;
    if (courseRes?.zones) {
      zoneSpecs = resolveZoneSpecs(terrain.zones, courseRes.zones);
      renderZones();
    }
    vehicles = Array.isArray(vehRes?.vehicles) ? vehRes.vehicles : [];
    renderVehicleList();
  }

  async function fetchDesignById(id) {
    try {
      const res = await ctx.session.get(`/api/designs/${encodeURIComponent(id)}`);
      return res?.design || res || null;
    } catch {
      return null;
    }
  }

  async function loadProofFor(id, token) {
    try {
      const data = await ctx.session.get(`/api/v3/proving/proof/${encodeURIComponent(id)}`);
      if (token !== navToken || selectedId !== id) return;
      currentProof = data && typeof data === 'object' ? data : null;
    } catch {
      if (token !== navToken || selectedId !== id) return;
      currentProof = null;
    }
    renderProofStrip();
    updateHud();
  }

  async function selectVehicle(id, { replaceUrl = true } = {}) {
    if (!id) return;
    const token = ++navToken;
    teardownLiveSession();
    disposeVehicle();
    selectedId = id;
    selectedDesign = null;
    selectedMeta = vehicles.find((v) => v.id === id) || { id, name: id };
    currentProof = null;
    latestTelemetry = null;
    ensureWheelPips(0);
    renderVehicleList();
    renderProofStrip();
    if (replaceUrl) ctx.replace(`#/proving/${encodeURIComponent(id)}`);

    // Load cached proof in parallel with spawning live session
    void loadProofFor(id, token);

    // Try spawning live session immediately; fall back to static design preview if session unavailable
    const spawned = await spawnLiveSession(id, getActiveZone(), token);
    if (token !== navToken || !entered) return;
    if (!spawned) {
      const fallback = await fetchDesignById(id);
      if (token !== navToken || !entered) return;
      if (fallback) {
        selectedDesign = fallback;
        mountVehicle(fallback);
      }
      updateHud();
    }
  }

  async function spawnLiveSession(designId, zoneSpec, existingToken = null) {
    if (!designId) return false;
    const token = existingToken ?? ++navToken;
    teardownLiveSession();
    mode = 'idle';
    updateHud();

    let res = null;
    try {
      res = await ctx.session.post('/api/v3/proving/session', {
        id: designId,
        zone: zoneSpec?.apiZone || 'settle_pad',
      });
    } catch {
      return false;
    }
    if (token !== navToken || !entered) {
      if (res) deleteSession(res);
      return false;
    }
    if (!res || !res.bubble_id) return false;

    liveSession = res;
    if (res.design) {
      selectedDesign = res.design;
      mountVehicle(res.design);
    } else if (!vehicleObj) {
      const design = selectedDesign || await fetchDesignById(designId);
      if (token !== navToken || !entered) {
        teardownLiveSession();
        return false;
      }
      if (design) {
        selectedDesign = design;
        mountVehicle(design);
      }
    } else if (res.spawn?.pos) {
      placeVehicleStatic({
        spawn: res.spawn.pos,
        heading: Number.isFinite(res.spawn.heading_deg) ? res.spawn.heading_deg * Math.PI / 180 : 0,
      });
      focusOnVehicle(true);
    }

    mode = 'live';
    touchEl.hidden = false;
    connectSessionSockets(res, token);
    updateHud();
    return true;
  }

  function connectSessionSockets(sess, token) {
    closeSockets();
    const posePath = sess.ws_pose_path || `/ws/v3/poses/${encodeURIComponent(sess.site || sess.bubble_id)}`;
    const ctrlPath = sess.ws_ctrl_path || `/ws/v3/ctrl/${encodeURIComponent(sess.site || sess.bubble_id)}`;

    try {
      const pUrl = wsUrlFor(posePath);
      if (pUrl) {
        const sock = openPoseSocket(pUrl);
        poseWs = sock;
        sock.onmessage = (ev) => {
          if (token !== navToken || poseWs !== sock) return;
          let msg;
          try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'proving_closed') {
            closeSockets();
            liveSession = null;
            poseBuf = null;
            if (mode === 'live') mode = 'idle';
            touchEl.hidden = true;
            updateHud();
            return;
          }
          if (msg.type === 'proving_sdf_edit') {
            terrain.applyEdit(msg);
            return;
          }
          if (msg.type === 'pose_frame' && Array.isArray(msg.machines)) {
            const m = msg.machines.find((x) => x && x.id === sess.machine_id) || msg.machines[0];
            if (!m || !Array.isArray(m.links)) return;
            const nowMs = performance.now();
            const continuous = Boolean(poseBuf && (nowMs - poseBuf.recvMs) <= 2500);
            const intervalMs = continuous ? clamp(nowMs - poseBuf.recvMs, 16, 250) : 50;
            poseBuf = {
              prev: continuous ? poseBuf.next : m.links,
              next: m.links,
              recvMs: nowMs,
              intervalMs,
              linkIds: Array.isArray(m.link_ids) ? m.link_ids : (sess.link_ids || poseBuf?.linkIds || null),
              status: m.status || poseBuf?.status || 'live',
              telemetry: m.telemetry || null,
            };
            if (m.telemetry) {
              latestTelemetry = m.telemetry;
              renderTelemetry(m.telemetry, poseBuf.status);
            }
          }
        };
      }
    } catch { /* degrade quietly */ }

    try {
      const cUrl = wsUrlFor(ctrlPath);
      if (cUrl) {
        const sock = new WebSocket(cUrl);
        ctrlWs = sock;
        sock.onopen = () => {
          lastCtrlZero = false;
        };
      }
    } catch { /* degrade quietly */ }
  }

  async function runProof() {
    if (!selectedId || provingBusy) return;
    if (ctx.session.spectator) {
      ctx.login();
      return;
    }
    const token = ++navToken;
    provingBusy = true;
    teardownLiveSession();
    mode = 'proving';
    updateHud();

    try {
      const res = await ctx.session.post('/api/v3/proving/run', { id: selectedId });
      if (token !== navToken || !entered) return;
      if (res && typeof res === 'object') {
        currentProof = res;
        // Refresh vehicle badge in list
        const entry = vehicles.find((v) => v.id === selectedId);
        if (entry) {
          entry.proved = Boolean(res.passed);
          entry.can_ship = Boolean(res.can_ship ?? res.passed);
        }
        renderVehicleList();
        renderProofStrip();
        provingBusy = false;
        if (hasReplayFrames()) {
          startReplay();
        } else {
          mode = 'idle';
          updateHud();
        }
        return;
      }
    } catch (err) {
      if (err?.status === 401) ctx.login();
    }
    if (token !== navToken || !entered) return;
    provingBusy = false;
    mode = 'idle';
    updateHud();
  }

  function startReplay() {
    if (!hasReplayFrames()) return;
    teardownLiveSession();
    terrain.resetVoxels(camera.position);
    mode = 'replay';
    replayPaused = false;
    replayPlayBtn.textContent = 'PAUSE';
    replayTime = 0;
    if (!vehicleObj && selectedDesign) mountVehicle(selectedDesign);
    updateHud();
    applyReplayFrameAt(0);
    updateCamera(0, true);
  }

  async function resetCourse() {
    terrain.resetVoxels(camera.position);
    if (mode === 'replay') {
      replayTime = 0;
      applyReplayFrameAt(0);
      updateCamera(0, true);
      return;
    }
    if (selectedId) {
      await spawnLiveSession(selectedId, getActiveZone());
    } else {
      focusOnVehicle(true);
    }
  }

  // ---- controls (keyboard + touch stick + orbit/zoom)
  function readManualCommand() {
    let throttle = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
    let steer = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);

    // Touch stick on left half of canvas
    const stickPtr = pointers.size === 1 ? pointers.values().next().value : null;
    if (stickPtr?.stick) {
      const dx = stickPtr.x - stickPtr.startX;
      const dy = stickPtr.startY - stickPtr.y;
      const scale = Math.max(STICK_RADIUS, Math.hypot(dx, dy));
      throttle = clamp(throttle + dy / scale, -1, 1);
      steer = clamp(steer + dx / scale, -1, 1);
    }

    const arm_pitch = clamp(
      (keys.has('KeyQ') ? 1 : 0) - (keys.has('KeyE') ? 1 : 0) + touchState.arm,
      -1, 1,
    );
    const scoop_pitch = clamp(
      (keys.has('KeyR') ? 1 : 0) - (keys.has('KeyF') ? 1 : 0) + touchState.scoop,
      -1, 1,
    );
    const dig = keys.has('Space') || touchState.dig ? 1 : 0;
    const brake = keys.has('KeyB') || touchState.brake ? 1 : 0;
    return {
      throttle: Math.round(throttle * 1000) / 1000,
      steer: Math.round(steer * 1000) / 1000,
      arm_pitch,
      scoop_pitch,
      dig,
      brake,
    };
  }

  function showStick(ptr) {
    stickEl.hidden = !ptr;
    if (!ptr) return;
    stickEl.style.left = `${ptr.startX}px`;
    stickEl.style.top = `${ptr.startY}px`;
    const dx = clamp(ptr.x - ptr.startX, -STICK_RADIUS, STICK_RADIUS);
    const dy = clamp(ptr.y - ptr.startY, -STICK_RADIUS, STICK_RADIUS);
    stickCross.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  function bindInputs() {
    unbindInputs();
    inputAbort = new AbortController();
    const opts = { signal: inputAbort.signal };
    const canvas = ctx.canvas;

    const CONTROL_KEYS = new Set([
      'KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
      'KeyQ', 'KeyE', 'KeyR', 'KeyF', 'Space', 'KeyB',
    ]);

    const onKey = (ev, down) => {
      if (ev.target instanceof Element && ev.target.closest('input, textarea, select, [contenteditable]')) return;
      if (!CONTROL_KEYS.has(ev.code)) return;
      ev.preventDefault();
      if (down) keys.add(ev.code);
      else keys.delete(ev.code);
    };

    window.addEventListener('keydown', (e) => onKey(e, true), opts);
    window.addEventListener('keyup', (e) => onKey(e, false), opts);
    window.addEventListener('blur', () => {
      keys.clear();
      pointers.clear();
      showStick(null);
      touchState.dig = touchState.brake = touchState.arm = touchState.scoop = 0;
    }, opts);
    window.addEventListener('resize', () => updateTelemVisibility(), opts);

    const onUnload = () => {
      if (liveSession) deleteSession(liveSession, { keepalive: true });
    };
    window.addEventListener('pagehide', onUnload, opts);
    window.addEventListener('beforeunload', onUnload, opts);

    canvas.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || pointers.size >= 2) return;
      ev.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const onLeft = ev.clientX < rect.left + rect.width * 0.45;
      const isStick = mode === 'live' && onLeft && ev.pointerType !== 'mouse';
      const ptr = { x: ev.clientX, y: ev.clientY, startX: ev.clientX, startY: ev.clientY, stick: isStick };
      pointers.set(ev.pointerId, ptr);
      canvas.setPointerCapture(ev.pointerId);
      showStick(pointers.size === 1 && isStick ? ptr : null);
    }, opts);

    canvas.addEventListener('pointermove', (ev) => {
      const ptr = pointers.get(ev.pointerId);
      if (!ptr) return;
      const dx = ev.clientX - ptr.x;
      const dy = ev.clientY - ptr.y;
      if (pointers.size === 2) {
        const other = [...pointers.values()].find((p) => p !== ptr);
        const before = Math.hypot(other.x - ptr.x, other.y - ptr.y);
        const after = Math.hypot(other.x - ev.clientX, other.y - ev.clientY);
        if (before > 1 && after > 1) {
          cam.dist = clamp(cam.dist * (before / after), 3.5, 58);
        }
      } else if (!ptr.stick) {
        cam.yaw -= dx * 0.0065;
        cam.pitch = clamp(cam.pitch + dy * 0.0055, 0.08, 1.32);
        cam.userOrbited = true;
      }
      ptr.x = ev.clientX;
      ptr.y = ev.clientY;
      if (ptr.stick && pointers.size === 1) showStick(ptr);
    }, opts);

    const endPtr = (ev) => {
      if (!pointers.delete(ev.pointerId)) return;
      const rem = pointers.values().next().value;
      if (rem?.stick) {
        rem.startX = rem.x;
        rem.startY = rem.y;
        showStick(rem);
      } else {
        showStick(null);
      }
    };
    canvas.addEventListener('pointerup', endPtr, opts);
    canvas.addEventListener('pointercancel', endPtr, opts);
    canvas.addEventListener('lostpointercapture', endPtr, opts);

    canvas.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      cam.dist = clamp(cam.dist * Math.exp(clamp(ev.deltaY, -180, 180) * 0.0018), 3.5, 58);
    }, { ...opts, passive: false });
  }

  function unbindInputs() {
    if (inputAbort) {
      inputAbort.abort();
      inputAbort = null;
    }
    keys.clear();
    pointers.clear();
    touchState.dig = touchState.brake = touchState.arm = touchState.scoop = 0;
    showStick(null);
  }

  // ---- camera update
  function updateCamera(dt, snap = false) {
    focusOnVehicle(false);
    const blend = snap ? 1 : 1 - Math.exp(-8 * dt);
    cam.tx += (cam.targetTx - cam.tx) * blend;
    cam.ty += (cam.targetTy - cam.ty) * blend;
    cam.tz += (cam.targetTz - cam.tz) * blend;

    // Gentle chase yaw behind moving vehicle unless user is dragging camera
    if (hasVehiclePose && !cam.userOrbited && (mode === 'live' || mode === 'replay')) {
      const desiredYaw = Math.PI - vehicleHeading + cam.followOffsetYaw;
      const diff = Math.atan2(Math.sin(desiredYaw - cam.yaw), Math.cos(desiredYaw - cam.yaw));
      cam.yaw += diff * (snap ? 1 : 1 - Math.exp(-2.8 * dt));
    }

    const horiz = Math.cos(cam.pitch) * cam.dist;
    const desiredX = cam.tx + Math.cos(cam.yaw) * horiz;
    const desiredZ = cam.tz + Math.sin(cam.yaw) * horiz;
    let desiredY = cam.ty + Math.sin(cam.pitch) * cam.dist;

    const minGround = terrain.heightAt(desiredX, desiredZ) + 0.35;
    if (desiredY < minGround) desiredY = minGround;

    const camBlend = snap ? 1 : 1 - Math.exp(-10 * dt);
    camera.position.x += (desiredX - camera.position.x) * camBlend;
    camera.position.y += (desiredY - camera.position.y) * camBlend;
    camera.position.z += (desiredZ - camera.position.z) * camBlend;
    const floorNow = terrain.heightAt(camera.position.x, camera.position.z) + 0.3;
    if (camera.position.y < floorNow) camera.position.y = floorNow;
    camera.lookAt(cam.tx, cam.ty, cam.tz);
  }

  // ---- replay frame stepping
  function applyReplayFrameAt(framePos) {
    const rep = currentProof?.replay;
    if (!rep || !Array.isArray(rep.frames) || rep.frames.length === 0) return;
    const hz = Number.isFinite(rep.hz) && rep.hz > 0 ? rep.hz : 10;
    const n = rep.frames.length;
    const clamped = n > 1 ? clamp(framePos, 0, n - 1) : 0;
    const i0 = Math.floor(clamped);
    const i1 = Math.min(n - 1, i0 + 1);
    const alpha = clamped - i0;

    const f0 = rep.frames[i0];
    const f1 = rep.frames[i1];
    const links0 = Array.isArray(f0?.links) ? f0.links : f0;
    const links1 = Array.isArray(f1?.links) ? f1.links : f1;
    if (Array.isArray(links0) && Array.isArray(links1)) {
      applyLinksPose(links0, links1, alpha, rep.link_ids || f1?.link_ids || null);
    }

    // proving.py stores telemetry fields flat on each frame (speed_mps, tilt_deg, power_w, wheel_contacts, susp_travel, torque_nm)
    const telem = (f1 && typeof f1.telemetry === 'object' && f1.telemetry) ? f1.telemetry : f1;
    const stageLabel = formatStageLabel(f1?.stage ?? f0?.stage);
    if (telem && typeof telem === 'object') {
      latestTelemetry = telem;
      renderTelemetry(telem, stageLabel);
    }

    const maxIdx = Math.max(0, n - 1);
    if (replayScrubEl.max !== String(maxIdx)) replayScrubEl.max = String(maxIdx);
    const roundedIdx = String(Math.round(clamped));
    if (replayScrubEl.value !== roundedIdx) replayScrubEl.value = roundedIdx;

    const curS = Number.isFinite(f1?.t) ? f1.t : (clamped / hz);
    const lastFrame = rep.frames[n - 1];
    const totalS = Number.isFinite(lastFrame?.t) ? lastFrame.t : (maxIdx / hz);
    replayMetaEl.textContent = `${stageLabel} · ${curS.toFixed(1)}s / ${totalS.toFixed(1)}s`;
  }

  function stepReplay(dt) {
    const rep = currentProof?.replay;
    if (!rep || !Array.isArray(rep.frames) || rep.frames.length === 0) return;
    if (replayPaused) return;
    const hz = Number.isFinite(rep.hz) && rep.hz > 0 ? rep.hz : 10;
    const n = rep.frames.length;
    replayTime += dt * hz;
    if (n > 1) replayTime %= (n - 1);
    else replayTime = 0;
    applyReplayFrameAt(replayTime);
  }

  // Initial warm-up so frame 1 renders full Mars terrain, SDF banks, and boulders
  camera.position.set(16, 10, 18);
  camera.lookAt(0, 0.5, 0);
  terrain.warm(camera.position);
  applyMarsDaylight();
  rig.heightShadow.settle(lookFocus);
  ctx.progress(1);

  return {
    scene,
    camera,
    render(renderer) {
      rig.render(renderer, scene, camera);
    },
    async enter(route, { same } = {}) {
      if (disposed) return;
      entered = true;
      const token = ++navToken;
      const routeDesignId = route?.args?.[0] ? decodeURIComponent(route.args[0]) : null;

      if (!same) {
        bindInputs();
        pickerOpen = !routeDesignId;
        colEl.hidden = !pickerOpen;
        cam.userOrbited = false;
        renderZones();
        updateCamera(0, true);
        applyMarsDaylight();
      }

      updateHud();
      await loadCourseAndVehicles(token);
      if (token !== navToken || !entered) return;

      const targetId = routeDesignId || selectedId || vehicles[0]?.id || null;
      if (targetId && (!same || targetId !== selectedId)) {
        await selectVehicle(targetId, { replaceUrl: false });
      } else if (!targetId) {
        pickerOpen = true;
        colEl.hidden = false;
        updateHud();
      }
    },
    exit() {
      entered = false;
      navToken++;
      if (layoutRaf) {
        cancelAnimationFrame(layoutRaf);
        layoutRaf = 0;
      }
      unbindInputs();
      teardownLiveSession({ keepalive: true });
      disposeVehicle();
      document.body.classList.remove('theme-light');
    },
    update(dt) {
      if (!entered || disposed) return;

      if (mode === 'live') {
        if (poseBuf) {
          const age = performance.now() - poseBuf.recvMs;
          const alpha = clamp(age / Math.max(1, poseBuf.intervalMs), 0, 1);
          applyLinksPose(poseBuf.prev, poseBuf.next, alpha, poseBuf.linkIds);
        }
        // Stream manual drive & dig commands at 25 Hz over /ws/v3/ctrl/proving_<id>
        ctrlTimer += dt * 1000;
        if (ctrlTimer >= CTRL_INTERVAL_MS && ctrlWs && ctrlWs.readyState === 1) {
          ctrlTimer %= CTRL_INTERVAL_MS;
          const manual = readManualCommand();
          const isZero = !manual.throttle && !manual.steer && !manual.arm_pitch && !manual.scoop_pitch && !manual.dig && !manual.brake;
          if (!isZero || !lastCtrlZero) {
            lastCtrlZero = isZero;
            try { ctrlWs.send(JSON.stringify({ manual })); } catch { /* ignore */ }
          }
        }
      } else if (mode === 'replay') {
        stepReplay(dt);
      }

      updateCamera(dt, false);
      applyMarsDaylight();
      terrain.update(camera.position, sky.uniforms.uSunDir.value);
    },
    resize(w, h) {
      camera.aspect = w / Math.max(1, h);
      camera.fov = camera.aspect < 1 ? clamp(52 + (1 - camera.aspect) * 26, 48, 70) : 48;
      camera.updateProjectionMatrix();
      updateTelemVisibility();
    },
    release() {
      if (entered) return;
      disposed = true;
      if (layoutRaf) {
        cancelAnimationFrame(layoutRaf);
        layoutRaf = 0;
      }
      unbindInputs();
      teardownLiveSession({ keepalive: true });
      disposeVehicle();
      if (terrain) {
        scene.remove(terrain.group);
        terrain.dispose();
        terrain = null;
      }
      sky.setLighting(null);
      rig.dispose();
      sky.group.traverse((o) => {
        o.geometry?.dispose();
        if (o.material) {
          for (const m of [].concat(o.material)) m.dispose();
        }
      });
      uiRoot.replaceChildren();
    },
  };
}
