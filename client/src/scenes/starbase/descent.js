import { Color, Vector3 } from 'three';
import { createGroundDescent } from '../space/orbit.js';

export function starbaseDescent(camera, target, view, floorAt, terrain) {
  const aim = new Vector3(), center = new Vector3();
  const descent = createGroundDescent(camera, () => aim.copy(target).setY(target.y - view().drop),
    () => view().fov, floorAt, () => center, 115000);
  const land = { value: new Color() }, water = { value: new Color() }, mix = { value: 0 };

  function match(material, tone) {
    if (!material) return;
    const compile = material.onBeforeCompile;
    const cacheKey = material.customProgramCacheKey();
    material.customProgramCacheKey = () => cacheKey + '-orbit';
    material.onBeforeCompile = function (shader, renderer) {
      compile.call(this, shader, renderer);
      Object.assign(shader.uniforms, { orbitCoastTone: tone, orbitCoastMix: mix });
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform vec3 orbitCoastTone;
          uniform float orbitCoastMix;`)
        .replace('#include <colorspace_fragment>', `
          // The coast keeps its drawn shore and shading under the atlas tones.
          float coastLight = dot(gl_FragColor.rgb, vec3(.299, .587, .114));
          vec3 coastTone = orbitCoastTone * (.64 + 1.3 * clamp(coastLight * 8., 0., 1.));
          gl_FragColor.rgb = mix(gl_FragColor.rgb, coastTone, orbitCoastMix);
          #include <colorspace_fragment>`);
    };
  }

  match(terrain.children.find((mesh) => mesh.material?.map)?.material, land);
  match(terrain.children.find((mesh) => mesh.material?.uniforms?.uDeep)?.material, water);

  const setCamera = descent.set;
  descent.set = (data, weight) => {
    setCamera(data, weight);
    if (data) {
      land.value.copy(data.color);
      water.value.copy(data.waterColor);
    }
    mix.value = descent.hazeAmount * .85;
  };
  descent.haze = (light) => {
    descent.air(light.hor, .80);
    descent.air(light.anti, .80);
    descent.air(light.mid, .75);
    descent.air(light.zen, .45);
    descent.tint(light.gnd, .36);
  };
  return descent;
}
