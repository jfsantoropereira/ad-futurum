// Shared lighting model. One implementation, driven by a preset object (a
// "look", see looks.js), that any scene can adopt:
//
//   const rig = createLighting({ hazeGLSL?, hazeUniforms? });
//   rig.setLook(LOOKS.a);
//   rig.adopt(root, { cast: true })        swap toon()/glow()/edge materials in a tree for lit ones
//   rig.patch(shader, { kind, world })     or patch a custom onBeforeCompile shader (terrain)
//   rig.setGround(heightFn | y)            ground height, for contact shade and heightfield shadows
//   rig.setEnv({ sunDir, elevation, zenith, horizon, ground, day })   once per frame
//   rig.frame(focus, radius, { even })     what the shadows have to cover this frame (even: radius changes smoothly, as in a zoom)
//   rig.render(renderer, scene, camera)    shadow passes (only when something changed), then the picture
//   rig.invalidate()                       a caster moved: redraw the maps (rig.invalidate(true): soon, not now)
//   rig.invalidateAt(x, z, r, { motion })  a caster moved here: redraw only the maps that cover it (motion: rate-capped)
//   rig.outlineObject(root, { movers })    ink outline for a design that moves
//   buildOutlineHulls(root, { movers })    the same hulls once, for many copies of one design;
//   rig.attachOutlineHulls(root, hulls)    hung on one copy (shares the hull geometry)
//
// The two maps cost a scene pass each, so they are redrawn only when they must
// be: a caster moved (invalidate), the sun moved by about a texel of shadow, or
// the focus left the middle of the map. At most one of them is drawn per frame.
//
// What it draws, all in the material (no full-screen pass):
//   - banded light: sun on stepped N.L, a sky fill from above and a ground
//     bounce from below, so the shadow side is always a colour, never grey;
//   - sun shadows from one depth map that follows the focus, snapped to its
//     own texels so edges stay put while the camera moves;
//   - contact shade: casters drawn once more from below into a small map that
//     holds "how close to the ground is the lowest thing here"; its blurred
//     mips darken the ground under and around objects;
//   - terrain shadows from a heightfield bake (heightShadow.js), also received
//     by objects standing in a hill's shadow;
//   - haze by distance, in the colour of the sky behind the fragment;
//   - a colour grade.
// Nothing on the renderer is left changed after render() returns.
//
// Thin casters: a rod narrower than a shadow texel falls between samples and
// throws a dotted shadow. Geometry may carry a float vertex attribute
// `adfThin` (0..1); in the shadow pass such vertices are pushed out across the
// light by most of a texel, so the rod is always wide enough to be drawn.
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { createHeightShadow, HF_LEVELS } from './heightShadow.js';

export const CAST_LAYER = 20;
// The focus may wander this far (as a share of the radius asked for) before a
// map is drawn again around it. Each map is that much wider than asked, and
// shadows fade out around the focus, not around the map: what is covered stays
// the same and nothing jumps when the map moves.
const SLACK = 0.1;
const LAZY_FRAMES = 40;         // invalidate(true) is answered within this many frames
const SUN_FRAMES = 12;          // a sun that keeps moving redraws the shadow map this often at most

const DEFAULT_HAZE_GLSL = /* glsl */ `
uniform vec3 uLHazeA; uniform vec3 uLHazeB;
vec3 adfHazeColor(vec3 d) {
  float mu = max(dot(normalize(vec3(d.x, 0.0, d.z) + 1e-5), normalize(vec3(uLSunDir.x, 0.0, uLSunDir.z) + 1e-5)), 0.0);
  return mix(uLHazeA, uLHazeB, mu * mu * mu);
}`;

// Declarations shared by every patched fragment shader.
const PARS_BASE = /* glsl */ `
uniform vec3 uLSunDir; uniform vec3 uLSun; uniform vec3 uLNightDir; uniform vec3 uLNight;
uniform vec3 uLSky; uniform vec3 uLBounce; uniform vec3 uLVeil; uniform vec4 uLFillP;
uniform vec4 uLBandE; uniform vec4 uLBandL; uniform vec4 uLGroundE; uniform vec4 uLGroundL;
uniform highp sampler2DShadow uLShadowMap; uniform mat4 uLShadowMat; uniform vec4 uLShadowP; uniform vec2 uLShadowK; uniform vec4 uLShadowC;
uniform sampler2D uLContactMap; uniform mat4 uLContactMat; uniform vec4 uLContactP; uniform vec4 uLContactQ; uniform vec3 uLContactTint; uniform vec4 uLContactC;
uniform sampler2D uLHF0; uniform sampler2D uLHF1; uniform sampler2D uLHF2; uniform sampler2D uLHF3;
uniform vec4 uLHFRect[${HF_LEVELS}]; uniform vec4 uLHFScale; uniform vec4 uLHFOn; uniform vec4 uLHFP;
uniform vec4 uLHaze; uniform vec4 uLGrade; uniform vec3 uLGradeLo; uniform vec3 uLGradeHi;
uniform vec4 uLLine; uniform vec4 uLDark; uniform vec4 uLDarkDir;
`;

const FUNCS = /* glsl */ `
float adfBands(float x, vec4 E, vec4 L) {
  float s = E.w;
  float b = mix(L.x, L.y, smoothstep(E.x - s, E.x + s, x));
  b = mix(b, L.z, smoothstep(E.y - s, E.y + s, x));
  return mix(b, L.w, smoothstep(E.z - s, E.z + s, x));
}
// Heightfield bake: x = clearance below the shadow ceiling in metres (> 0 in shadow),
// y = ground height, z = edge width in metres.
vec3 adfHFLevel(sampler2D t, vec4 r, float sc, vec2 xz, out float w) {
  vec2 uv = (xz - r.xy) * r.z;
  vec2 e = abs(uv - 0.5) * 2.0;
  w = 1.0 - smoothstep(0.84, 0.97, max(e.x, e.y));
  vec2 s = textureLod(t, uv, 0.0).rg;
  return vec3(s.r * sc, s.g + r.w, sc);
}
vec3 adfHF(vec3 wp) {
  float rem = 1.0, w; vec3 acc = vec3(0.0);
  if (uLHFOn.x > 0.5) { vec3 s = adfHFLevel(uLHF0, uLHFRect[0], uLHFScale.x, wp.xz, w); acc += s * w; rem -= w; }
  if (rem > 0.003 && uLHFOn.y > 0.5) { vec3 s = adfHFLevel(uLHF1, uLHFRect[1], uLHFScale.y, wp.xz, w); acc += s * w * rem; rem *= 1.0 - w; }
  if (rem > 0.003 && uLHFOn.z > 0.5) { vec3 s = adfHFLevel(uLHF2, uLHFRect[2], uLHFScale.z, wp.xz, w); acc += s * w * rem; rem *= 1.0 - w; }
  if (rem > 0.003 && uLHFOn.w > 0.5) { vec3 s = adfHFLevel(uLHF3, uLHFRect[3], uLHFScale.w, wp.xz, w); acc += s * w * rem; rem *= 1.0 - w; }
  // No data: lit, and standing on the ground plane the scene gave.
  return acc + rem * vec3(-1.0, uLHFP.z, 1.0);
}
float adfSunShadow(vec3 wp, vec3 N, float ndl, float push) {
  if (uLShadowP.w <= 0.0) return 1.0;
  // Step off the surface along its normal, more where the light grazes it.
  vec3 p = wp + N * (uLShadowP.y * push * (0.6 + 1.6 * (1.0 - clamp(ndl, 0.0, 1.0))));
  vec3 sc = (uLShadowMat * vec4(p, 1.0)).xyz;
  // Fades around the focus (xy, in map space), which stays inside the map.
  vec2 e = abs(sc.xy - uLShadowC.xy) * 2.0;
  float fade = (1.0 - smoothstep(uLShadowC.z, uLShadowC.w, max(e.x, e.y))) * step(sc.z, 1.0);
  if (fade <= 0.0) return 1.0;
  float r = uLShadowP.x * uLShadowP.z, d = r * 0.7071;
  // Each tap is a filtered 2x2 compare. Nine on desktop, five on phones.
  float s = texture(uLShadowMap, sc) * 2.0;
  s += texture(uLShadowMap, sc + vec3(d, d, 0.0)) + texture(uLShadowMap, sc + vec3(-d, d, 0.0));
  s += texture(uLShadowMap, sc + vec3(d, -d, 0.0)) + texture(uLShadowMap, sc + vec3(-d, -d, 0.0));
  #ifdef ADF_TAPS_9
    s += texture(uLShadowMap, sc + vec3(r, 0.0, 0.0)) + texture(uLShadowMap, sc + vec3(-r, 0.0, 0.0));
    s += texture(uLShadowMap, sc + vec3(0.0, r, 0.0)) + texture(uLShadowMap, sc + vec3(0.0, -r, 0.0));
    s *= 0.1;
  #else
    s /= 6.0;
  #endif
  s = smoothstep(uLShadowK.x, uLShadowK.y, s);
  return mix(1.0, s, fade * uLShadowP.w);
}
float adfContact(vec3 wp) {
  if (uLContactP.w <= 0.0) return 0.0;
  vec3 c = (uLContactMat * vec4(wp, 1.0)).xyz;
  vec2 e = abs(c.xy - uLContactC.xy) * 2.0;
  float fade = 1.0 - smoothstep(uLContactC.z, uLContactC.w, max(e.x, e.y));
  if (fade <= 0.0) return 0.0;
  // r: how close the lowest thing above is; g: how tall the thing is (a slab on the ground shades nothing).
  vec2 tight = textureLod(uLContactMap, c.xy, uLContactQ.x).rg;
  vec2 broad = textureLod(uLContactMap, c.xy, uLContactQ.y).rg;
  return clamp(tight.r * tight.g * uLContactQ.z + broad.r * broad.g * uLContactQ.w, 0.0, 1.0) * fade;
}
// kind: 0 object, 1 ground.
vec3 adfLit(vec3 albedo, vec3 N, vec3 wp, float kind) {
  float ndl = dot(N, uLSunDir);
  vec3 hf = adfHF(wp);
  float above = kind > 0.5 ? 0.0 : max(wp.y - hf.y, 0.0);
  float band, occ;
  if (kind > 0.5) {
    // Ground: bands sit around the light a flat patch gets, so gentle relief
    // reads at any sun height, and a slope turned from the sun drops to shade.
    float rel = ndl - uLSunDir.y;
    float s = uLGroundE.w;
    band = mix(uLGroundL.x, uLGroundL.y, smoothstep(uLGroundE.x - s, uLGroundE.x + s, rel));
    band = mix(band, uLGroundL.z, smoothstep(uLGroundE.y - s, uLGroundE.y + s, rel));
    band *= smoothstep(uLGroundE.z - s, uLGroundE.z + s, ndl);
    occ = adfContact(wp) * uLContactP.x;
  } else {
    band = adfBands(ndl, uLBandE, uLBandL);
    // Objects darken toward their feet, except on faces that look up.
    occ = (1.0 - smoothstep(0.0, uLContactP.z, above)) * (1.0 - clamp(N.y, 0.0, 1.0)) * uLContactP.y;
  }
  float e = max(hf.z * uLHFP.x, 1e-3);
  float hill = 1.0 - uLHFP.y * smoothstep(-e, e, hf.x - above);
  float lit = band * hill * adfSunShadow(wp, N, ndl, kind > 0.5 ? 0.25 : 1.0);
  vec3 fill = mix(uLBounce, uLSky, smoothstep(-0.55, 0.25, N.y));
  float nb = adfBands(dot(N, uLNightDir), uLBandE, uLBandL);
  // In sun the cool fill steps back, so light and shade keep their own colours.
  vec3 light = fill * (1.0 - lit * uLFillP.x) + uLSun * lit + uLNight * nb;
  light *= mix(vec3(1.0), uLContactTint, occ);
  // Shade also takes some of the shade colour outright, scaled by how pale the
  // surface is: a multiply alone turns orange ground under blue light to mud.
  float tone = sqrt(dot(albedo, vec3(0.3, 0.59, 0.11)));
  float pale = uLFillP.y + (1.0 - uLFillP.y) * tone;
  // A surface too dark to show the fill (a heat shield) would be one flat
  // shape in shade. It gets its form from the veil instead, in two steps: the
  // core shadow, and lighter where it turns away from the sun to the lit ground.
  // In sun it takes a little of the sunlight outright, or the lit side of a
  // black hull would be the darkest part of it.
  float dark = 1.0 - smoothstep(0.14, 0.42, tone);
  float form = mix(uLDark.z, uLDark.w, smoothstep(uLDark.x - uLDark.y, uLDark.x + uLDark.y, dot(N, uLDarkDir.xyz)));
  pale *= mix(1.0, form, dark);
  // By night there is no veil, and a dark hull would be a hole in the picture: it
  // keeps a little of the night light, in the same two steps, whatever way it faces.
  return albedo * light + uLVeil * pale * (1.0 - lit) * (1.0 - 0.5 * occ) + uLSun * (lit * dark * uLDarkDir.w) + uLNight * (dark * form * uLFillP.z);
}
vec3 adfHaze(vec3 c, vec3 wp) {
  vec3 v = wp - cameraPosition;
  float d = length(v);
  float f = 1.0 - exp(-pow(d * uLHaze.x, uLHaze.y));
  f = min(f, uLHaze.z);
  vec3 dir = v / max(d, 1e-3);
  dir.y = max(dir.y, 0.0) * uLHaze.w;
  return mix(c, adfHazeColor(normalize(dir)), f);
}
// Works on the encoded (display) colour, after colorspace_fragment.
vec3 adfGrade(vec3 c) {
  c *= uLGrade.x;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, uLGrade.z);
  c = (c - uLGrade.w) * uLGrade.y + uLGrade.w;
  c *= mix(uLGradeLo, uLGradeHi, smoothstep(0.05, 0.85, l));
  return clamp(c, 0.0, 1.0);
}
`;

const GRADE_ONLY = /* glsl */ `
uniform vec4 uLGrade; uniform vec3 uLGradeLo; uniform vec3 uLGradeHi;
vec3 adfGrade(vec3 c) {
  c *= uLGrade.x;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, uLGrade.z);
  c = (c - uLGrade.w) * uLGrade.y + uLGrade.w;
  c *= mix(uLGradeLo, uLGradeHi, smoothstep(0.05, 0.85, l));
  return clamp(c, 0.0, 1.0);
}`;

const col = (hex) => new THREE.Color(hex);
const noRaycast = () => {};
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

let rigCount = 0;

/** One hull from world-space (or anchor-space) geometries: merged, welded, with smoothed normals. Frees nothing given. */
function hullGeometry(geometries) {
  const list = geometries.map((src) => {
    const g = new THREE.BufferGeometry().setAttribute('position', src.getAttribute('position').clone());
    return src.index ? g.setIndex(src.index.clone()).toNonIndexed() : g;
  });
  if (!list.length) return null;
  const merged = mergeGeometries(list, false); list.forEach((g) => g.dispose());
  const hull = mergeVertices(merged, 1e-3); merged.dispose();
  hull.computeVertexNormals();
  return hull;
}

/**
 * The solid parts of a tree, grouped by the node they ride on (root, or one of
 * movers), in that node's own frame. As outlineObject chooses them.
 */
function hullLists(root, { movers = [], minSize, minLength } = {}) {
  root.updateMatrixWorld(true);
  const anchors = new Set(movers), lists = new Map();
  const size = new THREE.Vector3(), sc = new THREE.Vector3(), m = new THREE.Matrix4(), inv = new THREE.Matrix4();
  const span = new THREE.Box3().setFromObject(root).getSize(size), S = Math.max(span.x, span.y, span.z);
  const thick = minSize ?? Math.min(0.7, Math.max(0.07, 0.05 * S)), long = minLength ?? Math.min(2.5, 0.16 * S);
  root.traverse((o) => {
    const mat = o.material;
    if (!o.isMesh || o.isInstancedMesh || o.userData.adfSkip || o.userData.adfSkipOutline || !mat || Array.isArray(mat) || mat.transparent || !(mat.isMeshToonMaterial || mat.isMeshLambertMaterial || mat.isMeshStandardMaterial)) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    o.geometry.boundingBox.getSize(size).multiply(sc.setFromMatrixScale(o.matrixWorld));
    const d = [size.x, size.y, size.z].sort((a, b) => a - b);
    if (d[0] < thick || d[2] < long) return;
    let anchor = o;
    while (anchor !== root && !anchors.has(anchor)) anchor = anchor.parent;
    m.multiplyMatrices(inv.copy(anchor.matrixWorld).invert(), o.matrixWorld);
    const g = new THREE.BufferGeometry().setAttribute('position', o.geometry.getAttribute('position').clone());
    if (o.geometry.index) g.setIndex(o.geometry.index.clone());
    g.applyMatrix4(m);
    if (!lists.has(anchor)) lists.set(anchor, []);
    lists.get(anchor).push(g);
  });
  return lists;
}

/**
 * The ink hulls of a design, made once for every copy of it (see
 * rig.attachOutlineHulls). Each is keyed by the node it rides on: '__root__'
 * for root, else the mover's name (an adf/1 link id). Needs no rig.
 * Returns { entries: [{ anchorKey, geometry }], dispose() }; dispose() frees the
 * geometry, which every copy shares: call it when no copy is drawn any more.
 */
export function buildOutlineHulls(root, opts = {}) {
  const entries = [];
  for (const [anchor, list] of hullLists(root, opts)) {
    const geometry = hullGeometry(list);
    list.forEach((g) => g.dispose());
    if (!geometry) continue;
    geometry.userData.adfSharedHull = true;
    entries.push({ anchorKey: anchor === root ? '__root__' : anchor.name, geometry });
  }
  return { entries, dispose() { for (const e of entries) e.geometry.dispose(); entries.length = 0; } };
}

export function createLighting(opts = {}) {
  const id = ++rigCount;
  const hazeGLSL = opts.hazeGLSL || DEFAULT_HAZE_GLSL;
  const phone = opts.phone ?? (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
  const mapSize = opts.shadowMapSize || (phone ? 1024 : 2048);
  // The contact map is a blur: a quarter of the texels on a phone shows the same shade.
  const contactSize = opts.contactMapSize || (phone ? 256 : 512);
  // Something driving redraws the maps at most this often (ms); anything else at once.
  const shadowMotionMs = opts.shadowMotionMs ?? (phone ? 220 : 100);
  const contactMotionMs = opts.contactMotionMs ?? (phone ? 330 : 160);
  const PARS = (phone ? '' : '#define ADF_TAPS_9\n') + PARS_BASE;

  // ---- targets
  const depthTex = new THREE.DepthTexture(mapSize, mapSize, THREE.UnsignedIntType);
  depthTex.compareFunction = THREE.LessEqualCompare;
  depthTex.minFilter = depthTex.magFilter = THREE.LinearFilter;
  const shadowRT = new THREE.WebGLRenderTarget(mapSize, mapSize, { format: THREE.RedFormat, type: THREE.UnsignedByteType, depthTexture: depthTex, depthBuffer: true, stencilBuffer: false, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const contactRT = new THREE.WebGLRenderTarget(contactSize, contactSize, { format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: false, stencilBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
  const shadowCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 100);
  const contactCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 100);
  shadowCam.layers.set(CAST_LAYER); contactCam.layers.set(CAST_LAYER);
  shadowCam.matrixAutoUpdate = contactCam.matrixAutoUpdate = false;

  const hf = createHeightShadow();
  const U = {
    uLSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3).normalize() }, uLSun: { value: col('#ffffff') },
    uLNightDir: { value: new THREE.Vector3(-0.07, 1, 0.08).normalize() }, uLNight: { value: col('#000000') },
    uLSky: { value: col('#444444') }, uLBounce: { value: col('#222222') }, uLVeil: { value: col('#000000') }, uLFillP: { value: new THREE.Vector4(0.5, 0.3, 0, 0) },
    uLBandE: { value: new THREE.Vector4(0.1, 2, 2, 0.01) }, uLBandL: { value: new THREE.Vector4(0, 1, 1, 1) },
    uLGroundE: { value: new THREE.Vector4(-0.1, 0.1, 0.02, 0.01) }, uLGroundL: { value: new THREE.Vector4(0.6, 0.85, 1, 0) },
    uLShadowMap: { value: depthTex }, uLShadowMat: { value: new THREE.Matrix4() },
    uLShadowP: { value: new THREE.Vector4(1 / mapSize, 0.2, 1, 0) }, uLShadowK: { value: new THREE.Vector2(0, 1) }, uLShadowC: { value: new THREE.Vector4(0.5, 0.5, 0.86 / (1 + SLACK), 0.98 / (1 + SLACK)) },
    uLContactMap: { value: contactRT.texture }, uLContactMat: { value: new THREE.Matrix4() },
    uLContactP: { value: new THREE.Vector4(0.5, 0.3, 1, 0) }, uLContactQ: { value: new THREE.Vector4(1, 3, 1, 1) }, uLContactTint: { value: col('#555577') }, uLContactC: { value: new THREE.Vector4(0.5, 0.5, 0.8 / (1 + SLACK), 0.97 / (1 + SLACK)) },
    uLHF0: { value: hf.textures[0] }, uLHF1: { value: hf.textures[1] }, uLHF2: { value: hf.textures[2] }, uLHF3: { value: hf.textures[3] },
    uLHFRect: { value: hf.rects }, uLHFScale: { value: hf.scale }, uLHFOn: { value: hf.on }, uLHFP: { value: new THREE.Vector4(0.3, 1, 0, 0) },
    uLHaze: { value: new THREE.Vector4(1 / 30000, 2, 1, 1) },
    uLHazeA: { value: col('#e0c0a0') }, uLHazeB: { value: col('#f0e0d0') },
    uLGrade: { value: new THREE.Vector4(1, 1, 1, 0.5) }, uLGradeLo: { value: col('#ffffff') }, uLGradeHi: { value: col('#ffffff') },
    uLLine: { value: new THREE.Vector4(1, 55, 120, 0) },
    uLDark: { value: new THREE.Vector4(0, 0.01, 1, 1) }, uLDarkDir: { value: new THREE.Vector4(0, 1, 0, 0) },
    uLInk: { value: new THREE.Vector4(0, 0.2, 0, 0) }, uLInkCol: { value: col('#1c1a17') }, uLRes: { value: new THREE.Vector2(1, 1) },
    ...(opts.hazeUniforms || {}),
  };

  // ---- depth-only materials for the two passes
  const depthMat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1.6, polygonOffsetUnits: 3 });
  depthMat.defaultAttributeValues = { adfThin: [0] };     // geometry without the attribute is not widened
  depthMat.onBeforeCompile = (shader) => {
    shader.uniforms.uLShadowP = U.uLShadowP;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float adfThin; uniform vec4 uLShadowP;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        if (adfThin > 0.0) {
          // Out across the light by most of a texel, and back by as much, so the
          // wider hull does not shade the rod it was made from.
          vec4 tw = vec4(transformed, 1.0);
          vec3 tn = normal;
          #ifdef USE_INSTANCING
            tw = instanceMatrix * tw; tn = mat3(instanceMatrix) * tn;
          #endif
          tw = modelMatrix * tw; tn = normalize(mat3(modelMatrix) * tn);
          vec3 tl = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
          tw.xyz += (tn - tl * (dot(tn, tl) + 1.0)) * (uLShadowP.y * 0.6 * adfThin);
          gl_Position = projectionMatrix * viewMatrix * tw;
        }`);
  };
  depthMat.customProgramCacheKey = () => 'adf-depth';
  const contactMat = new THREE.ShaderMaterial({
    side: THREE.DoubleSide, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    uniforms: { uLHF0: U.uLHF0, uLHFRect: U.uLHFRect, uLHFOn: U.uLHFOn, uLHFP: U.uLHFP, uLContactP: U.uLContactP },
    vertexShader: /* glsl */ `
      varying vec3 vW;
      void main() {
        vec4 p = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          p = instanceMatrix * p;
        #endif
        p = modelMatrix * p;
        vW = p.xyz;
        gl_Position = projectionMatrix * viewMatrix * p;
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D uLHF0; uniform vec4 uLHFRect[${HF_LEVELS}]; uniform vec4 uLHFOn; uniform vec4 uLHFP; uniform vec4 uLContactP;
      varying vec3 vW;
      void main() {
        float g = uLHFP.z;
        vec2 uv = (vW.xz - uLHFRect[0].xy) * uLHFRect[0].z;
        if (uLHFOn.x > 0.5 && all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)))) g = textureLod(uLHF0, uv, 0.0).g + uLHFRect[0].w;
        // r: 1 touching the ground, 0 once the underside is uLHFP.w metres up. g: height of the thing.
        // Blended with MAX, so r ends up as the lowest surface and g as the highest.
        float up = vW.y - g;
        gl_FragColor = vec4(1.0 - smoothstep(0.0, uLHFP.w, up), smoothstep(0.1, uLContactP.z + 0.4, up), 0.0, 1.0);
      }`,
  });

  // ---- material patching
  function patch(shader, { kind = 'object', world = null, haze = true } = {}) {
    Object.assign(shader.uniforms, U);
    const lit = kind === 'object' || kind === 'ground';
    if (!world) {
      world = 'vLWorld';
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vLWorld;')
        .replace('#include <project_vertex>', `#include <project_vertex>
          {
            vec4 lw = vec4(transformed, 1.0);
            #ifdef USE_BATCHING
              lw = batchingMatrix * lw;
            #endif
            #ifdef USE_INSTANCING
              lw = instanceMatrix * lw;
            #endif
            vLWorld = (modelMatrix * lw).xyz;
          }`);
      shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vLWorld;');
    }
    let f = shader.fragmentShader.replace('#include <common>', `#include <common>\n${PARS}\n${hazeGLSL}\n${FUNCS}`);
    if (kind === 'points') {
      // Sprites (dust): lit like a patch of ground that looks straight up.
      f = f.replace('outgoingLight = diffuseColor.rgb;', `outgoingLight = adfHaze(adfLit(diffuseColor.rgb, vec3(0.0, 1.0, 0.0), ${world}, 0.0), ${world});`);
    } else if (lit) {
      f = f.replace('#include <lights_fragment_begin>', '').replace('#include <lights_fragment_maps>', '').replace('#include <lights_fragment_end>', '');
      f = f.replace(/vec3 outgoingLight = [^;]+;/, `
        vec3 outgoingLight = adfLit(diffuseColor.rgb, inverseTransformDirection(normal, viewMatrix), ${world}, ${kind === 'ground' ? '1.0' : '0.0'}) + totalEmissiveRadiance;
        ${haze ? `outgoingLight = adfHaze(outgoingLight, ${world});` : ''}`);
    } else {
      f = f.replace(/vec3 outgoingLight = ([^;]+);/, `
        ${kind === 'line' ? `diffuseColor.a *= uLLine.x * (1.0 - smoothstep(uLLine.y, uLLine.z, distance(${world}, cameraPosition)));` : ''}
        vec3 outgoingLight = adfHaze($1, ${world});`);
    }
    f = f.replace('#include <fog_fragment>', 'gl_FragColor.rgb = adfGrade(gl_FragColor.rgb);');
    shader.fragmentShader = f;
  }

  const litCache = new Map();       // source material -> lit clone
  const litUses = new Map();        // how many adopted trees use each
  /**
   * A lit copy of a toon(), glow() or edge material. Cached per source.
   * kind: 'object' | 'ground' | 'unlit' | 'line', or 'points' for a
   * PointsMaterial (never picked on its own: ask for it).
   */
  function lit(src, kind) {
    if (src.userData.adfLit) return src;
    kind = kind || (src.isLineBasicMaterial ? 'line' : src.isMeshToonMaterial || src.isMeshLambertMaterial || src.isMeshStandardMaterial ? 'object' : src.isMeshBasicMaterial ? 'unlit' : null);
    if (!kind) return src;
    const key = src.uuid + kind;
    let m = litCache.get(key);
    if (m) return m;
    m = src.clone();
    m.userData.adfLit = true; m.userData.adfKey = key;
    m.onBeforeCompile = (shader) => patch(shader, { kind });
    m.customProgramCacheKey = () => `adf-lit-${id}-${kind}`;
    if (kind === 'line') { m.transparent = true; m.depthWrite = false; m.userData.adfLine = { color: src.color.clone(), opacity: src.opacity }; }
    litCache.set(key, m);
    applyLineLook(m);
    return m;
  }
  function applyLineLook(m) {
    const l = m.userData.adfLine;
    if (!l || !look) return;
    // Lines drawn as paper stay paper; ink lines take the look's ink.
    const dark = l.color.r + l.color.g + l.color.b < 0.6;
    if (dark) m.color.set(look.ink.color);
    m.opacity = Math.min(1, l.opacity * (dark ? look.ink.lines : look.ink.pale));
  }

  /**
   * Swap the materials in a tree for lit ones. cast: also draw its meshes into
   * the shadow and contact maps. Returns a function that puts everything back;
   * call it with true when the tree is being thrown away, and the lit copies
   * no other adopted tree uses are freed as well.
   */
  function adopt(root, { cast = true } = {}) {
    const undo = [], made = new Set();
    const keep = (m) => { const l = lit(m); if (l !== m && l.userData.adfKey) made.add(l.userData.adfKey); return l; };
    root.traverse((o) => {
      if (!o.material || o.userData.adfSkip) return;
      const before = o.material, layer = o.layers.mask;
      o.material = Array.isArray(before) ? before.map(keep) : keep(before);
      if (cast && o.isMesh && !before.transparent && o.material !== before && (before.isMeshToonMaterial || before.isMeshLambertMaterial || before.isMeshStandardMaterial)) o.layers.enable(CAST_LAYER);
      undo.push(() => { o.material = before; o.layers.mask = layer; });
    });
    for (const k of made) litUses.set(k, (litUses.get(k) || 0) + 1);
    invalidate();
    return (drop = false) => {
      for (const f of undo) f();
      for (const k of made) {
        const left = (litUses.get(k) || 1) - 1;
        if (left > 0) { litUses.set(k, left); continue; }
        litUses.delete(k);
        const m = litCache.get(k);
        if (drop === true && m) { m.dispose(); litCache.delete(k); }
      }
      made.clear(); undo.length = 0;
      invalidate();
    };
  }

  /**
   * An ink outline for a set of world-space geometries: one extra draw call.
   * The hull is the same geometry with smoothed normals, pushed out a fixed
   * width on screen and drawn inside out. Give it the big solid parts only:
   * thin plates and small fittings turn into blots.
   * Returns { mesh, dispose() } (or null for nothing to draw). Add the mesh to
   * the scene; dispose() takes it out again and lets the rig forget it. A hull
   * that is not disposed keeps its parent, and so the whole tree it was added
   * to, alive for as long as the rig lives.
   */
  function inkMesh(geometry) {
    const mesh = new THREE.Mesh(geometry, inkMat);
    mesh.matrixAutoUpdate = false; mesh.frustumCulled = false; mesh.raycast = noRaycast;
    mesh.userData.adfSkip = true; mesh.userData.adfInk = true;
    mesh.visible = !!look && look.ink.width > 0;
    inkMeshes.add(mesh);
    return mesh;
  }
  function outline(geometries) {
    const hull = hullGeometry(geometries);
    if (!hull) return null;
    const mesh = inkMesh(hull);
    return { mesh, dispose() { mesh.removeFromParent(); mesh.geometry.dispose(); inkMeshes.delete(mesh); } };
  }
  /**
   * The ink outline for a design that moves. The hull is parented to root, so it
   * follows it; parts under one of `movers` (a wheel that steers and rides its
   * suspension, a scoop that slides) get a hull of their own on that node. Only
   * the solid parts are drawn round: by default those at least a twentieth of
   * the design thick and a sixth of it long. One draw call per hull.
   * Returns { meshes, dispose() }.
   */
  function outlineObject(root, opts = {}) {
    const lists = hullLists(root, opts);
    const meshes = [], hulls = [];
    for (const [anchor, list] of lists) {
      const hull = outline(list);
      list.forEach((g) => g.dispose());
      if (hull) { anchor.add(hull.mesh); meshes.push(hull.mesh); hulls.push(hull); }
    }
    return {
      meshes,
      dispose() { for (const hull of hulls) hull.dispose(); hulls.length = 0; meshes.length = 0; },
    };
  }
  /**
   * Hangs hulls made by buildOutlineHulls on one copy of their design: on root,
   * or on the mover of the same name. One mesh each, on the shared geometry.
   * Returns { meshes, dispose() }; dispose() takes the meshes off and lets the
   * rig forget them, and leaves the geometry to whoever made the hulls.
   */
  function attachOutlineHulls(root, hulls, { movers = [] } = {}) {
    const byName = new Map();
    for (const m of movers) if (m?.name) byName.set(m.name, m);
    const meshes = [];
    for (const e of hulls?.entries ?? []) {
      const anchor = e.anchorKey === '__root__' ? root : byName.get(e.anchorKey) ?? root.getObjectByName(e.anchorKey);
      if (!anchor) continue;
      const mesh = inkMesh(e.geometry);
      anchor.add(mesh);
      meshes.push(mesh);
    }
    return {
      meshes,
      dispose() { for (const mesh of meshes) { mesh.removeFromParent(); inkMeshes.delete(mesh); } meshes.length = 0; },
    };
  }
  const inkMeshes = new Set();
  const inkMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, uniforms: U,
    vertexShader: /* glsl */ `
      uniform vec4 uLInk; uniform vec2 uLRes;
      varying vec3 vLWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vLWorld = w.xyz;
        vec4 mv = viewMatrix * w;
        vec4 c = projectionMatrix * mv;
        vec3 n = normalize(normalMatrix * normal);
        // Width in pixels, capped in metres so far things do not turn into blots.
        float pxPerM = projectionMatrix[1][1] * uLRes.y * 0.5 / max(-mv.z, 0.1);
        float px = min(uLInk.x, uLInk.y * pxPerM);
        vec2 d = n.xy / max(length(n.xy), 1e-4);
        c.xy += d * px * 2.0 / uLRes * c.w * smoothstep(0.0, 0.35, length(n.xy));
        gl_Position = c;
      }`,
    fragmentShader: /* glsl */ `
      ${PARS}
      uniform vec3 uLInkCol;
      varying vec3 vLWorld;
      ${hazeGLSL}
      ${FUNCS}
      void main() {
        gl_FragColor = vec4(adfHaze(uLInkCol, vLWorld), 1.0);
        #include <colorspace_fragment>
        gl_FragColor.rgb = adfGrade(gl_FragColor.rgb);
      }`,
  });

  // ---- state
  let look = null, groundY = 0;
  const env = { sunDir: new THREE.Vector3(0, 1, 0), elevation: 45, zenith: col('#888888'), horizon: col('#aaaaaa'), ground: col('#885544'), day: 1 };
  const focus = new THREE.Vector3();
  let radius = 100, asked = 0;
  // What each map was last drawn for.
  const shadowDir = new THREE.Vector3(0, 1, 0), mapX = new THREE.Vector3(1, 0, 0), mapY = new THREE.Vector3(0, 0, 1), snapped = new THREE.Vector3(1e9, 0, 0);
  const contactAt = new THREE.Vector3(1e9, 0, 0);
  let mapRadius = 0, contactRadius = 0;
  // Why a map has to be drawn again. fresh: both in the same frame (a new look, the first frame).
  let shadowDirty = true, contactDirty = true, fresh = true, lazyShadow = 0, lazyContact = 0, groundSeen = -1;
  // A caster that drives about: the map is drawn again once its rate allows (shadowMotionMs, contactMotionMs).
  let motionShadowDirty = false, motionContactDirty = false, lastShadowMs = -1e9, lastContactMs = -1e9;
  let frameNo = 0, shadowFrame = -1e9, contactFrame = -1e9, contactWait = 0;
  const stats = { shadow: 0, contact: 0 };
  const tmp = new THREE.Vector3(), X = new THREE.Vector3(), Y = new THREE.Vector3(), c1 = col('#000000'), c2 = col('#000000');
  const bias = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
  const size = new THREE.Vector2();

  /**
   * Something that casts has moved or changed: draw the maps again. Lazy: it
   * does not matter much (stones coming into range), so within a second or so
   * is soon enough and many such calls cost one redraw.
   */
  function invalidate(lazy = false) {
    if (lazy === true) { lazyShadow = lazyShadow || frameNo + 1; lazyContact = lazyContact || frameNo + 1; return; }
    shadowDirty = contactDirty = true;
  }
  /**
   * A caster within r metres of (x, z) has moved: only a map that covers that
   * place is drawn again. y: its height (default the focus's), which matters for
   * the shadow map at a low sun. motion (default): it is driving, and the map is
   * redrawn at the capped rate; motion false: at once; lazy: as invalidate(true).
   * Before a map is first drawn nothing needs saying: it is drawn anyway.
   */
  function invalidateAt(x, z, r = 2, { motion = true, lazy = false, y = focus.y } = {}) {
    if (mapRadius > 0) {
      // The shadow map's square, in light space: whatever stands over it casts into it.
      const W = mapRadius * (1 + SLACK) + r;
      tmp.set(x - snapped.x, y - snapped.y, z - snapped.z);
      if (Math.abs(tmp.dot(mapX)) <= W && Math.abs(tmp.dot(mapY)) <= W) {
        if (lazy) lazyShadow = lazyShadow || frameNo + 1;
        else if (motion) motionShadowDirty = true;
        else shadowDirty = true;
      }
    }
    if (contactRadius > 0) {
      const W = contactRadius * (1 + SLACK) + r;
      if (Math.abs(x - contactAt.x) <= W && Math.abs(z - contactAt.z) <= W) {
        if (lazy) lazyContact = lazyContact || frameNo + 1;
        else if (motion) motionContactDirty = true;
        else contactDirty = true;
      }
    }
  }

  function setLook(preset) {
    look = preset;
    if (!look) return;
    const b = look.bands, g = look.ground;
    U.uLBandE.value.set(b.edges[0], b.edges[1] ?? 2, b.edges[2] ?? 2, b.soft);
    U.uLBandL.value.set(b.levels[0], b.levels[1], b.levels[2] ?? b.levels[1], b.levels[3] ?? b.levels[2] ?? b.levels[1]);
    U.uLGroundE.value.set(g.dim, g.bright, g.term, g.soft);
    U.uLGroundL.value.set(g.levels[0], g.levels[1], g.levels[2], 0);
    U.uLShadowK.value.set(look.shadow.lo, look.shadow.hi);
    const dk = look.veil.dark;
    U.uLFillP.value.set(1 - look.shade.inSun, look.veil.floor, dk?.night ?? 0, 0);
    U.uLDark.value.set(dk ? dk.edge : 0, dk ? dk.soft : 0.01, dk ? dk.core : 1, dk ? dk.back : 1);
    U.uLContactTint.value.set(look.contact.tint);
    U.uLContactP.value.set(look.contact.ground, look.contact.objects, look.contact.feet, 1);
    U.uLHFP.value.set(look.hills.soft, look.hills.strength, groundY, look.contact.reach);
    U.uLHaze.value.set(1 / look.haze.distance, look.haze.power, look.haze.max, look.haze.lift ?? 1);
    U.uLGrade.value.set(look.grade.gain, look.grade.contrast, look.grade.saturation, look.grade.pivot);
    U.uLGradeLo.value.set(look.grade.lo); U.uLGradeHi.value.set(look.grade.hi);
    U.uLLine.value.set(1, look.ink.near, look.ink.far, 0);
    U.uLInk.value.set(look.ink.width, look.ink.maxMetres, 0, 0);
    U.uLInkCol.value.set(look.ink.color);
    for (const m of inkMeshes) m.visible = look.ink.width > 0;
    for (const m of litCache.values()) applyLineLook(m);
    shadowDirty = contactDirty = fresh = true;
  }

  /** Ground for contact shade and hill shadows: a height function (x, z, cell) or a flat y. */
  function setGround(ground) {
    // Until a height function has been baked nothing counts as near the ground.
    if (typeof ground === 'function') { hf.setHeight(ground); groundY = -1e5; }
    else { hf.setHeight(null); groundY = ground || 0; }
    U.uLHFP.value.z = groundY;
    contactDirty = true;
  }

  function setEnv(e) {
    if (!look) return;
    env.sunDir.copy(e.sunDir).normalize();
    env.elevation = e.elevation; env.day = e.day ?? 1;
    env.zenith.copy(e.zenith); env.horizon.copy(e.horizon); env.ground.copy(e.ground);
    const el = env.elevation, up = smooth(-0.5, 6, el), day = env.day;
    // Light follows the sun exactly; the maps catch up when it has moved enough to show (render).
    U.uLSunDir.value.copy(env.sunDir);
    const s = look.sun;
    U.uLSun.value.set(s.low).lerp(c1.set(s.high), smooth(s.lowAt ?? 4, s.highAt ?? 24, el)).multiplyScalar(s.amount * up);
    // Fill: the sky's own colour, pulled toward the look's shade colour.
    const sh = look.shade;
    // Both are scaled to a peak of 1 first, so amount means the same for any hue.
    c1.copy(env.zenith).lerp(env.horizon, 0.4);
    const lum = 0.3 * c1.r + 0.59 * c1.g + 0.11 * c1.b;
    c1.multiplyScalar(1 / Math.max(1e-3, c1.r, c1.g, c1.b));
    c2.set(sh.tint); c2.multiplyScalar(1 / Math.max(1e-3, c2.r, c2.g, c2.b));
    c1.lerp(c2, sh.mix).multiplyScalar(sh.amount * (0.25 + 0.75 * Math.min(1, lum / 0.3)));
    const n = look.night;
    U.uLSky.value.copy(c1).multiplyScalar(day).add(c2.set(n.fill).multiplyScalar((1 - day) * n.fillAmount));
    U.uLBounce.value.copy(env.ground).multiply(c1.set(look.bounce.tint)).multiplyScalar(look.bounce.amount * up * (0.35 + 0.65 * Math.max(0, env.sunDir.y)))
      .add(c2.set(n.fill).multiplyScalar((1 - day) * n.fillAmount * 0.55)).add(c1.copy(U.uLSky.value).multiplyScalar(look.bounce.sky * day));
    U.uLVeil.value.set(look.veil.color).multiplyScalar(look.veil.amount * up);
    // The side turned away from the sun, whatever its height, and a little up.
    const flat = Math.hypot(env.sunDir.x, env.sunDir.z);
    const dk = look.veil.dark, lean = dk?.lean ?? 0.4, dl = Math.hypot(1, lean);
    if (flat > 1e-3) U.uLDarkDir.value.set(-env.sunDir.x / flat / dl, lean / dl, -env.sunDir.z / flat / dl, dk?.sun ?? 0); else U.uLDarkDir.value.set(0, 1, 0, dk?.sun ?? 0);
    U.uLNight.value.set(n.key).multiplyScalar(n.amount * (1 - day));
    U.uLHaze.value.x = 1 / (look.haze.distance * (1 + (look.haze.night ?? 0) * (1 - day)));
    hf.setSun(env.sunDir, el);
  }

  /**
   * What the shadows have to cover: a sphere around the thing being looked at.
   * even: the scene changes r smoothly (a zoom). The maps still change size in
   * steps, but the shadows then end at r itself, not at the edge of the map, so
   * nothing appears or goes at a step. (Without it they reach to the edge of
   * the map, which is a little further than was asked for.)
   */
  function frame(f, r, { even = false } = {}) {
    focus.copy(f);
    asked = even ? Math.max(8, r) : 0;
    // Radius in steps, so zooming changes the map only now and then.
    radius = Math.pow(2, Math.ceil(Math.log2(Math.max(8, r)) * 2) / 2);
  }

  /**
   * The sun has moved far enough from where the shadow map was drawn that a
   * shadow's edge would be about a texel off (for something 12 m tall; long
   * shadows at a low sun move soonest).
   */
  function sunMoved() {
    const ang = shadowDir.angleTo(env.sunDir);
    const texel = 2 * (mapRadius || radius) * (1 + SLACK) / mapSize, sy = Math.max(0, env.sunDir.y);
    const limit = Math.min(0.004, Math.max(0.0006, texel * sy * sy / 12));
    // A sun that is being swung about (the arrival from orbit) is not chased every frame.
    return ang > limit && (ang > 0.035 || frameNo - shadowFrame >= SUN_FRAMES);
  }
  function shadowOff() {
    if (mapRadius !== radius) return true;
    tmp.copy(focus).sub(snapped);
    return Math.abs(tmp.dot(mapX)) > SLACK * mapRadius || Math.abs(tmp.dot(mapY)) > SLACK * mapRadius || Math.abs(tmp.dot(shadowDir)) > 0.5 * mapRadius;
  }
  const contactSpan = () => Math.min(radius, Math.max(24, radius * look.contact.cover));
  function contactOff() {
    const CR = contactSpan();
    return CR !== contactRadius || Math.abs(focus.x - contactAt.x) > SLACK * CR || Math.abs(focus.z - contactAt.z) > SLACK * CR || Math.abs(focus.y - 600 - contactAt.y) > 200;
  }

  function placeShadow() {
    const R = radius, W = R * (1 + SLACK), texel = 2 * W / mapSize;
    shadowDir.copy(env.sunDir);
    // Light space: Z toward the sun, X level.
    const Z = shadowDir;
    X.set(Z.z, 0, -Z.x); if (X.lengthSq() < 1e-6) X.set(1, 0, 0); X.normalize();
    Y.crossVectors(Z, X).normalize();
    mapX.copy(X); mapY.copy(Y);
    // The centre sits on whole texels along the map's own axes, so edges stay
    // put from one drawing to the next. Coarse along the sun, for the depth.
    const sx = Math.round(focus.dot(X) / texel) * texel, sy = Math.round(focus.dot(Y) / texel) * texel, sz = Math.round(focus.dot(Z) / 8) * 8;
    snapped.set(0, 0, 0).addScaledVector(X, sx).addScaledVector(Y, sy).addScaledVector(Z, sz);
    mapRadius = R;
    // Casters up-sun of the sphere still throw shadows into it: start the depth range well back.
    const back = Math.min(4000, R * 3 + 300 / Math.max(0.05, Z.y));
    shadowCam.left = -W; shadowCam.right = W; shadowCam.top = W; shadowCam.bottom = -W;
    shadowCam.near = 1; shadowCam.far = back + R * 2;
    shadowCam.updateProjectionMatrix();
    shadowCam.matrix.makeBasis(X, Y, Z).setPosition(tmp.copy(snapped).addScaledVector(Z, back + 1));
    shadowCam.matrixWorld.copy(shadowCam.matrix);
    shadowCam.matrixWorldInverse.copy(shadowCam.matrixWorld).invert();
    U.uLShadowMat.value.multiplyMatrices(bias, shadowCam.projectionMatrix).multiply(shadowCam.matrixWorldInverse);
    U.uLShadowP.value.set(1 / mapSize, texel, look.shadow.radius, 0);
  }

  // Contact map: straight up from below, over the inner part of the same area.
  function placeContact() {
    const CR = contactSpan(), W = CR * (1 + SLACK), ct = 2 * W / contactSize, snap = ct * 16;
    contactAt.set(Math.round(focus.x / snap) * snap, Math.round(focus.y / 16) * 16 - 600, Math.round(focus.z / snap) * snap);
    contactRadius = CR;
    contactCam.left = -W; contactCam.right = W; contactCam.top = W; contactCam.bottom = -W;
    contactCam.near = 1; contactCam.far = 1500;
    contactCam.updateProjectionMatrix();
    contactCam.matrix.makeBasis(X.set(1, 0, 0), Y.set(0, 0, 1), tmp.set(0, -1, 0)).setPosition(contactAt);
    contactCam.matrixWorld.copy(contactCam.matrix);
    contactCam.matrixWorldInverse.copy(contactCam.matrixWorld).invert();
    U.uLContactMat.value.multiplyMatrices(bias, contactCam.projectionMatrix).multiply(contactCam.matrixWorldInverse);
    const lod = (m) => Math.max(0, Math.log2(Math.max(m / ct, 1e-3)));
    const c = look.contact;
    U.uLContactQ.value.set(lod(c.tight), lod(c.broad), c.tightAmount, c.broadAmount);
  }

  // ---- a canvas with a 16-bit depth buffer (some phones). Sixteen bits cannot
  // tell two surfaces a hand's width apart from a few hundred metres (a ship's
  // hull under its heat shield, the two plates of a flap): the hidden one
  // shows through as speckle. The picture is then drawn into a target with 24
  // bits of depth, which every WebGL2 device has, and copied to the canvas.
  // No multisampling there: such a device has little memory to spare.
  // opts.deepDepth: true forces this path (to check it), false forbids it.
  let deep = opts.deepDepth ?? null, deepRT = null, deepCopy = null;
  const deepCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const gradeKeep = new THREE.Vector4(), loKeep = new THREE.Color(), hiKeep = new THREE.Color();
  function drawDeep(renderer, scene, camera) {
    if (!deepRT || deepRT.width !== size.x || deepRT.height !== size.y) {
      deepRT?.depthTexture?.dispose(); deepRT?.dispose();
      deepRT = new THREE.WebGLRenderTarget(size.x, size.y, { depthBuffer: true, depthTexture: new THREE.DepthTexture(size.x, size.y, THREE.UnsignedIntType), stencilBuffer: false, samples: 0, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      deepRT.texture.colorSpace = THREE.SRGBColorSpace;          // stored in display steps (8 bits of light alone would band in the dark)
    }
    if (!deepCopy) {
      const quad = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)), new THREE.ShaderMaterial({
        uniforms: { tFrame: { value: null }, uLGrade: U.uLGrade, uLGradeLo: U.uLGradeLo, uLGradeHi: U.uLGradeHi }, depthTest: false, depthWrite: false, toneMapped: false,
        vertexShader: 'varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader: /* glsl */ `
          uniform sampler2D tFrame; varying vec2 vUv;
          ${GRADE_ONLY}
          void main() {
            gl_FragColor = texture2D(tFrame, vUv);
            #include <colorspace_fragment>
            gl_FragColor.rgb = adfGrade(gl_FragColor.rgb);
          }`,
      }));
      quad.frustumCulled = false;
      deepCopy = new THREE.Scene(); deepCopy.add(quad); deepCopy.userData.quad = quad;
    }
    // Materials grade the colour they write to the display. Into a target they write
    // light, not display colour, so the grade waits for the copy: there it meets
    // the same numbers it would have met on the canvas.
    gradeKeep.copy(U.uLGrade.value); loKeep.copy(U.uLGradeLo.value); hiKeep.copy(U.uLGradeHi.value);
    U.uLGrade.value.set(1, 1, 1, gradeKeep.w); U.uLGradeLo.value.setRGB(1, 1, 1); U.uLGradeHi.value.setRGB(1, 1, 1);
    renderer.setRenderTarget(deepRT);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    U.uLGrade.value.copy(gradeKeep); U.uLGradeLo.value.copy(loKeep); U.uLGradeHi.value.copy(hiKeep);
    deepCopy.userData.quad.material.uniforms.tFrame.value = deepRT.texture;
    renderer.render(deepCopy, deepCam);
  }
  function draw(renderer, scene, camera) {
    // Into someone else's target (a transition, a readback), or with depth to spare: straight.
    if (deep === null) { const gl = renderer.getContext(); deep = gl.getParameter(gl.DEPTH_BITS) < 24; }
    if (!deep || renderer.getRenderTarget()) renderer.render(scene, camera); else drawDeep(renderer, scene, camera);
  }

  const clear = new THREE.Color();
  function render(renderer, scene, camera) {
    if (!look) { renderer.render(scene, camera); return; }
    frameNo++;
    renderer.getDrawingBufferSize(size);
    U.uLRes.value.copy(size);
    U.uLInk.value.x = look.ink.width * renderer.getPixelRatio();
    hf.update(focus);
    U.uLHFP.value.z = groundY;
    // The contact map measures height above the baked ground.
    if (hf.groundVersion !== groundSeen) { groundSeen = hf.groundVersion; contactDirty = true; }
    if (lazyShadow && frameNo - lazyShadow >= LAZY_FRAMES) shadowDirty = true;
    if (lazyContact && frameNo - lazyContact >= LAZY_FRAMES) contactDirty = true;
    const sunUp = U.uLSun.value.r + U.uLSun.value.g + U.uLSun.value.b > 1e-4;
    const nowMs = performance.now();
    const shadowMotion = motionShadowDirty && nowMs - lastShadowMs >= shadowMotionMs;
    const contactMotion = motionContactDirty && nowMs - lastContactMs >= contactMotionMs;
    let doShadow = sunUp && (shadowDirty || shadowMotion || shadowOff() || sunMoved());
    let doContact = contactDirty || contactMotion || contactOff();
    if (!fresh) {
      // One map a frame. The shadow's edge is sharp and the contact shade is a
      // blur, so while both keep changing (something is driving) the shadow map
      // takes three frames in four; alone, the contact map takes every other.
      if (doShadow && doContact) { if (contactWait >= 3) doShadow = false; else doContact = false; }
      else if (doContact && frameNo - contactFrame < 2) doContact = false;
    }
    contactWait = doContact ? 0 : contactWait + 1;
    if (doShadow || doContact) {
      const target = renderer.getRenderTarget(), auto = renderer.autoClear, over = scene.overrideMaterial, bg = scene.background;
      const alpha = renderer.getClearAlpha(); renderer.getClearColor(clear);
      scene.background = null;
      renderer.autoClear = true;
      renderer.setClearColor(0x000000, 1);
      if (doShadow) {
        placeShadow();
        scene.overrideMaterial = depthMat;
        renderer.setRenderTarget(shadowRT);
        renderer.render(scene, shadowCam);
        shadowDirty = motionShadowDirty = false; lazyShadow = 0; shadowFrame = frameNo; lastShadowMs = nowMs; stats.shadow++;
      }
      if (doContact) {
        placeContact();
        scene.overrideMaterial = contactMat;
        renderer.setRenderTarget(contactRT);
        renderer.render(scene, contactCam);
        contactDirty = motionContactDirty = false; lazyContact = 0; contactFrame = frameNo; lastContactMs = nowMs; stats.contact++;
      }
      scene.overrideMaterial = over; scene.background = bg;
      renderer.setRenderTarget(target);
      renderer.setClearColor(clear, alpha);
      renderer.autoClear = auto;
    }
    fresh = false;
    // Where the focus sits inside each map: the fades are measured from there.
    tmp.copy(focus).applyMatrix4(U.uLShadowMat.value);
    U.uLShadowC.value.x = tmp.x; U.uLShadowC.value.y = tmp.y;
    tmp.copy(focus).applyMatrix4(U.uLContactMat.value);
    U.uLContactC.value.x = tmp.x; U.uLContactC.value.y = tmp.y;
    U.uLShadowP.value.w = sunUp ? look.shadow.strength : 0;
    // Where the shadows fade out, as a share of each map: its edge, or the radius asked for if that is to be followed evenly.
    const ks = asked > 0 && mapRadius > 0 ? Math.min(1, asked / mapRadius) : 1;
    U.uLShadowC.value.z = 0.86 * ks / (1 + SLACK); U.uLShadowC.value.w = 0.98 * ks / (1 + SLACK);
    const kc = asked > 0 && contactRadius > 0 ? Math.min(1, Math.min(asked, Math.max(24, asked * look.contact.cover)) / contactRadius) : 1;
    U.uLContactC.value.z = 0.8 * kc / (1 + SLACK); U.uLContactC.value.w = 0.97 * kc / (1 + SLACK);
    draw(renderer, scene, camera);
  }

  return {
    uniforms: U, patch, lit, adopt, outline, outlineObject, buildOutlineHulls, attachOutlineHulls, setLook, setGround, setEnv, frame, render, invalidate, invalidateAt,
    /** The cap on redraws for driving casters, in ms (for measuring). */
    motionRate: { shadowMs: shadowMotionMs, contactMs: contactMotionMs, contactSize },
    gradeGLSL: GRADE_ONLY,
    get look() { return look; },
    get busy() { return hf.busy; },
    get heightShadow() { return hf; },
    targets: { shadow: shadowRT, contact: contactRT },
    /** How many times each map has been drawn, for measuring. */
    stats,
    /**
     * What each map covers now: centre, half width and texel size in metres (0
     * before it is first drawn). A scene whose casters come and go can check
     * whether a change is inside and big enough to show.
     */
    get area() {
      return {
        shadow: { x: snapped.x, z: snapped.z, radius: mapRadius * (1 + SLACK), texel: 2 * mapRadius * (1 + SLACK) / mapSize },
        contact: { x: contactAt.x, z: contactAt.z, radius: contactRadius * (1 + SLACK), texel: 2 * contactRadius * (1 + SLACK) / contactSize },
      };
    },
    /**
     * Lets go of what the rig holds on the GPU (the two maps, the hill-shadow
     * levels, the 24-bit frame if there is one) while its scene is not on show.
     * Nothing else is lost: the next render() makes them again and redraws the maps.
     */
    release() {
      shadowRT.dispose(); depthTex.dispose(); contactRT.dispose();
      for (const t of hf.textures) t.dispose();
      deepRT?.depthTexture?.dispose(); deepRT?.dispose(); deepRT = null;
      shadowDirty = contactDirty = fresh = true;
    },
    /** True when the picture goes through a 24-bit target because the canvas has 16 bits of depth. */
    get deepDepth() { return deep === true; },
    dispose() {
      deepRT?.depthTexture?.dispose(); deepRT?.dispose(); deepRT = null;
      if (deepCopy) { deepCopy.userData.quad.geometry.dispose(); deepCopy.userData.quad.material.dispose(); deepCopy = null; }
      shadowRT.dispose(); depthTex.dispose(); contactRT.dispose(); depthMat.dispose(); contactMat.dispose(); inkMat.dispose();
      for (const m of litCache.values()) m.dispose();
      // (Hulls shared by many copies, buildOutlineHulls, belong to whoever made them.)
      for (const m of inkMeshes) if (!m.geometry.userData.adfSharedHull) m.geometry.dispose();
      litCache.clear(); inkMeshes.clear(); hf.dispose();
    },
  };
}
