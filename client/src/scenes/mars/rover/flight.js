import * as THREE from 'three';
import { MARS } from '../../../../../shared/constants.js';
import { computePart } from '../../../../../shared/design.js';
import { MOTOR } from '../../../../../shared/materials.js';
import { clamp } from './model.js';

const UP = new THREE.Vector3(0, 1, 0);
const NOSE = new THREE.Vector3(1, 0, 0);
const RIGHT = new THREE.Vector3(0, 0, 1);
const TURN = 2 * Math.PI;

export function makeFlight(specs, stats, pose) {
  const rotors = specs.filter(({ part }) => part.type === 'rotor').map(({ part }, i) => {
    const computed = computePart(part);
    return {
      cap: computed.thrust_N, area: computed.disk_area_m2, spin: 0, direction: i % 2 ? -1 : 1,
      powerFactor: 1 / (computed.figure_of_merit * MOTOR.efficiency * Math.sqrt(2 * MARS.air_density * computed.disk_area_m2)),
    };
  });
  if (!rotors.length) return null;

  const byCap = rotors.slice().sort((a, b) => a.cap - b.cap);
  const byDiskLoading = rotors.slice().sort((a, b) => a.cap / a.area - b.cap / b.area);
  const totalArea = rotors.reduce((sum, rotor) => sum + rotor.area, 0);
  const maxThrust = rotors.reduce((sum, rotor) => sum + rotor.cap, 0);
  const minY = stats.bbox.min[1];
  const canFly = stats.perf.can_fly;
  const position = new THREE.Vector3();
  const velocity = new THREE.Vector3();
  const up = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const desiredUp = new THREE.Vector3();
  const angular = new THREE.Vector3();
  const actualAngular = new THREE.Vector3();
  const stable = new THREE.Quaternion();
  const rotation = new THREE.Quaternion();
  const error = new THREE.Quaternion();
  const yawRotation = new THREE.Quaternion();
  let yaw = Math.atan2(-forward.copy(NOSE).applyQuaternion(pose.rotation).z, forward.x);
  let holdY = null;
  let leftGround = false;
  let collective = 0;
  let powerCut = false;

  // Equal loads reproduce the design's hover estimate. Redistribute after a rotor
  // saturates, or use equal disk loading if the battery cannot supply equal loads.
  function distribute(thrust, ordered, weightByArea) {
    let remaining = weightByArea ? totalArea : rotors.length;
    let power = 0;
    for (const rotor of ordered) {
      const share = weightByArea ? rotor.area : 1;
      rotor.thrust = Math.min(rotor.cap, Math.max(0, thrust * share / remaining));
      thrust -= rotor.thrust;
      remaining -= share;
      power += rotor.powerFactor * rotor.thrust ** 1.5;
    }
    return power;
  }

  function stabilise(body, throttle, steer, dt) {
    yaw = (yaw - steer * 1.25 * dt) % TURN;
    forward.set(Math.cos(yaw), 0, -Math.sin(yaw));
    desiredUp.copy(forward).multiplyScalar(throttle * 11).sub(velocity).setY(0).multiplyScalar(0.85);
    desiredUp.clampLength(0, leftGround ? MARS.g * Math.tan(0.33) : 0).setY(MARS.g).normalize();
    stable.setFromUnitVectors(UP, desiredUp).multiply(yawRotation.setFromAxisAngle(UP, yaw));
    error.copy(rotation).invert().premultiply(stable);
    const gain = error.w < 0 ? -15 : 15;
    angular.set(error.x, error.y, error.z).multiplyScalar(gain);
    angular.lerp(actualAngular.copy(body.angvel()), Math.exp(-14 * dt));
    body.setAngvel(angular, true);
  }

  const flight = {
    rotors,
    engaged: false,
    liftFraction: 0,
    throttle: 0,
    altitude(pose, terrain) {
      const { x, y, z } = pose.position;
      return Math.max(0, y + minY - terrain.heightAt(x, z));
    },
    apply(body, mass, { throttle, steer, lift, budgetW }, dt) {
      position.copy(body.translation());
      rotation.copy(body.rotation());
      velocity.copy(body.linvel());
      up.copy(UP).applyQuaternion(rotation);
      const weight = mass * MARS.g;
      let requested = 0;
      if (!flight.engaged) {
        if (lift <= 0) powerCut = false;
        forward.copy(NOSE).applyQuaternion(rotation);
        if (Math.hypot(forward.x, forward.z) > 0.1) yaw = Math.atan2(-forward.z, forward.x);
        if (lift > 0 && canFly && budgetW > 0 && !powerCut) flight.engaged = true;
      }

      if (flight.engaged && budgetW > 0 && !powerCut) {
        stabilise(body, throttle, steer, dt);
        const targetSpeed = lift * (lift > 0 ? 2.6 : 1.25);
        let acceleration = 3.6 * (targetSpeed - velocity.y);
        if (lift) holdY = null;
        else {
          holdY ??= position.y + velocity.y * 0.28;
          acceleration += 4 * (holdY - position.y);
        }
        if (up.y > 0.08) requested = mass * (MARS.g + clamp(acceleration, -2.8, 3.2)) / up.y;
      } else if (!canFly && lift > 0) {
        requested = Math.min(maxThrust, weight * 0.96);
      }

      if (!flight.engaged) {
        // A rejected design can unload the landing gear while the rotors spool up.
        collective = THREE.MathUtils.lerp(collective, requested, 1 - Math.exp(-5 * dt));
        requested = collective;
      }
      requested = powerCut ? 0 : Math.min(maxThrust, requested);
      let power = distribute(requested, byCap, false);
      if (power > budgetW) power = distribute(requested, byDiskLoading, true);
      const scale = power > budgetW ? (budgetW / power) ** (2 / 3) : 1;
      let thrust = 0;
      for (const rotor of rotors) {
        const force = rotor.thrust * scale;
        thrust += force;
        const fraction = rotor.cap > 0 ? force / rotor.cap : 0;
        rotor.spin = (rotor.spin + rotor.direction * 44 * Math.sqrt(fraction) * dt) % TURN;
      }
      flight.liftFraction = weight > 0 ? thrust / weight : 0;
      flight.throttle = maxThrust > 0 ? thrust / maxThrust : 0;
      if (thrust > 0) body.addForce(up.multiplyScalar(thrust), true);
      return Math.min(power, budgetW);
    },
    afterStep(body, { touching, lift, descent }) {
      if (!flight.engaged) return;
      if (!touching) {
        leftGround = true;
        return;
      }
      if (lift > 0 && flight.liftFraction > 0) return;
      if (leftGround && descent < -2.3) {
        // A fast arrival can catch one skid first. Leave the rest of the impact
        // to the contact solver, with the controller disengaged on the ground.
        angular.copy(body.angvel()).addScaledVector(forward.copy(RIGHT).applyQuaternion(rotation),
          clamp(-descent * 0.18, 0.45, 2));
        body.setAngvel(angular, true);
      }
      flight.engaged = false;
      leftGround = false;
      holdY = null;
      collective = 0;
    },
    cutPower() { powerCut = true; },
    pause() {
      collective = 0;
      flight.liftFraction = flight.throttle = 0;
    },
  };
  return flight;
}
