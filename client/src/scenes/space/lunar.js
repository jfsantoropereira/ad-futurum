import { Matrix4, Vector3 } from 'three';
import { fromEquatorOfDate, toEcliptic } from './ephemeris.js';

const RAD = Math.PI / 180;
const J2000 = 2451545;
const OBLIQUITY = 23.43928;
const EARTH_MOON_GM = 4.03503236e14;
const SECONDS_PER_DAY = 86400;
const EQUINOX = new Vector3(1, 0, 0);

// Meeus, Astronomical Algorithms, 2nd ed., ch. 47, tables 47.A and 47.B.
// Each term starts with multipliers of D, M, M', F. Longitudes and latitudes
// are in millionths of a degree and radius terms in metres.
const longitudeRadius = [
  [0, 0, 1, 0, 6288774, -20905355],
  [2, 0, -1, 0, 1274027, -3699111],
  [2, 0, 0, 0, 658314, -2955968],
  [0, 0, 2, 0, 213618, -569925],
  [0, 1, 0, 0, -185116, 48888],
  [0, 0, 0, 2, -114332, -3149],
  [2, 0, -2, 0, 58793, 246158],
  [2, -1, -1, 0, 57066, -152138],
  [2, 0, 1, 0, 53322, -170733],
  [2, -1, 0, 0, 45758, -204586],
  [0, 1, -1, 0, -40923, -129620],
  [1, 0, 0, 0, -34720, 108743],
  [0, 1, 1, 0, -30383, 104755],
  [2, 0, 0, -2, 15327, 10321],
  [0, 0, 1, 2, -12528, 0],
  [0, 0, 1, -2, 10980, 79661],
  [4, 0, -1, 0, 10675, -34782],
  [0, 0, 3, 0, 10034, -23210],
  [4, 0, -2, 0, 8548, -21636],
  [2, 1, -1, 0, -7888, 24208],
  [2, 1, 0, 0, -6766, 30824],
  [1, 0, -1, 0, -5163, -8379],
  [1, 1, 0, 0, 4987, -16675],
  [2, -1, 1, 0, 4036, -12831],
  [2, 0, 2, 0, 3994, -10445],
  [4, 0, 0, 0, 3861, -11650],
  [2, 0, -3, 0, 3665, 14403],
  [0, 1, -2, 0, -2689, -7003],
  [2, 0, -1, 2, -2602, 0],
  [2, -1, -2, 0, 2390, 10056],
  [1, 0, 1, 0, -2348, 6322],
  [2, -2, 0, 0, 2236, -9884],
  [0, 1, 2, 0, -2120, 5751],
  [0, 2, 0, 0, -2069, 0],
  [2, -2, -1, 0, 2048, -4950],
  [2, 0, 1, -2, -1773, 4130],
  [2, 0, 0, 2, -1595, 0],
  [4, -1, -1, 0, 1215, -3958],
  [0, 0, 2, 2, -1110, 0],
  [3, 0, -1, 0, -892, 3258],
  [2, 1, 1, 0, -810, 2616],
  [4, -1, -2, 0, 759, -1897],
  [0, 2, -1, 0, -713, -2117],
  [2, 2, -1, 0, -700, 2354],
  [2, 1, -2, 0, 691, 0],
  [2, -1, 0, -2, 596, 0],
  [4, 0, 1, 0, 549, -1423],
  [0, 0, 4, 0, 537, -1117],
  [4, -1, 0, 0, 520, -1571],
  [1, 0, -2, 0, -487, -1739],
  [2, 1, 0, -2, -399, 0],
  [0, 0, 2, -2, -381, -4421],
  [1, 1, 1, 0, 351, 0],
  [3, 0, -2, 0, -340, 0],
  [4, 0, -3, 0, 330, 0],
  [2, -1, 2, 0, 327, 0],
  [0, 2, 1, 0, -323, 1165],
  [1, 1, -1, 0, 299, 0],
  [2, 0, 3, 0, 294, 0],
  [2, 0, -1, -2, 0, 8752],
];

const latitude = [
  [0, 0, 0, 1, 5128122],
  [0, 0, 1, 1, 280602],
  [0, 0, 1, -1, 277693],
  [2, 0, 0, -1, 173237],
  [2, 0, -1, 1, 55413],
  [2, 0, -1, -1, 46271],
  [2, 0, 0, 1, 32573],
  [0, 0, 2, 1, 17198],
  [2, 0, 1, -1, 9266],
  [0, 0, 2, -1, 8822],
  [2, -1, 0, -1, 8216],
  [2, 0, -2, -1, 4324],
  [2, 0, 1, 1, 4200],
  [2, 1, 0, -1, -3359],
  [2, -1, -1, 1, 2463],
  [2, -1, 0, 1, 2211],
  [2, -1, -1, -1, 2065],
  [0, 1, -1, -1, -1870],
  [4, 0, -1, -1, 1828],
  [0, 1, 0, 1, -1794],
  [0, 0, 0, 3, -1749],
  [0, 1, -1, 1, -1565],
  [1, 0, 0, 1, -1491],
  [0, 1, 1, 1, -1475],
  [0, 1, 1, -1, -1410],
  [0, 1, 0, -1, -1344],
  [1, 0, 0, -1, -1335],
  [0, 0, 3, 1, 1107],
  [4, 0, 0, -1, 1021],
  [4, 0, -1, 1, 833],
  [0, 0, 1, -3, 777],
  [4, 0, -2, 1, 671],
  [2, 0, 0, -3, 607],
  [2, 0, 2, -1, 596],
  [2, -1, 1, -1, 491],
  [2, 0, -2, 1, -451],
  [0, 0, 3, -1, 439],
  [2, 0, 2, 1, 422],
  [2, 0, -3, -1, 421],
  [2, 1, -1, 1, -366],
  [2, 1, 0, 1, -351],
  [4, 0, 0, 1, 331],
  [2, -1, 1, 1, 315],
  [2, -2, 0, -1, 302],
  [0, 0, 1, 3, -283],
  [2, 1, 1, -1, -229],
  [1, 1, 0, -1, 223],
  [1, 1, 0, 1, 223],
  [0, 1, -2, -1, -220],
  [2, 1, -1, -1, -220],
  [1, 0, 1, 1, -185],
  [2, -1, -2, -1, 181],
  [0, 1, 2, 1, -177],
  [4, 0, -2, -1, 176],
  [4, -1, -1, -1, 166],
  [1, 0, 1, -1, -164],
  [4, 0, 1, -1, 132],
  [1, 0, -1, -1, -119],
  [4, -1, 0, -1, 115],
  [2, -2, 0, 1, 107],
];

const angle = (degrees) => (degrees % 360) * RAD;

export function lunarPosition(jd, target) {
  const t = (jd - J2000) / 36525;
  const m = angle(357.5291092 + t * (35999.0502909 + t * (-.0001535 + t / 24490000)));
  const l = angle(218.3164477 + t * (481267.88123421 + t * (-.0015786 + t * (1 / 538841 - t / 65194000))));
  const d = angle(297.8501921 + t * (445267.1114034 + t * (-.0018819 + t * (1 / 545868 - t / 113065000))));
  const mm = angle(134.9633964 + t * (477198.8675055 + t * (.0087414 + t * (1 / 69699 - t / 14712000))));
  const f = angle(93.272095 + t * (483202.0175233 + t * (-.0036539 + t * (-1 / 3526000 + t / 863310000))));
  const a1 = angle(119.75 + 131.849 * t);
  const a2 = angle(53.09 + 479264.29 * t);
  const a3 = angle(313.45 + 481266.484 * t);
  const e = 1 - t * (.002516 + .0000074 * t);
  const solar = [1, e, e * e];

  let lon = 3958 * Math.sin(a1) + 1962 * Math.sin(l - f) + 318 * Math.sin(a2);
  let r = 385000560;
  for (const [k, j, h, g, long, range] of longitudeRadius) {
    const arg = k * d + j * m + h * mm + g * f;
    lon += long * solar[Math.abs(j)] * Math.sin(arg);
    r += range * solar[Math.abs(j)] * Math.cos(arg);
  }

  let lat = -2235 * Math.sin(l) + 382 * Math.sin(a3) + 175 * (Math.sin(a1 - f) + Math.sin(a1 + f))
    + 127 * Math.sin(l - mm) - 115 * Math.sin(l + mm);
  for (const [k, j, h, g, coefficient] of latitude) {
    lat += coefficient * solar[Math.abs(j)] * Math.sin(k * d + j * m + h * mm + g * f);
  }
  const longitude = l + lon * 1e-6 * RAD;
  const latitudeRadians = lat * 1e-6 * RAD;
  const cosLat = Math.cos(latitudeRadians);
  const obliquity = (OBLIQUITY + t * (-46.815 + t * (-.00059 + .001813 * t)) / 3600) * RAD;
  target.set(r * cosLat * Math.cos(longitude), r * cosLat * Math.sin(longitude), r * Math.sin(latitudeRadians))
    .applyAxisAngle(EQUINOX, obliquity);
  return fromEquatorOfDate(target, t);
}

export function lunarOrbit(jd) {
  // The osculating ellipse passes through the current Moon. Solar
  // perturbations move this ellipse during the month.
  const step = 1 / 1440;
  const r = lunarPosition(jd, new Vector3());
  const v = lunarPosition(jd + step, new Vector3()).sub(lunarPosition(jd - step, new Vector3()))
    .divideScalar(2 * step * SECONDS_PER_DAY);
  const h = r.clone().cross(v);
  const eccentricity = v.clone().cross(h).divideScalar(EARTH_MOON_GM).sub(r.clone().normalize());
  const normal = h.normalize();
  const major = eccentricity.clone().normalize();
  const minor = normal.clone().cross(major);
  const a = 1 / (2 / r.length() - v.lengthSq() / EARTH_MOON_GM);
  return { a, e: eccentricity.length(), major, minor, normal };
}

// IAU lunar attitude (NAIF pck00011). The prime meridian follows the
// mean Earth direction, allowing the optical and physical librations.
const libration = [
  [125.045, -1935.5364525, -3.8787, 1.5419, 3.5610],
  [250.089, -3871.072905, -.1204, .0239, .1208],
  [260.008, 475263.3328725, .0700, -.0278, -.0642],
  [176.625, 487269.629985, -.0172, .0068, .0158],
  [357.529, 35999.0509575, 0, 0, .0252],
  [311.589, 964468.49931, .0072, -.0029, -.0066],
  [134.963, 477198.869325, 0, .0009, -.0047],
  [276.617, 12006.300765, 0, 0, -.0046],
  [34.226, 63863.5132425, 0, 0, .0028],
  [15.134, -5806.6093575, -.0052, .0008, .0052],
  [119.743, 131.84064, 0, 0, .0040],
  [239.961, 6003.1503825, .0043, -.0009, .0019],
  [25.053, 473327.79642, 0, 0, -.0044],
];

export function lunarRotation(jd, rotation) {
  const days = jd - J2000;
  const t = days / 36525;
  let ra = 269.9949 + .0031 * t;
  let dec = 66.5392 + .0130 * t;
  let w = 38.3213 + days * (13.17635815 - 1.4e-12 * days);
  for (const [base, rate, a, d, p] of libration) {
    const arg = angle(base + rate * t);
    ra += a * Math.sin(arg);
    dec += d * Math.cos(arg);
    w += p * Math.sin(arg);
  }
  const a = angle(ra), d = angle(dec);
  const pole = toEcliptic(new Vector3(Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)));
  const prime = toEcliptic(new Vector3(-Math.sin(a), Math.cos(a), 0)).applyAxisAngle(pole, angle(w));
  return rotation.setFromRotationMatrix(new Matrix4().makeBasis(prime, pole, prime.clone().cross(pole)));
}
