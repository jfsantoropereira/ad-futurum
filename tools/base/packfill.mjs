// What a Season 0 load fills of the bay, by the packer test's own measure
// (deployed box volume over bay volume). Used to set the test's floor when
// the content changes: node tools/base/packfill.mjs data-centre:4 lamp-post:4
import { readFileSync } from 'node:fs';
import { STARSHIP } from '../../shared/constants.js';
import { computeDesign } from '../../shared/design.js';
import { packCargo } from '../../server/packer.js';

const items = process.argv.slice(2).map((arg) => {
  const [id, qty = '1'] = arg.split(':');
  const design = JSON.parse(readFileSync(new URL(`../../content/season0/${id}.json`, import.meta.url), 'utf8'));
  const { bbox, mass_kg, hull, parts_count } = computeDesign(design);
  return { design_id: id, design, qty: Number(qty), mass_kg, parts_count, size: bbox.size, hull, center: bbox.min.map((m, i) => m + bbox.size[i] / 2) };
});
const { placements, unplaced } = packCargo(items);
const bay = Math.PI * (STARSHIP.bay_diameter_m / 2) ** 2 * STARSHIP.bay_height_m;
let volume = 0;
for (const { design_id } of placements) { const [x, y, z] = items.find((i) => i.design_id === design_id).size; volume += x * y * z; }
for (const i of items) console.log(i.design_id, i.size.map((v) => v.toFixed(2)).join(' x '), Math.round(i.mass_kg) + ' kg');
console.log(`placed ${placements.length}, unplaced ${unplaced.length}, fill ${(volume / bay).toFixed(3)}`);
