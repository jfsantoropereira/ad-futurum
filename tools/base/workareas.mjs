#!/usr/bin/env node
// The ground the exhibit's programs work, as FOUNDER areas of the site file.
//
//   node tools/base/workareas.mjs [--check] [jezero] [korolev]
//
// FOUNDER works only inside its areas (docs/ECONOMY.md, "Owners that are not
// players"), and the fleet fields are no longer areas: they are open ground
// that plots are registered on. So wherever a founder machine's program digs,
// tips, grades or sinters outside every area the layout draws, this gives it
// one: `works-<n>`, a rectangle round the work and the room the engine takes
// about it (a bite's spread, a heap's foot). Works that meet share one.
// tools/base/programs.mjs calls it after it has written the programs; run
// alone, it rewrites the areas of the site files as they are. It removes any
// `fleet-field-*` area an older layout left. --check exits 1 if a file would change.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crossesRect, inPolygon } from '../../server/world-land.js';

const CONTENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../content/season0');
// Room about a work, metres: the engine tests the whole of a bite, with its spread (at most 12 m), against the area.
const ROOM_M = 16;
const round = (v) => Math.round(v);
const boxOf = (points, room) => [Math.min(...points.map((p) => p[0])) - room, Math.min(...points.map((p) => p[1])) - room,
  Math.max(...points.map((p) => p[0])) + room, Math.max(...points.map((p) => p[1])) + room];
const meet = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
const corners = ([x0, z0, x1, z1]) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
const covers = (polygon, box) => corners(box).every(([x, z]) => inPolygon(polygon, x, z)) &&
  !polygon.some((a, i) => crossesRect(a, polygon[(i + 1) % polygon.length], box));

/** Every work of a machine's program: `{ kind, box }`, the box with the engine's room about it. */
export function programWorks(machine) {
  const works = [];
  const walk = (steps) => {
    for (const step of steps ?? []) {
      // (an escape is a ramp from somewhere in the machine's cut to this point, at most 20 m long)
      if (step.kind === 'dig') works.push({ kind: 'dig', box: boxOf(step.escape ? [step.escape] : [step.from, step.to], ROOM_M) });
      if (step.kind === 'grade' || step.kind === 'sinter') works.push({ kind: step.kind, box: boxOf([step.from, step.to], step.width_m / 2 + ROOM_M) });
      if (step.kind === 'dump') works.push({ kind: 'dump', box: boxOf([step.pos], (step.radius_m ?? 6) + ROOM_M) });
      if (step.kind === 'stockpile') works.push({ kind: 'stockpile', box: boxOf(step.polygon, ROOM_M) });
      walk(step.steps); walk(step.then); walk(step.else);
      for (const branch of Object.values(step.on ?? {})) walk(branch);
    }
  };
  walk(machine.program);
  return works;
}

/**
 * Rewrite `V.areas`: no fleet field, and a `works-<n>` rectangle round every
 * group of founder works that no one area of the layout holds whole. Returns
 * what each new area is for: `[{ id, rect, machines, kinds }]`.
 */
export function workAreas(V) {
  return documented(V, areasFor(V));
}

function areasFor(V) {
  V.areas = V.areas.filter((a) => !a.id.startsWith('fleet-field') && !a.id.startsWith('works-'));
  const loose = [];
  for (const machine of V.machines ?? []) {
    for (const work of programWorks(machine)) {
      if (!V.areas.some((a) => covers(a.polygon, work.box))) loose.push({ ...work, machine: machine.key });
    }
  }
  // Works that meet are one area: a crew's cut, its heap and the pad it grades.
  const groups = [];
  for (const work of loose) {
    const joined = groups.filter((g) => meet(g.box, work.box));
    const group = { box: boxOf([...joined.flatMap((g) => corners(g.box)), ...corners(work.box)], 0), works: [...joined.flatMap((g) => g.works), work] };
    for (const g of joined) groups.splice(groups.indexOf(g), 1);
    // A box that has grown may now meet others.
    for (let again = true; again;) {
      again = false;
      for (const g of [...groups]) {
        if (!meet(g.box, group.box)) continue;
        group.box = boxOf([...corners(g.box), ...corners(group.box)], 0);
        group.works.push(...g.works);
        groups.splice(groups.indexOf(g), 1);
        again = true;
      }
    }
    groups.push(group);
  }
  groups.sort((a, b) => a.box[0] - b.box[0] || a.box[1] - b.box[1]);
  return groups.map((group, i) => {
    const kinds = [...new Set(group.works.map((w) => w.kind))].sort(), machines = [...new Set(group.works.map((w) => w.machine))].sort();
    const rect = [Math.floor(group.box[0]), Math.floor(group.box[1]), Math.ceil(group.box[2]), Math.ceil(group.box[3])].map(round);
    const use = kinds.includes('grade') || kinds.includes('sinter') ? 'landing_zone' : kinds.includes('stockpile') ? 'stockpile' : 'quarry';
    const id = `works-${i + 1}`;
    V.areas.push({ id, kind: use, name: 'Works', polygon: corners(rect), closed: true, machines, works: kinds });
    return { id, rect, machines, kinds };
  });
}

const DOC = 'works-<n>: the ground a founder machine\'s program works outside every other area of the layout (tools/base/workareas.mjs); machines says whose, works what they do there. The fleet field is not an area: it is open ground that plots are registered on.';
function documented(V, made) {
  if (V.docs) V.docs.works_areas = DOC;
  return made;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const check = process.argv.includes('--check'), sites = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  let stale = 0;
  for (const site of sites.length ? sites : ['jezero', 'korolev']) {
    const file = path.join(CONTENT, `site-${site}.json`), had = fs.readFileSync(file, 'utf8');
    const V = JSON.parse(had), made = workAreas(V), out = JSON.stringify(V, null, 1) + '\n';
    for (const area of made) console.log(`${site} ${area.id}: ${area.rect.join(',')} (${area.rect[2] - area.rect[0]} x ${area.rect[3] - area.rect[1]} m) ${area.kinds.join('+')} for ${area.machines.join(' ')}`);
    if (check) { if (out !== had) { stale++; console.log(`${file} is out of date`); } } else if (out !== had) fs.writeFileSync(file, out);
  }
  if (stale) process.exitCode = 1;
}
