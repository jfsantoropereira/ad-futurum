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

// The coast's sky as a function of view direction and camera height, shared
// with the haze in lighting.js so far ground always fades into the sky
// behind it. At sea level it is the colour script above. Climbing, the true
// horizon dips below level (Earth is round), the sky above thins from coastal
// blue through cobalt and indigo to black, a thin luminous band of air hugs
// the limb, and the sea far below turns a hazy, banded blue.
export const SKY_GLSL = /* glsl */`
  vec3 coastLin(vec3 c) { return pow(c, vec3(2.2)); }
  vec3 coastSkyLow(vec3 d, float h, vec3 zen, vec3 mid, vec3 hor, vec3 anti, vec3 glow, vec3 sun) {
    float g = pow(max(clamp(h, 0.0, 1.0), 1e-6), 0.42);
    float side = 0.5 + 0.5 * dot(normalize(d.xz + 1e-5), normalize(sun.xz + 1e-5));
    vec3 low3 = mix(anti, hor, side * side);
    vec3 col = g < 0.42 ? mix(low3, mid, g / 0.42) : mix(mid, zen, (g - 0.42) / 0.58);
    float halo = pow(max(dot(d, sun), 0.0), 11.0) * (1.0 - smoothstep(0.0, 0.55, h)) * 0.68;
    return mix(col, glow, halo);
  }
  float coastDip(float altKm) { return acos(6371.0 / (6371.0 + max(altKm, 0.0))) * smoothstep(0.6, 3.0, altKm); }
  // The sea and land seen from altitude, by how far below the limb we look (0..1).
  vec3 coastEarth(float depth, float side, vec3 hor, float altKm, float day) {
    vec3 limb = mix(coastLin(vec3(0.05, 0.07, 0.13)), coastLin(vec3(0.70, 0.80, 0.90)), day);
    vec3 midC = mix(coastLin(vec3(0.03, 0.045, 0.08)), coastLin(vec3(0.44, 0.58, 0.72)), day);
    vec3 deep = mix(coastLin(vec3(0.02, 0.03, 0.06)), coastLin(vec3(0.29, 0.43, 0.6)), day);
    vec3 e = depth < 0.06 ? limb : depth < 0.2 ? midC : deep;
    e *= 0.85 + 0.25 * side * day;
    return mix(hor, e, smoothstep(0.6, 14.0, altKm));
  }
  vec3 coastSkyAt(vec3 d, vec3 zen, vec3 mid, vec3 hor, vec3 anti, vec3 glow, vec3 sun, float altKm, float day) {
    float dip = coastDip(altKm);
    float e = asin(clamp(d.y, -1.0, 1.0)) + dip;
    float side = 0.5 + 0.5 * dot(normalize(d.xz + 1e-5), normalize(sun.xz + 1e-5));
    if (e < 0.0) {
      float depth = clamp(-e / max(0.02, 0.9 * dip + 0.01), 0.0, 1.0);
      vec3 low3 = mix(anti, hor, side * side);
      float halo = pow(max(dot(d, sun), 0.0), 11.0) * 0.68;
      low3 = mix(low3, glow, halo);
      return coastEarth(depth, side, low3, altKm, day);
    }
    vec3 air = coastSkyLow(d, sin(e), zen, mid, hor, anti, glow, sun);
    if (altKm < 2.0) return air;
    // Thinning air: the band above the limb narrows, the sky over it darkens.
    float w = mix(0.9, 0.05, pow(smoothstep(2.0, 40.0, altKm), 0.6));
    float t = pow(clamp(e / w, 0.0, 1.0), 0.55);
    vec3 cobalt = mix(coastLin(vec3(0.05, 0.08, 0.2)), coastLin(vec3(0.13, 0.27, 0.62)), day);
    vec3 indigo = mix(coastLin(vec3(0.02, 0.025, 0.07)), coastLin(vec3(0.06, 0.09, 0.27)), day);
    vec3 space = coastLin(vec3(0.008, 0.01, 0.022));
    vec3 top = mix(zen, cobalt, smoothstep(3.0, 18.0, altKm));
    top = mix(top, indigo, smoothstep(16.0, 36.0, altKm));
    top = mix(top, space, smoothstep(32.0, 58.0, altKm));
    vec3 limb = mix(mix(anti, hor, side * side), mix(coastLin(vec3(0.07, 0.11, 0.26)), coastLin(vec3(0.5, 0.74, 1.0)), day), smoothstep(6.0, 40.0, altKm));
    limb *= 0.8 + 0.3 * side * day;
    vec3 thin = mix(limb, top, t);
    // A crisp bright rim right on the limb.
    thin = mix(thin, mix(mix(limb, coastLin(vec3(0.3, 0.5, 0.62)), 0.6 - 0.6 * day), vec3(1.0), 0.35 * day), (1.0 - step(0.004 + 0.002 * day, e)) * smoothstep(12.0, 40.0, altKm));
    return mix(air, thin, smoothstep(2.0, 24.0, altKm));
  }`;

const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vDir = world.xyz - cameraPosition;
    gl_Position = projectionMatrix * viewMatrix * world;
  }`;
const SKY_FRAG = /* glsl */`
  uniform vec3 uZen, uMid, uHor, uAnti, uGlow, uSunCol, uSun; uniform float uDisc, uAltKm, uDay;
  varying vec3 vDir;
  ${SKY_GLSL}
  void main() {
    vec3 d = normalize(vDir);
    vec3 col = coastSkyAt(d, uZen, uMid, uHor, uAnti, uGlow, uSun, uAltKm, uDay);
    float c = dot(d, uSun);
    // Above the air the sun is a hard white disc.
    float disc = step(mix(0.99965, 0.99985, smoothstep(10.0, 50.0, uAltKm)), c) * uDisc * step(-coastDip(uAltKm) - 0.02, asin(clamp(uSun.y, -1.0, 1.0)));
    col = mix(col, mix(uSunCol, vec3(1.0), smoothstep(10.0, 40.0, uAltKm)), disc);
    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
    float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
    gl_FragColor.rgb += (grain - .5) / 255.;
  }`;

export function createSky() {
  const group = new THREE.Group();
  const u = { uZen: { value: new THREE.Color() }, uMid: { value: new THREE.Color() }, uHor: { value: new THREE.Color() }, uAnti: { value: new THREE.Color() }, uGlow: { value: new THREE.Color() }, uSunCol: { value: new THREE.Color() }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uDisc: { value: 1 }, uAltKm: { value: 0 }, uDay: { value: 1 } };
  const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 32), new THREE.ShaderMaterial({ vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: u, side: THREE.BackSide, depthTest: false, depthWrite: false, fog: false }));
  dome.scale.setScalar(40000); dome.renderOrder = -1000; dome.frustumCulled = false; dome.raycast = () => {};
  // Stars: a few hundred points, brighter ones larger.
  const n = 520, pos = new Float32Array(n * 3);
  let seed = 11; const r = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < n; i++) { const a = r() * Math.PI * 2, y = 0.04 + r() * 0.96, q = Math.sqrt(1 - y * y); pos.set([Math.cos(a) * q * 38000, y * 38000, Math.sin(a) * q * 38000], i * 3); }
  const sg = new THREE.BufferGeometry(); sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const stars = new THREE.Points(sg, new THREE.PointsMaterial({ color: '#e9ecff', size: 2.2, sizeAttenuation: false, transparent: true, opacity: 0, depthTest: false, depthWrite: false, fog: false }));
  stars.renderOrder = -999; stars.frustumCulled = false; stars.raycast = () => {};
  // Clouds: a low line of flat-bottomed Gulf cumulus far out, lit by the sun.
  // Climbing through the deck they dissolve in blocks rather than hang
  // under the camera (they are drawn first, behind everything).
  const blob = new THREE.IcosahedronGeometry(1, 0);
  const cloudMat = new THREE.ShaderMaterial({
    uniforms: { uLit: { value: new THREE.Color() }, uShade: { value: new THREE.Color() }, uDir: { value: new THREE.Vector3(0, 1, 0) }, uFade: { value: 0 } },
    vertexShader: /* glsl */`varying vec3 vN; varying vec3 vO;
      void main() { vN = mat3(instanceMatrix) * normal; vO = position * 1.7 + vec3(float(gl_InstanceID) * 3.1); gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`uniform vec3 uLit, uShade, uDir; uniform float uFade; varying vec3 vN; varying vec3 vO;
      void main() {
        if (fract(sin(dot(floor(vO * 2.0), vec3(12.9898, 78.233, 37.719))) * 43758.5453) < uFade) discard;
        float k = dot(normalize(vN), uDir); gl_FragColor = vec4(mix(uShade, uLit, step(-0.05, k) * 0.55 + step(0.45, k) * 0.45), 1.0);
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
  const deck = new THREE.Group(); deck.add(clouds);
  group.add(dome, stars, deck);
  const white = new THREE.Color(), WHITE = new THREE.Color('#ffffff');
  let baseStars = 0, cloudsOn = true, altKm = 0;
  function apply() {
    // Stars come out by day once the air above has thinned away.
    const k = Math.max(baseStars * 0.43, smooth(18, 42, altKm) * 0.8);
    stars.material.opacity = k; stars.visible = k > 0.01;
    const fade = smooth(1.5, 4.5, altKm);
    cloudMat.uniforms.uFade.value = fade;
    clouds.visible = cloudsOn && fade < 0.99;
  }
  return {
    group,
    /** Centre the dome on the camera; altKm: the camera's height for the sky (0: ground look). */
    follow(camera, alt = 0) {
      group.position.copy(camera.position);
      deck.position.set(0, -camera.position.y, 0);
      if (alt !== altKm) { altKm = alt; u.uAltKm.value = alt; apply(); }
    },
    set(L, sunDir) {
      u.uZen.value.copy(L.zen); u.uMid.value.copy(L.mid); u.uHor.value.copy(L.hor); u.uAnti.value.copy(L.anti); u.uGlow.value.copy(L.glow); u.uSunCol.value.copy(L.sun).lerp(new THREE.Color('#ffffff'), 0.55);
      u.uSun.value.copy(sunDir); u.uDisc.value = sunDir.y > -0.3 ? 1 : 0; u.uDay.value = 1 - L.night;
      baseStars = L.stars;
      // Clouds: sun colour on the lit side, sky colour in shade, sinking into the sky at night.
      cloudsOn = L.night < 0.97;
      const cu = cloudMat.uniforms, day = 1 - L.night;
      cu.uLit.value.copy(L.zen).lerp(white.copy(L.sun).lerp(WHITE, 0.6 * day), 0.071 + 0.84 * day);
      cu.uShade.value.copy(cu.uLit.value).lerp(L.zen, 0.22 + 0.2 * L.night).lerp(L.anti, 0.15);
      cu.uDir.value.copy(sunDir).setY(Math.max(sunDir.y, 0.15)).normalize();
      apply();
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
