import {
  Camera, MathUtils, Mesh, PlaneGeometry, Scene, ShaderMaterial, Vector2, WebGLRenderTarget,
} from 'three';
import { SITES } from '../../../../shared/constants.js';

const { smoothstep } = MathUtils;
const ORBIT_TIME = 2.85;
const GROUND_TIME = 2.55;
const BLEND_TIME = .44;
const MAX_HOVER = 16;
const PEAK_HAZE = .13;
const ease = (t) => smoothstep(t, 0, 1);

export function crossingFor(from, route) {
  const origin = from.orbitSite?.();
  if (origin && route.name === 'space' && route.args.length === 1 && route.args[0] === SITES[origin].body) {
    return { site: origin, ascending: true };
  }
  if (!from.prepareTransfer || route.query.test || route.query.file || route.query.follow === '1') return null;
  const site = route.name === 'starbase' ? 'starbase' : route.name === 'mars' ? route.args[0] : null;
  if (site && Object.hasOwn(SITES, site) && SITES[site].body === (route.name === 'starbase' ? 'earth' : 'mars')) {
    return { site, ascending: false };
  }
  return null;
}

export function renderScene(scene, renderer) {
  if (scene.render) scene.render(renderer); else renderer.render(scene.scene, scene.camera);
}

function makeBlend(color) {
  const size = new Vector2();
  const scene = new Scene();
  const camera = new Camera();
  const geometry = new PlaneGeometry(2, 2);
  const material = new ShaderMaterial({
    uniforms: { globe: { value: null }, remaining: { value: 1 }, haze: { value: 0 }, tint: { value: color } },
    vertexShader: `
      varying vec2 point;
      void main() { point = uv; gl_Position = vec4(position.xy, 0., 1.); }
    `,
    fragmentShader: `
      uniform sampler2D globe;
      uniform vec3 tint;
      uniform float remaining, haze;
      varying vec2 point;
      void main() {
        float cover = haze * (0.74 + 0.26 * smoothstep(0., .57, length(point - .5)));
        float space = remaining * (1. - cover);
        float alpha = space + cover;
        vec3 color = (texture2D(globe, point).rgb * space + tint * cover) / max(alpha, .0001);
        gl_FragColor = vec4(color, alpha);
        #include <colorspace_fragment>
      }
    `,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    toneMapped: false,
  });
  const quad = new Mesh(geometry, material);
  quad.frustumCulled = false;
  scene.add(quad);
  let target;
  function paint(renderer) {
    const autoClear = renderer.autoClear;
    try {
      renderer.autoClear = false;
      renderer.render(scene, camera);
    } finally {
      renderer.autoClear = autoClear;
    }
  }

  return {
    render(renderer, space, ground, mix) {
      renderer.getSize(size);
      const scale = Math.min(1, Math.sqrt(720000 / (size.x * size.y)));
      const w = Math.max(1, Math.floor(size.x * scale)), h = Math.max(1, Math.floor(size.y * scale));
      if (!target) target = new WebGLRenderTarget(w, h);
      else if (w !== target.width || h !== target.height) target.setSize(w, h);
      material.uniforms.globe.value = target.texture;
      material.uniforms.remaining.value = 1 - ease(mix);
      material.uniforms.haze.value = PEAK_HAZE * Math.sin(Math.PI * mix) ** 2;

      const previous = renderer.getRenderTarget();
      try {
        renderer.setRenderTarget(target);
        renderScene(space, renderer);
        renderer.setRenderTarget(previous);
        renderScene(ground, renderer);
        paint(renderer);
      } finally {
        renderer.setRenderTarget(previous);
      }
    },
    dispose() {
      target?.dispose();
      geometry.dispose();
      material.dispose();
    },
  };
}

export function createCrossing(from, { site, ascending }, onStall) {
  let space = ascending ? null : from;
  let ground = ascending ? from : null;
  let data = space?.prepareTransfer(site, false);
  if (!ascending && !data) return null;

  let phase = ascending ? 'preparing' : 'dive';
  let elapsed = 0, linger = 0, mix = 0;
  let orbitStart = 1, returnHover = 0;
  let blend;
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const next = (name) => { phase = name; elapsed = 0; };
  const freeBlend = () => { blend?.dispose(); blend = null; };
  const groundCamera = (amount, dt, time) => {
    ground.setOrbitCamera(data, amount);
    ground.update?.(dt, time);
  };

  return {
    data, ascending, done,
    get phase() { return phase; },
    get prepared() { return !!(space && ground); },
    get linger() { return linger; },
    reverseDive() {
      if (phase !== 'dive') return false;
      ground = null;
      orbitStart = Math.min(1, elapsed / ORBIT_TIME);
      returnHover = linger;
      next('orbit');
      return true;
    },
    attach(scene) {
      if (ascending) {
        space = scene;
        data = space.prepareTransfer(site, true);
        if (!data) { settle(false); return; }
        next('rise');
      } else ground = scene;
    },
    update(dt, time) {
      if (phase === 'done') return;
      elapsed += dt;
      if (phase === 'preparing') {
        from.update?.(dt, time);
      } else if (phase === 'dive') {
        const t = Math.min(1, elapsed / ORBIT_TIME);
        linger = Math.max(0, elapsed - ORBIT_TIME);
        space.update(dt, time, [t, linger]);
        if (t === 1 && ground) {
          mix = 0;
          next('blend');
        } else if (linger >= MAX_HOVER) {
          next('done');
          space.endTransfer(true);
          settle(false);
          onStall();
        }
      } else if (phase === 'orbit') {
        const unhover = Math.min(returnHover, .65);
        const t = smoothstep(elapsed, unhover, unhover + Math.max(.25, ORBIT_TIME * orbitStart));
        space.update(dt, time, [orbitStart * (1 - t), returnHover * (1 - ease(elapsed / (unhover || 1)))]);
        if (t === 1) { space.endTransfer(ascending); next('done'); settle(true); }
      } else if (phase === 'rise' || phase === 'settle') {
        const t = Math.min(1, elapsed / GROUND_TIME);
        if (phase === 'rise') {
          space.update(dt, time, [1, 0]);
          groundCamera(t ** 1.7, dt, time);
          if (t === 1) { mix = 1; next('blend'); }
        } else {
          groundCamera((1 - t) ** 1.7, dt, time);
          if (t === 1) { ground.setOrbitCamera(null, 0); next('done'); settle(true); }
        }
      } else {
        const t = Math.min(1, elapsed / BLEND_TIME);
        mix = ascending ? 1 - t : t;
        space.update(dt, time, [1, linger]);
        groundCamera(1, dt, time);
        if (t === 1) {
          freeBlend();
          next(ascending ? 'orbit' : 'settle');
        }
      }
    },
    render(renderer) {
      if (phase === 'blend' && mix > 0 && mix < 1) {
        blend ??= makeBlend(data.haze);
        blend.render(renderer, space, ground, mix);
      } else {
        const visible = phase === 'dive' || phase === 'orbit' || (phase === 'blend' && mix === 0)
          || (phase === 'done' && (ascending || !ground)) ? space : phase === 'preparing' ? from : ground;
        renderScene(visible, renderer);
      }
    },
    cancel() {
      freeBlend();
      space?.endTransfer(!ascending);
      ground?.setOrbitCamera(null, 0);
      settle(false);
    },
  };
}
