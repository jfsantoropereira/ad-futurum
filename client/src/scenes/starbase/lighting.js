import * as THREE from 'three';
import { createLighting } from '../../gfx/light.js';
import { LOOKS } from '../../gfx/looks.js';

const EARTH = {
  ...LOOKS.ac,
  sun: { ...LOOKS.ac.sun, high: '#fff5e8', amount: 1.11 },
  shade: { ...LOOKS.ac.shade, tint: '#7c9cca', mix: 0.43, amount: 0.59 },
  bounce: { ...LOOKS.ac.bounce, tint: '#e2d1bc', amount: 0.25, sky: 0.57 },
  veil: { ...LOOKS.ac.veil, color: '#6c8fbb', amount: 0.13 },
  night: { ...LOOKS.ac.night, fill: '#6576a1', fillAmount: 0.22, key: '#8b9cc0', amount: 0 },
  contact: { ...LOOKS.ac.contact, tint: '#494854', tight: 1.2, broad: 5.8 },
  haze: { ...LOOKS.ac.haze, distance: 14700, power: 1.33, max: 1, night: 2.5 },
  grade: { ...LOOKS.ac.grade, contrast: 1.01, lo: '#f6f8ff', hi: '#fffdf5' },
  ink: { ...LOOKS.ac.ink, near: 280, far: 980 },
};

const HAZE = /* glsl */`
  uniform vec3 uCoastMid;
  uniform vec3 uCoastZen;
  uniform vec3 uCoastAnti;
  uniform vec3 uCoastHor;
  uniform vec3 uCoastGlow;
  vec3 adfHazeColor(vec3 d) {
    float side = 0.5 + 0.5 * dot(normalize(d.xz + 1e-5), normalize(uLSunDir.xz + 1e-5));
    vec3 low = mix(uCoastAnti, uCoastHor, side * side);
    float h = pow(clamp(d.y, 0.0, 1.0), 0.42);
    vec3 sky = h < 0.42 ? mix(low, uCoastMid, h / 0.42) : mix(uCoastMid, uCoastZen, (h - 0.42) / 0.58);
    float glow = pow(max(dot(d, uLSunDir), 0.0), 11.0) * (1.0 - smoothstep(0.0, 0.55, d.y));
    return mix(sky, uCoastGlow, glow * 0.68);
  }`;

// A small world-space grid points to four luminaires per cell and height
// band. Black cells and daylight skip the lamp lookups entirely.
const CELL = 64, X0 = -3904, Z0 = -448, NX = 67, NZ = 32, NY = 6, DY = 28, MAX_LAMPS = 96;
const FLOOD = /* glsl */`
  uniform float uCoastNight, uCoastStrength;
  uniform sampler2D uCoastCells, uCoastLamps;
  vec3 coastFlood(vec3 p, vec3 n, float isGround) {
    if (uCoastNight < 0.004) return vec3(0.0);
    ivec2 cell = ivec2(floor((p.xz - vec2(${X0}.0, ${Z0}.0)) / ${CELL}.0));
    if (any(lessThan(cell, ivec2(0))) || any(greaterThanEqual(cell, ivec2(${NX}, ${NZ})))) return vec3(0.0);
    int layer = int(clamp(floor(p.y / ${DY}.0), 0.0, ${NY - 1}.0));
    ivec4 ids = ivec4(texelFetch(uCoastCells, ivec2(cell.x, cell.y + layer * ${NZ}), 0) * 255.0 + 0.5);
    float energy = 0.0;
    for (int i = 0; i < 4; i++) {
      int id = ids[i];
      if (id == 0) break;
      vec4 lamp = texelFetch(uCoastLamps, ivec2(id, 0), 0);
      float power = texelFetch(uCoastLamps, ivec2(id, 1), 0).x;
      if (isGround > 0.5 && lamp.y > 28.0) continue;
      vec3 d = lamp.xyz - p;
      float range = length(d), t = range / lamp.w;
      float edge = 1.0 - smoothstep(0.2, 1.0, t);
      float falloff = edge * edge / (1.0 + t * t * 3.0);
      float face = dot(n, d / max(range, 1.0));
      float bands = 0.10 + 0.62 * smoothstep(0.04, 0.18, face) + 0.28 * smoothstep(0.51, 0.64, face);
      float down = mix(1.0, smoothstep(0.06, 0.35, d.y / max(range, 1.0)), isGround);
      energy += power * falloff * bands * down;
    }
    float lit = energy * uCoastStrength;
    lit /= 1.0 + lit * mix(0.25, 0.62, isGround);
    return vec3(1.0, 0.77, 0.52) * (lit * uCoastNight);
  }`;

export function createCoastLighting() {
  const atmosphere = Object.fromEntries(['uCoastMid', 'uCoastZen', 'uCoastAnti', 'uCoastHor', 'uCoastGlow'].map((name) => [name, { value: new THREE.Color() }]));
  const rig = createLighting({ hazeGLSL: HAZE, hazeUniforms: atmosphere });
  const look = { ...EARTH, shadow: { ...EARTH.shadow } };
  rig.setLook(look);
  rig.setGround(0);
  const night = { value: 0 };
  const cellData = new Uint8Array(NX * NZ * NY * 4), lampData = new Float32Array(MAX_LAMPS * 2 * 4);
  const cells = new THREE.DataTexture(cellData, NX, NZ * NY);
  const sources = new THREE.DataTexture(lampData, MAX_LAMPS, 2, THREE.RGBAFormat, THREE.FloatType);
  const materials = new WeakSet();
  let targetsReady = false;

  function floodMaterial(material, strength, ground) {
    if (materials.has(material)) return material;
    materials.add(material);
    const patch = material.onBeforeCompile;
    const key = material.customProgramCacheKey;
    material.onBeforeCompile = (shader) => {
      patch(shader);
      Object.assign(shader.uniforms, {
        uCoastNight: night, uCoastCells: { value: cells }, uCoastLamps: { value: sources },
        uCoastStrength: { value: strength },
      });
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
${FLOOD}`)
        .replace('vec3 outgoingLight = adfLit', `
          vec3 coastN = inverseTransformDirection(normal, viewMatrix);
          vec3 incident = coastFlood(vLWorld, coastN, ${ground ? '1.0' : '0.0'});
          totalEmissiveRadiance += diffuseColor.rgb * incident;
          vec3 outgoingLight = adfLit`);
    };
    material.customProgramCacheKey = () => key() + '-starbase-flood';
    return material;
  }

  return {
    frame: rig.frame,
    render(renderer, scene, camera) {
      if (!targetsReady) {
        // The depth sampler must be complete even when the sun starts below the horizon.
        renderer.initRenderTarget(rig.targets.shadow);
        targetsReady = true;
      }
      rig.render(renderer, scene, camera);
    },
    invalidate: rig.invalidate,
    ground(source) { return floodMaterial(rig.lit(source, 'ground'), 1, true); },
    haze(shader, world) { rig.patch(shader, { kind: 'unlit', world }); },
    adopt(root, options) {
      rig.adopt(root, options);
      root.traverse((mesh) => {
        const material = mesh.material, strength = material?.userData.starbaseFlood;
        if (strength) floodMaterial(material, strength, false);
      });
    },
    setLamps(lamps) {
      cellData.fill(0);
      lampData.fill(0);
      const active = lamps.filter(([, , , , , r]) => r > 0).slice(0, MAX_LAMPS - 1);
      const bins = new Map();
      active.forEach(([x, n, y, , , r, power], i) => {
        const id = i + 1, z = -n;
        lampData.set([x, y, z, r], id * 4);
        lampData[(MAX_LAMPS + id) * 4] = power;
        const ix0 = Math.max(0, Math.floor((x - r - X0) / CELL));
        const iz0 = Math.max(0, Math.floor((z - r - Z0) / CELL));
        const ix1 = Math.min(NX - 1, Math.floor((x + r - X0) / CELL));
        const iz1 = Math.min(NZ - 1, Math.floor((z + r - Z0) / CELL));
        for (let k = 0; k < NY; k++) for (let j = iz0; j <= iz1; j++) for (let l = ix0; l <= ix1; l++) {
          const dx = Math.abs(X0 + (l + 0.5) * CELL - x);
          const dz = Math.abs(Z0 + (j + 0.5) * CELL - z);
          const dy = Math.abs((k + 0.5) * DY - y);
          if (Math.hypot(Math.max(dx - CELL / 2, 0), Math.max(dy - DY / 2, 0), Math.max(dz - CELL / 2, 0)) >= r) continue;
          const offset = (l + NX * (j + NZ * k)) * 4;
          const list = bins.get(offset) ?? [];
          // A mast at a tile edge still counts, but distant tall lights
          // should not crowd ground-facing lights out of the lower band.
          const rank = Math.hypot(dx, 1.25 * dy, dz) / r + (k === 0 && y > 28 ? 1 : 0);
          list.push([id, rank]);
          bins.set(offset, list);
        }
      });
      for (const [offset, list] of bins) {
        list.sort((a, b) => a[1] - b[1]);
        cellData.set(list.slice(0, 4).map(([id]) => id), offset);
      }
      cells.needsUpdate = sources.needsUpdate = true;
    },
    dispose() { cells.dispose(); sources.dispose(); rig.dispose(); },
    setEnv(L, sunDir, elevation, sand, moonlight) {
      atmosphere.uCoastMid.value.copy(L.mid);
      atmosphere.uCoastZen.value.copy(L.zen);
      atmosphere.uCoastAnti.value.copy(L.anti);
      atmosphere.uCoastHor.value.copy(L.hor);
      atmosphere.uCoastGlow.value.copy(L.glow);
      night.value = L.night;
      look.shadow.strength = 0.35 + 0.65 * THREE.MathUtils.smoothstep(elevation, 1, 9);
      rig.setEnv({ sunDir, elevation, zenith: L.zen, horizon: L.hor, ground: sand, day: 1 - L.night });
      rig.uniforms.uLSky.value.multiplyScalar(1 + 1.6 * moonlight);
      rig.uniforms.uLBounce.value.multiplyScalar(1 + .9 * moonlight);
    },
  };
}
