// The Boca Chica coast: tidal flats, lagoons, the Rio Grande, the beach and
// the Gulf. Far ground is one painted texture; the beach, the sea and the
// roads are real geometry so they stay sharp up close.
import * as THREE from 'three';
import { PALETTE } from '../../gfx/toon.js';
import { LAYOUT } from './layout.js';
import { REGION } from './region.js';
import { lit, layer, flatPolys, ribbonGeometry, rng } from './kit.js';

export const COLORS = {
  flat: '#c2b08c', flatWet: '#a89a80', flatDry: '#d6c7a2', salt: '#e4dcc6',
  lagoon: '#7fa7a6', river: '#6f9a8c', scrub: '#7f9460', scrubDark: '#667d50',
  sand: PALETTE.earthSand, sandWet: '#c9b48a', concrete: '#cbc7bb', asphalt: '#5d5b5c', track: '#b5a27d',
};

// Painted area of the far texture, map frame.
const TEX = { x0: -9700, n0: -6800, size: 12288, px: 2048 };
const DETAIL = [
  { x0: -775, n0: -650, size: 1320 },
  { x0: -3840, n0: -1620, size: 1440 },
];

/** Height of the coast line: x of the waterline at northing n. */
function coastX(n) {
  const c = LAYOUT.coast;
  if (n <= c[1]) return c[0];
  for (let i = 2; i < c.length; i += 2) if (n <= c[i + 1]) { const t = (n - c[i - 1]) / (c[i + 1] - c[i - 1]); return c[i - 2] + (c[i] - c[i - 2]) * t; }
  return c[c.length - 2];
}

async function paintCoast(g, slice) {
  const k = TEX.px / TEX.size, r = rng(7);
  const X = (x) => (x - TEX.x0) * k, Y = (n) => TEX.px - (n - TEX.n0) * k;
  g.fillStyle = COLORS.flat; g.fillRect(0, 0, TEX.px, TEX.px);
  const ring = (p) => { for (let i = 0; i < p.length; i += 2) g[i ? 'lineTo' : 'moveTo'](X(p[i]), Y(p[i + 1])); };
  const path = (p) => { g.beginPath(); ring(p); };
  const paint = (areas, color, alpha = 1) => {
    g.fillStyle = color; g.globalAlpha = alpha;
    for (const p of areas) {
      g.beginPath();
      for (const q of p) ring(q);
      g.fill('evenodd');
    }
    g.globalAlpha = 1;
  };
  // Big soft patches of wet and dry flat. Kept away from the texture edge so
  // the clamped border matches the plain ground colour beyond it.
  const blob = (cx, cy, rad, color, alpha) => {
    g.fillStyle = color; g.globalAlpha = alpha; g.beginPath();
    const n = 9, ph = r() * 6.28;
    for (let i = 0; i <= n; i++) { const a = i / n * 6.283 + ph, rr = rad * (0.6 + 0.5 * r()); g[i ? 'lineTo' : 'moveTo'](cx + Math.cos(a) * rr * 1.7, cy + Math.sin(a) * rr * 0.6); }
    g.fill(); g.globalAlpha = 1;
  };
  for (let i = 0; i < 420; i++) {
    const pause = slice(3);
    if (pause) await pause;
    const x = 90 + r() * (TEX.px - 180), y = 90 + r() * (TEX.px - 180), q = r();
    blob(x, y, 14 + r() * 60, q < 0.4 ? COLORS.flatWet : q < 0.75 ? COLORS.flatDry : COLORS.salt, 0.35 + r() * 0.3);
  }
  // Scrub country: low thorn brush on the clay ridges (lomas), denser inland.
  for (let i = 0; i < 900; i++) {
    const pause = slice(3);
    if (pause) await pause;
    const x = TEX.x0 + 600 + r() * (TEX.size - 1200), n = TEX.n0 + 600 + r() * (TEX.size - 1200);
    if (Math.hypot(x + 80, n - 0) < 700 || x > coastX(n) - 250) continue;
    blob(X(x), Y(n), 3 + r() * 9 * (x < -2500 ? 2 : 1), r() < 0.5 ? COLORS.scrub : COLORS.scrubDark, 0.75);
  }
  // Dune belt behind the beach.
  for (let n = TEX.n0 + 300; n < TEX.n0 + TEX.size - 300; n += 26) {
    const pause = slice(3);
    if (pause) await pause;
    const x = coastX(n) - 110 - r() * 130;
    blob(X(x), Y(n), 2 + r() * 4, r() < 0.6 ? COLORS.scrub : COLORS.sand, 0.85);
  }
  // At this scale tidal flats have a soft brackish colour around the dry ridges.
  await slice();
  paint(REGION.tidalflat, '#a9afa0', 0.83);
  paint(REGION.saltmarsh, '#698671', 0.82);

  paint(REGION.scrub, COLORS.scrub, 0.82);
  paint(LAYOUT.scrub.map((ring) => [ring]), '#708455', 0.64);
  paint(REGION.grass, '#899164', 0.9);
  paint(REGION.water, COLORS.lagoon);
  paint(LAYOUT.water.map((ring) => [ring]), COLORS.lagoon);
  if (LAYOUT.bay.length > 6) paint([[LAYOUT.bay]], COLORS.lagoon);
  g.lineJoin = g.lineCap = 'round';
  g.strokeStyle = COLORS.flatWet; g.lineWidth = 150 * k; path(LAYOUT.rio); g.stroke();
  g.strokeStyle = COLORS.scrubDark; g.lineWidth = 105 * k; g.globalAlpha = 0.8; path(LAYOUT.rio); g.stroke(); g.globalAlpha = 1;
  g.strokeStyle = COLORS.river; g.lineWidth = 62 * k; path(LAYOUT.rio); g.stroke();
  // Highway 4 far from the site, where the ribbon mesh would shimmer.
  g.strokeStyle = COLORS.asphalt; g.lineWidth = Math.max(1.4, 8 * k); path(LAYOUT.highway); g.stroke();
}

function canvas(w, h) {
  const el = document.createElement('canvas');
  el.width = w; el.height = h;
  return el;
}

function terrainTexture(el) {
  const tex = new THREE.CanvasTexture(el);
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4; tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

async function terrainMaps(slice) {
  const base = canvas(1024, 1024), atlas = canvas(2048, 1024);
  const far = base.getContext('2d');
  far.scale(0.5, 0.5);
  await paintCoast(far, slice);
  await slice();
  const detail = atlas.getContext('2d');
  for (const [i, { x0, n0, size }] of DETAIL.entries()) {
    detail.save();
    detail.beginPath();
    detail.rect(i * 1024, 0, 1024, 1024);
    detail.clip();
    const scale = 1024 / size, worldPerPixel = TEX.size / TEX.px;
    detail.setTransform(
      scale * worldPerPixel, 0, 0, scale * worldPerPixel,
      i * 1024 + (TEX.x0 - x0) * scale, (n0 + size - TEX.n0 - TEX.size) * scale,
    );
    await paintCoast(detail, slice);
    detail.restore();
    await slice();
  }
  return { base: terrainTexture(base), atlas: terrainTexture(atlas) };
}

function addTerrainDetail(material, atlas) {
  const compile = material.onBeforeCompile, key = material.customProgramCacheKey;
  const boxes = DETAIL.map(({ x0, n0, size }) => `vec3(${x0}.0,${n0}.0,${size}.0)`);
  material.onBeforeCompile = (shader) => {
    compile(shader);
    shader.uniforms.uCoastDetail = { value: atlas };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D uCoastDetail;')
      .replace('#include <map_fragment>', `#include <map_fragment>
        vec2 coastXY = vec2(vLWorld.x, -vLWorld.z);
        vec3 tile = coastXY.x < -1700.0 ? ${boxes[1]} : ${boxes[0]};
        vec2 uvTile = (coastXY - tile.xy) / tile.z;
        vec2 gap = min(uvTile, 1.0 - uvTile);
        float tileMask = smoothstep(0.005, 0.066, min(gap.x, gap.y));
        if (tileMask > 0.0) {
          float slot = step(coastXY.x, -1700.0);
          diffuseColor.rgb = mix(diffuseColor.rgb, texture2D(uCoastDetail, vec2((slot + uvTile.x) * 0.5, uvTile.y)).rgb, tileMask);
        }`);
  };
  material.customProgramCacheKey = () => key() + '-coast-detail';
}

const SEA_VERT = /* glsl */`
  attribute float aShore;
  varying float vShore; varying vec3 vWorld;
  void main() {
    vShore = aShore; vWorld = position;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
  }`;
const SEA_FRAG = /* glsl */`
  uniform float uTime; uniform vec3 uLight, uShallow, uMid, uDeep, uFoam, uGlint; uniform vec2 uSun;
  varying float vShore; varying vec3 vWorld;
  #include <common>
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  void main() {
    float along = vWorld.z;
    // Three flat bands of depth, with wobbling edges.
    float wob = sin(along * 0.011 + uTime * 0.25) * 14.0 + sin(along * 0.031 - uTime * 0.2) * 6.0;
    float s = vShore + wob;
    vec3 col = s < 70.0 ? uShallow : (s < 330.0 ? uMid : uDeep);
    // Breakers: lines of foam that roll in and fade.
    float lane = vShore / 46.0 + uTime * 0.045;
    float id = floor(lane), f = fract(lane);
    float broken = step(0.35, hash(vec2(id, floor(along / 90.0 + hash(vec2(id, 3.0)) * 7.0))));
    float line = (1.0 - smoothstep(0.055, 0.16, f)) * broken * step(vShore, 280.0) * step(12.0, vShore);
    line *= 1.0 - smoothstep(1500.0, 3600.0, distance(vWorld.xz, cameraPosition.xz));
    // Swash on the sand.
    float edge = 7.0 * sin(uTime * 0.45 + along * 0.014);
    if (vShore < edge) discard;
    float swash = step(vShore, edge + 5.0);
    // Sun glints further out: short dashes on the side of the sun.
    vec2 cell = floor(vec2(vWorld.x / 34.0, (along + uTime * 2.0) / 9.0));
    float away = distance(vWorld.xz, cameraPosition.xz);
    float glint = step(0.955, hash(cell + floor(uTime * 0.7))) * step(400.0, vShore) * (1.0 - smoothstep(1800.0, 3200.0, away));
    float toward = max(dot(normalize(vWorld.xz - cameraPosition.xz), uSun), 0.0);
    col = mix(col, uGlint, glint * (0.08 + 0.36 * toward * toward));
    col = mix(col, uFoam, max(line * 0.54, swash * 0.8));
    vec3 water = col * uLight;
    vec3 hazed = adfHaze(water, vWorld);
    vec3 sky = adfHazeColor(normalize(vec3(vWorld.x - cameraPosition.x, 0.0, vWorld.z - cameraPosition.z)));
    // The open sea keeps its painted tones. At the far edge it meets the
    // exact sky colour before the camera's far plane cuts the strip.
    float horizon = smoothstep(14000.0, 37000.0, away);
    gl_FragColor = vec4(mix(mix(water, hazed, 0.34), sky, horizon), 1.0);
    #include <colorspace_fragment>
    gl_FragColor.rgb = mix(adfGrade(gl_FragColor.rgb), gl_FragColor.rgb, horizon);
  }`;

function seaMesh(rig) {
  // A strip grid that follows the real coast line: column k sits OFFS[k]
  // metres seaward of the waterline, so the shader knows how far out it is.
  const c = LAYOUT.coast.slice();
  c.unshift(c[0], -60000); c.push(c[c.length - 2], 60000);
  const OFFS = [-8, 40, 120, 340, 900, 3000, 12000, 70000];
  const n = c.length / 2, pos = [], shore = [], idx = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < OFFS.length; j++) { pos.push(c[i * 2] + OFFS[j], 0, -c[i * 2 + 1]); shore.push(OFFS[j]); }
  const W = OFFS.length;
  for (let i = 0; i < n - 1; i++) for (let j = 0; j < W - 1; j++) { const a = i * W + j, b = a + W; idx.push(a, a + 1, b, a + 1, b + 1, b); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aShore', new THREE.Float32BufferAttribute(shore, 1));
  g.setIndex(idx);
  const material = new THREE.ShaderMaterial({
    vertexShader: SEA_VERT, fragmentShader: SEA_FRAG,
    uniforms: {
      uTime: { value: 0 }, uLight: { value: new THREE.Color(1, 1, 1) }, uSun: { value: new THREE.Vector2(0, 1) },
      uShallow: { value: new THREE.Color('#7fc0b4') }, uMid: { value: new THREE.Color('#4f97a6') }, uDeep: { value: new THREE.Color(PALETTE.earthSea) },
      uFoam: { value: new THREE.Color('#f6f1e6') }, uGlint: { value: new THREE.Color('#bfe0e0') },
    },
  });
  material.onBeforeCompile = (shader) => rig.haze(shader, 'vWorld');
  return new THREE.Mesh(g, material);
}

function beachPolys() {
  // Sand from the waterline to 85 m inland, with a darker wet band at the water.
  const c = LAYOUT.coast, sand = [], wet = [];
  for (let i = 0; i < c.length - 2; i += 2) {
    const [x0, n0, x1, n1] = [c[i], c[i + 1], c[i + 2], c[i + 3]];
    const w0 = 78 + 14 * Math.sin(n0 * 0.004), w1 = 78 + 14 * Math.sin(n1 * 0.004);
    sand.push([x0 + 10, n0, x1 + 10, n1, x1 - w1, n1, x0 - w0, n0]);
    wet.push([x0 + 10, n0, x1 + 10, n1, x1 - 22, n1, x0 - 22, n0]);
  }
  return { sand, wet };
}

/** Low brush as instanced blobs inside the mapped scrub patches near the site. */
function bushes(skip, material) {
  const r = rng(21), spots = [];
  const inside = (p, x, y) => { let c = false; for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) if ((p[i + 1] > y) !== (p[j + 1] > y) && x < (p[j] - p[i]) * (y - p[i + 1]) / (p[j + 1] - p[i + 1]) + p[i]) c = !c; return c; };
  for (const p of LAYOUT.scrub) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
    const want = Math.min(17, Math.ceil((x1 - x0) * (y1 - y0) / 530));
    for (let i = 0, tries = 0; i < want && tries < want * 5; tries++) { const x = x0 + r() * (x1 - x0), y = y0 + r() * (y1 - y0); if (!skip(x, y) && inside(p, x, y)) { spots.push([x, y, 2.2 + r() * 3.6]); i++; } }
  }
  // Dune grass behind the beach near the site.
  for (let n = -1500; n < 1500; n += 16) spots.push([coastX(n) - 95 - r() * 90, n + r() * 12, 1.6 + r() * 2.6]);
  const geo = new THREE.IcosahedronGeometry(1, 0); geo.scale(1.25, 0.55, 1.25); geo.translate(0, 0.35, 0);
  const mesh = new THREE.InstancedMesh(geo, material, spots.length);
  const m = new THREE.Matrix4(), col = new THREE.Color();
  spots.forEach(([x, y, s], i) => {
    m.makeRotationY(r() * 6.28).scale(new THREE.Vector3(s, s * (0.7 + r() * 0.5), s)).setPosition(x, 0, -y);
    mesh.setMatrixAt(i, m); mesh.setColorAt(i, col.set(r() < 0.5 ? COLORS.scrub : COLORS.scrubDark));
  });
  mesh.raycast = () => {};
  return mesh;
}

export async function createGround(extra, rig, slice) {
  const group = new THREE.Group();
  const surface = (color, opts) => rig.ground(lit(color, opts));
  const R = 56000, base = new THREE.PlaneGeometry(R * 2, R * 2);
  base.rotateX(-Math.PI / 2);
  const uv = base.attributes.uv, p = base.attributes.position;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, (p.getX(i) - TEX.x0) / TEX.size, (-p.getZ(i) - TEX.n0) / TEX.size);
  const maps = await terrainMaps(slice), coast = surface('#ffffff', { map: maps.base });
  addTerrainDetail(coast, maps.atlas);
  group.add(layer(new THREE.Mesh(base, coast), 0));

  const b = beachPolys(), sea = seaMesh(rig);
  group.add(layer(flatPolys(b.sand, surface(COLORS.sand)), 1));
  group.add(layer(flatPolys(b.wet, surface(COLORS.sandWet)), 2));
  group.add(layer(sea, 3));

  await slice();
  const concrete = surface(COLORS.concrete), asphalt = surface(COLORS.asphalt);
  const track = surface(COLORS.track), yard = surface('#b4aa96');
  const ribbon = (lines, material, order) => layer(new THREE.Mesh(mergeRibbons(lines), material), order);
  group.add(ribbon(LAYOUT.tracks.map((t) => [t, 4]), track, 9.7));
  group.add(layer(flatPolys(REGION.yard.map(([p]) => p), yard), 5));
  group.add(layer(flatPolys(REGION.construction.map(([p]) => p), surface('#b6a38a')), 5.1));
  group.add(layer(flatPolys(REGION.parking.map(([p]) => p), surface('#807e75')), 6));
  group.add(ribbon(REGION.roads.map(([line, width]) => [line, width]), surface('#a19c90'), 6.3));
  group.add(layer(flatPolys([LAYOUT.farm, ...LAYOUT.apron, ...extra.concrete], concrete), 8));
  group.add(ribbon(LAYOUT.roads.map((l) => [l, 9]).concat(extra.roads.map((q) => [q.line, q.width])), concrete, 9));
  group.add(layer(flatPolys(extra.dark, surface('#45424a')), 12));

  await slice();
  const rb = LAYOUT.roundabout, ring = [];
  for (let i = 0; i <= 24; i++) { const a = i / 24 * Math.PI * 2; ring.push(rb[0] + Math.cos(a) * 11, rb[1] + Math.sin(a) * 11); }
  const near = [], highway = LAYOUT.highway;
  for (let i = 0; i < highway.length; i += 2) if (highway[i] > -5300) near.push(highway[i], highway[i + 1]);
  group.add(ribbon([[near, 8], [ring, 7], [LAYOUT.beachRoad, 8]], asphalt, 10));
  group.add(ribbon([[near, 0.49], [LAYOUT.beachRoad, 0.49]], surface('#e7ca78'), 11));
  group.add(layer(flatPolys(LAYOUT.ponds, surface(COLORS.lagoon)), 8.5));

  const fieldMat = surface('#b8b096'), lanes = surface('#a19d90');
  const brushMaterial = lit('#ffffff');
  let field = [];
  return {
    group,
    brush: () => field.at(-1),
    disposeMaps() { maps.atlas.dispose(); },
    setField(fleet, skip) {
      for (const m of field) {
        group.remove(m);
        m.geometry.dispose();
        if (m.isInstancedMesh) m.dispose();
      }
      const brush = bushes(skip, brushMaterial);
      rig.adopt(brush, { cast: false });
      field = [
        layer(flatPolys(fleet.yard(), fieldMat), 7.2),
        ribbon(fleet.roads().map(({ line, width }) => [line, width]), lanes, 9.3),
        brush,
      ];
      group.add(...field);
    },
    update(t) { sea.material.uniforms.uTime.value = t; },
    setLight(light, sunDir) {
      const u = sea.material.uniforms;
      u.uLight.value.copy(light); u.uSun.value.set(sunDir.x, sunDir.z).normalize();
    },
  };
}

function mergeRibbons(list) {
  const geos = list.filter(([l]) => l && l.length >= 4).map(([l, w]) => ribbonGeometry(l, w));
  const pos = [], nor = [], idx = []; let base = 0;
  for (const g of geos) {
    pos.push(...g.attributes.position.array); nor.push(...g.attributes.normal.array);
    for (const i of g.index.array) idx.push(i + base);
    base += g.attributes.position.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setIndex(idx);
  return out;
}
