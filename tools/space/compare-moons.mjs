#!/usr/bin/env node
// node tools/space/compare-moons.mjs [ISO UTC instant ...]
import { Vector3 } from 'three';
import { MOONS, moonJulianDate, moonPosition } from '../../client/src/scenes/space/moons.js';

const dates = process.argv.length > 2 ? process.argv.slice(2).map((date) => new Date(date)) : [new Date()];
if (dates.some((date) => Number.isNaN(+date))) throw new Error('Pass ISO timestamps with a timezone.');
const moons = Object.values(MOONS).flat();
const jd = dates.map((date) => moonJulianDate(+date));

async function horizons(moon) {
  const planet = Math.floor(moon.code / 100) * 100 + 99;
  const query = new URLSearchParams({
    format: 'json', COMMAND: "'" + moon.code + "'", CENTER: "'500@" + planet + "'",
    EPHEM_TYPE: "'VECTORS'", TLIST: jd.map((date) => "'" + date.toFixed(9) + "'").join(' '),
    OUT_UNITS: "'KM-S'", CSV_FORMAT: "'YES'", VEC_TABLE: "'2'", VEC_CORR: "'NONE'", REF_PLANE: "'ECLIPTIC'",
  });
  const response = await fetch('https://ssd.jpl.nasa.gov/api/horizons.api?' + query, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(moon.id + ' Horizons HTTP ' + response.status);
  const { result, error } = await response.json();
  const data = result?.split('$$SOE')[1]?.split('$$EOE')[0]?.trim();
  if (!data) throw new Error(moon.id + ' ' + (error ?? result));
  const rows = data.split('\n').map((line) => {
    const [epoch, , x, y, z] = line.split(',');
    return { epoch: Number(epoch), position: new Vector3(+x, +z, -y) };
  });
  if (rows.length !== dates.length) throw new Error(moon.id + ' Horizons returned ' + rows.length + ' epochs');
  return rows;
}

console.log('Geometric planet-centred positions, J2000 ecliptic.');
for (let i = 0; i < dates.length; i++) console.log(dates[i].toISOString() + ' = JD ' + jd[i].toFixed(9) + ' TDB');
console.log('\n| Moon | UTC | Angular error (°) | Range error (km) |');
console.log('| --- | --- | ---: | ---: |');
for (const moon of moons) {
  const rows = await horizons(moon);
  for (const { epoch, position } of rows) {
    const i = jd.findIndex((date) => Math.abs(date - epoch) < 1e-7);
    if (i < 0) throw new Error('Unexpected Horizons epoch ' + epoch);
    const actual = moonPosition(moon, jd[i]).divideScalar(1000);
    const angle = actual.angleTo(position) * 180 / Math.PI;
    const range = actual.length() - position.length();
    console.log(`| ${moon.id} | ${dates[i].toISOString()} | ${angle.toFixed(5)} | ${range.toFixed(2)} |`);
  }
}
