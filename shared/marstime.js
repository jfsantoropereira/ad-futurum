// Mars clock: Allison & McEwen (2000), as used by NASA's Mars24.
// All functions take a JS Date (or ms since epoch) and return real values
// for right now. No time compression anywhere in the game.

const rad = (d) => d * Math.PI / 180;
const deg = (r) => r * 180 / Math.PI;

export function marsTime(date = Date.now()) {
  const ms = date instanceof Date ? date.getTime() : date;
  const jdTT = ms / 86400000 + 2440587.5 + 69.184 / 86400;
  const d = jdTT - 2451545.0;
  const M = rad(19.3871 + 0.52402073 * d);
  const aFMS = 270.3871 + 0.524038496 * d;
  const A = [0.0071, 0.0057, 0.0039, 0.0037, 0.0021, 0.0020, 0.0018];
  const tau = [2.2353, 2.7543, 1.1177, 15.7866, 2.1354, 2.4694, 32.8493];
  const phi = [49.409, 168.173, 191.837, 21.736, 15.704, 95.528, 49.095];
  let pbs = 0;
  for (let i = 0; i < 7; i++) pbs += A[i] * Math.cos(rad(0.985626 * d / tau[i] + phi[i]));
  const nuM = (10.691 + 3e-7 * d) * Math.sin(M) + 0.623 * Math.sin(2 * M) + 0.050 * Math.sin(3 * M) + 0.005 * Math.sin(4 * M) + 0.0005 * Math.sin(5 * M) + pbs;
  const Ls = ((aFMS + nuM) % 360 + 360) % 360;
  const L = rad(Ls);
  const eotDeg = 2.861 * Math.sin(2 * L) - 0.071 * Math.sin(4 * L) + 0.002 * Math.sin(6 * L) - nuM;
  const msd = (jdTT - 2405522.0028779) / 1.0274912517;
  const mtc = ((24 * msd) % 24 + 24) % 24;
  const declination = deg(Math.asin(0.42565 * Math.sin(L))) + 0.25 * Math.sin(L);
  const sunDistanceAU = 1.5236 * (1.00436 - 0.09309 * Math.cos(M) - 0.00436 * Math.cos(2 * M) - 0.00031 * Math.cos(3 * M));
  return { Ls, msd, sol: Math.floor(msd), mtc, eotHours: eotDeg / 15, declination, sunDistanceAU };
}

const SOL_MS = 86400000 * 1.0274912517;

// First integer millisecond belonging to a sol, using the same clock as marsTime.
export function solStart(sol) {
  let t = Math.round((sol * 1.0274912517 + 2405522.0028779 - 2440587.5) * 86400000 - 69184);
  while (marsTime(t).sol < sol) t++;
  while (marsTime(t - 1).sol >= sol) t--;
  return t;
}

export { SOL_MS };

/** Local true solar time (hours 0..24) at east longitude lonE. */
export function localSolarTime(lonE, date) {
  const t = marsTime(date);
  return (((t.mtc + lonE / 15 + t.eotHours) % 24) + 24) % 24;
}

/**
 * Sun position at a site. Returns elevation and azimuth in degrees
 * (azimuth clockwise from north) and a unit vector in the site frame
 * +X east, +Y up, +Z south.
 */
export function sunAtSite(lat, lonE, date) {
  const t = marsTime(date);
  const ltst = (((t.mtc + lonE / 15 + t.eotHours) % 24) + 24) % 24;
  const H = rad((ltst - 12) * 15);
  const la = rad(lat), de = rad(t.declination);
  const sinEl = Math.sin(la) * Math.sin(de) + Math.cos(la) * Math.cos(de) * Math.cos(H);
  const el = Math.asin(sinEl);
  const east = -Math.cos(de) * Math.sin(H);
  const north = Math.cos(la) * Math.sin(de) - Math.sin(la) * Math.cos(de) * Math.cos(H);
  const az = (deg(Math.atan2(east, north)) + 360) % 360;
  return { ltst, elevation: deg(el), azimuth: az, dir: [east, sinEl, -north], Ls: t.Ls, sol: t.sol, sunDistanceAU: t.sunDistanceAU };
}

export function formatClock(hours) {
  const h = Math.floor(hours), m = Math.floor((hours - h) * 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
