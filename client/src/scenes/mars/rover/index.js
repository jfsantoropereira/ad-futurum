//   const rover = await createRover({ design, stats, terrain, scene, camera, canvas, hud, ui,
//     spawn: { x, z, heading }, getSun, hudBase, obstacles, lighting,
//     initialBatteryWh, liveVehicle, onExit })
//   lighting                the scene's lighting rig (gfx/light.js) or null: the rover, its
//                           ink outline and its effects are drawn with it and cast shadows
//   initialBatteryWh        what its battery holds at the start (default: full)
//   liveVehicle             { id, name, isOwner }: a machine standing on Mars, driven by hand.
//                           EXIT (and Escape) end the drive; no sunlight is added here, the
//                           server keeps that account. onExit(summary) is then called with
//                           { x, z, heading (rad), headingDeg, energyUsed_J, battery_Wh, moved_m }.
//   rover.object            THREE.Object3D (already added to scene)
//   rover.update(dt)        steps physics, moves the chase camera, updates the HUD stats
//   rover.state             { speed_mps, altitude_m, battery_Wh, battery_frac, hopper_kg, hopper_frac, power_W, x, z, heading }
//   rover.setActive(bool)   resume or release physics, controls and HUD
//   rover.summary()         where it is and what it has spent (as given to onExit)
//   rover.exit()            end a live drive: onExit(summary)
//   rover.setLighting(rig)  change or drop the lighting rig
//   rover.dispose()
import * as THREE from 'three';
import { expandParts } from '@shared/design.js';
import { buildDesignObject, disposeDesignObject } from '../../../design/buildMesh.js';
import { stoneFloor } from '../camera.js';
import { attachControls } from './controls.js';
import { makeFlight } from './flight.js';
import { makeFlightEffects } from './flightEffects.js';
import { makeWheelDust } from './dust.js';
import { clamp, solarPower, updateCharge } from './model.js';
import { createSimulation, initPhysics, makeEquipment, prepareParts, STEP } from './physics.js';

const UP = new THREE.Vector3(0, 1, 0);

function makeModel(design, parts) {
  // The generic wheel mesh makes more individual treads as its radius grows.
  // Keep the mesh workload bounded even for large wheels or wheel arrays.
  const count = parts.filter(({ type }) => type === 'wheel').length;
  const treadRadius = clamp(80 / Math.max(1, count) / 30, 0.27, 1);
  const wheelRadii = [];
  const visual = parts.map((part) => {
    if (part.type !== 'wheel') return part;
    wheelRadii.push(part.radius);
    return { ...part, radius: Math.min(part.radius, treadRadius) };
  });
  const built = buildDesignObject({ ...design, parts: visual });
  built.wheels.forEach(({ spin, part }, i) => {
    const scale = wheelRadii[i] / part.radius;
    spin.scale.set(scale, scale, 1);
  });
  if (wheelRadii.some((radius) => radius > treadRadius)) built.box.setFromObject(built.group);
  return built;
}

function getBaseHud(hud, hudBase) {
  if (hudBase) return { crumb: ['TEST RANGE'], ...hudBase };
  const back = hud?.el?.querySelector('.tl .back');
  return {
    crumb: ['TEST RANGE'],
    back: back?.onclick ? () => back.onclick() : undefined,
    theme: typeof document !== 'undefined' && document.body.classList.contains('theme-light') ? 'light' : 'dark',
    sub: hud?.el?.querySelector('.tl .crumb span')?.textContent ?? '',
  };
}

function makeCamera(camera, terrain, box, pose) {
  // The chase camera hangs on a spring: the aim point follows the machine closely, the
  // camera itself a beat behind, and it drops back a little as speed builds.
  const size = box.getSize(new THREE.Vector3());
  const aim = box.getCenter(new THREE.Vector3());
  const framing = Math.max(0.65, size.x, size.z, size.y * 1.35);
  const target = new THREE.Vector3();
  const filteredTarget = new THREE.Vector3();
  const desired = new THREE.Vector3();
  const direction = new THREE.Vector3();
  let yaw = 0.16;
  let pitch = 0.19;
  let heading = 0;
  let factor = 1;

  return {
    orbit(dx, dy) {
      yaw = (yaw + dx * 0.008) % (Math.PI * 2);
      pitch = clamp(pitch + dy * 0.006, 0.09, 1.32);
    },
    zoom(scale) { factor = clamp(factor * scale, 0.52, 3.1); },
    update(dt, snap = false, altitude = 0, speed = 0) {
      const blend = snap ? 1 : 1 - Math.exp(-9 * dt);
      const lag = snap ? 1 : 1 - Math.exp(-4.5 * dt);
      direction.set(1, 0, 0).applyQuaternion(pose.rotation);
      if (direction.x ** 2 + direction.z ** 2 > 0.1) {
        const angle = Math.atan2(-direction.z, direction.x);
        heading += Math.atan2(Math.sin(angle - heading), Math.cos(angle - heading)) * blend;
      }
      target.copy(aim).applyQuaternion(pose.rotation).add(pose.position);
      filteredTarget.lerp(target, blend);
      const pullback = Math.min(framing * 1.2, altitude * 0.17);
      let distance = ((1.45 + 0.44 / Math.max(0.45, camera.aspect)) * framing + pullback) * factor * (1 + clamp(speed / 14, 0, 0.3));
      if (altitude > 0) {
        // The site raises its near plane with camera height. Keep the craft in view on long climbs.
        const clearance = framing * 0.65;
        const nearSafe = (altitude * 0.25 + clearance) / (1 - 0.25 * Math.sin(pitch));
        distance = Math.max(distance, Math.min(30 + clearance, nearSafe));
      }
      const angle = yaw + heading;
      const radius = distance * Math.cos(pitch);
      desired.set(-radius * Math.cos(angle), distance * Math.sin(pitch), radius * Math.sin(angle)).add(filteredTarget);
      for (const fraction of [0.3, 0.6, 1]) {
        const x = THREE.MathUtils.lerp(filteredTarget.x, desired.x, fraction);
        const z = THREE.MathUtils.lerp(filteredTarget.z, desired.z, fraction);
        const clearance = terrain.heightAt(x, z) + Math.max(0.2, framing * 0.045);
        if (clearance > THREE.MathUtils.lerp(filteredTarget.y, desired.y, fraction)) {
          desired.y = filteredTarget.y + (clearance - filteredTarget.y) / fraction;
        }
      }
      camera.position.lerp(desired, lag);
      // Not under the ground, and not inside a boulder: over one, the camera rides up its shell.
      camera.position.y = Math.max(camera.position.y, terrain.heightAt(camera.position.x, camera.position.z) + 0.18,
        stoneFloor(terrain, camera.position.x, camera.position.z, camera.near));
      camera.lookAt(filteredTarget);
    },
  };
}

export async function createRover({
  design, stats, terrain, scene, camera, canvas, hud, ui,
  spawn = { x: 0, z: 0, heading: 0 }, getSun, hudBase, obstacles, lighting = null, isCurrent = () => true,
  initialBatteryWh, liveVehicle = null, onExit,
}) {
  const valid = stats?.ok && stats.mass_kg > 0 && Number.isFinite(stats.mass_kg)
    && [...stats.bbox.min, ...stats.bbox.max, ...stats.com].every((n) => Number.isFinite(n) && Math.abs(n) < 1e6);
  let ready = false;
  if (valid) {
    try {
      await initPhysics();
      ready = true;
    } catch {
      // Leave the design visible if the browser cannot start WebAssembly.
    }
    if (!isCurrent()) return null;
  }

  const parts = stats?.ok ? expandParts(design) : [];
  const built = makeModel(design, parts);
  const { group, box } = built;
  const base = getBaseHud(hud, hudBase);
  const perf = valid ? stats.perf : {};
  const capacityWh = perf.battery_Wh || 0;
  const capacityJ = capacityWh * 3600;
  const maxBatteryW = perf.battery_max_W ?? Infinity;
  const specs = valid ? prepareParts(parts, stats) : [];
  const equipment = makeEquipment(specs, { perf, com: valid ? stats.com : undefined });
  const x = spawn.x ?? 0;
  const z = spawn.z ?? 0;
  const heading = spawn.heading ?? 0;
  if (box.isEmpty() || !Number.isFinite(box.min.length() + box.max.length())) {
    box.set(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5));
  }
  const pose = {
    position: new THREE.Vector3(x, terrain.heightAt(x, z) - box.min.y
      + clamp(box.getSize(new THREE.Vector3()).length() * 0.004, 0.0001, 0.012), z),
    rotation: new THREE.Quaternion().setFromAxisAngle(UP, heading),
    linear: new THREE.Vector3(), angular: new THREE.Vector3(),
  };
  const state = {
    speed_mps: 0, battery_Wh: capacityWh, battery_frac: capacityWh > 0 ? 1 : 0,
    altitude_m: 0, hopper_kg: 0, hopper_frac: 0, power_W: 0, x, z, heading,
  };
  const flight = makeFlight(specs, stats, pose);
  const effects = flight ? makeFlightEffects(scene, terrain, box) : null;
  const dust = !flight && equipment.wheels.length
    ? makeWheelDust(scene, terrain, Math.min(...equipment.wheels.map((w) => w.spec.part.radius))) : null;
  const wheelAt = new THREE.Vector3();
  const chase = makeCamera(camera, terrain, box, pose);
  const nose = new THREE.Vector3();
  let disposed = false;
  group.position.copy(pose.position);
  group.quaternion.copy(pose.rotation);
  scene.add(group);
  chase.update(0, true);

  // Drawn with the scene's lighting rig: lit materials, a shadow, an ink
  // outline that follows the parts that move, and effects in the same light.
  let lit = null;
  const castAt = new THREE.Vector3(), castTurn = new THREE.Quaternion();
  function setLighting(rig) {
    if (disposed || (lit?.rig ?? null) === (rig ?? null)) return;
    if (lit) { lit.ink.dispose(); lit.undo(true); lit = null; }
    effects?.setLighting(rig ?? null);
    dust?.setLighting(rig ?? null);
    if (!rig) return;
    const undo = rig.adopt(group, { cast: true });
    const movers = [...built.wheels.map((w) => w.spin), ...built.rotors.map((r) => r.spin),
      ...built.scoops.map((s) => s.object), ...built.hoppers.map((h) => h.fill)].filter(Boolean);
    lit = { rig, undo, ink: rig.outlineObject(group, { movers }) };
    castAt.copy(pose.position); castTurn.copy(pose.rotation);
  }
  /** The shadow maps are drawn again only when the rover has moved enough to see: a quarter of a shadow texel, or most of a degree. */
  function castShadow() {
    if (!lit) return;
    const step = Math.max(0.012, 0.25 * (lit.rig.area?.shadow.texel || 0));
    if (pose.position.distanceToSquared(castAt) < step * step && Math.abs(pose.rotation.dot(castTurn)) > 0.99998) return;
    castAt.copy(pose.position); castTurn.copy(pose.rotation);
    lit.rig.invalidate();
  }

  let simulation;
  let controls;
  let active = false;
  let digging = false;
  // A machine on Mars starts with what its battery holds there.
  let chargeJ = Number.isFinite(initialBatteryWh) ? clamp(initialBatteryWh * 3600, 0, capacityJ) : capacityJ;
  const startChargeJ = chargeJ;
  state.battery_Wh = chargeJ / 3600;
  state.battery_frac = capacityJ > 0 ? chargeJ / capacityJ : 0;
  let emptyShown = false, exited = false;
  let accumulator = 0;
  let pendingDump = false;
  let groundClock = 0;

  // Lying on its side or roof for a couple of seconds: one action sets it back up.
  let downTime = 0, righting = false, rightCost = 0, heldShown = false;
  let keptSeen = terrain.keptAt || 0, keptSaid = -1e9;
  const DOWN_AFTER = 2;
  const energy = (joules) => {
    const wh = joules / 3600;
    return wh >= 1000 ? `${(wh / 1000).toFixed(2)} kWh` : wh >= 10 ? `${wh.toFixed(0)} Wh` : `${wh.toFixed(2)} Wh`;
  };
  const right = () => {
    if (!simulation || !righting) return;
    const cost = rightCost;            // what the HUD said it would cost
    if (capacityJ > 0 && chargeJ < cost) return;
    chargeJ = Math.max(0, chargeJ - cost);
    simulation.right();
    simulation.sync(pose);
    flight?.pause();
    downTime = 0;
    setRighting(false);
    lit?.rig.invalidate();
  };
  function setRighting(value) {
    if (righting === value) return;
    righting = value;
    rightCost = value && simulation ? simulation.rightingCost() : 0;
    showHud();
    // The lift buttons were made again with the rest of the HUD: so are the hands on them.
    if (active && flight && canvas && ui) { controls?.dispose(); controls = makeControls(); }
  }

  const toggleDig = () => {
    if (!equipment.scoops.length) return;
    digging = !digging;
    const button = hud?.el?.querySelector('.br button');
    if (button?.textContent === 'DIG') {
      button.classList.toggle('primary', digging);
      button.setAttribute('aria-pressed', String(digging));
    }
  };
  const dump = () => { pendingDump = true; };
  let assistWanted = true;
  const toggleAssist = () => {
    if (!simulation?.setAssist) return;
    simulation.setAssist(!simulation.assistOn);
    assistWanted = simulation.assistOn;
    const button = [...(hud?.el?.querySelectorAll('.br button') || [])].find((b) => b.textContent.startsWith('ASSIST'));
    if (button) { button.textContent = assistWanted ? 'ASSIST ON' : 'ASSIST OFF'; button.setAttribute('aria-pressed', String(assistWanted)); }
    else hud?.hint?.(assistWanted ? 'ASSIST ON' : 'ASSIST OFF', 1400);
  };
  const trail = [];
  let trailX = x, trailZ = z;
  const recordTrail = (px, pz) => {
    if (!liveVehicle || trail.length >= 192) return;
    if (Math.hypot(px - trailX, pz - trailZ) >= 6) {
      trailX = px; trailZ = pz;
      trail.push([Math.round(px * 1000) / 1000 || 0, Math.round(pz * 1000) / 1000 || 0]);
    }
  };
  const summary = () => {
    const headingDeg = Math.round(state.heading * 18000 / Math.PI) / 100;
    return { x: state.x, z: state.z, heading: state.heading, headingDeg, battery_Wh: chargeJ / 3600,
      energyUsed_J: Math.max(0, startChargeJ - chargeJ), moved_m: Math.hypot(state.x - x, state.z - z),
      path: trail.slice() };
  };
  const exit = () => {
    if (exited || !liveVehicle) return;
    exited = true;
    onExit?.(summary());
  };

  function showHud() {
    const stats = [['SPEED', '0.0 km/h']];
    const actions = [];
    if (flight) {
      stats.push(['ALT', '0.0 m']);
      actions.push({ label: 'UP' }, { label: 'DOWN' });
    } else {
      if (equipment.scoops.length) actions.push({ label: 'DIG', primary: digging, onClick: toggleDig });
      if (equipment.hoppers.length) actions.push({ label: 'DUMP', onClick: dump });
    }
    stats.push(['CHARGE', '']);
    if (!flight && equipment.hoppers.length) stats.push(['LOAD', '0 kg']);
    stats.push(['POWER', '0 W']);
    if (righting) {
      // What it will take from the battery, said before it is taken.
      stats.push(['COST', energy(rightCost)]);
      actions.push({ label: 'RIGHT', primary: true, onClick: right, disabled: capacityJ > 0 && chargeJ < rightCost });
    }
    if (liveVehicle) actions.push({ label: 'EXIT', onClick: exit });
    if (!flight && equipment.wheels.length && actions.length < 4) {
      actions.push({ label: assistWanted ? 'ASSIST ON' : 'ASSIST OFF', onClick: toggleAssist });
    }
    hud?.set({ ...base, stats, actions });
    if (!flight && equipment.scoops.length) hud?.el?.querySelector('.br button')?.setAttribute('aria-pressed', String(digging));
    updateHud();
  }

  // One format for the charge from full to empty. A percentage with one decimal
  // where a minute at full power moves it by a whole point (the fliers). On a
  // ground machine the battery is days of driving and the percentage would
  // stand still: there it is the energy itself, to the watt-hour.
  const fullW = Math.max(perf.drive_W || 0, perf.hover_power_W || 0);
  const chargeAsEnergy = capacityWh > 0 && fullW * 60 / 3600 < capacityWh * 0.01;
  const kWh = (wh) => `${(wh / 1000).toFixed(capacityWh >= 100000 ? 2 : 3)} kWh`;
  function updateHud() {
    // Parked, the body still trembles on its springs: that is not a speed.
    const kmh = state.speed_mps * 3.6;
    hud?.stat('SPEED', `${(kmh < 0.3 ? 0 : kmh).toFixed(1)} km/h`);
    if (flight) hud?.stat('ALT', `${state.altitude_m.toFixed(1)} m`);
    hud?.stat('CHARGE', capacityWh <= 0 ? '0.0%' : liveVehicle ? `${kWh(state.battery_Wh)} ${(state.battery_frac * 100).toFixed(1)}%`
      : chargeAsEnergy ? kWh(state.battery_Wh) : `${(state.battery_frac * 100).toFixed(1)}%`);
    if (!flight && equipment.hoppers.length) hud?.stat('LOAD', `${state.hopper_kg.toFixed(state.hopper_kg < 10 ? 1 : 0)} kg`);
    hud?.stat('POWER', `${Math.round(state.power_W)} W`);
  }

  function updateModel() {
    group.position.copy(pose.position);
    group.quaternion.copy(pose.rotation);
    built.wheels.forEach(({ pivot, spin, part }, i) => {
      const wheel = equipment.wheels[i];
      if (!wheel) return;
      (wheel.visualSteer ??= new THREE.Quaternion()).setFromAxisAngle(UP, wheel.steer);
      pivot.quaternion.copy(wheel.spec.rotation).premultiply(wheel.visualSteer);
      pivot.position.y = part.pos[1] + wheel.offset;
      spin.rotation.z = wheel.spin;
      // Dust off each wheel on the ground: more the faster it rolls.
      if (dust && wheel.offset > -0.6 * wheel.travel && state.speed_mps > 0.6) {
        pivot.getWorldPosition(wheelAt);
        dust.emit(wheelAt.x, wheelAt.y - wheel.spec.part.radius, wheelAt.z, pose.linear.x, pose.linear.z, (state.speed_mps - 0.6) / 5);
      }
    });
    if (flight) built.rotors.forEach(({ spin }, i) => { spin.rotation.y = flight.rotors[i].spin; });
    built.scoops.forEach(({ object, part }, i) => { object.position.y = part.pos[1] + (equipment.scoops[i]?.slide ?? 0); });
    let totalVolume = 0;
    let capacity = 0;
    state.hopper_kg = 0;
    built.hoppers.forEach(({ fill, part, height }, i) => {
      const hopper = equipment.hoppers[i];
      if (!hopper) return;
      const fraction = hopper.capacity > 0 ? clamp(hopper.volume / hopper.capacity, 0, 1) : 0;
      state.hopper_kg += hopper.kg;
      capacity += hopper.capacity;
      totalVolume += hopper.volume;
      fill.visible = fraction > 0;
      fill.position.y = part.size[1] / 2 - height + height * fraction;
    });
    state.hopper_frac = capacity > 0 ? totalVolume / capacity : 0;
  }

  const makeControls = () => attachControls({
    canvas, ui, toggleDig, dump, right, orbit: chase.orbit, zoom: chase.zoom,
    exit: liveVehicle ? exit : undefined, toggleAssist: !flight && equipment.wheels.length ? toggleAssist : undefined,
    aircraft: !!flight, liftButtons: flight ? [...(hud?.el?.querySelectorAll('.br button') || [])].slice(0, 2) : [],
  });

  function setActive(value) {
    if (disposed || active === value) return;
    active = value;
    if (active) {
      if (ready) {
        try {
          simulation = createSimulation({ specs, stats, terrain, equipment, pose, flight, obstacles });
          simulation.setAssist?.(assistWanted);
        } catch (error) {
          console.warn('Rover physics unavailable', error);
        }
      }
      showHud();
      if (canvas && ui) controls = makeControls();
      return;
    }
    controls?.dispose();
    controls = null;
    simulation?.sync(pose);
    simulation?.dispose();
    simulation = null;
    flight?.pause();
    effects?.hide();
    dust?.hide();
    accumulator = 0;
    groundClock = 0;
    pendingDump = false;
    state.power_W = 0;
    downTime = 0; righting = false;
  }

  setLighting(lighting);

  return {
    object: group,
    state,
    setActive,
    setLighting,
    summary,
    exit,
    get energyUsed_J() { return Math.max(0, startChargeJ - chargeJ); },
    /** For checking the RIGHT action by hand or from a script: lays the machine on its roof where it stands. */
    upset() { simulation?.upset(); },
    /** What the stability control last decided ({ limit, reason, held }), or null without one. */
    get assist() { return simulation?.assist ?? null; },
    update(dt) {
      if (!active || !(dt > 0)) return;
      dt = Math.min(dt, 0.1);
      if (simulation) {
        if (pendingDump) simulation.dump();
        pendingDump = false;
        const input = controls?.read() ?? { throttle: 0, steer: 0 };
        const sun = getSun?.();
        // Driven live, the sun's share is the server's to count, not this page's.
        const generatedW = liveVehicle ? 0 : solarPower(perf.solar_W || 0, Number.isFinite(sun?.elevation) ? sun.elevation : 0);
        accumulator += dt;
        groundClock -= dt;
        let spent = 0;
        let steps = 0;
        while (accumulator + 1e-8 >= STEP) {
          const budgetW = Math.min(maxBatteryW, chargeJ / STEP);
          const used = simulation.step({ ...input, dig: digging, budgetW, rebuildGround: groundClock <= 0 });
          if (groundClock <= 0) groundClock = 0.1;
          if (flight) {
            chargeJ = updateCharge(chargeJ, capacityJ, used, 0);
            if (used > 0 && chargeJ === 0) flight.cutPower();
            chargeJ = Math.min(capacityJ, chargeJ + generatedW * STEP);
          } else chargeJ = updateCharge(chargeJ, capacityJ, used, generatedW * STEP);
          spent += used;
          steps++;
          accumulator -= STEP;
        }
        if (steps) state.power_W = spent / (steps * STEP);
        simulation.sync(pose);
        nose.set(1, 0, 0).applyQuaternion(pose.rotation);
        state.speed_mps = Math.hypot(pose.linear.x, pose.linear.z);
        if (flight) state.altitude_m = flight.altitude(pose, terrain);
        state.heading = Math.atan2(-nose.z, nose.x);
        state.x = pose.position.x;
        state.z = pose.position.z;
        recordTrail(state.x, state.z);
        state.battery_Wh = chargeJ / 3600;
        state.battery_frac = capacityJ > 0 ? chargeJ / capacityJ : 0;
        // Flat: the motors get nothing (the budget is the charge), the parking brake holds it.
        if (capacityJ > 0 && chargeJ <= 0 && !emptyShown) { emptyShown = true; hud?.hint?.('BATTERY EMPTY', 3000); }
        else if (chargeJ > 0) emptyShown = false;
        // The computer has stopped it short of something (a drop, a slope it cannot stand on):
        // one word says what. Letting go and pushing again drives on regardless.
        const hold = simulation.assist;
        if (hold?.held && !heldShown) hud?.hint?.(String(hold.reason || '').replace('stop: ', '').toUpperCase() || 'HELD', 2200);
        heldShown = !!hold?.held;
        // The blade or the hopper met ground that is the founder's (a road, a pad, a bank): one word, now and then.
        if (terrain.keptAt > keptSeen) { keptSeen = terrain.keptAt; if (keptSeen - keptSaid > 3000) { keptSaid = keptSeen; hud?.hint?.('RESERVED', 2200); } }
        // On its side or roof and going nowhere: after a moment, offer to set it up again.
        const lying = simulation.upright < 0.35 && pose.linear.length() < 1.5;
        downTime = lying ? downTime + dt : 0;
        if (downTime > DOWN_AFTER && !righting) setRighting(true);
        else if (righting && simulation.upright > 0.7) setRighting(false);
        updateModel();
        castShadow();
        effects?.update(dt, pose, state.altitude_m, flight.throttle, sun);
        dust?.update(dt);
      }
      chase.update(dt, false, state.altitude_m, state.speed_mps);
      updateHud();
    },
    dispose() {
      if (disposed) return;
      setActive(false);
      setLighting(null);
      disposed = true;
      scene.remove(group);
      disposeDesignObject(group);
      effects?.dispose();
      dust?.dispose();
    },
  };
}
