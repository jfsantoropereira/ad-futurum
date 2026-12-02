// Draws the OSM extract as a PNG so the real arrangement can be checked by eye.
// usage: node tools/starbase/osm-map.mjs <overpass.json> <out.png> [halfWidthMetres] [cx cy]
import fs from 'node:fs';
import sharp from 'sharp';
const [file, out, half = 700, cx = 0, cy = 0] = process.argv.slice(2);
const H = Number(half), CX = Number(cx), CY = Number(cy);
const lat0 = 25.9968, lon0 = -97.1553;
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110574;
const S = 1400, k = S / (2 * H);
const px = (p) => `${((p.lon - lon0) * kx - CX + H) * k},${(H - ((p.lat - lat0) * ky - CY)) * k}`;
const style = (t) => {
  if (t.highway) return ['none', t.ref ? '#d33' : '#999', t.ref ? 3 : 1];
  if (t.natural === 'coastline') return ['none', '#06c', 3];
  if (t.waterway) return ['none', '#39f', 3];
  if (t.natural === 'water') return ['#9cf', 'none', 0];
  if (t.natural === 'scrub') return ['#cdb', 'none', 0];
  if (t.wetland) return ['#e8dfc8', '#ba9', 0.5];
  if (t.natural === 'beach' || t.natural === 'sand') return ['#fe9', 'none', 0];
  if (t.man_made === 'storage_tank') return ['#f90', '#000', 0.5];
  if (t.man_made === 'tower') return ['#f0f', '#000', 1];
  if (t.man_made === 'gantry') return ['none', '#f0f', 1.5];
  if (t.building) return ['#bbb', '#333', 0.5];
  if (t.barrier) return ['none', '#555', 0.6];
  if (t.aeroway || t.landuse) return ['none', '#0a0', 1];
  if (t.man_made === 'pipeline') return ['none', '#840', 0.8];
  return null;
};
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}"><rect width="100%" height="100%" fill="#fff"/>`;
const draw = (geom, t, closedHint) => {
  const st = style(t); if (!st || !geom) return;
  const pts = geom.map(px).join(' ');
  const closed = st[0] !== 'none';
  svg += `<${closed ? 'polygon' : 'polyline'} points="${pts}" fill="${st[0]}" fill-opacity="0.7" stroke="${st[1]}" stroke-width="${st[2]}"/>`;
};
const order = (e) => ((e.tags?.wetland || e.tags?.natural === 'scrub' || e.tags?.natural === 'beach') ? 0 : e.tags?.natural === 'water' ? 1 : 2);
for (const e of [...data.elements].sort((a, b) => order(a) - order(b))) {
  if (e.type === 'way') draw(e.geometry, e.tags || {});
  if (e.type === 'relation') for (const m of e.members || []) if (m.role !== 'inner') draw(m.geometry, e.tags || {});
}
for (let g = -Math.ceil(H / 100) * 100; g <= H; g += H > 1500 ? 500 : 100) {
  const a = (g - CX + H) * k, b = (H - (g - CY)) * k;
  svg += `<line x1="${a}" y1="0" x2="${a}" y2="${S}" stroke="#000" stroke-opacity="0.12"/><text x="${a + 2}" y="12" font-size="11">${g}</text>`;
  svg += `<line x1="0" y1="${b}" x2="${S}" y2="${b}" stroke="#000" stroke-opacity="0.12"/><text x="2" y="${b - 2}" font-size="11">${g}</text>`;
}
svg += '</svg>';
await sharp(Buffer.from(svg)).png().toFile(out);
console.log('saved', out);
