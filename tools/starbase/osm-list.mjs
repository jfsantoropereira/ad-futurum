// Lists OSM features near the launch site in local metres (x east, y north of the origin).
// usage: node tools/starbase/osm-list.mjs <overpass.json> [lat0 lon0]
import fs from 'node:fs';
const [file, lat0 = 25.9968, lon0 = -97.1553] = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110574;
const loc = (lat, lon) => [Math.round((lon - lon0) * kx), Math.round((lat - lat0) * ky)];
for (const e of data.elements) {
  const t = e.tags || {};
  if (!Object.keys(t).length) continue;
  let c, ext = '';
  if (e.type === 'node') c = loc(e.lat, e.lon);
  else if (e.bounds) {
    const a = loc(e.bounds.minlat, e.bounds.minlon), b = loc(e.bounds.maxlat, e.bounds.maxlon);
    c = [Math.round((a[0] + b[0]) / 2), Math.round((a[1] + b[1]) / 2)];
    ext = ` size ${b[0] - a[0]}x${b[1] - a[1]}`;
  } else continue;
  const tags = Object.entries(t).filter(([k]) => !/^(source|tiger|created_by|wikidata|wikipedia|gnis|NHD|addr|website|start_date|operator)/.test(k)).map(([k, v]) => `${k}=${String(v).slice(0, 60)}`).join(' ');
  console.log(`${e.type[0]}${e.id} @${c[0]},${c[1]}${ext} | ${tags}`);
}
