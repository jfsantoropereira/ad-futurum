#!/usr/bin/env node
// Writes content/season0/site-jezero.json and site-korolev.json.
// Site frame: origin at the site centre, +X east, +Z south, metres.
// rot_y is in degrees, counter-clockwise seen from above; at 0 a design's
// +X (its front) points east. The 60 m circle round the origin stays empty:
// that is where test vehicles spawn.
import fs from 'node:fs';
import path from 'node:path';
import { dir } from './lib.mjs';

const R2D = 180 / Math.PI;
const r1 = (v) => Math.round(v * 10) / 10;
/** rot_y that turns a design's front toward the point (tx, tz). */
const toward = (x, z, tx = 0, tz = 0) => Math.round(Math.atan2(z - tz, tx - x) * R2D);
/** Point at distance d and compass-style bearing b (degrees from east toward south). */
const polar = (d, b) => [r1(d * Math.cos(b / R2D)), r1(d * Math.sin(b / R2D))];

// A ship's front is its bare steel side, with the bay door and lift. Ships
// face the base, then turn this much so the tiled side shows down one edge.
const SHIP_TURN = 35;

/** One placement per line. */
function write(site) {
  return `{\n  "placements": [\n${site.placements.map((p) => `    { "file": ${JSON.stringify(p.file)}, "pos": [${p.pos.join(', ')}], "rot_y": ${p.rot_y}, "name": ${JSON.stringify(p.name)} }`).join(',\n')}\n  ]\n}\n`;
}

function site() {
  const placements = [];
  const count = {};
  const put = (file, name, pos, rot_y = 0) => {
    count[name] = (count[name] || 0) + 1;
    placements.push({ file: `${file}.json`, pos: pos.map(r1), rot_y, name });
  };
  // number the names that repeat: "Habitat 1", "Habitat 2"
  const done = () => {
    const seen = {};
    for (const p of placements) if (count[p.name] > 1) { seen[p.name] = (seen[p.name] || 0) + 1; p.name = `${p.name} ${seen[p.name]}`; }
    return { placements };
  };
  return { put, done };
}

// ---------------------------------------------------------------- Jezero
// Sunny and mineral-rich: a wide solar field, two regolith plants and a
// quarry. Ships came down on bare ground in an arc to the east, each with
// its bay door and lift turned toward the base; the two pads were sintered
// afterwards for the ships still to come.
{
  const { put, done } = site();
  for (const [i, b] of [-36, -18, 0, 18, 36].entries()) { const [x, z] = polar(190, b); put('starship', ['Aurora', 'Borealis', 'Calypso', 'Dido', 'Erebus'][i], [x, z], toward(x, z) + SHIP_TURN); }
  put('landing-pad', 'Pad', [128, -28]);
  put('landing-pad', 'Pad', [128, 28]);

  // living quarter, west: doors face the open ground
  for (const z of [-40, -24, -8]) put('habitat', 'Habitat', [-84, z], 0);
  put('greenhouse', 'Greenhouse', [-92, 12], 0);
  put('greenhouse', 'Greenhouse', [-80, 27], 0);
  put('comms-mast', 'Comms mast', [-108, -22], 0);

  // compute, south-west, racks facing the open ground
  put('data-centre', 'Data centre', [-64, 44], toward(-64, 44));
  put('data-centre', 'Data centre', [-55, 55], toward(-55, 55));

  // solar field, south: 14 arrays in two ranks, tilted south
  for (const z of [93, 127]) for (let i = 0; i < 7; i++) put('solar-array', 'Solar array', [-128 + i * 19, z], 0);
  for (const z of [84, 92, 100]) put('battery-bank', 'Battery bank', [16, z], 0);

  // industry, north: regolith in from the quarry, bricks out
  put('regolith-plant', 'Regolith plant', [14, -82], 0);
  put('regolith-plant', 'Regolith plant', [14, -100], 0);
  put('propellant-plant', 'Propellant plant', [62, -70], 0);
  put('tank-oxygen', 'Oxygen tank', [84, -52], 0);
  put('tank-methane', 'Methane tanks', [90, -80], 90);

  // vehicle yard, facing south toward the plants
  put('excavator', 'Badger', [-34, -118], -90);
  put('hauler', 'Mule', [-22, -119], -90);
  put('hauler', 'Mule', [-14, -119], -90);
  put('pathfinder-rover', 'Mole', [-5, -118], -90);
  put('pathfinder-rover', 'Mole', [1, -118], -90);
  // one crew at work on the quarry face
  put('excavator', 'Badger', [56, -140], 200);
  put('hauler', 'Mule', [65, -133], 160);
  // runabouts by the habitats
  put('scout', 'Swift', [-70, -54], -30);
  put('scout', 'Swift', [-66, -51], -30);
  put('aircraft', 'Kestrel', [-60, -74], 20);

  for (const [x, z, a] of [[-72, -32, 180], [-72, -16, 180], [-72, 18, 180], [-52, 43, 200], [8, 78, 90], [2, -91, 180], [-8, -110, 90], [106, 0, 0]]) put('lamp-post', 'Lamp', [x, z], a);

  fs.writeFileSync(path.join(dir, 'site-jezero.json'), write(done()));
}

// ---------------------------------------------------------------- Korolev (Framheim)
// Built round ice and the long dark: two rigs on the ice edge to the north,
// a tank farm that holds the winter's energy as methane and oxygen, six
// battery banks, upright solar towers for the low circling sun, and lamps
// everywhere. Ships stand in a line to the west, doors toward the base.
{
  const { put, done } = site();
  for (const [i, z] of [-100, -50, 0, 50, 100].entries()) put('starship', ['Fram', 'Gjoa', 'Maud', 'Nimrod', 'Terra Nova'][i], [-180, z], toward(-180, z) + SHIP_TURN);
  put('landing-pad', 'Pad', [-128, -22]);
  put('landing-pad', 'Pad', [-128, 22]);

  // living quarter, east, doors facing west toward the open ground
  put('habitat', 'Framheim habitat', [86, -10], 180);
  put('habitat', 'Framheim habitat', [86, 8], 180);
  put('greenhouse', 'Greenhouse', [94, 28], 180);
  put('greenhouse', 'Greenhouse', [80, 41], 180);
  put('comms-mast', 'Comms mast', [110, -2], 180);
  put('data-centre', 'Data centre', [66, 56], toward(66, 56));

  // storage, south-east: six banks in two ranks
  for (const x of [36, 46]) for (const z of [70, 76, 82]) put('battery-bank', 'Battery bank', [x, z], 0);

  // solar towers, south: two staggered lines running east to west
  for (let i = 0; i < 10; i++) put('solar-tower', 'Solar tower', [-90 + i * 20, 104], 0);
  for (let i = 0; i < 6; i++) put('solar-tower', 'Solar tower', [-50 + i * 20, 126], 0);

  // ice, north: rigs on the edge of the dome, plants just behind them
  put('ice-rig', 'Ice rig', [-28, -150], -90);
  put('ice-rig', 'Ice rig', [32, -156], -90);
  put('propellant-plant', 'Propellant plant', [-20, -112], 0);
  put('propellant-plant', 'Propellant plant', [18, -116], 0);

  // tank farm, north-west, between the plants and the ships
  for (const b of [-112, -121, -130]) put('tank-oxygen', 'Oxygen tank', polar(118, b), 0);
  for (const b of [-138, -147, -156]) put('tank-methane', 'Methane tanks', polar(124, b), -b - 90);

  // works, north-east
  put('regolith-plant', 'Regolith plant', [52, -80], 0);
  put('excavator', 'Badger', [72, -98], -90);
  put('hauler', 'Mule', [80, -98], -90);
  put('hauler', 'Mule', [88, -98], -90);
  put('pathfinder-rover', 'Mole', [96, -97], -90);
  put('scout', 'Swift', [70, -26], 150);
  put('scout', 'Swift', [73, -22], 150);
  put('aircraft', 'Kestrel', [62, -48], 200);

  // lamps: a ring round the open ground, then the paths
  for (let i = 0; i < 12; i++) { const [x, z] = polar(68, i * 30 + 15); put('lamp-post', 'Lamp', [x, z], toward(x, z)); }
  for (const [x, z, a] of [[74, -1, 180], [72, 33, 180], [30, 64, 90], [-4, -126, 90], [-36, -138, 0], [24, -142, 0], [40, -92, 180], [-104, 0, 180], [-66, -80, 0], [-30, 115, 90], [30, 115, 90]]) put('lamp-post', 'Lamp', [x, z], a);

  fs.writeFileSync(path.join(dir, 'site-korolev.json'), write(done()));
}
console.log('wrote site-jezero.json, site-korolev.json');
