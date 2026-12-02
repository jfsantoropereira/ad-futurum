// Where the sun is over a place on Earth right now. Low-precision formulas
// from the Astronomical Almanac, good to about 0.01 degrees until 2050.
const rad = (d) => d * Math.PI / 180, deg = (r) => r * 180 / Math.PI;

/**
 * Returns elevation and azimuth in degrees (azimuth clockwise from north)
 * and a unit vector to the sun in the scene frame +X east, +Y up, +Z south.
 */
export function sunAtEarth(lat, lonE, date = Date.now()) {
  const ms = date instanceof Date ? date.getTime() : date;
  const d = ms / 86400000 + 2440587.5 - 2451545.0;
  const g = rad(357.529 + 0.98560028 * d);
  const L = rad(280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g));
  const e = rad(23.439 - 0.00000036 * d);
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = rad(((18.697374558 + 24.06570982441908 * d) % 24) * 15);
  const H = gmst + rad(lonE) - ra;
  const la = rad(lat);
  const up = Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(H);
  const east = -Math.cos(dec) * Math.sin(H);
  const north = Math.cos(la) * Math.sin(dec) - Math.sin(la) * Math.cos(dec) * Math.cos(H);
  return { elevation: deg(Math.asin(up)), azimuth: (deg(Math.atan2(east, north)) + 360) % 360, dir: [east, up, -north] };
}
