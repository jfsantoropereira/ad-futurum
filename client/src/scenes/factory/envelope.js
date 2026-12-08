// The payload envelope drawn around the design on the stand: a pallet (an
// 8 m deck and the cylinder of load height above it) or the full Starship
// bay. What leaves the cylinder is painted in accent, cut exactly at its
// wall, by a second pass over the design's own meshes.
import * as THREE from 'three';
import { STARSHIP, PALLET } from '@shared/constants.js';
import { toon, PALETTE } from '../../gfx/toon.js';
import { STARSHIP_V3 } from '../../gfx/starshipV3.js';

const PAPER = new THREE.Color(PALETTE.paper);
const ACCENT = new THREE.Color(PALETTE.accent);

export const ENVELOPES = {
  pallet: { radius: PALLET.diameter_m / 2, deck: PALLET.deck_thickness_m, height: PALLET.load_height_m, payload: PALLET.payload_kg, pieces: PALLET.max_pieces },
  bay: { radius: STARSHIP.bay_diameter_m / 2, deck: 0, height: STARSHIP.bay_height_m, payload: STARSHIP.payload_kg, pieces: STARSHIP.max_pieces },
};

/** Rings and uprights of a cylinder, as line segments. */
function cylinderLines(R, H, rings, uprights, seg = 96) {
  const pts = [];
  for (const y of rings) for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
    pts.push(Math.cos(a0) * R, y, Math.sin(a0) * R, Math.cos(a1) * R, y, Math.sin(a1) * R);
  }
  for (let i = 0; i < uprights; i++) { const a = (i / uprights) * Math.PI * 2; pts.push(Math.cos(a) * R, 0, Math.sin(a) * R, Math.cos(a) * R, H, Math.sin(a) * R); }
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
}

/**
 * Starship V3 inner bulkhead reference ring (r = STARSHIP_V3.BAY.innerR) and
 * subtle leeward bay-door cutout tick marks at ±STARSHIP_V3.BAY.doorHalfRad.
 */
function v3BayReferenceLines(legalR, H, levels) {
  const pts = [];
  const innerR = STARSHIP_V3.BAY.innerR;
  const doorHalf = STARSHIP_V3.BAY.doorHalfRad;
  const seg = 96;
  // Base and top inner bulkhead clearance rings (4.15 m) outside the 4.0 m legal payload wall
  for (const y of [0.004, H]) {
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      pts.push(Math.cos(a0) * innerR, y, Math.sin(a0) * innerR, Math.cos(a1) * innerR, y, Math.sin(a1) * innerR);
    }
  }
  // Leeward V3 bay-door jamb uprights and radial clearance ticks at ±doorHalfRad (centered on +X)
  for (const sgn of [-1, 1]) {
    const a = sgn * doorHalf;
    const ca = Math.cos(a), sa = Math.sin(a);
    pts.push(ca * innerR, 0.004, sa * innerR, ca * innerR, H, sa * innerR);
    for (const y of [0.004, ...levels, H]) {
      pts.push(ca * legalR, y, sa * legalR, ca * (innerR + 0.14), y, sa * (innerR + 0.14));
    }
  }
  // Short leeward centreline orientation tick at angle 0 (+X)
  for (const y of [0.004, H]) {
    pts.push(innerR, y, 0, innerR + 0.24, y, 0);
  }
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
}

/** The pallet deck: honeycomb disc with a darker reinforced rim. */
export function palletDeck() {
  const { radius: R, deck: T } = ENVELOPES.pallet;
  const g = new THREE.Group();
  const top = new THREE.Mesh(new THREE.CylinderGeometry(R - 0.06, R - 0.06, T, 96), toon('#b8bcc4', { steps: 3 }));
  top.position.y = T / 2;
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(R, R, T * 0.7, 96, 1, true), toon('#50545e', { steps: 3, side: THREE.DoubleSide }));
  rim.position.y = T * 0.45;
  g.add(top, rim);
  return g;
}

export function createEnvelope() {
  const group = new THREE.Group();
  const lineMat = new THREE.LineBasicMaterial({ color: PAPER, transparent: true, opacity: 0.55, depthWrite: false });
  const faintMat = new THREE.LineBasicMaterial({ color: PAPER, transparent: true, opacity: 0.2, depthWrite: false });
  const v3Mat = new THREE.LineBasicMaterial({ color: PAPER, transparent: true, opacity: 0.16, depthWrite: false });

  const P = ENVELOPES.pallet, B = ENVELOPES.bay;
  const pallet = new THREE.Group();
  const deck = palletDeck();
  const pLines = new THREE.Group();
  pLines.add(new THREE.LineSegments(cylinderLines(P.radius, P.height, [0.004, P.height], 0), lineMat));
  pLines.add(new THREE.LineSegments(cylinderLines(P.radius, P.height, [], 24), faintMat));
  pLines.position.y = P.deck;
  pallet.add(deck, pLines);

  const bay = new THREE.Group();
  const bLines = new THREE.Group();
  const levels = [];
  for (let k = 1; k < PALLET.count; k++) levels.push(k * PALLET.pitch_m);
  bLines.add(new THREE.LineSegments(cylinderLines(B.radius, B.height, [0.004, B.height], 0), lineMat));
  bLines.add(new THREE.LineSegments(cylinderLines(B.radius, B.height, levels, 24), faintMat));
  bLines.add(new THREE.LineSegments(v3BayReferenceLines(B.radius, B.height, levels), v3Mat));
  bay.add(bLines);
  group.add(pallet, bay);
  group.traverse((o) => { o.raycast = () => {}; if (o.isLine) { o.userData.adfSkip = true; o.renderOrder = 3; } });

  // overflow: accent wherever a fragment of the design is outside the cylinder
  const over = new THREE.ShaderMaterial({
    uniforms: { uC: { value: new THREE.Vector3() }, uR: { value: 4 }, uY0: { value: 0 }, uY1: { value: 1 }, uCol: { value: ACCENT.clone() }, uDir: { value: new THREE.Vector3(0.4, 1, 0.5).normalize() } },
    vertexShader: `
      varying vec3 vW; varying vec3 vN;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `uniform vec3 uC; uniform float uR; uniform float uY0; uniform float uY1; uniform vec3 uCol; uniform vec3 uDir;
      varying vec3 vW; varying vec3 vN;
      void main() {
        vec2 d = vW.xz - uC.xz;
        float r = length(d);
        if (r <= uR + 0.004 && vW.y >= uY0 - 0.004 && vW.y <= uY1 + 0.004) discard;
        float l = dot(normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0), uDir);
        gl_FragColor = vec4(uCol * mix(0.72, 1.06, step(0.25, l)), 1.0);
        #include <colorspace_fragment>
      }`,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2, side: THREE.DoubleSide,
  });

  let kind = null, last = 'pallet', k = 0, bad = false, flash = 0, hidden = false;
  const overlays = [];

  function colour() {
    const c = bad || flash > 0 ? ACCENT : PAPER;
    lineMat.color.copy(c); faintMat.color.copy(c); v3Mat.color.copy(c);
    lineMat.opacity = (bad || flash > 0 ? 0.9 : 0.55) * k;
    faintMat.opacity = (bad || flash > 0 ? 0.45 : 0.2) * k;
    v3Mat.opacity = (bad || flash > 0 ? 0.32 : 0.16) * k;
  }

  return {
    group, deck, overMat: over,
    get kind() { return kind; },
    get shown() { return k; },
    /** 'pallet' | 'bay' | null */
    set(next) { kind = next; if (next) last = next; },
    /** Put the cage away without forgetting it (the ship view). */
    hide(v) { hidden = !!v; },
    /** Height above the stand top where a load starts. */
    base(which = kind) { return which === 'pallet' ? P.deck : 0; },
    setBad(v) { bad = !!v; colour(); },
    flash() { flash = 1.4; },
    /**
     * Paint what sticks out. meshes: the design's meshes; base: world y of the
     * load floor; centre: world xz of the axis.
     */
    overflow(meshes, centre, baseY, on) {
      for (const o of overlays.splice(0)) o.removeFromParent();
      if (!on || !kind) return;
      const e = ENVELOPES[kind];
      over.uniforms.uC.value.copy(centre); over.uniforms.uR.value = e.radius;
      over.uniforms.uY0.value = baseY; over.uniforms.uY1.value = baseY + e.height;
      for (const m of meshes) {
        if (!m.geometry?.attributes?.normal) continue;
        const o = new THREE.Mesh(m.geometry, over);
        o.raycast = () => {}; o.renderOrder = 1; o.userData.adfSkip = true;
        m.add(o); overlays.push(o);
      }
    },
    update(dt, standTop) {
      const goal = kind && !hidden ? 1 : 0;
      k += (goal - k) * (1 - Math.exp(-dt * 7));
      if (Math.abs(goal - k) < 0.002) k = goal;
      if (flash > 0) flash = Math.max(0, flash - dt);
      const blink = flash > 0 && Math.floor(flash * 6) % 2 === 0;
      group.position.y = standTop;
      pallet.visible = last === 'pallet' && k > 0.01;
      bay.visible = last === 'bay' && k > 0.01;
      pLines.scale.y = Math.max(0.001, k); bLines.scale.y = Math.max(0.001, k);
      deck.scale.set(0.85 + 0.15 * k, 1, 0.85 + 0.15 * k);
      deck.visible = pallet.visible && k > 0.3;
      colour();
      if (flash > 0 && !blink) { lineMat.color.copy(PAPER); faintMat.color.copy(PAPER); v3Mat.color.copy(PAPER); }
    },
  };
}
