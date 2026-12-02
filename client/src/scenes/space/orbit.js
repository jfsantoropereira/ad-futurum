import { MathUtils, Matrix4, Quaternion, Vector3 } from 'three';

export const ORBIT_FOV = 47;
const { degToRad, euclideanModulo, lerp, smoothstep, radToDeg } = MathUtils;
const origin = new Vector3();
const up = new Vector3(0, 1, 0);
const back = new Vector3(0, 0, 1);
const matrix = new Matrix4();

function look(position, target = origin) {
  return new Quaternion().setFromRotationMatrix(matrix.lookAt(position, target, up));
}

export function groundFrame(normal) {
  const east = new Vector3(normal.z, 0, -normal.x).normalize();
  const south = new Vector3().crossVectors(east, normal);
  return new Quaternion().setFromRotationMatrix(matrix.makeBasis(east, normal, south));
}

export function transferFov(transfer, aspect) {
  if (!transfer?.iceColor) return transfer?.ground.fov ?? ORBIT_FOV;
  // Leave enough horizontal room for the ice and rim on a tall screen.
  const half = Math.max(Math.tan(degToRad(ORBIT_FOV / 2)), .335 / aspect);
  return Math.min(78, radToDeg(2 * Math.atan(half)));
}

export function orbitTransfer(site, normal, radius, ground) {
  const position = new Vector3(Math.sin(ground.bearing) * ground.slope, 1,
    -Math.cos(ground.bearing) * ground.slope).multiplyScalar(ground.altitude);
  return {
    site, normal, radius, ground,
    frame: groundFrame(normal),
    position,
    rotation: look(position),
    sun: new Vector3(),
  };
}

export function orbitPath(transfer, bodyRotation, startEye, startView, startDistance) {
  const { radius, normal, frame, ground } = transfer;
  const inverse = bodyRotation.clone().invert();
  const localStart = startEye.clone().applyQuaternion(inverse);
  const localView = inverse.clone().multiply(startView);
  const groundOrigin = normal.clone().multiplyScalar(radius);
  const relativeEye = new Vector3(), orientation = new Quaternion();
  const position = new Vector3(), rotation = new Quaternion();
  const radialTurn = new Quaternion(), radial = new Vector3();
  const direction = new Vector3(Math.sin(ground.bearing), 0, -Math.cos(ground.bearing));
  const wideHeight = radius * (ground.fov ? .19 : .21);
  const wideSlope = ground.fov ? 3.05 : 1.5;
  const widePosition = direction.clone().multiplyScalar(wideHeight * wideSlope).setY(wideHeight);
  const wideEye = widePosition.clone().applyQuaternion(frame).add(groundOrigin);
  const wideView = frame.clone().multiply(look(widePosition));
  const localStartDirection = localStart.clone().normalize();
  const startRadius = localStart.length();
  const turn = new Quaternion().setFromUnitVectors(localStartDirection, wideEye.clone().normalize());

  return (progress, linger) => {
    const t = smoothstep(progress, .37, 1);
    const drift = .10 * Math.log1p(linger) * smoothstep(progress, .91, 1);
    const destination = ground.orbitalAltitude ?? ground.altitude;
    const altitude = Math.exp(lerp(Math.log(wideHeight), Math.log(destination), t)) * (1 + drift * .5);
    position.copy(direction).applyAxisAngle(up, drift)
      .multiplyScalar(altitude * lerp(wideSlope, ground.slope, smoothstep(t, 0, .79))).setY(altitude);
    rotation.copy(look(position));
    if (progress === 1) {
      transfer.position.copy(position).multiplyScalar(ground.altitude / destination);
      transfer.rotation.copy(rotation);
    }
    relativeEye.copy(position).applyQuaternion(frame).add(groundOrigin);
    orientation.copy(frame).multiply(rotation);
    if (progress < .37) {
      const sweep = smoothstep(progress, 0, .37);
      radialTurn.identity().slerp(turn, sweep);
      const distance = Math.exp(lerp(Math.log(startRadius), Math.log(wideEye.length()), sweep));
      relativeEye.copy(radial.copy(localStartDirection).applyQuaternion(radialTurn)).multiplyScalar(distance);
      orientation.copy(localView).slerp(wideView, sweep);
    }
    return {
      eye: relativeEye.applyQuaternion(bodyRotation),
      rotation: orientation.premultiply(bodyRotation),
      distance: lerp(startDistance, relativeEye.length(), smoothstep(progress, 0, .37)),
    };
  };
}

export function orbitAbove(transfer, bodyRotation) {
  const { frame, ground } = transfer;
  const az = ground.bearing;
  const position = new Vector3(Math.sin(az) * .19, 1, -Math.cos(az) * .19);
  return bodyRotation.clone().multiply(frame).multiply(look(position));
}

export function createGroundDescent(camera, target, fov, heightAt = () => -Infinity, anchor = () => origin, flightFar = camera.far) {
  let transfer = null;
  let weight = 0;
  const position = new Vector3(), low = new Vector3(), aim = new Vector3();
  const standardFar = camera.far;
  const lowRotation = new Quaternion(), sunDirection = new Vector3();

  return {
    get hazeAmount() { return smoothstep(weight, .36, 1); },
    get active() { return transfer !== null && weight > 0; },
    get nightFill() {
      return transfer ? (1 - smoothstep(transfer.sun.y, -.12, -.02)) * smoothstep(weight, .025, .30) : 0;
    },
    set(data, amount = 0) { transfer = data; weight = amount; },
    place() {
      const endFov = fov();
      if (transfer && weight > 0) {
        const high = transfer.position;
        const base = target();
        low.copy(camera.position).sub(base);
        lowRotation.copy(camera.quaternion);
        const rangeLow = Math.max(1, low.length());
        const rangeHigh = high.length();
        const range = Math.exp(lerp(Math.log(rangeLow), Math.log(rangeHigh), weight));
        const along = rangeHigh === rangeLow ? weight : (range - rangeLow) / (rangeHigh - rangeLow);
        aim.lerpVectors(base, anchor(), along);

        // A landing view can face the opposite way from the globe. Arc around
        // the target so the camera keeps looking at the site through that turn.
        const turn = smoothstep(weight, 0, 1);
        const yaw = Math.atan2(low.x, low.z);
        const delta = euclideanModulo(Math.atan2(high.x, high.z) - yaw + Math.PI, 2 * Math.PI) - Math.PI;
        const bearing = yaw + turn * delta;
        const pitch = lerp(
          Math.atan2(low.y, Math.hypot(low.x, low.z)),
          Math.atan2(high.y, Math.hypot(high.x, high.z)), turn);
        const horizontal = range * Math.cos(pitch);
        position.set(Math.sin(bearing) * horizontal, range * Math.sin(pitch), Math.cos(bearing) * horizontal).add(aim);
        position.y = Math.max(position.y, heightAt(position.x, position.z) + 4);
        camera.position.copy(position);
        camera.quaternion.copy(weight === 1 ? transfer.rotation : look(position, aim));
        camera.quaternion.slerp(lowRotation, 1 - smoothstep(weight, 0, .16));
      }
      const nextFov = lerp(endFov, transferFov(transfer, camera.aspect), weight);
      const nextFar = lerp(standardFar, flightFar, weight);
      if (camera.fov !== nextFov || camera.far !== nextFar) {
        camera.fov = nextFov;
        camera.far = nextFar;
        camera.updateProjectionMatrix();
      }
    },
    sun(native) {
      if (!transfer || weight <= .45) return native;
      sunDirection.fromArray(native.dir).lerp(transfer.sun, smoothstep(weight, .45, 1)).normalize();
      return { ...native, dir: sunDirection.toArray(), elevation: radToDeg(Math.asin(sunDirection.y)) };
    },
    tint(color, strength) {
      if (transfer) color.lerp(transfer.color, strength * smoothstep(weight, .45, 1));
    },
    air(color, strength) {
      if (transfer) {
        const dark = 1 - smoothstep(transfer.sun.y, -.12, -.02);
        color.multiplyScalar(1 - dark * strength * smoothstep(weight, .08, .65));
      }
    },
  };
}
