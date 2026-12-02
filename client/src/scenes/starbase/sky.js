// Sky, light and night lamps for Starbase, all driven by where the real
// sun is. One function, lightAt(elevation), holds the whole colour script
// so day, dusk and night stay in one place.
import * as THREE from 'three';

// Colour script by sun elevation in degrees.
// zen/mid/hor: sky top, a third of the way up, and the horizon on the sun's side. anti: horizon on the far side. glow: sky near the sun. sun/sunI: sun light.
// gnd: orbit-handoff ground tint. haze: sea fog density.
const KEYS = [
  { el: -18, zen: '#080c1a', mid: '#0c1226', hor: '#16203a', anti: '#16203a', glow: '#16203a', sun: '#9db4e8', gnd: '#262a3a', haze: 0.000045 },
  { el: -9, zen: '#121c40', mid: '#1c2752', hor: '#3d3f6b', anti: '#33375f', glow: '#8a5273', sun: '#9db4e8', gnd: '#2e2f40', haze: 0.00005 },
  { el: -4, zen: '#28407a', mid: '#4a5c9a', hor: '#cf9288', anti: '#8f7ba6', glow: '#f6a66e', sun: '#ff9c5e', gnd: '#4a4250', haze: 0.00006 },
  { el: 0, zen: '#4069a6', mid: '#7d9ed0', hor: '#f1bb8c', anti: '#d6aab4', glow: '#ffb46c', sun: '#ff9a58', gnd: '#6e5c58', haze: 0.00007 },
  { el: 6, zen: '#4f88c4', mid: '#8cb4dc', hor: '#f3deb8', anti: '#e4dcd0', glow: '#ffe2aa', sun: '#ffd296', gnd: '#85735f', haze: 0.00007 },
  { el: 20, zen: '#4a90d2', mid: '#8fc0e8', hor: '#d3e6ee', anti: '#d3e6ee', glow: '#f4f4ea', sun: '#fff1dc', gnd: '#8a7a60', haze: 0.000065 },
  { el: 90, zen: '#3f86cc', mid: '#84b9e6', hor: '#cfe4f0', anti: '#cfe4f0', glow: '#ffffff', sun: '#fff4e4', gnd: '#8a7a60', haze: 0.00006 },
];
const TINTS = ['zen', 'mid', 'hor', 'anti', 'glow', 'sun', 'gnd'];
for (const k of KEYS) for (const f of TINTS) k[f] = new THREE.Color(k[f]);
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

export function lightAt(el) {
  let i = 0; while (i < KEYS.length - 2 && el > KEYS[i + 1].el) i++;
  const a = KEYS[i], b = KEYS[i + 1], t = Math.min(1, Math.max(0, (el - a.el) / (b.el - a.el)));
  const out = { night: 1 - smooth(-6, 3, el), stars: 1 - smooth(-12, -4, el) };
  for (const f of TINTS) out[f] = a[f].clone().lerp(b[f], t);
  out.haze = 1.55 * (a.haze + (b.haze - a.haze) * t);
  return out;
}

const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vDir = world.xyz - cameraPosition;
    gl_Position = projectionMatrix * viewMatrix * world;
  }`;
const SKY_FRAG = /* glsl */`
  uniform vec3 uZen, uMid, uHor, uAnti, uGlow, uSunCol, uSun; uniform float uDisc;
  varying vec3 vDir;
  void main() {
    vec3 d = normalize(vDir);
    float h = clamp(d.y, 0.0, 1.0);
    float g = pow(h, 0.42);
    float side = 0.5 + 0.5 * dot(normalize(d.xz + 1e-5), normalize(uSun.xz + 1e-5));
    vec3 low3 = mix(uAnti, uHor, side * side);
    vec3 col = g < 0.42 ? mix(low3, uMid, g / 0.42) : mix(uMid, uZen, (g - 0.42) / 0.58);
    float c = dot(d, uSun);
    float low = 1.0 - smoothstep(0.0, 0.55, h);
    // The sun warms the horizon over a broad, soft patch of sky.
    float halo = pow(max(c, 0.0), 11.0) * low * 0.68;
    col = mix(col, uGlow, halo);
    col = mix(col, uSunCol, step(0.99965, c) * uDisc);
    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
    float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
    gl_FragColor.rgb += (grain - .5) / 255.;
  }`;

export function createSky() {
  const group = new THREE.Group();
  const u = { uZen: { value: new THREE.Color() }, uMid: { value: new THREE.Color() }, uHor: { value: new THREE.Color() }, uAnti: { value: new THREE.Color() }, uGlow: { value: new THREE.Color() }, uSunCol: { value: new THREE.Color() }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uDisc: { value: 1 } };
  const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 20), new THREE.ShaderMaterial({ vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: u, side: THREE.BackSide, depthTest: false, depthWrite: false, fog: false }));
  dome.scale.setScalar(40000); dome.renderOrder = -1000; dome.frustumCulled = false; dome.raycast = () => {};
  // Stars: a few hundred points, brighter ones larger.
  const n = 520, pos = new Float32Array(n * 3);
  let seed = 11; const r = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < n; i++) { const a = r() * Math.PI * 2, y = 0.04 + r() * 0.96, q = Math.sqrt(1 - y * y); pos.set([Math.cos(a) * q * 38000, y * 38000, Math.sin(a) * q * 38000], i * 3); }
  const sg = new THREE.BufferGeometry(); sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const stars = new THREE.Points(sg, new THREE.PointsMaterial({ color: '#e9ecff', size: 2.2, sizeAttenuation: false, transparent: true, opacity: 0, depthTest: false, depthWrite: false, fog: false }));
  stars.renderOrder = -999; stars.frustumCulled = false; stars.raycast = () => {};
  // Clouds: a low line of flat-bottomed Gulf cumulus far out, lit by the sun.
  const blob = new THREE.IcosahedronGeometry(1, 0);
  const cloudMat = new THREE.ShaderMaterial({
    uniforms: { uLit: { value: new THREE.Color() }, uShade: { value: new THREE.Color() }, uDir: { value: new THREE.Vector3(0, 1, 0) } },
    vertexShader: /* glsl */`varying vec3 vN; void main() { vN = mat3(instanceMatrix) * normal; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`uniform vec3 uLit, uShade, uDir; varying vec3 vN;
      void main() { float k = dot(normalize(vN), uDir); gl_FragColor = vec4(mix(uShade, uLit, step(-0.05, k) * 0.55 + step(0.45, k) * 0.45), 1.0);
      #include <colorspace_fragment>
      }`,
    depthTest: false, depthWrite: false, fog: false,
  });
  const puffs = [];
  for (let i = 0; i < 16; i++) {
    const a = r() * Math.PI * 2, dist = 15000 + r() * 12000, base = 1300 + r() * 500, size = 700 + r() * 900;
    const k = 3 + Math.floor(r() * 3);
    for (let j = 0; j < k; j++) puffs.push([Math.cos(a) * dist + (j - k / 2) * size * 0.75, base, Math.sin(a) * dist + (r() - 0.5) * size, size * (0.7 + r() * 0.5), a]);
  }
  const clouds = new THREE.InstancedMesh(blob, cloudMat, puffs.length);
  const m = new THREE.Matrix4();
  puffs.forEach(([x, y, z, s, a], i) => { m.makeRotationY(-a + Math.PI / 2).scale(new THREE.Vector3(s, s * 0.34, s * 0.7)).setPosition(x, y + s * 0.3, z); clouds.setMatrixAt(i, m); });
  clouds.renderOrder = -998; clouds.frustumCulled = false; clouds.raycast = () => {};
  group.add(dome, stars, clouds);
  const white = new THREE.Color(), WHITE = new THREE.Color('#ffffff');
  return {
    group,
    follow(camera) { group.position.set(camera.position.x, 0, camera.position.z); },
    set(L, sunDir) {
      u.uZen.value.copy(L.zen); u.uMid.value.copy(L.mid); u.uHor.value.copy(L.hor); u.uAnti.value.copy(L.anti); u.uGlow.value.copy(L.glow); u.uSunCol.value.copy(L.sun).lerp(new THREE.Color('#ffffff'), 0.55);
      u.uSun.value.copy(sunDir); u.uDisc.value = sunDir.y > -0.02 ? 1 : 0;
      stars.material.opacity = L.stars * 0.43; stars.visible = L.stars > 0.01;
      // Clouds: sun colour on the lit side, sky colour in shade, sinking into the sky at night.
      clouds.visible = L.night < 0.97;
      const cu = cloudMat.uniforms, day = 1 - L.night;
      cu.uLit.value.copy(L.zen).lerp(white.copy(L.sun).lerp(WHITE, 0.6 * day), 0.071 + 0.84 * day);
      cu.uShade.value.copy(cu.uLit.value).lerp(L.zen, 0.22 + 0.2 * L.night).lerp(L.anti, 0.15);
      cu.uDir.value.copy(sunDir).setY(Math.max(sunDir.y, 0.15)).normalize();
    },
  };
}

// ---- lamps and pools of light ------------------------------------------
const LAMP_VERT = /* glsl */`
  attribute float aSize; attribute vec3 aColor;
  uniform float uScale, uPixelRatio;
  varying vec3 vColor;
  void main() {
    vColor = aColor;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float apparent = aSize * 8.0 * uScale / max(-mv.z, 1.0);
    gl_PointSize = clamp(apparent, aSize * 7.5 * uPixelRatio, 17.0 * uPixelRatio);
    gl_Position = projectionMatrix * mv;
  }`;
const LAMP_FRAG = /* glsl */`
  varying vec3 vColor; uniform float uNight;
  void main() {
    vec2 p = gl_PointCoord - 0.5;
    float r = length(p * vec2(1.0, 1.16));
    float red = step(vColor.g, 0.19);
    float filament = exp(-95.0 * dot(p * vec2(0.7, 1.55 - red * 0.45), p * vec2(0.7, 1.55 - red * 0.45)));
    float halo = 1.0 - smoothstep(0.06, 0.5, r);
    gl_FragColor = vec4(vColor, (filament * 0.90 + halo * halo * 0.36) * uNight);
    #include <colorspace_fragment>
  }`;

/** Lamps are [east, north, height, color, apparent size, range, power]. */
export function createLights() {
  const lampMat = new THREE.ShaderMaterial({
    vertexShader: LAMP_VERT, fragmentShader: LAMP_FRAG,
    uniforms: { uScale: { value: 1000 }, uPixelRatio: { value: 1 }, uNight: { value: 0 } },
    transparent: true, depthWrite: false,
  });
  const points = new THREE.Points(new THREE.BufferGeometry(), lampMat);
  points.frustumCulled = false;
  points.raycast = () => {};
  const c = new THREE.Color();
  return {
    group: points,
    setLamps(lamps) {
      const pos = new Float32Array(lamps.length * 3), col = new Float32Array(lamps.length * 3), size = new Float32Array(lamps.length);
      lamps.forEach(([x, n, h, colour, s], i) => { pos.set([x, h, -n], i * 3); c.set(colour); col.set([c.r, c.g, c.b], i * 3); size[i] = s; });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
      g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
      points.geometry.dispose();
      points.geometry = g;
    },
    update(night, canvas, fov) {
      lampMat.uniforms.uNight.value = night;
      points.visible = night > 0.004;
      lampMat.uniforms.uScale.value = canvas.height / (2 * Math.tan(fov * Math.PI / 360));
      lampMat.uniforms.uPixelRatio.value = canvas.height / Math.max(1, canvas.clientHeight);
    },
  };
}
