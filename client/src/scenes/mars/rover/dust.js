// Dust thrown up by the wheels: a few soft puffs from each wheel on the ground,
// more the faster it rolls and the harder it skids, that hang and settle slowly
// in the thin air and low gravity. One draw call for all of them.
//
//   const dust = makeWheelDust(scene, terrain, wheelRadius);
//   dust.emit(x, y, z, vx, vz, amount)   per wheel per frame; amount 0..1
//   dust.update(dt)
//   dust.setLighting(rig) / dust.hide() / dust.dispose()
import * as THREE from 'three';
import { MARS } from '../../../../../shared/constants.js';
import { PALETTE } from '../../../gfx/toon.js';
import { clamp } from './model.js';

const COUNT = 96;

function puffTexture() {
  const size = 32, pixels = new Uint8Array(size * size * 4).fill(255);
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x + 0.5 - size / 2, z + 0.5 - size / 2) * 2 / size;
      pixels[4 * (z * size + x) + 3] = 255 * (1 - THREE.MathUtils.smoothstep(r, 0.2, 1));
    }
  }
  const texture = new THREE.DataTexture(pixels, size, size);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export function makeWheelDust(scene, terrain, wheelRadius = 0.4) {
  const texture = puffTexture();
  const position = new THREE.BufferAttribute(new Float32Array(COUNT * 3), 3).setUsage(THREE.DynamicDrawUsage);
  const color = new THREE.BufferAttribute(new Float32Array(COUNT * 4).fill(1), 4).setUsage(THREE.DynamicDrawUsage);
  const plain = new THREE.PointsMaterial({
    color: new THREE.Color(PALETTE.marsDust).lerp(new THREE.Color(PALETTE.paper), 0.22),
    map: texture, size: clamp(wheelRadius * 1.4, 0.25, 1.4), vertexColors: true, transparent: true, depthWrite: false,
  });
  const points = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', position).setAttribute('color', color), plain);
  points.frustumCulled = false;
  points.visible = false;
  scene.add(points);
  const p = Array.from({ length: COUNT }, () => ({ x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, age: 1, life: 1 }));
  let next = 0, live = 0, debt = 0, seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  return {
    emit(x, y, z, vx, vz, amount) {
      debt += clamp(amount, 0, 1) * 0.6;
      while (debt >= 1) {
        debt -= 1;
        const q = p[next];
        next = (next + 1) % COUNT;
        // Thrown back and up off the tyre, a little to either side.
        Object.assign(q, { x: x + (random() - 0.5) * wheelRadius, y: y + 0.05, z: z + (random() - 0.5) * wheelRadius,
          vx: -vx * 0.25 + (random() - 0.5) * 0.6, vy: 0.4 + random() * 0.8, vz: -vz * 0.25 + (random() - 0.5) * 0.6,
          age: 0, life: 1.6 + random() * 1.4 });
      }
    },
    update(dt) {
      live = 0;
      for (let i = 0; i < COUNT; i++) {
        const q = p[i];
        if (q.age >= q.life) { color.setW(i, 0); continue; }
        live++;
        q.age += dt;
        // Fine regolith in a thin atmosphere: a slow drag, and Mars gravity pulls it down.
        const drag = Math.exp(-1.2 * dt);
        q.vx *= drag; q.vz *= drag; q.vy = q.vy * drag - MARS.g * 0.18 * dt;
        q.x += q.vx * dt; q.y += q.vy * dt; q.z += q.vz * dt;
        const ground = terrain.heightAt(q.x, q.z);
        if (q.y < ground + 0.05) { q.y = ground + 0.05; q.vy = 0; }
        position.setXYZ(i, q.x, q.y, q.z);
        const k = q.age / q.life;
        color.setW(i, 0.55 * Math.sin(Math.min(1, k * 4) * Math.PI / 2) * (1 - k) ** 1.5);
      }
      points.visible = live > 0;
      if (live) { position.needsUpdate = true; color.needsUpdate = true; }
    },
    hide() {
      for (const q of p) q.age = q.life;
      points.visible = false;
    },
    setLighting(rig) { points.material = rig ? rig.lit(plain, 'points') : plain; },
    dispose() {
      scene.remove(points);
      points.geometry.dispose();
      if (points.material !== plain) points.material.dispose();
      plain.dispose();
      texture.dispose();
    },
  };
}
