import { Matrix4, Vector3 } from 'three';
import { PLANETS, toEcliptic } from './ephemeris.js';
import { lunarOrbit, lunarPosition, lunarRotation } from './lunar.js';

const RAD = Math.PI / 180;
const J2000 = 2451545;
const DAY_MS = 86400000;
const FIT_EPOCH = 2461370.5;

// JPL satellite mean elements (epoch JD 2451545.0 TDB).
// a (km), e, argument of periapsis, mean anomaly, i, node (degrees),
// sidereal period (days), apsidal and nodal periods (Julian years), Laplace pole (ICRF).
// A missing pole means the elements are referred to the planet's equator.
// https://ssd.jpl.nasa.gov/sats/elem/
// Mean radii and the axes of the irregular moons come from NAIF pck00011.
const systems = {
  earth: [
    ['moon', 301, 1737.4, '#b5b0ae', 'lunar'],
  ],
  mars: [
    ['phobos', 401, 11.1, '#9e8578', 'rock', [9375, .015, 216.3, 189.7, 1.1, 169.2, .3187, 1.1, 2.3, 317.7, 52.9], [13, 9.1, 11.4]],
    ['deimos', 402, 6.2, '#b3a092', 'rock', [23457, 0, 0, 205, 1.8, 54.3, 1.2625, 0, 56.2, 316.6, 53.5], [7.8, 5.1, 6]],
  ],
  jupiter: [
    ['io', 501, 1821.6, '#e7c469', 'sulfur', [421800, .004, 49.1, 330.9, 0, 0, 1.762732, 1.333, 0, 268.1, 64.5]],
    ['europa', 502, 1560.8, '#e5d3b5', 'cracks', [671100, .009, 45, 345.4, .5, 184, 3.525463, 1.394, 30.202, 268.1, 64.5]],
    ['ganymede', 503, 2631.2, '#afa291', 'grooves', [1070400, .001, 198.3, 324.8, .2, 58.5, 7.155588, 68.301, 137.812, 268.2, 64.6]],
    ['callisto', 504, 2410.3, '#877b77', 'craters', [1882700, .007, 43.8, 87.4, .3, 309.1, 16.690440, 277.921, 577.264, 268.7, 64.8]],
  ],
  saturn: [
    ['mimas', 601, 198.2, '#beb5ae', 'mimas', [186000, .020, 160.4, 275.3, 1.6, 66.2, .942422, .493, .986, 40.6, 83.5]],
    ['enceladus', 602, 252.1, '#e9e9df', 'cracks', [238400, .005, 119.5, 57, 0, 0, 1.370218, 2.916, 0, 40.6, 83.5]],
    ['tethys', 603, 531.1, '#cecac0', 'craters', [295000, .001, 335.3, 0, 1.1, 273, 1.887802, .005, 4.982, 40.6, 83.5]],
    ['dione', 604, 561.4, '#a8afaa', 'grooves', [377700, .002, 116, 212, 0, 0, 2.736916, 11.698, 0, 40.6, 83.5]],
    ['rhea', 605, 763.5, '#d0c0ae', 'craters', [527200, .001, 44.3, 31.5, .3, 133.7, 4.517503, 33.939, 35.775, 40.6, 83.5]],
    ['titan', 606, 2574.8, '#d7a465', 'haze', [1221900, .029, 78.3, 11.7, .3, 78.6, 15.945448, 346.680, 687.370, 36.4, 84]],
    ['iapetus', 608, 734.5, '#cac1a6', 'twoTone', [3561700, .028, 254.5, 74.8, 7.6, 86.5, 79.331002, 1662.900, 3130.302, 288.7, 78.9]],
  ],
  uranus: [
    ['miranda', 705, 235.8, '#b7ad9c', 'grooves', [129846, .001, 154.8, 73, 4.4, 100.9, 1.413479, 8.939, 17.787]],
    ['ariel', 701, 578.9, '#c9c5b9', 'grooves', [190929, .001, 9.6, 193.5, 0, 0, 2.520379, 28.901, 0]],
    ['umbriel', 702, 584.7, '#797780', 'craters', [265986, .004, 183.4, 253, .1, 174.8, 4.144177, 64.126, 129.945]],
    ['titania', 703, 788.9, '#bdb2ac', 'grooves', [436298, .002, 184, 68.1, .1, 29.5, 8.705869, 579.928, 1644.649]],
    ['oberon', 704, 761.4, '#9c867f', 'craters', [583511, .002, 132.2, 143.6, .1, 76.8, 13.463237, 158.604, 192.798]],
  ],
  neptune: [
    ['proteus', 808, 210, '#887d83', 'rock', [117700, .001, 357.2, 297.4, .6, 355.5, 1.1229, 6.5, 13.1], [218, 201, 208]],
    ['triton', 801, 1352.6, '#d6b3b8', 'frost', [354800, 0, 0, 63, 157.3, 177.7, 5.8792, 675.2, 299.4]],
  ],
};

// Corrections to sidereal longitude, node and longitude of periapsis.
// Each pair is an offset in degrees at FIT_EPOCH and a drift in degrees/day.
// Fits use Horizons vectors sampled from 2000–2038 with denser samples in
// 2026. They recover the precession signs and phase lost in the mean table.
const orbitCorrections = {
  phobos: [-111.24797, -0.7440706615, -70.23728, -0.0071297171, 152.16026, -0.4608311061],
  deimos: [131.58969, 0.013351274, -5.59966, -0.0007110884],
  io: [-65.83309, -0.7394779617, 0, 0, -131.14219, -1.4789114736],
  europa: [-66.1245, -0.7395228969, 2.22116, 0.0003929466, -173.11922, -1.4465573573],
  ganymede: [71.53724, 0.0072757441, -3.00444, 0.0017936688, -57.22824, -0.008851299],
  callisto: [18.13149, 0.0018375053, -11.00963, -0.0001000721, -16.04565, -0.0017769582],
  mimas: [-23.79983, -0.0045886343, 108.16747, 0.0001441538, -170.13764, -0.998340313],
  enceladus: [5.22477, -4.45307e-05, 0, 0, 51.11984, -0.0001485415],
  tethys: [-58.40319, 0.0001669985, -12.26429, 0.0001066011],
  dione: [-150.8668, 2.26068e-05, 0, 0, 96.34924, -0.0002099283],
  rhea: [-157.28929, 4.5644e-06, -137.31777, 0.0010822251],
  titan: [-156.87276, 6.094e-07, -52.47955, 0.0003429079, 37.31692, -0.0014191396],
  iapetus: [144.48046, 3.1558e-06, -11.60004, 2.35555e-05, 7.26863, -0.0003397784],
  miranda: [-0.40249, -9.12049e-05, -0.0273, 1.1104e-06],
  ariel: [-0.11014, -1.0513e-05],
  umbriel: [0.02874, -3.3044e-06, 74.52592, 0.0075849497, -80.08026, -0.006771579],
  titania: [-0.03877, -1.1052e-06, 5.88835, 0.0005992928],
  oberon: [-0.06024, -2.3438e-06, 50.23014, 0.0051122226],
  proteus: [-173.3215, 0.1671838893, 35.51682, 0.0764463601],
  triton: [-95.91895, 0.027307809, 46.60519, 0.0047260479],
};

const inclinationCorrections = { ganymede: .25, proteus: 1.04, triton: 156.823 };
const eccentricityCorrections = { deimos: .0003 };

function planeBasis(ra, dec) {
  const a = ra * RAD;
  const d = dec * RAD;
  const north = toEcliptic(new Vector3(Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)));
  const x = toEcliptic(new Vector3(-Math.sin(a), Math.cos(a), 0));
  return [x, north.clone().cross(x), north];
}

function referencePole(parent, elements) {
  if (elements.length > 9) return elements.slice(9);
  const [ra, dec] = PLANETS[parent].pole;
  // The Uranian elements use the rotation pole, on the opposite side from
  // the IAU's geographic north used for the planet's map.
  return parent === 'uranus' ? [ra + 180, -dec] : [ra, dec];
}

export const MOONS = Object.fromEntries(Object.entries(systems).map(([parent, entries]) => [
  parent,
  entries.map(([id, code, radius, color, style, elements, axes], i) => ({
    id, code, parent, radius: radius * 1000, color, style, elements, axes, seed: i + code * .137,
    orbitRadius: (elements?.[0] ?? 384400) * 1000,
    plane: elements ? planeBasis(...referencePole(parent, elements)) : null,
  })),
]));

export function moonJulianDate(ms) {
  // TT-UTC since 2017. The periodic difference between TT and TDB is under 2 ms.
  return ms / DAY_MS + 2440587.5 + 69.184 / 86400;
}

function meanEllipse(moon, jd) {
  const [a, meanE, w0, m0, meanI, node0, period, apsisYears, nodeYears] = moon.elements;
  const e = eccentricityCorrections[moon.id] ?? meanE;
  const i = inclinationCorrections[moon.id] ?? meanI;
  const days = jd - J2000;
  const sinceFit = jd - FIT_EPOCH;
  const [phase, rate, nodeOffset = 0, nodeRate = 0, apsisOffset = 0, apsisRate = 0] = orbitCorrections[moon.id];
  const longitude = w0 + m0 + node0 + days * 360 / period + phase + sinceFit * rate;
  const node = node0 - (nodeYears ? days * 360 / (365.25 * nodeYears) : 0) + nodeOffset + sinceFit * nodeRate;
  const periapsis = w0 + node0 + (apsisYears ? days * 360 / (365.25 * apsisYears) : 0) + apsisOffset + sinceFit * apsisRate;
  const w = ((periapsis - node) % 360) * RAD;
  const o = (node % 360) * RAD;
  const cw = Math.cos(w), sw = Math.sin(w), co = Math.cos(o), so = Math.sin(o);
  const ci = Math.cos(i * RAD), si = Math.sin(i * RAD);
  const [x, y, north] = moon.plane;
  const ascending = x.clone().multiplyScalar(co).addScaledVector(y, so);
  const transverse = x.clone().multiplyScalar(-so * ci).addScaledVector(y, co * ci).addScaledVector(north, si);
  const major = ascending.clone().multiplyScalar(cw).addScaledVector(transverse, sw);
  const minor = ascending.clone().multiplyScalar(-sw).addScaledVector(transverse, cw);
  return { a: a * 1000, e, major, minor, normal: ascending.cross(transverse), mean: ((longitude - periapsis) % 360) * RAD };
}

export function moonOrbit(moon, jd) {
  return moon.id === 'moon' ? lunarOrbit(jd) : meanEllipse(moon, jd);
}

export function ellipsePoint({ a, e, major, minor }, anomaly, target) {
  return target.copy(major).multiplyScalar(a * (Math.cos(anomaly) - e))
    .addScaledVector(minor, a * Math.sqrt(1 - e * e) * Math.sin(anomaly));
}

export function moonPosition(moon, jd, target = new Vector3(), orbit) {
  if (moon.id === 'moon') return lunarPosition(jd, target);
  orbit ??= meanEllipse(moon, jd);
  const { mean, e } = orbit;
  let anomaly = mean;
  for (let n = 0; n < 4; n++) {
    anomaly -= (anomaly - e * Math.sin(anomaly) - mean) / (1 - e * Math.cos(anomaly));
  }
  return ellipsePoint(orbit, anomaly, target);
}

export function moonRotation(moon, jd, position, normal, rotation) {
  if (moon.id === 'moon') return lunarRotation(jd, rotation);
  const prime = position.clone().normalize().negate();
  const east = prime.clone().cross(normal).normalize();
  return rotation.setFromRotationMatrix(new Matrix4().makeBasis(prime, normal, east));
}
