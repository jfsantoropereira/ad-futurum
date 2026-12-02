import { Matrix4, Quaternion, Vector3 } from 'three';
import { AU_M, EARTH, MARS } from '../../../../shared/constants.js';
import { marsTime } from '../../../../shared/marstime.js';

const RAD = Math.PI / 180;
const J2000 = 2451545;
const DAY_MS = 86400000;
const OBLIQUITY = 23.43928 * RAD;
export const SUN_RADIUS = 695700000;

// JPL Table 1. Elements are a, e, i, L, longitude of perihelion and node.
// https://ssd.jpl.nasa.gov/planets/approx_pos.html
// Mean radii: https://ssd.jpl.nasa.gov/planets/phys_par.html
// Earth uses the Earth–Moon barycentre, whose offset stays under 5,000 km.
export const PLANETS = {
  mercury: {
    radius: 2439700, color: '#a59a90', atmosphere: '#a59a90', pole: [281.0103, 61.4155], spin: [329.5988, 6.1385108],
    elements: [.38709927, .20563593, 7.00497902, 252.25032350, 77.45779628, 48.33076593],
    rates: [.00000037, .00001906, -.00594749, 149472.67411175, .16047689, -.12534081],
  },
  venus: {
    radius: 6051800, color: '#e0b77e', atmosphere: '#efd3a0', pole: [272.76, 67.16], spin: [160.20, -1.4813688],
    elements: [.72333566, .00677672, 3.39467605, 181.97909950, 131.60246718, 76.67984255],
    rates: [.00000390, -.00004107, -.00078890, 58517.81538729, .00268329, -.27769418],
  },
  earth: {
    radius: EARTH.radius_m, color: '#54879f', atmosphere: '#8ed1ee',
    elements: [1.00000261, .01671123, -.00001531, 100.46457166, 102.93768193, 0],
    rates: [.00000562, -.00004392, -.01294668, 35999.37244981, .32327364, 0],
  },
  mars: {
    radius: MARS.radius_m, color: '#c9734a', atmosphere: '#e3a287', pole: [317.68143, 52.88650], poleRate: [-.1061, -.0609],
    elements: [1.52371034, .09339410, 1.84969142, -4.55343205, -23.94362959, 49.55953891],
    rates: [.00001847, .00007882, -.00813131, 19140.30268499, .44441088, -.29257343],
  },
  jupiter: {
    radius: 69911000, color: '#d2ab91', atmosphere: '#e6c4a5', pole: [268.0566, 64.4953], spin: [284.95, 870.536],
    elements: [5.20288700, .04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909],
    rates: [-.00011607, -.00013253, -.00183714, 3034.74612775, .21252668, .20469106],
  },
  saturn: {
    radius: 58232000, color: '#e2c598', atmosphere: '#eecfa3', pole: [40.589, 83.537], spin: [38.90, 810.7939024],
    elements: [9.53667594, .05386179, 2.48599187, 49.95424423, 92.59887831, 113.66242448],
    rates: [-.00125060, -.00050991, .00193609, 1222.11494724, -.41897216, -.28867794],
  },
  uranus: {
    radius: 25362000, color: '#86c6bf', atmosphere: '#a0e0d7', pole: [257.311, -15.175], spin: [203.81, -501.1600928],
    elements: [19.18916464, .04725744, .77263783, 313.23810451, 170.95427630, 74.01692503],
    rates: [-.00196176, -.00004397, -.00242939, 428.48202785, .40805281, .04240589],
  },
  neptune: {
    radius: 24622000, color: '#698fbe', atmosphere: '#84a8eb', pole: [299.36, 43.46], spin: [249.978, 541.1397757],
    elements: [30.06992276, .00859048, 1.77004347, -55.12002969, 44.96476227, 131.78635853],
    rates: [.00026291, .00005105, .00035372, 218.46515314, -.32241464, -.00508664],
  },
};

function julianDate(ms) {
  return ms / DAY_MS + 2440587.5;
}

export function orbitAt(planet, ms) {
  const centuries = (julianDate(ms) + 69.184 / 86400 - J2000) / 36525;
  const [a, e, inclination, longitude, perihelion, node] = planet.elements.map(
    (value, i) => value + centuries * planet.rates[i],
  );
  const i = inclination * RAD;
  const w = (perihelion - node) * RAD;
  const o = node * RAD;
  const cw = Math.cos(w), sw = Math.sin(w), co = Math.cos(o), so = Math.sin(o);
  const ci = Math.cos(i), si = Math.sin(i);
  const major = new Vector3(co * cw - so * sw * ci, sw * si, -so * cw - co * sw * ci);
  const minor = new Vector3(-co * sw - so * cw * ci, cw * si, so * sw - co * cw * ci);
  const mean = ((longitude - perihelion) % 360) * RAD;
  const distance = a * AU_M;

  return {
    mean,
    eccentricity: e,
    point(anomaly, target) {
      return target.copy(major).multiplyScalar(distance * (Math.cos(anomaly) - e))
        .addScaledVector(minor, distance * Math.sqrt(1 - e * e) * Math.sin(anomaly));
    },
  };
}

export function positionAt(planet, ms, target = new Vector3()) {
  const orbit = orbitAt(planet, ms);
  let anomaly = orbit.mean;
  for (let i = 0; i < 6; i++) {
    anomaly -= (anomaly - orbit.eccentricity * Math.sin(anomaly) - orbit.mean)
      / (1 - orbit.eccentricity * Math.cos(anomaly));
  }
  return orbit.point(anomaly, target);
}

export function surfaceNormal(latitude, longitude) {
  const lat = latitude * RAD, lon = longitude * RAD;
  return new Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), -Math.cos(lat) * Math.sin(lon));
}

function equatorialDirection(ra, dec) {
  return new Vector3(Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec));
}

// Standard equatorial coordinates to the scene's J2000 ecliptic frame.
export function toEcliptic(vector) {
  return vector.applyAxisAngle(new Vector3(1, 0, 0), -OBLIQUITY)
    .set(vector.x, vector.z, -vector.y);
}

const equatorialNorth = new Vector3(0, 0, 1);
const equatorialY = new Vector3(0, 1, 0);

export function fromEquatorOfDate(vector, t) {
  // Invert the IAU 1976 precession angles used with mean sidereal time.
  const zeta = (2306.2181 * t + .30188 * t ** 2 + .017998 * t ** 3) * RAD / 3600;
  const z = (2306.2181 * t + 1.09468 * t ** 2 + .018203 * t ** 3) * RAD / 3600;
  const theta = (2004.3109 * t - .42665 * t ** 2 - .041833 * t ** 3) * RAD / 3600;
  return toEcliptic(vector.applyAxisAngle(equatorialNorth, -z)
    .applyAxisAngle(equatorialY, theta).applyAxisAngle(equatorialNorth, -zeta));
}

export function orientationAt(id, ms, sun, rotation = new Quaternion(), localSun = new Vector3()) {
  const days = julianDate(ms) - J2000;
  const t = days / 36525;
  let pole, prime;
  if (id === 'earth') {
    const sidereal = ((280.46061837 + 360.98564736629 * days + .000387933 * t ** 2 - t ** 3 / 38710000) % 360) * RAD;
    pole = fromEquatorOfDate(equatorialNorth.clone(), t);
    prime = fromEquatorOfDate(equatorialDirection(sidereal, 0), t);
  } else {
    const { pole: [ra, dec], poleRate = [0, 0], spin } = PLANETS[id];
    const poleRA = (ra + poleRate[0] * t) * RAD;
    pole = toEcliptic(equatorialDirection(poleRA, (dec + poleRate[1] * t) * RAD));
    if (id === 'mars') {
      const { mtc, eotHours, declination } = marsTime(ms);
      const subsolarLongitude = ((12 - mtc - eotHours) * 15) % 360;
      prime = sun.clone().addScaledVector(pole, -sun.dot(pole)).normalize()
        .applyAxisAngle(pole, -subsolarLongitude * RAD);
      localSun.copy(surfaceNormal(declination, subsolarLongitude));
    } else {
      const angle = ((spin[0] + spin[1] * days) % 360) * RAD;
      prime = toEcliptic(equatorialDirection(poleRA + Math.PI / 2, 0)).applyAxisAngle(pole, angle);
    }
  }
  rotation.setFromRotationMatrix(new Matrix4().makeBasis(prime, pole, prime.clone().cross(pole)));
  if (id !== 'mars') localSun.copy(sun).applyQuaternion(rotation.clone().invert());
  return rotation;
}
