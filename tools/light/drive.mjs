#!/usr/bin/env node
// Drives Season 0 vehicles over the real terrain without a browser and reports
// whether any sank, hung in the air or fell through.
//
//   node tools/light/drive.mjs                       every vehicle, both sites, the standard runs
//   node tools/light/drive.mjs korolev hauler 60 120 -40 90     one run: site design seconds x z headingDeg
//   node tools/light/drive.mjs features              lists the landmarks of both sites
//
// Standard runs: six headings out of the test-range spawn with a slow weave,
// then straight at each nearby landmark (butte ledges, crater rims, the ice
// cliff) from 60 m off. STONES=0 leaves the boulders out, TRACE=1 prints every 2 s.
// THROTTLE=0.6 holds that share of the throttle, ASSIST=0 switches the stability
// control off (the machine as the bare physics drives it).
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import * as THREE from 'three';

const root = new URL('../../', import.meta.url);
const imp = (p) => import(new URL(p, root).href);
const hooks = registerHooks({ resolve(name, context, next) { return next(name.startsWith('@shared/') ? new URL(name.slice(1), root).href : name, context); } });
const { computeDesign, expandParts } = await imp('shared/design.js');
const { createTerrain } = await imp('client/src/scenes/mars/terrain.js');
const { createSimulation, initPhysics, makeEquipment, prepareParts, STEP } = await imp('client/src/scenes/mars/rover/physics.js');
const { loadBase } = await imp('client/src/scenes/mars/base.js');
hooks.deregister();
const load = async (file) => JSON.parse(await readFile(new URL(`content/season0/${file}.json`, root)));
const VEHICLES = ['starter-buggy', 'starter-digger', 'starter-truck', 'pathfinder-rover', 'scout', 'hauler', 'excavator'];
const UP = new THREE.Vector3(0, 1, 0);

async function loadSite(site) {
  const fetch0 = globalThis.fetch;
  globalThis.fetch = async (path) => new Response(await readFile(new URL(path.startsWith('/mars/') ? `client/public${path}` : path.slice(1), root)));
  try {
    const terrain = await createTerrain(site);
    const base = await loadBase(site, { terrain, session: { get: async () => null } });
    if (process.env.STONES === '0') terrain.rocksNear = () => [];
    return { terrain, base };
  } finally { globalThis.fetch = fetch0; }
}

function run({ terrain, base }, design, { x, z, heading, seconds, weave = 0 }) {
  const stats = computeDesign(design);
  const specs = prepareParts(expandParts(design), stats), equipment = makeEquipment(specs, stats);
  // Set down level on the highest ground under its footprint, so a start on a slope is not a start in it.
  const turn = new THREE.Quaternion().setFromAxisAngle(UP, heading), foot = new THREE.Vector3();
  let ground = terrain.heightAt(x, z);
  for (const fx of [stats.bbox.min[0], 0, stats.bbox.max[0]]) for (const fz of [stats.bbox.min[2], 0, stats.bbox.max[2]]) {
    foot.set(fx, 0, fz).applyQuaternion(turn);
    ground = Math.max(ground, terrain.heightAt(x + foot.x, z + foot.z));
  }
  const pose = {
    position: new THREE.Vector3(x, ground - stats.bbox.min[1] + 0.012, z),
    rotation: turn, linear: new THREE.Vector3(), angular: new THREE.Vector3(),
  };
  const sim = createSimulation({ specs, stats, terrain, equipment, pose, flight: null, obstacles: base.obstacles, assist: process.env.ASSIST !== '0' && (process.env.TUNE ? JSON.parse(process.env.TUNE) : true) });
  const out = { low: Infinity, high: -Infinity, tilt: 1, distance: 0, hung: 0, sunk: 0, stopped: 0, over: 0, side: 0, top: 0, axle: Infinity, name: stats.name };
  const up = new THREE.Vector3(), lowest = new THREE.Vector3();
  const corners = [];
  for (const cx of [stats.bbox.min[0], stats.bbox.max[0]]) for (const cz of [stats.bbox.min[2], stats.bbox.max[2]]) corners.push(new THREE.Vector3(cx, stats.bbox.min[1], cz));
  let hang = 0;
  try {
    for (let i = 0; i < seconds / STEP; i++) {
      const t = i * STEP, before = pose.position.clone();
      sim.step({ throttle: Number(process.env.THROTTLE || 1), steer: weave * Math.sin(t * 0.35), dig: false, budgetW: stats.perf.battery_max_W });
      sim.sync(pose);
      out.distance += Math.hypot(pose.position.x - before.x, pose.position.z - before.z);
      up.copy(UP).applyQuaternion(pose.rotation);
      // Height of the lowest corner of the design's box over the ground under it.
      let c = Infinity;
      for (const corner of corners) { lowest.copy(corner).applyQuaternion(pose.rotation).add(pose.position); c = Math.min(c, lowest.y - terrain.heightAt(lowest.x, lowest.z)); }
      const speed = pose.linear.length();
      out.low = Math.min(out.low, c); out.high = Math.max(out.high, c); out.tilt = Math.min(out.tilt, up.y);
      // Hung: at rest the right way up with every corner well clear of the ground and no stone under it.
      const onStone = c > 0.25 && terrain.rocksNear(pose.position.x, pose.position.z, 3).some((r) => r.radius > 0.3);
      hang = up.y > 0.5 && c > 0.4 && speed < 0.15 && !onStone ? hang + STEP : 0;
      out.hung = Math.max(out.hung, hang);
      // Sunk: right way up with a wheel's axle at or under the ground.
      if (up.y > 0.7 && t > 3) for (const { spec } of equipment.wheels) {
        lowest.copy(spec.position).applyQuaternion(pose.rotation).add(pose.position);
        const axle = lowest.y - terrain.heightAt(lowest.x, lowest.z);
        out.axle = Math.min(out.axle, axle / spec.part.radius);
        if (axle < 0.1 * spec.part.radius) { out.sunk += STEP; break; }
      }
      if (up.y < 0) out.over += STEP;
      else if (up.y < 0.35) out.side += STEP;
      out.top = Math.max(out.top, speed);
      if (speed < 0.1 && t > 5) out.stopped += STEP;
      if (process.env.TRACE && i % Number(process.env.TRACE_EVERY || 120) === 0) console.log(`  ${t.toFixed(1)}s x ${pose.position.x.toFixed(1)} z ${pose.position.z.toFixed(1)} y ${pose.position.y.toFixed(1)} corner ${c.toFixed(2)} v ${speed.toFixed(1)} up ${up.y.toFixed(2)}${sim.assist ? ` limit ${sim.assist.limit.toFixed(1)} ${sim.assist.reason} thr ${(sim.assist.throttle ?? 0).toFixed(2)} st ${(sim.assist.steer ?? 0).toFixed(2)}` : ''} fwd.y ${new THREE.Vector3(1, 0, 0).applyQuaternion(pose.rotation).y.toFixed(2)}`);
    }
  } finally { sim.dispose(); }
  out.end = [pose.position.x, pose.position.z];
  return out;
}

const [a0, a1, a2, a3, a4, a5] = process.argv.slice(2);
await initPhysics();
if (a0 === 'features') {
  for (const site of ['jezero', 'korolev']) {
    const { terrain } = await loadSite(site);
    console.log(site, JSON.stringify(terrain.features.map((f) => ({ ...f, x: Math.round(f.x), z: Math.round(f.z) }))), 'crater', JSON.stringify(terrain.meta.crater || null), 'ice', JSON.stringify(terrain.meta.ice || null));
  }
  process.exit(0);
}
let bad = 0, rolled = 0, sided = 0, runs = 0;
const tally = new Map();
const show = (label, r) => {
  // On its roof for half a second, or left lying on its side: either way the drive is over.
  const roof = r.over > 0.5, onSide = !roof && r.side > 3;
  const flag = [r.sunk > 0.2 ? 'SUNK' : '', r.hung > 1.5 ? 'HUNG' : '', roof ? 'rolled' : '', onSide ? 'on its side' : ''].filter(Boolean).join(' ');
  if (r.sunk > 0.2 || r.hung > 1.5) bad++;
  if (roof) rolled++;
  if (onSide) sided++;
  runs++;
  const t = tally.get(r.name) || { runs: 0, roof: 0, side: 0, distance: 0 };
  t.runs++; t.roof += roof ? 1 : 0; t.side += onSide ? 1 : 0; t.distance += r.distance;
  tally.set(r.name, t);
  console.log(`${label.padEnd(34)} ${r.name.padEnd(9)} ${r.distance.toFixed(0).padStart(4)} m  top ${(r.top * 3.6).toFixed(0).padStart(2)} km/h  box corner ${r.low.toFixed(2)} to ${r.high.toFixed(2)} m  lowest axle ${r.axle.toFixed(2)} radii up  stopped ${r.stopped.toFixed(0)} s  ${flag}`);
};
if (a1 && a1 !== 'all' && a3 !== undefined) {
  const site = await loadSite(a0);
  show(`${a0} ${a3},${a4} ${a5 || 0} deg`, run(site, await load(a1), { x: Number(a3), z: Number(a4), heading: Number(a5 || 0) * Math.PI / 180, seconds: Number(a2 || 40) }));
} else {
  const seconds = Number(a2 || 40);
  for (const siteId of a0 && a0 !== 'all' ? [a0] : ['jezero', 'korolev']) {
    const site = await loadSite(siteId);
    const starts = [0, 60, 120, 180, 240, 300].map((deg) => ({ label: `${siteId} spawn ${deg} deg`, x: 0, z: 0, heading: deg * Math.PI / 180, weave: 0.25 }));
    const near = site.terrain.features.filter((f) => Math.hypot(f.x, f.z) < 4000).slice(0, 5);
    for (const f of near) {
      const d = Math.hypot(f.x, f.z) || 1, ux = f.x / d, uz = f.z / d, r0 = f.r + 60;
      starts.push({ label: `${siteId} at ${f.name || 'landmark'}`, x: f.x - ux * r0, z: f.z - uz * r0, heading: Math.atan2(-uz, ux), weave: 0 });
    }
    for (const file of a1 && a1 !== 'all' ? [a1] : VEHICLES) {
      const design = await load(file);
      for (const s of starts) if (!process.env.ONLY || s.label.includes(process.env.ONLY)) show(s.label, run(site, design, { ...s, seconds }));
    }
  }
  for (const [name, t] of tally) console.log(`  ${name.padEnd(9)} ${String(t.roof).padStart(2)} of ${t.runs} on the roof, ${t.side} left on its side, mean ${(t.distance / t.runs).toFixed(0)} m in ${seconds} s`);
  console.log(`${bad ? `${bad} runs sank or hung` : 'no run sank or hung'}; ${rolled} of ${runs} ended on their roof, ${sided} more on their side (throttle ${process.env.THROTTLE || 1} the whole way, stability control ${process.env.ASSIST === '0' ? 'off' : 'on'})`);
}
