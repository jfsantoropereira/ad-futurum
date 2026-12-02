import { Color, Vector3 } from 'three';
import { createGroundDescent } from '../space/orbit.js';

export function marsDescent(camera, orbit, terrain, lens = null) {
  const target = new Vector3(), center = new Vector3();
  // The arrival comes to rest on the view the site opens with, taken with that view's own lens.
  const fov = () => lens?.() ?? (camera.aspect < 1 ? Math.min(72, 52 + (1 - camera.aspect) * 40) : 52);
  const descent = createGroundDescent(camera, () => target.set(orbit.tx, orbit.ty, orbit.tz), fov,
    (x, z) => terrain()?.heightApprox(x, z) ?? 0, () => center);
  const ground = { value: new Color() }, ice = { value: new Color() }, amount = { value: 0 };
  const bound = new WeakSet();

  return {
    sun: descent.sun,
    place: descent.place,
    get active() { return descent.active; },
    set(data, weight) {
      descent.set(data, weight);
      const site = terrain();
      const [x, z] = data?.iceColor ? site?.meta.crater?.xz ?? [0, 0] : [0, 0];
      center.set(x, site?.heightApprox(x, z) ?? 0, z);
      if (data) {
        ground.value.copy(data.color);
        ice.value.copy(data.iceColor ?? data.color);
      }
      amount.value = data ? descent.hazeAmount * (data.iceColor ? .8 : .60) : 0;
    },
    bindTerrain() {
      const material = terrain()?.group.getObjectByName('terrain')?.material;
      if (!material || bound.has(material)) return;
      bound.add(material);
      const compile = material.onBeforeCompile;
      const cacheKey = material.customProgramCacheKey();
      material.customProgramCacheKey = () => cacheKey + '-orbit';
      material.onBeforeCompile = function (shader, renderer) {
        compile.call(this, shader, renderer);
        if (!shader.fragmentShader.includes('float gIce')) return;
        Object.assign(shader.uniforms, { orbitGround: ground, orbitIce: ice, orbitTint: amount });
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>
            uniform vec3 orbitGround, orbitIce;
            uniform float orbitTint;`)
          .replace('#include <opaque_fragment>', `
            if (orbitTint > 0.) {
              // Keep the relief and ice mask from the live terrain shader.
              vec3 atlas = mix(orbitGround, orbitIce, gIce);
              float light = dot(outgoingLight, vec3(.299, .587, .114));
              vec3 matched = atlas * (.62 + .7 * clamp(light * 2.5, 0., 1.));
              outgoingLight = mix(outgoingLight, matched, orbitTint);
            }
            #include <opaque_fragment>`);
      };
      material.needsUpdate = true;
    },
    haze({ uniforms }, fog) {
      descent.air(uniforms.uHorizon.value, .83);
      descent.air(uniforms.uZenith.value, .76);
      descent.tint(fog.color, .24);
      uniforms.uFogDensity.value *= 1 - .70 * descent.hazeAmount;
    },
    farHaze(rig) {
      rig.uniforms.uLHaze.value.z = Math.min(rig.look.haze.max, 1 - .69 * descent.hazeAmount);
    },
  };
}

export function marsOrbitLink(query) {
  const look = new URLSearchParams();
  for (const key of ['look', 'at']) if (query[key] != null) look.set(key, query[key]);
  return look.size ? '#/space/mars?' + look : '#/space/mars';
}
