// Mars sky, stars and light from the real sun position.
//
// One set of uniforms drives the sky dome and the terrain haze (terrain.js
// includes SKY_GLSL), so the ground fades into exactly the colour of the sky
// behind it, including the blue glow around a low sun.
import * as THREE from 'three';

export const SKY_GLSL = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGlow;
uniform float uGlowPow;
uniform float uGlowAmt;
uniform float uFogDensity;
vec3 skyColor(vec3 d) {
  float h = max(d.y, 0.0);
  vec3 c = mix(uHorizon, uZenith, pow(h, 0.55));
  float mu = max(dot(d, uSunDir), 0.0);
  float g = pow(mu, uGlowPow) * 0.7 + pow(mu, uGlowPow * 6.0) * 0.5;
  // Two faint steps on top of the smooth falloff: painted, not photographic.
  float bands = smoothstep(0.22, 0.30, g) * 0.05 + smoothstep(0.55, 0.65, g) * 0.05;
  // Low sun: the glow hugs the horizon more than it climbs.
  float hug = mix(1.0, smoothstep(0.75, 0.0, d.y), uGlowAmt * 0.6);
  c = mix(c, uGlow, clamp((g + bands) * uGlowAmt * hug, 0.0, 1.0));
  // Whiter core right around the sun.
  c = mix(c, vec3(0.92, 0.95, 1.0), clamp(pow(mu, uGlowPow * 30.0) * uGlowAmt, 0.0, 1.0) * 0.6);
  return c;
}
`;

// The sky as the lighting model (gfx/light.js) uses it when a look is on: the
// same function with two more controls, and the haze colour hook, so ground and
// objects fade into exactly the sky behind them.
//   uSkyStep   number of flat bands in the height gradient (0 = smooth)
//   uSkyGlow   strength of the glow around the sun
export const SKY_LOOK_GLSL = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGlow;
uniform float uGlowPow;
uniform float uGlowAmt;
uniform float uSkyStep;
uniform float uSkyGlow;
vec3 skyColor(vec3 d) {
  float h = pow(max(d.y, 0.0), 0.55);
  if (uSkyStep > 0.5) {
    // Flat bands with a narrow soft edge, like cut paper.
    float x = h * uSkyStep, i = floor(x), f = x - i;
    h = (i + smoothstep(0.5 - 0.06, 0.5 + 0.06, f)) / uSkyStep;
  }
  vec3 c = mix(uHorizon, uZenith, h);
  float mu = max(dot(d, uSunDir), 0.0);
  float g = pow(mu, uGlowPow) * 0.7 + pow(mu, uGlowPow * 6.0) * 0.5;
  float bands = smoothstep(0.22, 0.30, g) * 0.05 + smoothstep(0.55, 0.65, g) * 0.05;
  float hug = mix(1.0, smoothstep(0.75, 0.0, d.y), uGlowAmt * 0.6);
  c = mix(c, uGlow, clamp((g + bands) * uGlowAmt * uSkyGlow * hug, 0.0, 1.0));
  c = mix(c, vec3(0.92, 0.95, 1.0), clamp(pow(mu, uGlowPow * 30.0) * uGlowAmt, 0.0, 1.0) * 0.6);
  return c;
}
vec3 adfHazeColor(vec3 d) { return skyColor(d); }
`;

// The Milky Way: a soft band across the night sky, in two flat steps, turning
// with the stars. uStarRot takes a view direction into the stars' frame.
const NIGHT_GLSL = /* glsl */ `
uniform mat3 uStarRot; uniform float uNight;
vec3 nightBand(vec3 d) {
  if (uNight <= 0.0) return vec3(0.0);
  vec3 s = uStarRot * d;
  // The band lies on a great circle tilted against the pole; its width and brightness wander along it.
  vec3 n = normalize(vec3(0.42, 0.55, 0.72));
  float lon = atan(dot(s, normalize(cross(n, vec3(0.0, 1.0, 0.0)))), dot(s, normalize(cross(n, cross(n, vec3(0.0, 1.0, 0.0))))));
  // Its centre line wanders, so no edge of it is straight.
  float off = dot(s, n) - 0.05 * sin(lon * 3.0 + 0.7) - 0.03 * sin(lon * 7.0 + 2.1) - 0.015 * sin(lon * 17.0);
  float wide = 0.17 + 0.07 * sin(lon * 2.0 + 1.0) + 0.04 * sin(lon * 5.0) + 0.02 * sin(lon * 13.0 + 1.0);
  float lat = abs(off) / wide;
  float lump = 0.55 + 0.45 * sin(lon * 3.0 + 2.0) * sin(lon * 7.0 + 0.5);
  // A soft body with one faint step in it: painted, but not a searchlight.
  float b = exp(-lat * lat * 1.6) * 0.75 + (1.0 - smoothstep(0.35, 0.6, lat)) * 0.25;
  // A dark lane off the middle of the brightest part.
  b *= 1.0 - 0.45 * (1.0 - smoothstep(0.04, 0.2, abs(off / wide - 0.18 * sin(lon * 4.0)))) * smoothstep(0.4, 0.7, lump);
  return vec3(0.11, 0.14, 0.27) * b * lump * uNight * smoothstep(0.0, 0.25, d.y);
}
`;

// Key colours by sun elevation (degrees). Painted by eye, not measured.
const KEYS = [
  // Night is not black: a deep blue overhead paling to a dusty slate at the horizon,
  // bright enough that the skyline of the ground reads against it.
  { el: -24, zen: '#070b20', hor: '#27335e', glow: '#1a2440', amt: 0.0, pow: 6 },
  { el: -12, zen: '#090d24', hor: '#2b3562', glow: '#2c3f6e', amt: 0.4, pow: 7 },
  { el: -5, zen: '#151730', hor: '#41395a', glow: '#4f76ab', amt: 0.9, pow: 9 },
  { el: 0, zen: '#33293a', hor: '#7c5c55', glow: '#6f98c4', amt: 1.0, pow: 12 },
  { el: 5, zen: '#6b4c45', hor: '#b98663', glow: '#8fb2d0', amt: 0.85, pow: 16 },
  { el: 14, zen: '#a8795a', hor: '#dcae84', glow: '#f2e6cf', amt: 0.5, pow: 20 },
  { el: 30, zen: '#b5825e', hor: '#ecc8a0', glow: '#fff4df', amt: 0.4, pow: 34 },
  { el: 90, zen: '#b98762', hor: '#f0cfa8', glow: '#fff6e6', amt: 0.4, pow: 40 },
].map((k) => ({ ...k, zen: new THREE.Color(k.zen), hor: new THREE.Color(k.hor), glow: new THREE.Color(k.glow) }));

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** Sky state for a sun elevation in degrees. */
export function skyAt(el, target = {}) {
  let i = 0;
  while (i < KEYS.length - 2 && el > KEYS[i + 1].el) i++;
  const a = KEYS[i], b = KEYS[i + 1];
  const t = Math.min(1, Math.max(0, (el - a.el) / (b.el - a.el)));
  target.zenith = (target.zenith || new THREE.Color()).copy(a.zen).lerp(b.zen, t);
  target.horizon = (target.horizon || new THREE.Color()).copy(a.hor).lerp(b.hor, t);
  target.glow = (target.glow || new THREE.Color()).copy(a.glow).lerp(b.glow, t);
  target.glowAmt = a.amt + (b.amt - a.amt) * t;
  target.glowPow = a.pow + (b.pow - a.pow) * t;
  target.day = smooth(-3, 12, el);          // 0 night .. 1 full day
  target.night = 1 - smooth(-16, -4, el);   // 1 full night
  return target;
}

export function createSky() {
  const uniforms = {
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uZenith: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
    uGlow: { value: new THREE.Color() },
    uGlowPow: { value: 8 },
    uGlowAmt: { value: 0.5 },
    uFogDensity: { value: 3e-5 },
    uSunCol: { value: new THREE.Color('#fff8ec') },
    uSunSize: { value: Math.cos(0.45 * Math.PI / 180) },
    uSunVis: { value: 1 },
    uSkyStep: { value: 0 },
    uSkyGlow: { value: 1 },
    // 0 by day, 1 once the sun is well down: the ground and the stones cool their colours by it.
    uNight: { value: 0 },
    uStarRot: { value: new THREE.Matrix3() },
  };
  const group = new THREE.Group();
  group.name = 'sky';

  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(1, 48, 24),
    new THREE.ShaderMaterial({
      uniforms,
      side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = position;
          vec4 p = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * p;
        }`,
      fragmentShader: /* glsl */ `
        ${SKY_GLSL}
        ${NIGHT_GLSL}
        uniform vec3 uSunCol;
        uniform float uSunSize;
        uniform float uSunVis;
        varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          vec3 c = skyColor(d) + nightBand(d);
          float mu = dot(d, uSunDir);
          float w = fwidth(mu) * 1.5;
          c = mix(c, uSunCol, smoothstep(uSunSize - w, uSunSize + w, mu) * uSunVis);
          // Below the horizon (seen from height) keep the horizon colour, a little darker.
          c = mix(c, uHorizon * 0.92, smoothstep(0.0, -0.08, d.y));
          gl_FragColor = vec4(c, 1.0);
          #include <colorspace_fragment>
        }`,
    }),
  );
  dome.renderOrder = -10; dome.frustumCulled = false;
  const plainDome = dome.material;
  let lookDome = null;
  let lookRig = null;
  const mixCol = new THREE.Color();
  const saturate = (c, k) => { const l = 0.299 * c.r + 0.587 * c.g + 0.114 * c.b; c.r = Math.max(0, l + (c.r - l) * k); c.g = Math.max(0, l + (c.g - l) * k); c.b = Math.max(0, l + (c.b - l) * k); };
  dome.scale.setScalar(1000);
  group.add(dome);

  // Stars: fixed on the celestial sphere, turning about the local pole.
  const rnd = mulberry32(1977);
  const count = 3200, pos = new Float32Array(count * 3), col = new Float32Array(count * 3), size = new Float32Array(count);
  const bandN = new THREE.Vector3(0.42, 0.55, 0.72).normalize(), bx = new THREE.Vector3().crossVectors(bandN, new THREE.Vector3(0, 1, 0)).normalize(), by = new THREE.Vector3().crossVectors(bandN, bx).normalize();
  const tint = [new THREE.Color('#ffffff'), new THREE.Color('#cfdcff'), new THREE.Color('#ffe6c4'), new THREE.Color('#ffd0b0')];
  for (let i = 0; i < count; i++) {
    const u = rnd() * 2 - 1, phi = rnd() * Math.PI * 2, s = Math.sqrt(1 - u * u);
    const inBand = i >= 1900;               // the rest crowd along the Milky Way, small and faint
    if (inBand) {
      const lon = rnd() * Math.PI * 2, off = (rnd() + rnd() + rnd() - 1.5) * 0.22, k = Math.sqrt(1 - off * off);
      pos.set([(bx.x * Math.cos(lon) * k + by.x * Math.sin(lon) * k + bandN.x * off) * 900, (bx.y * Math.cos(lon) * k + by.y * Math.sin(lon) * k + bandN.y * off) * 900, (bx.z * Math.cos(lon) * k + by.z * Math.sin(lon) * k + bandN.z * off) * 900], i * 3);
    } else pos.set([s * Math.cos(phi) * 900, u * 900, s * Math.sin(phi) * 900], i * 3);
    const m = rnd() ** (inBand ? 6 : 3.2);  // most stars faint, a few bright
    const c = tint[(rnd() * tint.length) | 0];
    const b = (inBand ? 0.3 : 0.45) + 0.65 * m;
    col.set([c.r * b, c.g * b, c.b * b], i * 3);
    size[i] = (inBand ? 1.0 : 1.3) + 2.8 * m;
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  sg.setAttribute('color', new THREE.BufferAttribute(col, 3));
  sg.setAttribute('size', new THREE.BufferAttribute(size, 1));
  const starU = { uAlpha: { value: 0 }, uPx: { value: 1 } };
  const stars = new THREE.Points(sg, new THREE.ShaderMaterial({
    uniforms: starU, depthWrite: false, depthTest: false, transparent: false, blending: THREE.AdditiveBlending, fog: false,
    vertexShader: /* glsl */ `
      attribute float size; attribute vec3 color; varying vec3 vCol; varying float vUp;
      uniform float uAlpha; uniform float uPx;
      void main() {
        vCol = color * uAlpha;
        vec4 w = modelMatrix * vec4(position, 1.0);
        vUp = (w.y - cameraPosition.y) / 900.0;
        gl_Position = projectionMatrix * viewMatrix * w;
        gl_PointSize = size * uPx;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vCol; varying float vUp;
      void main() {
        vec2 p = gl_PointCoord * 2.0 - 1.0;
        float r = dot(p, p);
        if (r > 1.0 || vUp < 0.0) discard;
        gl_FragColor = vec4(vCol * (1.0 - r * r) * smoothstep(0.0, 0.12, vUp), 1.0);
      }`,
  }));
  stars.renderOrder = -9; stars.frustumCulled = false;
  const starPivot = new THREE.Group();
  starPivot.add(stars);
  group.add(starPivot);

  const state = skyAt(30);
  state.highAtm = 0;
  const m4 = new THREE.Matrix4();
  const fogColor = new THREE.Color();
  const tmp = new THREE.Vector3();
  const upperZen = new THREE.Color('#02030c');
  const upperHorDay = new THREE.Color('#141122');
  const upperHorNight = new THREE.Color('#060916');
  const upperHor = new THREE.Color();

  return {
    group, uniforms, state, fogColor,
    /**
     * sun: result of sunAtSite(); lat: site latitude (deg).
     * Places the dome and stars around the camera.
     */
    /** rig: a lighting rig from gfx/light.js with a look set, or null for the plain sky. */
    setLighting(rig) {
      if (!rig) { dome.material = plainDome; return; }
      // The dome is graded with the rig's own numbers: a new rig (the scene was released and came back) needs a new one.
      if (lookDome && lookRig !== rig) { lookDome.dispose(); lookDome = null; }
      lookRig = rig;
      if (!lookDome) {
        lookDome = new THREE.ShaderMaterial({
          uniforms: { ...uniforms, uLGrade: rig.uniforms.uLGrade, uLGradeLo: rig.uniforms.uLGradeLo, uLGradeHi: rig.uniforms.uLGradeHi },
          side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
          vertexShader: plainDome.vertexShader,
          fragmentShader: /* glsl */ `
            ${SKY_LOOK_GLSL}
            ${rig.gradeGLSL}
            ${NIGHT_GLSL}
            uniform vec3 uSunCol;
            uniform float uSunSize;
            uniform float uSunVis;
            varying vec3 vDir;
            void main() {
              vec3 d = normalize(vDir);
              vec3 c = skyColor(d) + nightBand(d);
              float mu = dot(d, uSunDir);
              float w = fwidth(mu) * 1.5;
              c = mix(c, uSunCol, smoothstep(uSunSize - w, uSunSize + w, mu) * uSunVis);
              c = mix(c, skyColor(normalize(vec3(d.x, 0.0, d.z))), smoothstep(0.0, -0.02, d.y));
              gl_FragColor = vec4(c, 1.0);
              #include <colorspace_fragment>
              gl_FragColor.rgb = adfGrade(gl_FragColor.rgb);
            }`,
        });
      }
      dome.material = lookDome;
    },
    update(sun, camera, lat, look = null, altM = 0) {
      skyAt(sun.elevation, state);
      uniforms.uSunDir.value.set(...sun.dir).normalize();
      uniforms.uZenith.value.copy(state.zenith);
      uniforms.uHorizon.value.copy(state.horizon);
      uniforms.uGlow.value.copy(state.glow);
      uniforms.uGlowAmt.value = state.glowAmt;
      uniforms.uGlowPow.value = state.glowPow;
      uniforms.uSunVis.value = smooth(-1.2, 0.4, sun.elevation);
      uniforms.uNight.value = 1 - smooth(-7, 2.5, sun.elevation);
      uniforms.uSunCol.value.set(sun.elevation < 6 ? '#e9f2ff' : '#fff8ec');
      // Haze: visibility is tens of km by day; at night keep the far rim faintly visible.
      uniforms.uFogDensity.value = 1 / (32000 + 10000 * state.night);
      starU.uAlpha.value = Math.max(0, 1 - smooth(-10, -1, sun.elevation)) * 1.0;
      starU.uPx.value = camera.userData.px || 1;
      group.position.copy(camera.position);
      // Celestial pole: elevation = latitude, toward north (-Z). Turn with local sidereal time.
      starPivot.rotation.set(0, 0, 0);
      starPivot.quaternion.setFromAxisAngle(tmp.set(1, 0, 0), -(Math.PI / 2 - lat * Math.PI / 180));
      starPivot.children[0].rotation.y = ((sun.ltst / 24) + (sun.Ls / 360)) * Math.PI * 2;
      stars.updateWorldMatrix(true, false);
      uniforms.uStarRot.value.setFromMatrix4(m4.copy(stars.matrixWorld).invert());
      // Average horizon colour (away from the sun) for objects using the plain scene fog.
      fogColor.copy(state.horizon);
      if (look) {
        // The look repaints the sky a little; by night it is left alone.
        const k = look.sky, day = state.day;
        uniforms.uZenith.value.lerp(mixCol.set(k.zenith[0]), k.zenith[1] * day);
        uniforms.uHorizon.value.lerp(mixCol.set(k.horizon[0]), k.horizon[1] * day);
        saturate(uniforms.uZenith.value, 1 + (k.saturation - 1) * day);
        saturate(uniforms.uHorizon.value, 1 + (k.saturation - 1) * day);
        uniforms.uSkyStep.value = k.steps;
        uniforms.uSkyGlow.value = k.glow;
      }
      // Thin upper Martian atmosphere (2.4 km -> 21.4 km): zenith deepens to space-edge indigo-black
      // with stars, horizon darkens to a thin twilight limb, and atmospheric haze thins out cleanly.
      const alt = Number.isFinite(altM) ? Math.max(0, altM) : 0;
      const uAlt = Math.min(1, Math.max(0, (alt - 2400) / 19000));
      const high = uAlt > 0 ? smooth(0, 1, Math.pow(uAlt, 0.5)) : 0;
      state.highAtm = high;
      if (high > 0.001) {
        // Linear RGB lerp needs a steeper perceptual weight so midday peach darkens to true upper-atmosphere indigo
        const zenMix = Math.min(0.99, Math.pow(high, 0.42));
        const horMix = Math.min(0.96, Math.pow(high, 0.48));
        upperHor.copy(upperHorNight).lerp(upperHorDay, state.day);
        uniforms.uZenith.value.lerp(upperZen, zenMix);
        uniforms.uHorizon.value.lerp(upperHor, horMix);
        uniforms.uGlowAmt.value *= 1 - high * 0.85;
        uniforms.uSkyGlow.value *= 1 - high * 0.80;
        uniforms.uFogDensity.value *= 1 - high * 0.80;
        starU.uAlpha.value = Math.max(starU.uAlpha.value, smooth(0.18, 0.78, high) * 0.94);
        fogColor.copy(uniforms.uHorizon.value);
      }
    },
  };
}

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
