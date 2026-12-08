// Mars Factory at Starbase. One hall: the selected design on the build stand
// at true scale, and beside it the player's Starship load, six 8 m pallets
// in a dispenser (or one full-bay load). Routes:
//   #/factory            your latest design (a starter vehicle for a new player)
//   #/factory/<id>       that design; shareable, spectators can open it
//   #/factory/bay        old link to the bay screen: lands on the factory
//
// The list on the left has three sources: FOUNDER (the premade modules),
// ALL (published by anyone) and MINE. PALLET / BAY (top right) previews that
// envelope round the design; it never changes the ship. SHIP looks at the
// ship: tap a pallet to choose it, LOAD puts the design shown on it (or, with
// none chosen, on the first pallet the server's packer finds room on), tap a
// packed copy to REMOVE it. The deck LOAD will fill has a pale rim.
//
// Cargo writes go through cargo.js: relative, one at a time, versioned.
import * as THREE from 'three';
import './factory.css';
import { computeDesign, formatSI, formatJ, formatMass } from '@shared/design.js';
import { STARSHIP, PALLET } from '@shared/constants.js';
import { glow, PALETTE } from '../../gfx/toon.js';
import { createLighting, CAST_LAYER } from '../../gfx/light.js';
import { createHall, STAND_H, COLORS } from './hall.js';
import { HALL_LOOK, HALL_ENV, HAZE, BACKGROUND } from './look.js';
import { createOrbit } from './orbit.js';
import { createData } from './data.js';
import { createCargo } from './cargo.js';
import { createModel, TILT, UP_AXIS } from './model.js';
import { createEnvelope, ENVELOPES } from './envelope.js';
import { createShip } from './ship.js';
import { fitOnStand, nextPallet } from './fit.js';
import { evaluateTransit, followStageAt } from '../space/missionProfile.js';

const D2R = Math.PI / 180;
const PASTE_ID = '__paste';
const MORPH_S = 1.5;        // seconds for a full fold or unfold
const CH = 7.5;             // px per character of the HUD's 11 px mono, letter spacing included
const TABS = ['founder', 'all', 'mine'];

const fmtJ = (j) => (j ? formatJ(j) : '0 J');
const fmtMass = (kg) => (kg ? formatMass(kg) : '0 kg');
const fmtLen = (m) => (m >= 1 ? `${m.toPrecision(3)} m` : `${Math.round(m * 100)} cm`);
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const shorten = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)).trimEnd() + '…' : s);

function fmtCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `T-${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function fmtCooldown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d}D ${h}H`;
  if (h > 0) return `${h}H ${m}M`;
  if (m > 0) return `${m}M ${s}S`;
  return `${s}S`;
}

/** A warning as a label of one or two words. */
function warnLabel(w) {
  const known = [
    [/^wheels have no motors/, 'No motors'], [/^no battery/, 'No battery'],
    [/^motors can draw more/, 'Battery weak'], [/^no computer/, 'No computer'],
    [/^no link/, 'No link'], [/^cannot fly/, 'No lift'], [/^too light to push/, 'Too light'],
  ];
  for (const [re, label] of known) if (re.test(w)) return label;
  return 'Check';
}

/**
 * How long a 429 asks to wait. A network's share of new designs comes back
 * at UTC midnight (storage_rate), so a wait past an hour is the day's limit.
 */
function waitLabel(s) {
  if (!(s > 0)) return 'Wait';
  if (s < 100) return `Wait ${s} s`;
  return s <= 3600 ? `Wait ${Math.ceil(s / 60)} min` : 'Limit today';
}

/** The server's failure code as one or two words (docs/API.md). */
function refusal(e) {
  const code = String(e?.data?.failures?.[0]?.reason || e?.data?.error || '');
  const labels = {
    mass: 'Mass', height: 'Height', footprint: 'No fit', packing_budget: 'No fit', piece_limit: 'Full',
    folding_required: 'Fold first', invalid_design: 'Invalid', unload_first: 'Unload first', window_closed: 'Closed',
    nothing_to_launch: 'Empty', launch_cooldown: 'Cooldown', ship_in_transit: 'In transit', ship_landed: 'Landed', ship_unused: 'Unused',
    no_ship: 'No ship', 'Invalid ship': 'No ship', 'Invalid slot': 'Bad slot',
    'Slots require pallet mode': 'Bay mode', 'Invalid quantity': 'Bad quantity', 'Invalid manifest mode': 'Bad mode',
    design_hidden: 'Hidden', design_quota: 'Design limit', publish_held: 'Held', storage_full: 'Storage full',
    'Design belongs to another player': 'Not yours',
    'Design not found': 'Not found', overloaded: 'Busy', busy: 'Busy',
  };
  if (Object.hasOwn(labels, code)) return labels[code];
  if (e?.status === 429 || code === 'storage_rate') return waitLabel(e?.retryAfter);
  if (e?.status === 503) return 'Busy';
  return e?.status === 404 ? 'Not found' : e?.status ? 'Refused' : 'Offline';
}

/** A field path from the server (`parts[2].notes`) as one or two words: PART 3 NOTES. */
function fieldLabel(path) {
  if (typeof path !== 'string' || !path) return null;
  const part = /^parts\[(\d+)\]\.?(.*)$/.exec(path);
  const key = (part ? part[2] : path).split('.').filter(Boolean).pop()?.slice(0, 18) || '';
  return part ? `Part ${Number(part[1]) + 1}${key ? ' ' + key : ''}` : key || null;
}

/** Why the server would not keep a pasted design, in one or two words (docs/API.md, Designs). */
function saveRefusal(e) {
  const code = String(e?.data?.error || '');
  if (code === 'unknown_design_field' || code === 'bad_design_field') {
    return fieldLabel(e.data.field ?? e.data.path) || (code === 'unknown_design_field' ? 'Unknown field' : 'Bad field');
  }
  const labels = {
    bad_design_name: 'Bad name', design_too_large: 'Too large', 'Request body too large': 'Too large',
    'Design JSON is too large': 'Too large', 'Design JSON is too deeply nested': 'Too deep',
    'Design numbers must be finite': 'Bad number', design_quota: 'Design limit', design_hidden: 'Hidden',
    storage_full: 'Storage full', publish_held: 'Held',
    'Design id collision': 'Try again', 'Expected JSON body': 'Invalid',
  };
  if (Object.hasOwn(labels, code)) return labels[code];
  if (e?.status === 413) return 'Too large';
  // the physics check's first message (the same words computeDesign uses)
  if (e?.status === 400 && code) { const p = pasteProblem('', code, false).label; if (p !== 'Invalid') return p; }
  if (e?.status === 429 || e?.status === 503 || !e?.status) return refusal(e);
  return 'Not saved';
}

/** A paste problem as one or two words, and where it is. */
function pasteProblem(text, message, isJson) {
  if (isJson) {
    const at = /position (\d+)/.exec(message);
    const pos = at ? Number(at[1]) : text.length;
    return { label: `JSON L${text.slice(0, pos).split('\n').length}`, at: pos };
  }
  const part = /^parts\[(\d+)\]/.exec(message);
  if (part) return { label: `Part ${Number(part[1]) + 1}` };
  const known = [
    [/^name longer/, 'Name long'], [/^name/, 'No name'], [/^format/, 'Format'], [/^kind/, 'Kind'],
    [/^parts must/, 'No parts'], [/^more than/, 'Too many'], [/^Stowed/i, 'Stowed'],
  ];
  for (const [re, label] of known) if (re.test(message)) return { label };
  return { label: 'Invalid' };
}

function el(tag, cls, text, parent) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  if (parent) parent.append(e);
  return e;
}

/**
 * Up to five readouts, picked by what the machine is. With an envelope on,
 * the first three are the shipping checks: mass against the envelope's
 * payload, and the height and width the design stands at in it (the way
 * the packer stands it).
 */
function hallStats(st, env, fit) {
  if (!st?.ok) return [];
  const p = st.perf || {};
  if (env) {
    const b = st.states?.stowed || st;
    const tilt = fit?.pose?.tilt || 'none';
    const up = UP_AXIS[tilt], hull = b.hull || {};
    const r = tilt === 'z' ? hull.x : tilt === 'x' ? hull.z : hull.y;
    const out = [['MASS', `${fmtMass(st.mass_kg)} / ${fmtMass(env.payload)}`], ['HEIGHT', fmtLen(b.bbox.size[up])]];
    if (r != null) out.push(['WIDTH', fmtLen(2 * r)]);
    out.push(['COST', fmtJ(st.cost_J)]);
    return out;
  }
  const out = [['MASS', fmtMass(st.mass_kg)], ['COST', fmtJ(st.cost_J)]];
  const c = [];
  if (p.reactor_W > 0) c.push(['POWER', formatSI(p.reactor_W, 'W')]);
  if (p.rotor_thrust_N != null) c.push(['FLIGHT', p.can_fly ? `${p.hover_minutes.toPrecision(2)} min` : 'NONE']);
  if (p.top_speed_mps > 0) c.push(['SPEED', `${(p.top_speed_mps * 3.6).toPrecision(2)} km/h`]);
  if (p.range_km > 0) c.push(['RANGE', `${p.range_km.toPrecision(3)} km`]);
  if (p.dig) c.push(['DIG', fmtLen(p.dig.usable_depth_m)]);
  if (p.solar_W > 0) c.push(['SOLAR', formatSI(p.solar_W, 'W')]);
  if (p.battery_Wh > 0) c.push(['BATTERY', formatSI(p.battery_Wh, 'Wh')]);
  if (p.compute_W > 0) c.push(['COMPUTE', formatSI(p.compute_W, 'W')]);
  return out.concat(c.slice(0, 3));
}

/** Copies of one design per slot in a manifest (slot -1 for the bay). */
function copiesBySlot(m, id) {
  const out = new Map();
  for (const it of m?.items || []) if (it.design_id === id) out.set(it.slot ?? -1, (out.get(it.slot ?? -1) || 0) + (it.qty || 0));
  return out;
}

export async function create(ctx) {
  const { renderer, session, hud } = ctx;
  const data = createData(session);

  // ---------- world ----------
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BACKGROUND);
  const rig = createLighting();
  rig.setLook(HALL_LOOK);
  rig.uniforms.uLHazeA.value.set(HAZE.away);
  rig.uniforms.uLHazeB.value.set(HAZE.toward);
  rig.setGround(0);
  rig.setEnv(HALL_ENV);

  const hall = createHall(rig);
  const workbench = new THREE.Group();
  workbench.add(hall.figure, hall.stand);
  scene.add(hall.group, workbench);
  rig.adopt(hall.figure, { cast: true });
  // the stand's top takes contact shade like the floor; it casts nothing itself
  hall.stand.children[0].material = rig.lit(hall.stand.children[0].material, 'ground');
  rig.adopt(hall.stand, { cast: false });
  rig.adopt(hall.group, { cast: false });

  const envelope = createEnvelope();
  workbench.add(envelope.group);
  rig.adopt(envelope.deck, { cast: true });
  const ship = createShip(rig);
  scene.add(ship.group);
  ctx.progress(0.4);

  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 1100);
  const orbit = createOrbit(camera, ctx.canvas, { onTap });
  orbit.to({ target: new THREE.Vector3(0, 1, 0), dist: 9, yaw: 0.75, pitch: 0.3 });
  orbit.jump();

  // the print: a plane that clips the new design from above while an accent
  // slice rises through it, so a machine is built in front of you
  const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e6);
  const clipClones = new Map();
  const scan = new THREE.Group();
  const scanFill = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), glow(PALETTE.accent, { transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide }));
  scanFill.rotation.x = -Math.PI / 2;
  const sq = [-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5];
  const scanEdge = new THREE.LineLoop(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(sq, 3)), new THREE.LineBasicMaterial({ color: PALETTE.accent, transparent: true }));
  scan.add(scanFill, scanEdge);
  scan.visible = false;
  workbench.add(scan);
  const ghost = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color: COLORS.line, transparent: true, opacity: 0, depthWrite: false }));
  ghost.visible = false;
  workbench.add(ghost);
  const pickBox = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color: PALETTE.paper, transparent: true, opacity: 0.95, depthTest: false }));
  pickBox.renderOrder = 5; pickBox.visible = false; pickBox.matrixAutoUpdate = false;
  scene.add(pickBox);
  for (const o of [scan, scanFill, scanEdge, ghost, pickBox]) { o.raycast = () => {}; o.userData.adfSkip = true; }

  // ---------- state ----------
  const S = {
    active: false, focus: 'design', overlay: null, tab: 'founder',
    lists: { founder: [], all: [], mine: [] }, loaded: false,
    id: null, rec: null, model: null, r: 1,
    env: null, fit: null, morph: 1, lift: 0, standR: 1, overflowOn: false,
    print: null, hop: null, shake: null, fresh: null,
    ships: [], cooldown: null, clockSkewMs: 0, launching: false, clockTimer: 0, lastClockRefresh: 0,
    shipId: 1, slot: null, entry: null,
    paste: { text: '', rec: null },
    events: null,
    who: session.player?.id ?? null,   // the player the lists and the stand were read for
    // bumped by enter() and exit(): async work started under an older value
    // belongs to a visit that is over and must not touch the HUD, hash or input
    gen: 0,
    refuse: null, shipGen: 0,
  };
  const serverNow = () => Date.now() + S.clockSkewMs;
  // the shell changes the hash first and calls exit() only after its fade, so
  // a hash that has moved on also means this visit is over
  const live = (g) => S.active && g === S.gen && /^#\/factory(\/|\?|$)/.test(location.hash);

  const cargoByShip = new Map([1, 2, 3].map((id) => [id, createCargo(() => data.ship(id), {
    onChange: (manifest) => {
      const site = manifest.ship?.site;
      const pieces = (manifest.items || []).reduce((a, it) => a + (it.qty || 0), 0);
      const current = S.ships.find((ship) => ship.number === id);
      const moved = site && current && current.site !== site;
      if (current && (moved || current.pieces !== pieces)) {
        S.ships = S.ships.map((ship) => ship === current ? { ...ship, site: site || ship.site, pieces } : ship);
      }
      if (id === S.shipId) {
        if (moved && S.active) drawList();
        buildShip();
      } else if (S.active && !S.overlay) {
        setHud();
      }
    },
  })]));
  const cargo = () => cargoByShip.get(S.shipId);
  const M = () => cargo().shown;
  const shipSite = () => M()?.ship?.site || S.ships.find(({ number }) => number === S.shipId)?.site || 'jezero';
  const twoShips = () => S.ships.length > 1;
  const currentShipRow = () => S.ships.find(({ number }) => number === S.shipId) || null;
  const currentShipEditable = () => { const row = currentShipRow(); return !row || !row.status || row.status === 'loading'; };
  const transitShip = () => S.ships.find((s) => s.status === 'in_transit' && s.lands_at_ms != null) || null;
  const loadingShips = () => S.ships.filter((s) => !s.status || s.status === 'loading');
  const hasLoadedShip = () => !session.spectator && (loadingShips().some((s) => (s.pieces || 0) > 0) || (currentShipEditable() && shipPieces() > 0));
  const cooldownActive = () => !session.spectator && !loadingShips().length && !!S.cooldown?.active && S.cooldown.next_salvo_at_ms > serverNow();
  // Watch opens where the flight is now and follows it from there to the ground (flightFollow.js).
  const watchRoute = (t) => {
    const base = followStageAt(evaluateTransit(t, serverNow())?.t ?? 0, t.site || 'jezero').hash;
    const id = t.id || t.ship_id;
    return id ? `${base}?watch=${encodeURIComponent(id)}&follow=1` : base;
  };

  // ---------- DOM ----------
  const ui = ctx.ui;
  const col = el('div', 'fx-col', null, ui);
  const sw = el('div', 'fx-switch', null, col);
  const tabBtns = {
    founder: el('button', 'btn quiet', 'Founder', sw), all: el('button', 'btn quiet', 'All', sw), mine: el('button', 'btn quiet', 'Mine', sw),
  };
  for (const t of TABS) tabBtns[t].onclick = () => setTab(t);
  const names = el('div', 'fx-names', null, col);
  // your own design can be deleted from here: the first tap asks, a second tap on the same button deletes
  const delBtn = el('button', 'btn quiet fx-name del', 'Delete', col);
  delBtn.onclick = () => deleteCurrent();
  // the two other ways in: paste JSON, or let your agent build it (the shell's play screen has its link)
  const addBtn = el('button', 'btn quiet fx-name add', 'Paste', col);
  addBtn.onclick = () => openPaste();
  const agentBtn = el('button', 'btn quiet fx-name', 'Agent', col);
  agentBtn.onclick = () => (session.spectator ? ctx.login() : ctx.play());
  const shipSw = el('div', 'fx-switch', null, col);
  const shipBtns = [1, 2, 3].map((id) => el('button', 'btn quiet', `Ship ${id}`, shipSw));
  shipBtns.forEach((button, i) => { button.onclick = () => showShip(i + 1); });
  const siteSw = el('div', 'fx-switch', null, col);
  const siteBtns = { jezero: el('button', 'btn quiet', 'Jezero', siteSw), korolev: el('button', 'btn quiet', 'Korolev', siteSw) };
  siteBtns.jezero.onclick = () => chooseSite('jezero');
  siteBtns.korolev.onclick = () => chooseSite('korolev');

  // the envelope preview: tap PALLET or BAY to draw it, tap it again to clear
  const envSw = el('div', 'fx-switch fx-float fx-env', null, ui);
  const envBtns = { pallet: el('button', 'btn quiet', 'Pallet', envSw), bay: el('button', 'btn quiet', 'Bay', envSw) };
  envBtns.pallet.onclick = () => setEnv(S.env === 'pallet' ? null : 'pallet');
  envBtns.bay.onclick = () => setEnv(S.env === 'bay' ? null : 'bay');

  const warn = el('div', 'fx-float fx-warn', null, ui);

  const paste = el('div', 'fx-float fx-paste', null, ui);
  const area = el('textarea', 'num', null, paste);
  area.spellcheck = false; area.autocapitalize = 'off'; area.autocomplete = 'off';
  area.placeholder = '{ "format": "adf/0", ... }';
  const pasteErr = el('div', 'err', '', paste);
  let pasteTimer = 0;
  paste.hidden = true; warn.hidden = true;
  area.addEventListener('input', () => { clearTimeout(pasteTimer); pasteTimer = setTimeout(readPaste, 250); });

  // the numbers beside each pallet in the dispenser
  const tags = Array.from({ length: PALLET.count }, () => { const t = el('div', 'fx-tag num', '', ui); t.hidden = true; return t; });

  // ---------- design objects ----------
  function clipify(root) {
    root.traverse((o) => {
      const m = o.material; if (!m) return;
      if (m.isMeshToonMaterial) {
        let c = clipClones.get(m);
        if (!c) { c = m.clone(); c.clippingPlanes = [clip]; clipClones.set(m, c); }
        o.material = c;
      } else m.clippingPlanes = [clip];
    });
  }

  function setCast(root, on) {
    root.traverse((o) => { if (o.isMesh && o.material && !o.material.transparent && !o.userData.adfSkip && o.material.userData?.adfLit) { if (on) o.layers.enable(CAST_LAYER); else o.layers.disable(CAST_LAYER); } });
    rig.invalidate();
  }

  function dropModel() {
    if (!S.model) return;
    envelope.overflow(null, null, 0, false); S.overflowOn = false;
    S.model.dispose(); S.model = null;
    rig.invalidate();
  }

  function showDesign(rec, style = 'quick') {
    dropModel();
    S.rec = rec; S.print = null; scan.visible = false; ghost.visible = false; clip.constant = 1e6;
    S.hop = null; S.shake = null;
    if (!rec?.design || rec.stats?.ok === false) {
      S.fit = null;
      placeProps(null);
      frame(style === 'none');
      drawWarnings();
      return;
    }
    const model = createModel(rec, { seams: true });
    clipify(model.anim);
    rig.adopt(model.anim, { cast: true });
    workbench.add(model.anim);
    S.model = model;
    const size = model.boxes.deployed.size;
    S.r = Math.max(0.15, size.length() / 2);
    refit();
    // a fresh design arrives in the state the envelope asks for
    S.morph = S.env ? 0 : 1;
    S.lift = S.env ? envelope.base(S.env) : 0;
    model.setMorph(S.morph);
    pose();
    placeProps(size);
    frame(style === 'none', style === 'arrive');
    if (style !== 'none') {
      const arrive = style === 'arrive';
      const h = currentHeight();
      S.print = { t: arrive ? -0.9 : 0, dur: arrive ? 2.6 : 0.8, top: h, arrive };
      clip.constant = 0;
      setCast(model.anim, false);
      const b = model.boxes[S.morph < 0.5 ? 'stowed' : 'deployed'].size;
      scan.scale.set(Math.max(b.x, b.z) * 1.08 + 0.04, 1, Math.max(b.x, b.z) * 1.08 + 0.04);
      ghost.scale.set(b.x, h, b.z); ghost.position.set(0, STAND_H + S.lift + h / 2, 0);
      ghost.visible = arrive;
    }
    drawWarnings();
  }

  /** Height of the design as it stands now (stowed the way the packer stands it). */
  function currentHeight() {
    const M2 = S.model;
    if (S.morph >= 0.5) return M2.boxes.deployed.size.y;
    return M2.boxes.stowed.size.getComponent(UP_AXIS[S.fit?.pose?.tilt || 'none']);
  }

  const qPose = new THREE.Quaternion(), Y_AXIS = new THREE.Vector3(0, 1, 0);
  /**
   * Places the model for the current fold value. Deployed: upright, centred
   * on the stand. Stowed in an envelope: where and how the packer puts it
   * (shifted, turned, laid on its side), so what you see is what loads.
   */
  function pose() {
    const Mo = S.model; if (!Mo) return;
    const m = ease(S.morph), st = Mo.boxes.stowed, dp = Mo.boxes.deployed;
    const p = S.fit?.pose, tilt = p?.tilt || 'none';
    Mo.setMorph(S.morph);
    Mo.frame.position.lerpVectors(st.centre, dp.centre, m).multiplyScalar(-1);
    qPose.setFromAxisAngle(Y_AXIS, (p?.rot_y || 0) * D2R).multiply(TILT[tilt]);
    Mo.holder.quaternion.slerpQuaternions(qPose, TILT.none, m);
    const hs = p ? p.pos[1] : st.size.getComponent(UP_AXIS[tilt]) / 2, hd = dp.size.y / 2;
    Mo.holder.position.set((p?.pos[0] || 0) * (1 - m), STAND_H + S.lift + hs + (hd - hs) * m, (p?.pos[2] || 0) * (1 - m));
  }

  /** The server packer's answer for the design in the previewed envelope, and the cage's colour. */
  function refit() {
    S.fit = S.model && S.env ? fitOnStand(S.env, S.rec) : null;
    envelope.setBad(!!S.fit && !S.fit.fits);
  }
  const problem = () => S.focus === 'design' ? !!S.fit && !S.fit.fits : (M()?.failures?.length || 0) > 0;

  /** Person, stand and floor grid sized to what is on the stand. */
  function placeProps(size) {
    const sx = size?.x ?? 0, sz = size?.z ?? 0, maxDim = size ? Math.max(sx, size.y, sz) : 1.8;
    const small = maxDim < 1.2;
    hall.grid(small ? 0.1 : 1, 0, 0, Math.max(small ? 2.5 : 8, maxDim * 2.4), Math.max(16, maxDim * 4));
    S.standGoal = size ? Math.max(small ? 0.45 : 0.9, Math.max(sx, sz) / 2 * 1.08 + (small ? 0.08 : 0.3)) : 1.2;
  }

  /** Puts the person beside the stand, to the right of the opening view. */
  function placeFigure() {
    const off = S.standR + 0.7;
    hall.figure.position.set(off * 0.68, 0, -off * 0.73);
    hall.figure.rotation.y = 0.9;
  }

  /**
   * Where the picture goes. In portrait the HUD sits top and bottom, so the
   * picture moves down a little. In the ship view the rack moves left, so
   * the numbers beside the decks have room. With the paste box open the
   * model moves into the free part of the screen (beside or below it).
   */
  function applyView() {
    const w = S.vw || innerWidth, h = S.vh || innerHeight;
    let ox = 0, oy = camera.aspect < 0.8 ? -h * 0.05 : 0;
    S.fitView = { x: 1, y: 1 };
    if (S.focus === 'ship' && !S.overlay) { ox = w * (camera.aspect < 0.8 ? 0.1 : 0.08); oy = camera.aspect < 0.8 ? h * 0.048 : 0; }
    const showStand = S.focus !== 'ship' || camera.aspect >= 0.8;
    if (workbench.visible !== showStand) {
      workbench.visible = showStand;
      rig.invalidate();
    }
    const box = S.overlay === 'paste' ? paste : null;
    if (box && !box.hidden) {
      const r = box.getBoundingClientRect();
      const below = { top: r.bottom + 24, bottom: h - 120 };
      const side = { left: r.right + 24, right: w - 8 };
      const belowArea = w * Math.max(0, below.bottom - below.top);
      const sideArea = h * Math.max(0, side.right - side.left);
      if (sideArea >= belowArea) {
        ox = -((side.left + side.right) / 2 - w / 2); oy = 0;
        S.fitView.x = Math.max(0.2, (side.right - side.left) / w);
      } else {
        oy = -((below.top + below.bottom) / 2 - h / 2);
        S.fitView.y = Math.max(0.15, (below.bottom - below.top) / h);
      }
    }
    if (ox || oy) camera.setViewOffset(w, h, ox, oy, w, h); else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  }

  /** Like frameDistance, but for the part of the screen S.fitView leaves free. */
  function fitDistance(r, margin) {
    const tv = Math.tan((camera.fov * D2R) / 2), th = tv * camera.aspect;
    const a = Math.min(Math.atan(tv * (S.fitView?.y ?? 1)), Math.atan(th * (S.fitView?.x ?? 1)));
    return (r / Math.sin(a)) * margin;
  }

  const shipCentre = new THREE.Vector3();
  /** Points the camera at whatever has the focus. */
  function frame(instant, arrive) {
    if (S.focus === 'ship') {
      // the whole rack and a pulled-out pallet, between the HUD's top and bottom rows
      const ex = ship.extent(shipCentre);
      const portrait = camera.aspect < 0.8;
      const tv = Math.tan((camera.fov * D2R) / 2), th = tv * camera.aspect;
      const fy = portrait ? 0.68 : 0.72, fx = portrait ? 0.74 : 0.6;
      const dist = Math.max(ex.halfH / (tv * fy), ex.halfW / (th * fx)) + ex.halfD;
      orbit.to({ target: ex.centre, dist, yaw: ship.yaw, pitch: 0.3, min: 6, max: 140 }, instant ? 9 : 1.8);
      if (instant) orbit.jump();
      return;
    }
    let r, target, pitch = 0.3;
    if (S.env) {
      // the envelope, and whatever of the design rises above it
      const e = ENVELOPES[S.env], base = envelope.base(S.env);
      const b = S.model ? S.model.boxes.stowed.size : null;
      const up = b ? b.getComponent(UP_AXIS[S.fit?.pose?.tilt || 'none']) : 0;
      const wide = b ? Math.max(e.radius, Math.hypot(b.x, b.y, b.z) / 2) : e.radius;
      const h = Math.max(base + e.height, base + up);
      r = Math.hypot(wide, h / 2) * 0.98;
      target = new THREE.Vector3(0, STAND_H + h / 2, 0);
      pitch = S.env === 'pallet' ? 0.42 : 0.2;
    } else if (S.model) {
      const size = S.model.boxes.deployed.size;
      r = S.r;
      target = new THREE.Vector3(0, STAND_H + size.y / 2, 0);
      if (size.y < 0.25 * Math.max(size.x, size.z)) pitch = 0.6;
    } else { r = 1.2; target = new THREE.Vector3(0, 0.9, 0); }
    const dist = fitDistance(r, 1.2);
    orbit.to({ target, dist, pitch, min: Math.min(r * 0.9, 3), max: Math.min(dist * 4, 420) }, instant ? 9 : 2.4);
    if (instant) orbit.jump();
    else if (arrive) orbit.cur.dist = Math.max(orbit.cur.dist, dist * 1.5);
  }

  // ---------- envelope ----------
  /** A preview only: the ship's own mode is changed in the ship view. */
  function setEnv(kind) {
    S.env = kind; envelope.set(kind);
    refit();
    S.overflowOn = false; envelope.overflow(null, null, 0, false);
    drawEnv(); frame(false);
    if (S.active && !S.overlay) setHud();
  }

  function drawEnv() {
    envSw.hidden = S.focus !== 'design' || !!S.overlay;
    envBtns.pallet.classList.toggle('on', S.env === 'pallet');
    envBtns.bay.classList.toggle('on', S.env === 'bay');
    envelope.hide(S.focus === 'ship');
  }

  // ---------- ship ----------
  // a spectator has no ship of their own; show them the pallet dispenser
  const isPallets = () => !M() || M().mode === 'pallets';
  const shipPieces = () => (M()?.items || []).reduce((a, it) => a + (it.qty || 0), 0);
  const slotPieces = (slot) => (M()?.items || []).filter((it) => it.slot === slot).reduce((a, it) => a + (it.qty || 0), 0);
  const slotMass = (slot) => M()?.slots?.find((s) => s.slot === slot)?.mass_kg ?? 0;
  const slotUnplaced = (slot) => (M()?.failures || []).filter((f) => (isPallets() ? f.slot === slot : true)).reduce((a, f) => a + (f.qty || 0), 0);
  const palletPayload = () => M()?.ship?.pallet?.payload_kg ?? PALLET.payload_kg;

  function showShip(id) {
    if (id === S.shipId) return;
    S.shipId = id; S.slot = null; S.entry = null; S.refuse = null;
    ship.setLoad(null, new Map());
    drawPick();
    setHud();
    buildShip();
    void cargo().read();
  }

  async function buildShip() {
    const m = M(), id = S.shipId, gen = ++S.shipGen;
    const ids = [...new Set((m?.items || []).map((it) => it.design_id))];
    const recs = new Map(await Promise.all(ids.map(async (id) => [id, await data.get(id)])));
    if (gen !== S.shipGen) return;
    S.recs = recs; S.recsGen = gen;
    const reframe = S.drawnShip !== id || S.drawnMode !== m?.mode;
    if (S.drawnShip === id && S.drawnMode && reframe) { S.slot = null; S.entry = null; }
    S.drawnShip = id; S.drawnMode = m?.mode;
    ship.setLoad(m, recs);
    // the picked copy, in the new load (the packer may have moved it), or nothing
    if (S.entry) { const old = S.entry; S.entry = ship.entries().find((e) => e.design_id === old.design_id && e.slot === old.slot) || null; }
    drawTarget(); drawPick(); drawTags();
    if (reframe && S.focus === 'ship' && !S.overlay) frame(false);
    if (S.active && !S.overlay) setHud();
  }

  /**
   * The pallet the server's "any" will fill, worked out with its own packer
   * (fit.js). Only for marking it; the request itself says "any".
   */
  let nextMemo = { key: null, slot: null };
  function nextSlot() {
    const m = M(), rec = S.rec;
    const key = `${m?.version}|${rec?.id}|${S.recsGen}`;
    if (nextMemo.key !== key) nextMemo = { key, slot: m && S.recs ? nextPallet(m, S.recs, rec) : null };
    return nextMemo.slot;
  }

  /** Lights where LOAD will go: the chosen pallet, the next free one, or the bay. */
  function drawTarget() {
    const pallets = isPallets();
    ship.select(pallets ? S.slot : null);
    ship.target(!M() ? null : pallets ? (S.slot ?? nextSlot()) : 'bay');
  }

  function selectSlot(slot) {
    S.slot = slot; S.entry = null;
    drawTarget(); drawPick(); drawTags();
    frame(false);
    setHud();
  }

  function drawPick() {
    const e = S.entry;
    pickBox.visible = !!e && S.focus === 'ship';
    if (e) { ship.group.updateMatrixWorld(true); ship.entryBox(e, pickBox.matrix); pickBox.matrixWorldNeedsUpdate = true; }
  }

  const tagAt = new THREE.Vector3(), tagRight = new THREE.Vector3(1, 0, 0);
  function drawTags() {
    const on = S.focus === 'ship' && !S.overlay && S.active;
    const pallets = isPallets();
    tags.forEach((t, s) => {
      const n = pallets ? slotPieces(s) : s === 0 ? shipPieces() : 0;
      const lost = pallets ? slotUnplaced(s) : s === 0 ? slotUnplaced(null) : 0;
      // with a pallet chosen its numbers are in the HUD; no label lies over the pulled-out cargo
      const show = on && (pallets ? S.slot == null && (n > 0 || lost > 0) : s === 0);
      t.hidden = !show;
      if (!show) return;
      const mass = pallets ? slotMass(s) : M()?.mass_kg || 0;
      t.textContent = (n ? `${n} ${n === 1 ? 'pc' : 'pcs'}  ${fmtMass(mass)}` : '0 pcs') + (lost ? `\n${lost} unplaced` : '');
      t.classList.toggle('on', pallets && s === S.slot);
      t.classList.toggle('bad', lost > 0);
    });
  }
  function placeTags() {
    if (S.focus !== 'ship') return;
    const w = S.vw || innerWidth, h = S.vh || innerHeight;
    // one column beside the decks' outer edges (the view leaves room on the right)
    tagRight.setFromMatrixColumn(camera.matrixWorld, 0).setY(0).normalize();
    const at = [];
    tags.forEach((t, s) => {
      if (t.hidden) return;
      ship.labelAt(s, tagAt, tagRight, 1).project(camera);
      const x = Math.min(((tagAt.x + 1) / 2) * w + 8, w - t.offsetWidth - 6);
      at.push({ t, x, y: ((1 - tagAt.y) / 2) * h - 17 });
    });
    // bottom pallet first; each label keeps a line clear of the one below it
    at.sort((a, b) => b.y - a.y);
    for (let i = 1; i < at.length; i++) at[i].y = Math.min(at[i].y, at[i - 1].y - 18);
    for (const a of at) a.t.style.transform = `translate(${Math.round(a.x)}px, ${Math.round(a.y)}px)`;
  }

  /**
   * The pallet under a tap in the ship view: decks are matched by height on
   * screen, so each owns a band as tall as the gap to its neighbours (about
   * 80 px on a phone) however edge-on it looks. null outside the rack.
   */
  function bandAt(x, y) {
    const w = S.vw || innerWidth, h = S.vh || innerHeight;
    tagRight.setFromMatrixColumn(camera.matrixWorld, 0).setY(0).normalize();
    const bands = ship.bands(camera, w, h, tagRight);
    if (!bands.length) return null;
    const x0 = Math.min(...bands.map((b) => b.x0)) - 24, x1 = Math.max(...bands.map((b) => b.x1)) + 24;
    if (x < x0 || x > x1) return null;
    const ys = bands.map((b) => b.y).sort((a, b) => a - b);
    let pitch = Infinity;
    for (let i = 1; i < ys.length; i++) pitch = Math.min(pitch, ys[i] - ys[i - 1]);
    let best = null, bd = Infinity;
    for (const b of bands) { const d = Math.abs(y - b.y); if (d < bd) { bd = d; best = b; } }
    return bd <= Math.max(pitch, 44) * 0.75 ? best.slot : null;
  }

  function setFocus(f, slot) {
    if (S.focus === f && slot === undefined) return;
    S.focus = f;
    if (f === 'ship') { if (slot != null && isPallets()) S.slot = slot; }
    else S.entry = null;
    S.refuse = null;
    drawTarget(); drawPick(); drawTags(); drawEnv(); drawList();
    applyView(); frame(false);
    setHud();
  }

  // ---------- list ----------
  function listNow() { return S.lists[S.tab] || []; }

  function drawList() {
    const spectator = session.spectator;
    const designMode = S.focus === 'design' && !S.overlay;
    col.hidden = !!S.overlay;
    sw.hidden = names.hidden = addBtn.hidden = agentBtn.hidden = !designMode;
    const rec = S.rec, deletable = designMode && !spectator && !!rec && rec.id === S.id && !rec.file && rec.id !== PASTE_ID &&
      rec.owner?.id === session.player?.id;
    delBtn.hidden = !deletable;
    if (deletable) {
      const confirm = S.confirm?.id === rec.id, said = S.delRefuse?.id === rec.id ? S.delRefuse.label : null;
      delBtn.textContent = said || (confirm ? 'Confirm' : 'Delete');
      delBtn.classList.toggle('new', confirm || !!said);
      delBtn.disabled = S.deleting === rec.id;
      delBtn.setAttribute('aria-label', confirm ? 'Confirm delete' : 'Delete design');
    }
    siteSw.hidden = S.focus !== 'ship' || !!S.overlay || spectator || !currentShipEditable();
    shipSw.hidden = S.focus !== 'ship' || !!S.overlay || spectator || !twoShips();
    shipBtns.forEach((b, i) => {
      b.classList.toggle('on', S.shipId === i + 1);
      b.setAttribute('aria-pressed', String(S.shipId === i + 1));
    });
    tabBtns.mine.hidden = spectator;
    for (const t of TABS) tabBtns[t].classList.toggle('on', S.tab === t);
    const site = shipSite();
    siteBtns.jezero.classList.toggle('on', site === 'jezero');
    siteBtns.korolev.classList.toggle('on', site === 'korolev');
    names.replaceChildren();
    let onEl = null;
    const list = listNow().slice();
    // a shared link can open a design that is in no list; it still belongs
    // in the list, selected, so you can see what you are looking at
    if (S.rec?.design && S.rec.id === S.id && S.id !== PASTE_ID && !list.some((d) => d.id === S.id)) list.unshift({ id: S.id, name: S.rec.design.name });
    for (const d of list) {
      const b = el('button', 'btn quiet fx-name', d.name, names);
      if (d.id === S.id) { b.classList.add('on'); onEl = b; }
      if (d.id === S.fresh) b.classList.add('new');
      b.onclick = () => pick(d.id);
    }
    onEl?.scrollIntoView({ block: 'nearest' });
  }

  function setTab(tab) {
    if (S.tab === tab) return;
    S.tab = tab; drawList();
    const list = listNow();
    if (list.length && !list.some((d) => d.id === S.id)) pick(list[0].id);
  }

  async function refreshLists() {
    const token = session.token;
    const [mine, all, founder, starters] = await Promise.all([data.mine(), data.all(), data.founder(), data.starters()]);
    if (token !== session.token) return;
    S.lists = { mine, all, founder }; S.starters = starters; S.loaded = true;
    if (session.spectator && S.tab === 'mine') S.tab = 'founder';
    drawList();
  }

  async function pick(id, style = 'quick', fallback = false) {
    const g = S.gen, token = session.token;
    S.id = id; S.refuse = null; S.confirm = null;
    drawList();
    const rec = await data.get(id);
    // another session now: the session callback picks again for it
    if (S.id !== id || !live(g) || token !== session.token) return;
    if (!rec && fallback) {
      const first = defaultId();
      if (first && first !== id) {
        const tab = TABS.find((key) => S.lists[key].some((entry) => entry.id === first));
        if (tab) S.tab = tab;
        return pick(first, style);
      }
    }
    const hash = rec ? '#/factory/' + encodeURIComponent(rec.id) : '#/factory';
    if (S.focus === 'design') ctx.replace(hash);
    S.id = rec?.id ?? null;
    showDesign(rec, style);
    drawList();
    drawTarget();
    if (!S.overlay) setHud();
  }

  /** First view: your newest design, else a starter vehicle, never a building. */
  function defaultId() {
    if (!session.spectator && S.lists.mine.length) return S.lists.mine[0].id;
    const f = S.lists.founder;
    for (const name of S.starters || []) { const d = f.find((x) => x.name === name); if (d) return d.id; }
    return (f.find((d) => d.kind === 'vehicle') || f[0] || S.lists.all[0])?.id;
  }

  // ---------- HUD ----------
  function testHash(rec) {
    const site = shipSite();
    return rec?.file ? `#/mars/${site}?file=${rec.file}` : `#/mars/${site}?test=${encodeURIComponent(rec.id)}`;
  }
  const needLogin = (fn) => () => (session.spectator ? ctx.login() : fn());

  /** Characters the crumb line can hold before it meets the account name top right. */
  function crumbRoom() {
    const w = S.vw || innerWidth;
    const tr = hud.el.querySelector('.tr')?.getBoundingClientRect();
    const right = tr && tr.width ? tr.left : w - 16;
    return Math.max(6, Math.floor((right - 66) / CH));
  }

  function loadAction(label = 'Load', allowPrimary = true) {
    const rec = S.rec, spectator = session.spectator;
    // a refused load answers in the button itself for a moment
    if (S.refuse?.what === 'load') return { label: S.refuse.label, onClick: () => {} };
    const off = !rec?.stats?.ok || (!!rec.file && !spectator) || rec.id === PASTE_ID;
    return { label, primary: allowPrimary && !off && !problem(), disabled: off, onClick: needLogin(loadCurrent) };
  }

  function launchAction(ready) {
    if (S.refuse?.what === 'launch') return { label: S.refuse.label, onClick: () => {} };
    return { label: 'Launch', primary: ready && !S.launching, disabled: !ready || S.launching, onClick: needLogin(launchSalvo) };
  }

  function setHud() {
    // the HUD belongs to whichever scene is on screen or on its way
    if (!S.active || !/^#\/factory(\/|\?|$)/.test(location.hash)) return;
    const spectator = session.spectator;
    const room = crumbRoom();
    const transit = !spectator ? transitShip() : null;
    const onCooldown = !transit && cooldownActive();
    const canLaunch = !transit && !onCooldown && hasLoadedShip();
    if (S.overlay === 'paste') {
      const ok = !!S.paste.rec && !S.paste.saving && S.paste.refused !== area.value;
      hud.set({ crumb: ['Factory', 'Paste'], back: closeOverlay, stats: ok ? hallStats(S.paste.rec.stats) : [],
        actions: [{ label: 'Save', primary: ok, disabled: !ok, onClick: needLogin(savePaste) }] });
    } else if (S.focus === 'ship') {
      const m = M(), pallets = isPallets();
      const limit = pallets ? PALLET.count * palletPayload() : m?.ship?.payload_kg || STARSHIP.payload_kg;
      const e = S.entry;
      const row = currentShipRow();
      const editable = currentShipEditable();
      const pieceName = e ? (m?.items || []).find((it) => it.design_id === e.design_id)?.name || '' : '';
      const stats = [['SHIP', `${fmtMass(m?.mass_kg || 0)} / ${fmtMass(limit)}`]];
      if (pallets && S.slot != null) {
        stats.push(['PALLET', `${fmtMass(slotMass(S.slot))} / ${fmtMass(palletPayload())}`], ['PIECES', `${slotPieces(S.slot)} / ${PALLET.max_pieces}`]);
        const lost = slotUnplaced(S.slot);
        if (lost) stats.push(['UNPLACED', `${lost}`]);
      }
      else stats.push(['PIECES', `${shipPieces()} / ${m?.ship?.max_pieces || STARSHIP.max_pieces}`]);
      if (transit) stats.push(['IN TRANSIT', fmtCountdown(transit.lands_at_ms - serverNow())]);
      else if (onCooldown) stats.push(['NEXT SALVO', fmtCooldown(S.cooldown.next_salvo_at_ms - serverNow())]);
      const actions = [];
      if (transit) {
        actions.push({ label: 'Watch', primary: true, onClick: () => ctx.nav(watchRoute(transit)) });
      } else if (!onCooldown) {
        if (!spectator && m && shipPieces() === 0 && editable) actions.push({ label: S.refuse?.what === 'mode' ? S.refuse.label : pallets ? 'Full bay' : 'Pallets', onClick: () => switchMode(pallets ? 'bay' : 'pallets') });
        if (e && editable) actions.push(S.refuse?.what === 'remove' ? { label: S.refuse.label, onClick: () => {} } : { label: 'Remove', onClick: needLogin(removePicked) });
        // LOAD names what it loads: the design on the stand, out of sight from here
        const name = S.rec?.design?.name || '';
        if (editable || spectator) actions.push(loadAction(name ? `Load ${shorten(name, 9)}` : 'Load', !canLaunch));
        if (!spectator) actions.push(launchAction(canLaunch));
      }
      const statusSub = !spectator && row?.status === 'in_transit' ? 'IN TRANSIT'
        : !spectator && row?.status === 'landed' ? 'LANDED'
        : !spectator && row?.status === 'unused' ? 'UNUSED'
        : null;
      const where = e ? pieceName : statusSub || (pallets ? (S.slot != null ? `Pallet ${S.slot + 1}` : 'Any pallet') : 'Full bay');
      hud.set({ crumb: ['Factory', twoShips() ? `Ship ${S.shipId}` : 'Ship'], sub: shorten(where.toUpperCase(), room), back: () => setFocus('design'), stats: stats.slice(0, 5), actions: actions.slice(0, 4) });
    } else {
      const rec = S.rec, ok = rec?.stats?.ok;
      const mine = rec && !spectator && rec.owner?.id === session.player?.id;
      const actions = [];
      // your own saved design: PUBLISH puts it in ALL; once done the line under the name says so
      // (and once published, UNPUBLISH takes it back out; the same slot, so four actions at most)
      const own = mine && ok && !rec.file && rec.id !== PASTE_ID;
      if (own && !canLaunch) {
        actions.push(S.refuse?.what === 'publish' ? { label: S.refuse.label, onClick: () => {} }
          : { label: rec.published ? 'Unpublish' : 'Publish', disabled: S.publishing === rec.id, onClick: publishCurrent });
      }
      if (ok) actions.push({ label: 'Test', onClick: () => ctx.nav(testHash(rec)) });
      actions.push({ label: 'Ship', onClick: () => setFocus('ship') });
      if (transit) {
        actions.push({ label: 'Watch', primary: true, onClick: () => ctx.nav(watchRoute(transit)) });
      } else if (!onCooldown) {
        if (ok) actions.push(loadAction(twoShips() ? `Load ${S.shipId}` : 'Load', !canLaunch));
        if (canLaunch) actions.push(launchAction(true));
      }
      const name = rec?.design?.name ? shorten(rec.design.name, Math.max(4, room - 'FACTORY / '.length)) : '';
      const env = S.env ? ENVELOPES[S.env] : null;
      const sub = !rec ? '' : !mine ? shorten((rec.owner?.name || '').toUpperCase(), room) : own && rec.published ? 'Published' : '';
      let stats = hallStats(rec?.stats, env, S.fit);
      if (transit) stats = stats.slice(0, 4).concat([['IN TRANSIT', fmtCountdown(transit.lands_at_ms - serverNow())]]);
      else if (onCooldown) stats = stats.slice(0, 4).concat([['NEXT SALVO', fmtCooldown(S.cooldown.next_salvo_at_ms - serverNow())]]);
      hud.set({ crumb: name ? ['Factory', name] : ['Factory'], sub, back: '#/starbase', stats, actions: actions.slice(0, 4) });
    }
    drawWarnings(); drawList(); drawEnv(); drawTags();
  }

  function drawWarnings() {
    const st = S.overlay === 'paste' ? S.paste.rec?.stats : S.rec?.stats;
    const list = (S.focus === 'design' && st?.ok && st.warnings) || [];
    const labels = [...new Set(list.map(warnLabel))];
    warn.hidden = !labels.length;
    if (!labels.length) return;
    // above the stats, wherever the HUD has put them on this screen
    const stats = hud.el.querySelector('.bl')?.getBoundingClientRect();
    const rows = hallStats(st, S.overlay ? null : S.env ? ENVELOPES[S.env] : null, S.fit).length;
    warn.style.bottom = stats?.height ? `${hud.el.getBoundingClientRect().bottom - stats.top + 10}px` : `calc(var(--pad-b) + ${rows * 16.5 + 10}px)`;
    warn.replaceChildren(...labels.map((w) => el('div', null, w)));
  }

  // ---------- actions ----------
  /** Pallets where a design gained copies between two manifests. */
  function landed(before, after, id) {
    const a = copiesBySlot(before, id), b = copiesBySlot(after, id), out = [];
    for (const [s, n] of b) if (n > (a.get(s) || 0) && s >= 0) out.push(s);
    return out;
  }

  /**
   * LOAD: one more copy of the design shown on the stand (not one still
   * on its way from the list), to the chosen pallet or, with none chosen,
   * wherever the server's packer finds room ("any"). Each tap is its own
   * relative write, queued, so two taps are two copies.
   */
  function loadCurrent() {
    const rec = S.rec, g = S.gen;
    if (!rec?.stats?.ok || rec.id === PASTE_ID || rec.file) return;
    const id = rec.id, pallets = isPallets(), shipId = S.shipId;
    const slot = pallets ? (S.slot ?? 'any') : undefined;
    const api = data.ship(shipId);
    cargo().write(() => api.add(id, 1, slot)).then((r) => {
      if (!live(g)) return;
      if (r.login) {
        if (session.spectator || session.legacy) ctx.login();
        return;
      }
      if (r.dropped && session.spectator) { ctx.login(); return; }
      if (r.dropped || shipId !== S.shipId) return;
      if (r.ok || r.landed) {
        if (S.rec?.id === id && S.focus === 'design') S.hop = { t: 0 };
        for (const s of landed(r.prior, M(), id)) ship.blink(s);
        return;
      }
      refuse(r.refused || r.error?.status ? refusal(r.error) : 'Offline', typeof slot === 'number' ? slot : null, 'load');
    });
  }

  /** The machine shakes its head, the envelope or pallet flashes and the button says why, briefly. */
  function refuse(label, slot, what) {
    if (what === 'load') S.shake = S.model && S.focus === 'design' ? { t: 0 } : null;
    if (what !== 'publish') {
      if (S.env && S.focus === 'design') envelope.flash();
      ship.flash(slot);
    }
    const r = S.refuse = { label, what };
    setHud();
    setTimeout(() => {
      if (S.refuse !== r) return;
      S.refuse = null;
      if (S.active && !S.overlay) setHud();
    }, 2000);
  }

  function removePicked() {
    const e = S.entry, g = S.gen; if (!e) return;
    const shipId = S.shipId, api = data.ship(shipId);
    const slot = isPallets() ? e.slot : undefined;
    cargo().write(() => api.add(e.design_id, -1, slot)).then((r) => {
      if (!live(g) || r.dropped || shipId !== S.shipId) return;
      if (r.login) { ctx.login(); return; }
      if (r.ok || r.landed) { if (S.entry === e) S.entry = null; drawPick(); setHud(); return; }
      refuse(r.refused || r.error?.status ? refusal(r.error) : 'Offline', e.slot, 'remove');
    });
  }

  function switchMode(mode) {
    const g = S.gen, shipId = S.shipId, api = data.ship(shipId);
    cargo().write(() => api.setMode(mode)).then((r) => {
      if (!live(g) || r.dropped || shipId !== S.shipId) return;
      if (r.login) { ctx.login(); return; }
      if (r.ok) { S.slot = null; S.entry = null; drawTarget(); frame(false); setHud(); return; }
      refuse(r.refused || r.error?.status ? refusal(r.error) : 'Offline', null, 'mode');
    });
  }

  /** PUBLISH puts your design in ALL; UNPUBLISH takes it out again (copies on ships stay). */
  async function publishCurrent() {
    const rec = S.rec, g = S.gen, token = session.token;
    if (!rec || S.publishing) return;
    const out = !!rec.published;
    S.publishing = rec.id; setHud();
    try {
      const r = await (out ? data.unpublish(rec.id) : data.publish(rec.id));
      rec.published = r?.published ?? !out;
    } catch (e) {
      if (live(g) && token === session.token && e?.status !== 401) refuse(e?.status ? refusal(e) : 'Offline', null, 'publish');
      return;
    } finally {
      if (S.publishing === rec.id) S.publishing = null;
    }
    if (!live(g) || token !== session.token) return;
    setHud();
    await refreshLists();
    if (live(g)) setHud();
  }

  async function chooseSite(site) {
    if (session.spectator) return ctx.login();
    const g = S.gen, token = session.token, id = S.shipId;
    try {
      const changed = await data.setSite(id, site);
      if (!live(g) || token !== session.token) return;
      S.ships = S.ships.map((s) => s.number === id ? changed : s);
      const c = cargoByShip.get(id);
      c.lost();
      await c.read();
      if (live(g)) drawList();
    } catch { /* quiet */ }
  }

  /** DELETE: one tap arms it for a few seconds, a second tap on the same button deletes. */
  async function deleteCurrent() {
    const rec = S.rec, g = S.gen, token = session.token;
    if (!rec || rec.file || rec.id === PASTE_ID || S.deleting || session.spectator) return;
    if (S.confirm?.id !== rec.id) {
      const c = S.confirm = { id: rec.id };
      S.delRefuse = null;
      drawList();
      setTimeout(() => { if (S.confirm === c) { S.confirm = null; drawList(); } }, 3500);
      return;
    }
    S.confirm = null; S.deleting = rec.id; drawList();
    try { await data.remove(rec.id); }
    catch (e) {
      if (!live(g) || token !== session.token || e?.status === 401 || session.isStale?.(e)) return;
      const r = S.delRefuse = { id: rec.id, label: refusal(e) };
      drawList();
      setTimeout(() => { if (S.delRefuse === r) { S.delRefuse = null; drawList(); } }, 2000);
      return;
    } finally {
      if (S.deleting === rec.id) S.deleting = null;
    }
    if (!live(g) || token !== session.token) return;
    // the next of yours takes the stand, else a starter
    for (const t of TABS) S.lists[t] = S.lists[t].filter((d) => d.id !== rec.id);
    S.id = null;
    await refreshLists();
    if (!live(g) || token !== session.token || S.id) return;
    if (!S.lists.mine.length && S.tab === 'mine') S.tab = 'founder';
    const next = defaultId();
    if (next) await pick(next, 'quick');
    else { ctx.replace('#/factory'); showDesign(null, 'none'); drawList(); setHud(); }
  }

  function openPaste(text) {
    S.overlay = 'paste'; paste.hidden = false;
    S.paste.back = S.id;
    if (text != null) area.value = text;
    applyView(); frame(false);
    readPaste();
    setHud();
    if (text == null) setTimeout(() => area.focus(), 50);
  }

  function readPaste() {
    const raw = area.value, text = raw.trim();
    S.paste.rec = null;
    let problem = null;
    if (text) {
      let design = null;
      try { design = JSON.parse(raw); } catch (e) { problem = pasteProblem(raw, String(e.message || ''), true); }
      if (design) {
        const stats = design && typeof design === 'object' ? computeDesign(design) : { ok: false, errors: ['parts must be a non-empty array'] };
        if (stats.ok) S.paste.rec = { id: PASTE_ID, design, stats, owner: session.player };
        else problem = pasteProblem(raw, String(stats.errors[0] || ''), false);
      }
    }
    // a text the server already refused keeps its reason until it is changed
    if (!problem && S.paste.rec && S.paste.refused === raw) problem = { label: S.paste.why };
    pasteErr.textContent = problem?.label || '';
    paste.classList.toggle('bad', !!problem);
    if (S.paste.rec) showDesign(S.paste.rec, S.rec?.id === PASTE_ID ? 'none' : 'quick');
    if (S.overlay === 'paste') setHud();
  }

  async function savePaste() {
    const rec = S.paste.rec, g = S.gen, text = area.value; if (!rec || S.paste.saving) return;
    S.paste.saving = true; setHud();
    try {
      const r = await data.save(rec.design);
      if (!live(g) || S.overlay !== 'paste') return;
      area.value = ''; S.paste.rec = null;
      closeOverlay(true);
      await refreshLists();
      if (!live(g)) return;
      S.tab = 'mine';
      await pick(r.id, 'none');
    } catch (e) {
      if (!live(g) || e?.status === 401 || session.isStale?.(e) || S.overlay !== 'paste') return;
      // the server's reason on the box's line; SAVE stays dark until the text changes
      const why = saveRefusal(e);
      if (area.value !== text) return;
      pasteErr.textContent = why;
      paste.classList.add('bad');
      S.paste.refused = text; S.paste.why = why;
    } finally {
      S.paste.saving = false;
      if (S.overlay === 'paste') setHud();
    }
  }

  function closeOverlay(keepPreview) {
    const was = S.overlay;
    S.overlay = null; paste.hidden = true;
    if (was) { applyView(); frame(false); }
    if (was === 'paste' && keepPreview !== true) {
      const back = S.paste.back;
      if (S.rec?.id === PASTE_ID) { if (back) { S.id = null; pick(back, 'none'); } else showDesign(null, 'none'); }
    }
    setHud();
  }

  // ---------- input ----------
  const ray = new THREE.Raycaster();
  function onTap(x, y) {
    if (S.overlay) return;
    const w = S.vw || innerWidth, h = S.vh || innerHeight;
    ray.setFromCamera(new THREE.Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), camera);
    const hit = ship.hit(ray);
    const front = S.model ? ray.intersectObject(S.model.anim, true)[0]?.distance ?? Infinity : Infinity;
    if (S.focus === 'design') {
      if (hit && hit.distance < front) setFocus('ship', hit.slot ?? undefined);
      return;
    }
    if (front < (hit?.distance ?? Infinity)) { setFocus('design'); return; }
    if (!isPallets()) { S.entry = hit?.entry || null; drawPick(); setHud(); return; }
    const band = bandAt(x, y);
    if (band == null) {
      // tapping off the rack lets go: first the piece, then the pallet ("any" again)
      if (S.entry) S.entry = null;
      else if (S.slot != null) { selectSlot(null); return; }
      drawPick(); setHud();
      return;
    }
    if (band !== S.slot) { selectSlot(band); return; }
    const entry = hit?.entry && hit.entry.slot === band ? hit.entry : null;
    S.entry = entry && S.entry !== entry ? entry : null;
    drawPick(); setHud();
  }

  function onKey(e) {
    if (e.key !== 'Escape') return;
    if (S.overlay) closeOverlay();
    else if (S.focus === 'ship') setFocus('design');
  }
  function onPaste(e) {
    // the shell's sign-in or play screen is up: a paste there is not for the Factory
    if (document.querySelector('.login')) return;
    if (S.focus !== 'design' || S.overlay || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return;
    const text = e.clipboardData?.getData('text') || '';
    if (text.trim().startsWith('{')) { e.preventDefault(); openPaste(text); }
  }

  // ---------- live updates ----------
  function stopClock() {
    if (S.clockTimer) { clearInterval(S.clockTimer); S.clockTimer = 0; }
  }
  function syncClock() {
    const need = S.active && !session.spectator && (!!transitShip() || cooldownActive());
    if (!need) { stopClock(); return; }
    if (S.clockTimer) return;
    S.clockTimer = setInterval(() => {
      if (!S.active || session.spectator) { stopClock(); return; }
      const t = transitShip();
      const cd = S.cooldown?.active ? S.cooldown.next_salvo_at_ms : null;
      const now = Date.now();
      const sNow = serverNow();
      const due = (t && t.lands_at_ms <= sNow) || (cd != null && cd <= sNow);
      if (due && now - S.lastClockRefresh > 2500) {
        S.lastClockRefresh = now;
        const g = S.gen, token = session.token;
        refreshShips().then(() => {
          if (!live(g) || token !== session.token) return;
          for (const id of [1, 2, 3]) void cargoByShip.get(id).read();
          setHud();
        });
        return;
      }
      if (!t && !cooldownActive()) stopClock();
      if (!S.overlay) setHud();
    }, 1000);
  }

  async function refreshShips() {
    const token = session.token;
    if (!token) { S.cooldown = null; stopClock(); return; }
    try {
      const res = await data.ships();
      if (token !== session.token) return;
      if (Number.isFinite(res?.server_now_ms)) {
        S.clockSkewMs = res.server_now_ms - Date.now();
      }
      if (Array.isArray(res?.ships)) {
        const prevSalvo = S.ships[0]?.salvo ?? null;
        const nextSalvo = res.ships[0]?.salvo ?? null;
        const salvoChanged = prevSalvo != null && nextSalvo != null && nextSalvo !== prevSalvo;
        S.ships = res.ships;
        if (salvoChanged) {
          for (const c of cargoByShip.values()) c.reset();
          S.shipGen++; S.drawnShip = null; S.drawnMode = null;
          S.slot = null; S.entry = null;
          ship.setLoad(null, new Map());
        }
      }
      S.cooldown = res?.cooldown ?? null;
      syncClock();
    } catch { /* quiet */ }
  }

  async function launchSalvo() {
    if (session.spectator) return ctx.login();
    if (S.launching) return;
    const g = S.gen, token = session.token;
    S.launching = true;
    setHud();
    try {
      await data.launch();
      if (!live(g) || token !== session.token) return;
      await Promise.all([refreshShips(), ctx.refreshWorld?.()]);
      if (!live(g) || token !== session.token) return;
      await Promise.all([1, 2, 3].map((id) => cargoByShip.get(id).read()));
      if (!live(g) || token !== session.token) return;
      buildShip();
    } catch (e) {
      if (!live(g) || token !== session.token || e?.status === 401 || session.isStale?.(e)) return;
      refuse(e?.status ? refusal(e) : 'Offline', null, 'launch');
    } finally {
      S.launching = false;
      if (live(g)) setHud();
    }
  }

  function openEvents() {
    closeEvents();
    if (session.spectator) return;
    S.events = session.events({
      async design(ev) {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        if (!msg.id) return;
        const g = S.gen, token = session.token;
        data.forget(msg.id);
        await refreshLists();
        if (token !== session.token) return;
        if (!live(g)) { S.pendingArrive = msg.id; return; }
        S.tab = 'mine';
        if (!S.overlay) {
          if (S.focus === 'ship') setFocus('design');
          S.fresh = msg.id;
          await pick(msg.id, 'arrive');
        } else S.pendingArrive = msg.id;
        drawList();
      },
      manifest(ev) {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        cargoByShip.get(msg.ship)?.heard(msg.version);
      },
      async launch() {
        const g = S.gen, token = session.token;
        await Promise.all([refreshShips(), ctx.refreshWorld?.()]);
        if (!live(g) || token !== session.token) return;
        for (const { number } of S.ships) void cargoByShip.get(number).read();
        setHud();
      },
    }, {
      onOpen: () => {
        for (const { number } of S.ships) void cargoByShip.get(number).read();
      },
      onClose: () => {
        for (const c of cargoByShip.values()) c.lost();
      },
    });
  }
  function closeEvents() { S.events?.(); S.events = null; }

  const unsubscribe = session.onChange(async () => {
    closeEvents();
    stopClock();
    S.ships = session.ships;
    S.cooldown = null; S.launching = false;
    S.shipId = 1; S.slot = null; S.entry = null; S.refuse = null;
    S.pendingArrive = null; S.confirm = null;
    data.clearPrivate();
    for (const c of cargoByShip.values()) c.reset();
    // the last player's cargo leaves the rack now, not when the next manifest lands
    S.shipGen++; S.recs = null; S.drawnShip = null; S.drawnMode = null;
    ship.setLoad(null, new Map());
    // the last player's private design and list go now too: the lists can take
    // seconds to come back, and the stand, crumb and stats read S.rec until then
    const foreign = (rec) => !!rec && !rec.published && !rec.file && rec.id !== PASTE_ID && rec.owner?.id !== session.player?.id;
    if (S.who !== (session.player?.id ?? null)) {
      S.who = session.player?.id ?? null;
      S.lists = { ...S.lists, mine: [] };
      if (S.tab === 'mine' && session.spectator) S.tab = 'founder';
    }
    if (foreign(S.rec)) {
      S.id = null;
      showDesign(null, 'none');
      if (S.active && S.focus === 'design') ctx.replace('#/factory');
    }
    if (!S.active) { S.loaded = false; return; }
    if (session.spectator && S.overlay) closeOverlay();
    const g = S.gen, token = session.token;
    setHud();
    await Promise.all([reloadAccount(), refreshLists()]);
    if (token !== session.token) return;
    if (!live(g)) { S.loaded = false; return; }
    if (foreign(S.rec) || (!S.rec && !S.id)) {
      const id = defaultId();
      if (id) await pick(id, 'none');
      else showDesign(null, 'none');
    } else if (S.id && S.id !== PASTE_ID && S.id !== S.rec?.id) {
      // a design was on its way under the last session: ask again as this one
      await pick(S.id, 'none', true);
    }
    if (!live(g) || token !== session.token) return;
    buildShip();
    openEvents();
    setHud();
  });

  async function reloadAccount() {
    const token = session.token;
    if (!token) return;
    await Promise.all([session.refresh(), refreshShips(), cargo().read()]);
    if (token !== session.token) return;
    if (!S.ships.length) S.ships = session.ships;
    syncClock();
  }

  ctx.progress(1);

  const near = { v: 0.1 };
  const calls = () => { const i = renderer.info.render; return { calls: i.calls, triangles: i.triangles }; };
  // ---------- scene contract ----------
  return {
    scene, camera,
    render(r) { rig.render(r, scene, camera); },
    /** Test hooks for tools/factory: the same as tapping. */
    test: {
      env: (k) => setEnv(k), settle: () => { S.morph = S.env ? 0 : 1; S.lift = S.env ? envelope.base(S.env) : 0; pose(); }, focus: (f, slot) => setFocus(f, slot), slot: (s) => selectSlot(s),
      pickEntry: (i) => { const e = ship.entries()[i]; if (!e) return; if (e.slot != null && e.slot !== S.slot) selectSlot(e.slot); S.entry = e; drawPick(); setHud(); },
      tap: (x, y) => onTap(x, y),
      // for tools/factory/depth16.mjs: render targets with a chosen depth format
      THREE,
      bands: () => { const w = S.vw || innerWidth, h = S.vh || innerHeight; tagRight.setFromMatrixColumn(camera.matrixWorld, 0).setY(0).normalize(); return ship.bands(camera, w, h, tagRight); },
      state: () => ({
        focus: S.focus, env: S.env, fit: S.fit && { fits: S.fit.fits, reason: S.fit.reason, pose: S.fit.pose }, morph: S.morph, slot: S.slot, mode: M()?.mode, version: M()?.version,
        refuse: S.refuse?.label, design: S.rec?.id, tab: S.tab, baked: !!S.model?.baked, detail: S.model?.detail, overflow: S.overflowOn,
        stale: cargo().stale, busy: cargo().busy, shipId: S.shipId, target: isPallets() ? (S.slot ?? nextSlot()) : 'bay', ship: ship.cost, ...calls(),
      }),
    },
    async enter(route, { same }) {
      // every await below is followed by a check that this visit is still the current one
      const g = ++S.gen;
      const first = !S.active;
      S.active = true;
      S.refuse = null;
      if (first) {
        orbit.attach();
        renderer.localClippingEnabled = true;
        addEventListener('keydown', onKey);
        addEventListener('paste', onPaste);
        // a visit can begin after anything happened to the ship: read it again
        if (!S.loaded) { await Promise.all([reloadAccount(), refreshLists()]); }
        else { reloadAccount().then(() => { if (live(g)) setHud(); }); }
        if (!live(g)) return;
        openEvents();
        if (!session.spectator && (!route.args[0] || route.args[0] === 'bay')) S.tab = S.lists.mine.length ? 'mine' : 'founder';
        buildShip();
      }
      if (S.overlay) closeOverlay();
      if (S.focus !== 'design') { S.focus = 'design'; S.entry = null; drawPick(); applyView(); }
      // the cargo bay used to be its own screen; its old links land here
      let arg = route.args[0];
      if (arg === 'bay') arg = null;
      let id = arg ?? S.id;
      try { if (arg) id = decodeURIComponent(arg); } catch { id = null; }
      if (S.pendingArrive) { id = S.pendingArrive; S.fresh = id; S.pendingArrive = null; }
      if (!id) id = defaultId();
      if (!live(g)) return;
      if (id && !listNow().some((d) => d.id === id)) { const t = TABS.find((k) => S.lists[k].some((d) => d.id === id)); if (t) S.tab = t; }
      if (id && (id !== S.id || !S.model)) await pick(id, S.fresh === id ? 'arrive' : first ? 'none' : 'quick', true);
      else if (!id) { ctx.replace('#/factory'); showDesign(null, 'none'); }
      else { ctx.replace('#/factory/' + encodeURIComponent(id)); frame(!same); }
      if (!live(g)) return;
      if (first && S.model) { orbit.cur.yaw = orbit.goal.yaw - 0.5; orbit.cur.dist = orbit.goal.dist * 1.25; }
      syncClock();
      setHud();
    },
    exit() {
      S.active = false; S.gen++;
      S.refuse = null; S.shake = null; S.hop = null;
      stopClock();
      // nothing half-done stays on the design for the next visit
      if (S.model) { S.model.anim.rotation.set(0, 0, 0); S.model.anim.position.set(0, 0, 0); }
      orbit.detach();
      closeEvents();
      removeEventListener('keydown', onKey);
      removeEventListener('paste', onPaste);
      if (S.overlay) closeOverlay();
      for (const t of tags) t.hidden = true;
      renderer.localClippingEnabled = false;
    },
    release() {
      unsubscribe();
      stopClock();
      S.gen++; S.shipGen++;
      for (const cargo of cargoByShip.values()) cargo.reset();
      dropModel();
      ship.dispose();
      ctx.disposeGraph(scene);
      rig.dispose();
    },
    update(dt) {
      // the shell hides the HUD while its sign-in screen is up; follow it
      ui.classList.toggle('fx-off', hud.el.style.opacity === '0');
      orbit.update(dt, S.overlay || S.focus === 'ship' ? 0 : S.env ? 0.03 : 0.05);
      // the near plane follows the zoom, so depth precision is spent where you look
      const n = THREE.MathUtils.clamp(orbit.cur.dist * 0.05, 0.05, 2.5);
      if (Math.abs(n - near.v) > near.v * 0.08) { near.v = n; camera.near = n; camera.updateProjectionMatrix(); }
      const shadowRadius = S.focus === 'ship' ? 15 : THREE.MathUtils.clamp(orbit.cur.dist * 0.7 + 4, 8, 64);
      rig.frame(orbit.cur.target, shadowRadius);

      let moved = false;
      // fold toward the envelope, unfold away from it
      const mGoal = S.env ? 0 : 1, lGoal = S.env ? envelope.base(S.env) : 0;
      if (S.model && (S.morph !== mGoal || S.lift !== lGoal)) {
        const step = dt / MORPH_S;
        S.morph = S.morph < mGoal ? Math.min(mGoal, S.morph + step) : Math.max(mGoal, S.morph - step);
        S.lift += (lGoal - S.lift) * (1 - Math.exp(-dt * 6));
        if (Math.abs(lGoal - S.lift) < 1e-4) S.lift = lGoal;
        pose(); moved = true;
      }
      // still: one merged draw per material (the overlay follows the merged meshes)
      if (S.model && S.morph === mGoal && !S.model.baked) {
        S.model.bake(CAST_LAYER);
        if (S.overflowOn) { S.overflowOn = false; envelope.overflow(null, null, 0, false); }
      }
      // paint what sticks out once the design has folded into an envelope the packer refused
      const wantOver = !!(S.model && S.env && S.fit && !S.fit.fits && S.morph === 0 && !S.print);
      if (wantOver !== S.overflowOn) {
        S.overflowOn = wantOver;
        S.model?.anim.updateMatrixWorld(true);
        envelope.overflow(S.model?.meshes() || [], new THREE.Vector3(0, 0, 0), STAND_H + envelope.base(S.env), wantOver);
      }
      // the stand grows to carry a pallet or the bay floor
      const sGoal = Math.max(S.standGoal || 1.2, S.env ? ENVELOPES[S.env].radius + 0.25 : 0);
      if (Math.abs(sGoal - S.standR) > 1e-3) {
        S.standR += (sGoal - S.standR) * (1 - Math.exp(-dt * 6));
        hall.stand.scale.set(S.standR, 1, S.standR); placeFigure(); moved = true;
      }
      envelope.update(dt, STAND_H);

      if (S.print) {
        const p = S.print;
        p.t += dt;
        if (p.arrive) ghost.material.opacity = 0.5 * clamp01((p.t + 0.9) / 0.5) * (1 - clamp01((p.t - p.dur) / 0.6));
        const k = ease(clamp01(p.t / p.dur));
        const base = STAND_H + S.lift, h = Math.max(0, k) * p.top;
        clip.constant = p.t <= 0 ? -1 : base + h + 1e-4;
        scan.visible = p.t > 0 && k < 1;
        scan.position.set(0, base + Math.max(0.006, h), 0);
        scanFill.material.opacity = 0.28 * (1 - k ** 6);
        scanEdge.material.opacity = 1 - k ** 8;
        if (p.t > p.dur + 0.6) {
          S.print = null; clip.constant = 1e6; scan.visible = false; ghost.visible = false;
          if (S.model) setCast(S.model.anim, true);
          if (S.fresh) { S.fresh = null; drawList(); }
        }
      }
      if (S.hop && S.model) {
        S.hop.t += dt;
        const t = S.hop.t / 0.7, size = S.model.boxes.deployed.size;
        S.model.anim.position.y = Math.sin(Math.PI * clamp01(t)) * Math.max(0.05, size.y * 0.08);
        if (t >= 1) { S.model.anim.position.y = 0; S.hop = null; }
        moved = true;
      }
      if (S.shake && S.model) {
        // a refused load: the machine shakes its head, left-right, dying away
        S.shake.t += dt;
        const t = S.shake.t / 0.75;
        S.model.anim.rotation.y = t < 1 ? Math.sin(t * Math.PI * 5) * 0.16 * (1 - t) : 0;
        if (t >= 1) S.shake = null;
        moved = true;
      }
      if (ship.update(dt)) { moved = true; if (S.entry) drawPick(); }
      if (moved) rig.invalidate();
      placeTags();
    },
    resize(w, h) {
      camera.aspect = w / h;
      camera.fov = camera.aspect < 0.8 ? 52 : 40;
      S.vw = w; S.vh = h;
      applyView();
      if (S.active) { frame(false); setHud(); }
    },
  };
}
