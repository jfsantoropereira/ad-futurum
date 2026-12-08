// Engine and cold-gas effects for Starship V3 in space: vacuum Raptor plumes,
// RCS puffs and cryogenic boil-off at the refuelling coupling. Painted, not
// photoreal: soft translucent shells of revolution whose edges fade with the
// view angle, so they read as gas and never as hard plastic cones.
//
// Ship frame (starshipV3.js): +Y nose, engines exhaust towards -Y, y = 0 is
// the nozzle exit plane. Every effect here is built about its own local Y
// axis and placed by its caller.
import * as THREE from 'three';

const TAU = Math.PI * 2;
const { clamp, smoothstep } = THREE.MathUtils;

// One shader for every gas shell. uv.x runs round the shell, uv.y (s) runs
// from the source (0) to the far end (1).
const vertexShader = /* glsl */`
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec2 vUv;
  varying vec3 vAxis;
  void main() {
    vUv = uv;
    vAxis = normalize(normalMatrix * vec3(0., 1., 0.));
    vec4 mv = modelViewMatrix * vec4(position, 1.);
    vView = mv.xyz;
    vNormal = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mv;
  }
`;

const fragmentShader = /* glsl */`
  uniform vec3 colorA, colorB, colorC;
  uniform float opacity, intensity, time;
  uniform float rimPow, fadeIn, fadeOut, fadeOutPow, colorPow;
  uniform float bandAmp, bandFreq, bandSpeed, shimmer, wisp, wispSpeed, endOn;
  varying vec3 vNormal;
  varying vec3 vAxis;
  varying vec3 vView;
  varying vec2 vUv;

  void main() {
    float s = vUv.y;
    vec3 n = normalize(vNormal);
    vec3 v = normalize(-vView);
    // Soft limb: the shell thins out where it turns edge-on to the eye.
    float facing = pow(abs(dot(n, v)), rimPow);
    // Seen down its axis a cone is all edge, yet the eye looks through the
    // whole column of gas: keep it visible then.
    float axisView = abs(dot(normalize(vAxis), v));
    facing = max(facing, endOn * axisView * axisView);
    float axial = smoothstep(0., fadeIn, s) * pow(1. - smoothstep(fadeOut, 1., s), fadeOutPow);
    // Expansion bands drift downstream, a weak echo of the shock diamonds.
    float bands = 1. + bandAmp * sin(s * bandFreq * 6.2832 - time * bandSpeed);
    float a = vUv.x * 6.2832;
    float flicker = 1. + shimmer * sin(a * 7. + s * 41. - time * 23.) * sin(a * 3. - s * 17. + time * 13.);
    // Wisps: slow periodic streaks round the shell (periodic in uv.x so no seam).
    float streak = .5 + .5 * sin(a * 5. + sin(a * 2. + time * .7) * 1.6 - s * 9. + time * wispSpeed);
    streak *= .5 + .5 * sin(a * 3. - s * 5.3 - time * wispSpeed * .63 + 1.7);
    float wisps = mix(1., .35 + 1.3 * streak, wisp);
    float alpha = opacity * intensity * facing * axial * bands * flicker * wisps;
    if (alpha <= .002) discard;
    float k = pow(clamp(s, 0., 1.), colorPow);
    vec3 col = k < .5 ? mix(colorA, colorB, k * 2.) : mix(colorB, colorC, k * 2. - 1.);
    gl_FragColor = vec4(col, clamp(alpha, 0., 1.));
    #include <colorspace_fragment>
  }
`;

function gasMaterial(o) {
  const c = (x) => new THREE.Color(x);
  return new THREE.ShaderMaterial({
    uniforms: {
      colorA: { value: c(o.colorA) }, colorB: { value: c(o.colorB ?? o.colorA) }, colorC: { value: c(o.colorC ?? o.colorB ?? o.colorA) },
      opacity: { value: o.opacity ?? 1 }, intensity: { value: 0 }, time: { value: 0 },
      rimPow: { value: o.rimPow ?? 1.6 }, fadeIn: { value: Math.max(.001, o.fadeIn ?? .05) },
      fadeOut: { value: Math.min(.999, o.fadeOut ?? .3) }, fadeOutPow: { value: o.fadeOutPow ?? 1.4 }, colorPow: { value: o.colorPow ?? .7 },
      bandAmp: { value: o.bandAmp ?? 0 }, bandFreq: { value: o.bandFreq ?? 5 }, bandSpeed: { value: o.bandSpeed ?? 6 },
      shimmer: { value: o.shimmer ?? 0 }, wisp: { value: o.wisp ?? 0 }, wispSpeed: { value: o.wispSpeed ?? 1.5 },
      endOn: { value: o.endOn ?? .7 },
    },
    vertexShader, fragmentShader,
    transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide,
    blending: o.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
}

// A soft round billboard on a jet's axis. A shell seen straight down its axis
// is hollow in the middle; this fills it, and fades out as the jet turns
// side-on, where the shell alone reads correctly.
function blob(radius, color, opacity, additive) {
  const material = new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color(color) }, intensity: { value: 0 }, opacity: { value: opacity } },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      varying float vEnd;
      void main() {
        vUv = uv;
        vec4 c = modelViewMatrix * vec4(0., 0., 0., 1.);
        vec3 axis = normalize(normalMatrix * vec3(0., 1., 0.));
        float k = abs(dot(axis, normalize(-c.xyz)));
        vEnd = smoothstep(.35, .95, k);
        c.xy += position.xy * length(modelViewMatrix[0].xyz);
        gl_Position = projectionMatrix * c;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 color;
      uniform float intensity, opacity;
      varying vec2 vUv;
      varying float vEnd;
      void main() {
        float r = length(vUv - .5) * 2.;
        float a = intensity * opacity * vEnd * pow(1. - smoothstep(0., 1., r), 1.8);
        if (a <= .002) discard;
        gl_FragColor = vec4(color, a);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, toneMapped: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const m = mesh(new THREE.PlaneGeometry(radius * 2, radius * 2), material, 5);
  m.name = 'gas core';
  return m;
}

/** Shell of revolution about Y, r(s) along y = dir * s * length. */
function shell(radiusAt, length, dir = -1, rings = 28, seg = 28) {
  const pts = [];
  for (let i = 0; i <= rings; i++) {
    const s = i / rings;
    pts.push(new THREE.Vector2(Math.max(1e-3, radiusAt(s)), dir * s * length));
  }
  // Normals face in or out depending on dir; the shader uses |N.V| and both sides draw.
  return new THREE.LatheGeometry(pts, seg);
}

function mesh(geometry, material, order) {
  const m = new THREE.Mesh(geometry, material);
  m.renderOrder = order;
  m.frustumCulled = false;
  m.raycast = () => {};
  return m;
}

function disposeGroup(group) {
  group.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry.dispose();
    o.material.dispose();
  });
  group.removeFromParent();
}

/**
 * One vacuum Raptor plume. Origin at the nozzle exit, flowing down -Y.
 * The vacuum bell keeps expanding past the lip (Prandtl-Meyer fan), so the
 * outer envelope opens wide while a narrow hot core runs down the middle.
 */
export function createVacuumPlume(opts = {}) {
  const {
    exitR = 1.15, length = 34, flare = 9.5,
    coreColor = '#fff0d2', innerColor = '#9cc6ff', outerColor = '#4e6cd4', opacity = 1.0,
  } = opts;
  const group = new THREE.Group();
  group.name = 'vacuum plume';
  group.visible = false;

  // Outer expansion envelope: alpha blended so it still reads in front of
  // a bright sunlit limb, where additive glow would wash out.
  const outerMat = gasMaterial({
    colorA: '#e6efff', colorB: innerColor, colorC: outerColor, opacity: .5 * opacity,
    rimPow: 1.05, fadeIn: .04, fadeOut: .2, fadeOutPow: 1.5, colorPow: .65, shimmer: .05, wisp: .3, wispSpeed: 2.2, endOn: .5,
  });
  const outer = mesh(shell((s) => exitR + flare * Math.pow(s, .72), length), outerMat, 3);
  outer.name = 'plume envelope';

  // Mach core: hotter, narrower and shorter, additive.
  const coreMat = gasMaterial({
    colorA: coreColor, colorB: '#d9e4ff', colorC: innerColor, opacity: .9 * opacity, additive: true,
    rimPow: 2.2, fadeIn: .015, fadeOut: .12, fadeOutPow: 1.8, colorPow: .6,
    bandAmp: .22, bandFreq: 6, bandSpeed: 9, shimmer: .1,
  });
  const core = mesh(shell((s) => exitR * .92 + flare * .24 * Math.pow(s, .72), length * .72, -1, 32, 24), coreMat, 4);
  core.name = 'plume core';

  // Throat glow: a soft disc across the exit plane.
  const discMat = new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color(coreColor) }, intensity: { value: 0 }, opacity: { value: opacity } },
    vertexShader: /* glsl */`varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
    fragmentShader: /* glsl */`
      uniform vec3 color; uniform float intensity, opacity; varying vec2 vUv;
      void main(){
        float r = length(vUv - .5) * 2.;
        float a = intensity * opacity * pow(1. - smoothstep(0., 1., r), 1.6);
        if (a <= .002) discard;
        gl_FragColor = vec4(color, a);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
  });
  const disc = mesh(new THREE.CircleGeometry(exitR * 1.12, 24).rotateX(Math.PI / 2).translate(0, -.04, 0), discMat, 5);
  disc.name = 'plume throat';

  group.add(outer, core, disc);
  const mats = [outerMat, coreMat];
  let throttle = 0;
  return {
    group,
    setThrottle(t01) {
      throttle = clamp(Number(t01) || 0, 0, 1);
      group.visible = throttle > .001;
      // The envelope stretches a little with chamber pressure.
      const stretch = .55 + .45 * throttle;
      outer.scale.set(.8 + .2 * throttle, stretch, .8 + .2 * throttle);
      core.scale.set(1, .5 + .5 * throttle, 1);
      outerMat.uniforms.intensity.value = smoothstep(throttle, 0, .35) * (.7 + .3 * throttle);
      coreMat.uniforms.intensity.value = smoothstep(throttle, 0, .25);
      discMat.uniforms.intensity.value = smoothstep(throttle, 0, .2);
    },
    update(dt, time) {
      for (const m of mats) m.uniforms.time.value = time;
    },
    dispose() { disposeGroup(group); },
  };
}

const VAC_FALLBACK = [60, 180, 300].map((a) => {
  // Azimuth from windward (+Z) towards +X, as in starshipV3.js.
  const r = a * Math.PI / 180;
  return new THREE.Vector3(Math.sin(r) * 2.95, .05, Math.cos(r) * 2.95);
});

/**
 * Three RVac plumes plus a faint shared far-field veil. raptorAnchors is
 * rig.joints.raptors.vac (Object3Ds in the ship frame); without it the V3
 * exit positions are used. Add `group` to the ship group.
 */
export function createRvacCluster(raptorAnchors, opts = {}) {
  const group = new THREE.Group();
  group.name = 'rvac cluster';
  group.visible = false;
  const spots = Array.isArray(raptorAnchors) && raptorAnchors.length
    ? raptorAnchors.map((a) => (a.isObject3D ? a.position.clone() : new THREE.Vector3(a.x, a.y, a.z)))
    : VAC_FALLBACK;
  const plumes = spots.map((p, i) => {
    const exitR = raptorAnchors?.[i]?.userData?.exitR ?? opts.exitR ?? 1.15;
    const plume = createVacuumPlume({ ...opts, exitR });
    plume.group.position.copy(p);
    // Each bell is canted a hair outboard, so the three fans splay apart.
    const out = new THREE.Vector3(p.x, 0, p.z);
    if (out.lengthSq() > 1e-6) {
      out.normalize();
      plume.group.quaternion.setFromAxisAngle(new THREE.Vector3(out.z, 0, -out.x), -.035);
    }
    group.add(plume.group);
    return plume;
  });

  // Far field: where the three fans merge into one faint blue-violet veil.
  const veilMat = gasMaterial({
    colorA: '#a9c6ff', colorB: opts.outerColor ?? '#4e6cd4', colorC: '#3a4fa8', opacity: .2 * (opts.opacity ?? 1),
    rimPow: 1.0, endOn: .3, fadeIn: .12, fadeOut: .08, fadeOutPow: 1.2, colorPow: .8, wisp: .2, wispSpeed: 1.1,
  });
  const veilLen = (opts.length ?? 34) * 1.8;
  const veil = mesh(shell((s) => 4.2 + 13 * Math.pow(s, .8), veilLen, -1, 20, 32), veilMat, 2);
  veil.name = 'rvac far field';
  veil.position.y = -2;
  group.add(veil);

  let throttle = 0;
  return {
    group,
    plumes,
    setThrottle(t01) {
      throttle = clamp(Number(t01) || 0, 0, 1);
      group.visible = throttle > .001;
      for (const p of plumes) p.setThrottle(throttle);
      veil.visible = throttle > .05;
      veilMat.uniforms.intensity.value = smoothstep(throttle, .05, .6);
      veil.scale.set(1, .5 + .5 * throttle, 1);
    },
    update(dt, time) {
      if (!group.visible) return;
      for (const p of plumes) p.update(dt, time);
      veilMat.uniforms.time.value = time;
    },
    dispose() {
      for (const p of plumes) p.dispose();
      disposeGroup(group);
    },
  };
}

/**
 * A cold-gas RCS puff from one thruster port, jetting along +Y. Point the
 * group's +Y where the gas should go.
 */
export function createRcsPuff(opts = {}) {
  const { length = 8.5, spread = 1.65, color = '#dceeff', opacity = .72 } = opts;
  const group = new THREE.Group();
  group.name = 'rcs puff';
  group.visible = false;
  const mat = gasMaterial({
    colorA: '#ffffff', colorB: color, colorC: color, opacity,
    rimPow: 1.3, fadeIn: .04, fadeOut: .2, fadeOutPow: 1.5, colorPow: .6, wisp: .55, wispSpeed: 4.5, shimmer: .06,
  });
  const jet = mesh(shell((s) => .1 + spread * Math.pow(s, .62), length, 1, 18, 20), mat, 6);
  jet.name = 'rcs jet';
  // A small bright knot right at the port.
  const knotMat = gasMaterial({ colorA: '#ffffff', colorB: color, opacity: opacity * .9, rimPow: 1.0, fadeIn: .02, fadeOut: .05, fadeOutPow: 1.2 });
  const knot = mesh(shell((s) => .08 + .45 * Math.sqrt(s), length * .16, 1, 6, 14), knotMat, 7);
  const core = blob(spread * .9, color, opacity * .8, false);
  core.position.y = length * .3;
  jet.add(core);
  group.add(jet, knot);
  let level = 0;
  return {
    group,
    setIntensity(t01) {
      level = clamp(Number(t01) || 0, 0, 1);
      group.visible = level > .001;
      // Gas leaves fast and spreads: the jet grows with the pulse.
      jet.scale.set(.6 + .4 * level, .45 + .55 * level, .6 + .4 * level);
      mat.uniforms.intensity.value = level;
      knotMat.uniforms.intensity.value = level;
      core.material.uniforms.intensity.value = level;
    },
    update(dt, time) {
      mat.uniforms.time.value = time;
      knotMat.uniforms.time.value = time;
    },
    dispose() { disposeGroup(group); },
  };
}

/**
 * Cryogenic boil-off at the mated refuelling coupling: thin vapour jets
 * venting sideways (+-X, a little +-Y) and a frosted collar round the QD,
 * whose axis is the local Z. Place the group at the coupling.
 */
export function createCryoVent(opts = {}) {
  const { radius = 4.2, color = '#dff2fa', opacity = .58 } = opts;
  const group = new THREE.Group();
  group.name = 'cryo vent';
  group.visible = false;
  const jets = [];
  // [x, y, weight, length, spread]: sideways jets billowing out of the gap,
  // and long thin ones that spill up and down the slit between the hulls.
  const dirs = [
    [1, .22, 1, 1.6, .62], [1, -.3, .8, 1.25, .5], [-1, .25, .9, 1.5, .6], [-1, -.18, .75, 1.2, .5],
    [.12, 1, .9, 2.1, .3], [-.1, -1, .8, 1.8, .3], [.45, .8, .6, 1.4, .34], [-.4, -.85, .55, 1.3, .34],
  ];
  const up = new THREE.Vector3(0, 1, 0);
  dirs.forEach(([x, y, w, l, spread], i) => {
    const mat = gasMaterial({
      // Additive: sunlit vapour adds light, so it brightens steel instead of greying it.
      colorA: '#ffffff', colorB: color, colorC: color, opacity: Math.min(1, opacity * w * .95), additive: true,
      rimPow: .9, fadeIn: .03, fadeOut: .12, fadeOutPow: 1.25, colorPow: .5, wisp: .65, wispSpeed: 1.6 + i * .37, shimmer: .04, endOn: .4,
    });
    const len = radius * l;
    const m = mesh(shell((s) => .14 + radius * spread * Math.pow(s, .6), len, 1, 18, 18), mat, 6);
    const wrap = new THREE.Group();
    wrap.quaternion.setFromUnitVectors(up, new THREE.Vector3(x, y, (i % 2 ? -.08 : .08)).normalize());
    // Out where the jet clears the hulls, or the near hull hides it.
    const core = blob(.2 + radius * spread * .75, color, Math.min(1, opacity * w * .7), true);
    core.position.y = len * .62;
    m.add(core);
    wrap.add(m);
    group.add(wrap);
    jets.push({ m, mat, core, phase: i * 1.37, w });
  });

  // Frost collar round the coupling (axis Z).
  const collarMat = gasMaterial({ colorA: '#ffffff', colorB: color, colorC: color, opacity: opacity * .8, additive: true, rimPow: .8, fadeIn: .0, fadeOut: .7, fadeOutPow: 1, wisp: .4, wispSpeed: 2.3, endOn: 0 });
  const collarGeo = new THREE.TorusGeometry(.95, .22, 10, 32);
  const collar = mesh(collarGeo, collarMat, 7);
  collar.name = 'frost collar';
  // Torus uv.y runs round the tube; give it a gentle fade by remapping to s = .2.
  const uv = collarGeo.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setY(i, .25 + .1 * Math.sin(uv.getY(i) * TAU));
  // A faint halo of cold haze round the collar.
  const hazeMat = gasMaterial({ colorA: color, colorB: color, opacity: opacity * .5, additive: true, rimPow: 1.8, fadeIn: .12, fadeOut: .88, fadeOutPow: 1.2, wisp: .5, wispSpeed: .9, endOn: 0 });
  const haze = mesh(new THREE.SphereGeometry(1.6, 18, 12), hazeMat, 5);
  haze.scale.set(1.5, 2.6, .5);
  group.add(collar, haze);

  let level = 0;
  return {
    group,
    setIntensity(t01) {
      level = clamp(Number(t01) || 0, 0, 1);
      group.visible = level > .001;
    },
    update(dt, time) {
      if (!group.visible) return;
      for (const j of jets) {
        // Boil-off comes in soft surges, never a steady beam.
        const surge = .62 + .38 * Math.sin(time * 1.9 + j.phase) * Math.sin(time * .73 + j.phase * 2.1);
        j.mat.uniforms.intensity.value = level * surge;
        j.core.material.uniforms.intensity.value = level * surge;
        j.mat.uniforms.time.value = time;
        const g = .75 + .25 * surge;
        j.m.scale.set(g, .7 + .3 * surge, g);
      }
      const pulse = .7 + .3 * Math.sin(time * 2.6);
      collarMat.uniforms.intensity.value = level * pulse;
      collarMat.uniforms.time.value = time;
      collar.scale.setScalar(1 + .06 * pulse);
      hazeMat.uniforms.intensity.value = level * (.8 + .2 * pulse);
      hazeMat.uniforms.time.value = time;
    },
    dispose() { disposeGroup(group); },
  };
}
