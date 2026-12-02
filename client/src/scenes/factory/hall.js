// The Mars Factory hall at Starbase: a big calm interior, a floor that shows
// scale, a person for reference and the build stand under the lamps.
//
// Depth: every surface here is a real distance from its neighbours (no decal
// a few millimetres over the floor, no wall band laid over a wall), and the
// camera's near plane follows the zoom (index.js), so nothing far away can
// fight for the same depth value and shimmer. The hangar door is a hole cut
// in the end wall; the sky behind it is drawn first and never depth-tested,
// so on a 16-bit depth buffer (some phones) wall and sky never compete.
import * as THREE from 'three';
import { toon, glow } from '../../gfx/toon.js';
import { KEY_DIR } from './look.js';

export const HALL = { L: 460, W: 340, H: 96 };
export const STAND_H = 0.16;
export const COLORS = {
  wall: '#4c4e58',
  wallLow: '#393a43',
  column: '#525867',
  floor: '#6a625a',
  line: '#f4efe6',
  person: '#8ea4ba',
  stand: '#8b8781',
  standRim: '#3b3d45',
};

/**
 * The floor: the shared ground lighting, plus a measuring grid around the
 * stand and a pool of lamp light. Lines fade out well before they are dense
 * enough to alias, so the far floor stays calm while the camera turns.
 */
function floorMaterial(rig) {
  const m = new THREE.MeshToonMaterial({ color: COLORS.floor });
  const G = {
    uGridS: { value: 1 }, uGridC: { value: new THREE.Vector2() }, uGridReach: { value: 30 },
    uGridLine: { value: new THREE.Color(COLORS.line) }, uGridA: { value: 0.22 }, uPool: { value: 40 },
  };
  m.userData.adfLit = true; // drawn by the rig already; adopt() leaves it alone
  m.onBeforeCompile = (shader) => {
    rig.patch(shader, { kind: 'ground' });
    Object.assign(shader.uniforms, G);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uGridS; uniform vec2 uGridC; uniform float uGridReach; uniform vec3 uGridLine; uniform float uGridA; uniform float uPool;
        float fxGrid(vec2 q) { vec2 w = max(fwidth(q), 1e-5); vec2 g = abs(fract(q - 0.5) - 0.5) / w; return 1.0 - min(min(g.x, g.y), 1.0); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        {
          vec2 p = vLWorld.xz;
          float fade = clamp(1.0 - length(p - uGridC) / uGridReach, 0.0, 1.0);
          vec2 q = p / uGridS;
          float dens = max(fwidth(q.x), fwidth(q.y));
          float minor = fxGrid(q) * fade * fade * (1.0 - smoothstep(0.035, 0.12, dens)) * 0.55;
          float major = fxGrid(q * 0.1) * mix(0.2, 1.0, fade) * (1.0 - smoothstep(0.035, 0.12, dens * 0.1));
          diffuseColor.rgb *= mix(0.62, 1.0, smoothstep(uPool, uPool * 0.08, length(p)));
          diffuseColor.rgb = mix(diffuseColor.rgb, uGridLine, clamp(max(minor, major) * uGridA, 0.0, 1.0));
        }`);
  };
  m.customProgramCacheKey = () => 'adf-factory-floor';
  return { material: m, uniforms: G };
}

function skyMaterial() {
  return new THREE.ShaderMaterial({
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec2 vUv;
      void main(){
        vec3 top = vec3(0.22, 0.27, 0.42), mid = vec3(0.55, 0.49, 0.56), low = vec3(0.9, 0.66, 0.5);
        float y = vUv.y;
        vec3 c = mix(low, mid, smoothstep(0.08, 0.45, y));
        c = mix(c, top, smoothstep(0.45, 1.0, y));
        if (y < 0.06) c = vec3(0.26, 0.23, 0.24);
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  });
}

/** A stylised standing person, 1.75 m. */
function person() {
  const g = new THREE.Group();
  const m = toon(COLORS.person, { steps: 3 });
  const dark = toon('#5d6b7c', { steps: 3 });
  const leg = new THREE.CapsuleGeometry(0.075, 0.74, 4, 10);
  for (const z of [-0.1, 0.1]) { const l = new THREE.Mesh(leg, dark); l.position.set(0, 0.45, z); g.add(l); }
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.42, 4, 12), m); torso.position.y = 1.12; torso.scale.set(0.75, 1, 1.15); g.add(torso);
  const arm = new THREE.CapsuleGeometry(0.055, 0.56, 4, 8);
  for (const z of [-0.26, 0.26]) { const a = new THREE.Mesh(arm, m); a.position.set(0, 1.05, z); a.rotation.x = z > 0 ? -0.08 : 0.08; g.add(a); }
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), m); head.position.y = 1.62; g.add(head);
  g.traverse((o) => { o.raycast = () => {}; });
  return g;
}

/** The build stand: a low turntable, sized to what is on it. */
function stand() {
  const g = new THREE.Group();
  const top = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, STAND_H * 0.72, 72), toon(COLORS.stand, { steps: 3 }));
  top.position.y = STAND_H * 0.64;
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(1.025, 1.04, STAND_H * 0.28, 72), toon(COLORS.standRim, { steps: 3 }));
  rim.position.y = STAND_H * 0.14;
  g.add(top, rim);
  g.traverse((o) => { o.raycast = () => {}; });
  return g;
}

export function createHall(rig) {
  const { L, W, H } = HALL;
  const group = new THREE.Group();

  // two wall boxes stacked, edge to edge: a darker band below, the hall above.
  // Box faces are +x, -x, +y, -y, +z, -z; the floor is drawn separately.
  const none = new THREE.MeshBasicMaterial({ visible: false });
  const wallMat = toon(COLORS.wall, { side: THREE.BackSide, steps: 3 });
  const lowMat = toon(COLORS.wallLow, { side: THREE.BackSide, steps: 3 });
  const LOW = 10;
  // the +x end wall is built separately, around the door
  const upper = new THREE.Mesh(new THREE.BoxGeometry(L, H - LOW, W), [none, wallMat, wallMat, none, wallMat, wallMat]);
  upper.position.y = LOW + (H - LOW) / 2;
  const lower = new THREE.Mesh(new THREE.BoxGeometry(L, LOW, W), [none, lowMat, none, none, lowMat, lowMat]);
  lower.position.y = LOW / 2;
  group.add(upper, lower);

  // the end wall: two bands (dark below, hall colour above) with the door cut through both
  const DW = W * 0.62, DH = H * 0.78;
  const band = (y0, y1, mat) => {
    const shape = new THREE.Shape([[-W / 2, y0], [W / 2, y0], [W / 2, y1], [-W / 2, y1]].map(([x, y]) => new THREE.Vector2(x, y)));
    const top = Math.min(y1, DH);
    if (top > y0) shape.holes.push(new THREE.Path([[-DW / 2, y0], [-DW / 2, top], [DW / 2, top], [DW / 2, y0]].map(([x, y]) => new THREE.Vector2(x, y))));
    const m = new THREE.Mesh(new THREE.ShapeGeometry(shape), mat.clone());
    m.material.side = THREE.FrontSide;
    // shape faces +z; turn it to face into the hall (-x), on the wall plane
    m.rotation.y = -Math.PI / 2; m.position.x = L / 2;
    return m;
  };
  group.add(band(0, LOW, lowMat), band(LOW, H, wallMat));
  // the door's reveal: the wall's thickness, so the opening reads as a cut
  const revealMat = toon(COLORS.wallLow, { steps: 3, side: THREE.DoubleSide });
  const reveal = new THREE.Group();
  const T = 3;
  for (const z of [-DW / 2, DW / 2]) {
    const side = new THREE.Mesh(new THREE.PlaneGeometry(T, DH), revealMat);
    side.position.set(L / 2 + T / 2, DH / 2, z); reveal.add(side);
  }
  const lintel = new THREE.Mesh(new THREE.PlaneGeometry(T, DW), revealMat);
  lintel.rotation.set(Math.PI / 2, 0, Math.PI / 2); lintel.position.set(L / 2 + T / 2, DH, 0); reveal.add(lintel);
  group.add(reveal);

  const floor = floorMaterial(rig);
  const floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(L, W), floor.material);
  floorMesh.rotation.x = -Math.PI / 2;
  group.add(floorMesh);

  // columns along both long walls and roof trusses across, instanced; each
  // stands clear of the wall so no two faces share a plane
  const step = 28;
  const nx = Math.floor(L / step);
  const cols = new THREE.InstancedMesh(new THREE.BoxGeometry(3, H - 0.5, 3), toon(COLORS.column, { steps: 3 }), (nx + 1) * 2);
  const truss = new THREE.InstancedMesh(new THREE.BoxGeometry(1.6, 5, W - 4), toon(COLORS.column, { steps: 3 }), nx + 1);
  const m = new THREE.Matrix4();
  let ci = 0;
  for (let i = 0; i <= nx; i++) {
    const x = -L / 2 + (L - nx * step) / 2 + i * step;
    for (const z of [-W / 2 + 2, W / 2 - 2]) cols.setMatrixAt(ci++, m.makeTranslation(x, (H - 0.5) / 2, z));
    truss.setMatrixAt(i, m.makeTranslation(x, H - 4, 0));
  }
  group.add(cols, truss);

  // long light strips under the roof, and the lamp bank over the stand that
  // is the key light (look.js KEY_DIR points at it)
  const strips = new THREE.InstancedMesh(new THREE.BoxGeometry(L * 0.86, 0.5, 2.2), glow('#8a8580'), 4);
  [-120, -40, 40, 120].forEach((z, i) => strips.setMatrixAt(i, m.makeTranslation(0, H - 8, z)));
  const bank = new THREE.InstancedMesh(new THREE.BoxGeometry(9, 0.4, 1.4), glow('#fff3e2'), 5);
  const bankAt = KEY_DIR.clone().multiplyScalar(62 / KEY_DIR.y);
  const look = new THREE.Object3D();
  for (let i = 0; i < 5; i++) {
    look.position.copy(bankAt).add(new THREE.Vector3(0, 0, (i - 2) * 2.6));
    look.rotation.set(0, Math.atan2(bankAt.x, bankAt.z) + Math.PI / 2, 0.35);
    look.updateMatrix(); bank.setMatrixAt(i, look.matrix);
  }
  group.add(strips, bank);

  // the hangar door, open onto a dusk sky over the Gulf. The sky is drawn
  // before everything else and never tested for depth: only what shows
  // through the opening survives, and nothing can fight it for depth
  const sky = skyMaterial();
  sky.depthTest = false; sky.depthWrite = false;
  const door = new THREE.Mesh(new THREE.PlaneGeometry(W * 1.6, H * 2.2), sky);
  door.position.set(L / 2 + 60, H * 1.1 - 30, 0);
  door.rotation.y = -Math.PI / 2;
  door.renderOrder = -100;
  door.frustumCulled = false;
  door.userData.adfSkip = true;
  group.add(door);
  // outside, the apron runs on to the horizon in the sky's ground colour
  const apron = new THREE.Mesh(new THREE.PlaneGeometry(60, DW + 2 * T), new THREE.MeshBasicMaterial({ color: '#2f2a2c' }));
  apron.rotation.x = -Math.PI / 2; apron.position.set(L / 2 + 30, 0, 0);
  group.add(apron);

  group.traverse((o) => { o.raycast = () => {}; });

  const figure = person();
  const standG = stand();

  return {
    group, floor: floorMesh, figure, stand: standG,
    /** Grid spacing, where it is centred, how far it reaches, and the lamp pool radius. */
    grid(spacing, cx, cz, reach, pool = 40) {
      floor.uniforms.uGridS.value = spacing;
      floor.uniforms.uGridC.value.set(cx, cz);
      floor.uniforms.uGridReach.value = reach;
      floor.uniforms.uPool.value = pool;
    },
  };
}
