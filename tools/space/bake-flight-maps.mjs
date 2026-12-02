// Regional albedo for the transfer, in the same east/south frame as each site.
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { LAYOUT } from '../../client/src/scenes/starbase/layout.js';
import { REGION } from '../../client/src/scenes/starbase/region.js';

const target = new URL('../../client/src/scenes/space/', import.meta.url);
const input = new URL('../../client/public/mars/', import.meta.url);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));

const { n, spacing_m: spacing } = JSON.parse(await readFile(new URL('jezero.json', input)));
const grid = await readFile(new URL('jezero.bin', input));
const height = (x, y) => grid.readInt16LE(2 * (clamp(y, 0, n - 1) * n + clamp(x, 0, n - 1)));
const image = Buffer.alloc(n * n * 3);
for (let y = 0; y < n; y++) {
  for (let x = 0; x < n; x++) {
    const elev = height(x, y);
    const dx = (height(x + 2, y) - height(x - 2, y)) / (4 * spacing);
    const dy = (height(x, y + 2) - height(x, y - 2)) / (4 * spacing);
    const slope = clamp(2.1 * (dx - dy), -.43, .47);
    const dust = clamp((elev + 2680) / 850, 0, 1);
    const band = Math.round((slope + dust * .55) * 12) / 12;
    const i = (y * n + x) * 3;
    image.set([clamp(130 + 80 * band, 0, 255), clamp(77 + 77 * band, 0, 255), clamp(51 + 59 * band, 0, 255)], i);
  }
}
await sharp(image, { raw: { width: n, height: n, channels: 3 } }).webp({ quality: 86 })
  .toFile(new URL('jezero-flight.webp', target).pathname);

const line = (points) => Array.from({ length: points.length / 2 }, (_, i) => points[2 * i] + ',' + -points[2 * i + 1]).join(' ');
const area = (rings, fill) => rings.map((ring) => '<polygon fill="' + fill + '" points="' + line(ring) + '"/>').join('');
const coast = line(LAYOUT.coast);
const roads = (points, stroke, width) => '<polyline fill="none" stroke="' + stroke + '" stroke-width="' + width + '" points="' + line(points) + '"/>';
const map = `<svg xmlns="http://www.w3.org/2000/svg" width="384" height="384" viewBox="-24000 -24000 48000 48000">
  <rect x="-24000" y="-24000" width="48000" height="48000" fill="#849174"/>
  <polygon points="1024,24000 ${coast} 1600,-24000 24000,-24000 24000,24000" fill="#203e52"/>
  ${roads(LAYOUT.coast, '#c8bb8f', 160)}
  ${area(REGION.tidalflat.flat(), '#b8b49a')}
  ${area(REGION.saltmarsh.flat(), '#688478')}
  ${area([LAYOUT.bay, ...LAYOUT.water, ...REGION.water.flat()], '#536e79')}
  ${roads(LAYOUT.rio, '#4b676f', 155)}
  ${roads(LAYOUT.highway, '#a1a18a', 85)}
</svg>`;
await sharp(Buffer.from(map)).webp({ quality: 88 })
  .toFile(new URL('starbase-flight.webp', target).pathname);
