import * as THREE from 'three';
import { PALETTE } from '../../../gfx/toon.js';
import { clamp } from './model.js';

function softEdge() {
  const size = 32;
  const pixels = new Uint8Array(size * size * 4).fill(255);
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const radius = Math.hypot(x + 0.5 - size / 2, z + 0.5 - size / 2) * 2 / size;
      pixels[4 * (z * size + x) + 3] = 255 * (1 - THREE.MathUtils.smoothstep(radius, 0.26, 1));
    }
  }
  const texture = new THREE.DataTexture(pixels, size, size);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export function makeFlightEffects(scene, terrain, box) {
  const span = box.getSize(new THREE.Vector3());
  const radius = clamp(Math.max(span.x, span.z) * 0.48, 0.35, 8);
  const texture = softEdge();
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(2, 2, 4, 4).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: PALETTE.marsShadow, map: texture, transparent: true, depthWrite: false }));
  const surface = shadow.geometry.attributes.position.setUsage(THREE.DynamicDrawUsage);
  const count = 32;
  const particles = new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage);
  const colors = new THREE.BufferAttribute(new Float32Array(count * 4).fill(1), 4).setUsage(THREE.DynamicDrawUsage);
  const dust = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', particles).setAttribute('color', colors),
    new THREE.PointsMaterial({
      color: new THREE.Color(PALETTE.marsDust).lerp(new THREE.Color(PALETTE.paper), 0.29),
      map: texture, size: clamp(radius * 0.21, 0.09, 0.68), vertexColors: true, transparent: true, depthWrite: false,
    }));
  dust.frustumCulled = false;
  shadow.visible = dust.visible = false;
  scene.add(shadow, dust);
  let time = 0;
  // Under the lighting rig the craft throws a real shadow and the painted one
  // would double it; the dust takes the light and haze of the place.
  const plainDust = dust.material;
  let rig = null;

  return {
    update(dt, pose, altitude, throttle, sun) {
      const { x, z } = pose.position;
      const sunY = sun?.dir?.[1] ?? 0;
      shadow.visible = !rig && sunY > 0.05 && altitude < radius * 24;
      if (shadow.visible) {
        // The offset gives a depth cue even when the chase camera hides the skids.
        const distance = Math.min(radius * 6, (altitude + span.y * 0.5) / sunY);
        const sx = x - sun.dir[0] * distance;
        const sz = z - sun.dir[2] * distance;
        const blur = 1 + Math.min(0.9, altitude * 0.025);
        const groundY = terrain.heightAt(sx, sz);
        shadow.position.set(sx, groundY + 0.045, sz);
        shadow.scale.set(radius * 0.82 * blur, 1, radius * 0.55 * blur);
        for (let i = 0; i < surface.count; i++) {
          const px = sx + surface.getX(i) * shadow.scale.x;
          const pz = sz + surface.getZ(i) * shadow.scale.z;
          surface.setY(i, terrain.heightAt(px, pz) - groundY);
        }
        surface.needsUpdate = true;
        shadow.material.opacity = 0.45 * sunY / blur ** 2;
      }

      dust.material.opacity = throttle * 0.65 * (1 - THREE.MathUtils.smoothstep(altitude, 0, radius));
      dust.visible = dust.material.opacity > 0.015;
      if (!dust.visible) return;
      time = (time + dt * (0.45 + throttle * 0.75)) % 1;
      // Stagger the dust so it streams outward over the ground beneath the disks.
      for (let i = 0; i < count; i++) {
        const age = (i / count + time) % 1;
        const angle = i * 2.39996;
        const spread = radius * (0.28 + age);
        const px = x + Math.cos(angle) * spread;
        const pz = z + Math.sin(angle) * spread;
        particles.setXYZ(i, px, terrain.heightAt(px, pz) + radius * (0.015 + age * 0.05), pz);
        colors.setW(i, Math.sin(age * Math.PI) ** 2);
      }
      particles.needsUpdate = true;
      colors.needsUpdate = true;
    },
    hide() { shadow.visible = dust.visible = false; },
    /** Draw the effects with a lighting rig (gfx/light.js), or null for none. */
    setLighting(next) {
      rig = next;
      dust.material = rig ? rig.lit(plainDust, 'points') : plainDust;
      if (rig) shadow.visible = false;
    },
    dispose() {
      for (const object of [shadow, dust]) {
        scene.remove(object);
        object.geometry.dispose();
        object.material.dispose();
      }
      plainDust.dispose();
      texture.dispose();
    },
  };
}
