// Is the exhibit working? Reads a database read-only twice, some minutes apart, and says
// which FOUNDER machines moved, worked or charged in between, and why the others stand.
//
//   node tools/deploy/exhibit.mjs <adf.db> [minutes, default 10]
//
// Expected after the economy release (docs/API.md, "Release: the economy"): 12 machines
// stopped by design (6 at_grade, 4 cancelled: the parked fill-stock graders, 2 no_soil),
// 26 with no program standing by, the rest with a program, and in any 10 minutes a few
// dozen of them changing; no machine under 6% of its battery.
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const [file, minutes = '10'] = process.argv.slice(2);
if (!file) throw new Error('usage: exhibit.mjs <adf.db> [minutes]');
const read = () => {
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    const founder = db.prepare("SELECT id FROM players WHERE name = 'FOUNDER'").get().id;
    return new Map(db.prepare(`SELECT t.id, t.json, (SELECT 1 FROM thing_programs p WHERE p.id = t.id) AS program,
      json_extract(s.stats_json, '$.perf.battery_Wh') AS capacity FROM things t LEFT JOIN design_stats s ON s.design_id = t.design_id
      WHERE t.owner_id = ? AND json_extract(t.json, '$.kind') = 'machine'`).all(founder)
      .map((r) => { const t = JSON.parse(r.json); return [r.id, { pos: t.state.pos.join(), wh: t.state.battery_Wh, seq: t.plan_seq, reason: t.reason, program: Boolean(r.program), capacity: r.capacity }]; }));
  } finally { db.close(); }
};
const a = read();
console.log(`${a.size} FOUNDER machines; waiting ${minutes} minutes`);
await sleep(Number(minutes) * 60000);
const b = read();
const team = (id) => id.replace(/^season0-/, '').replace(/-machine-/, ' ').replace(/-\d+$/, '');
const teams = {}, reasons = {}, low = [];
let changed = 0, standing = 0;
for (const [id, now] of b) {
  const was = a.get(id), k = team(id);
  teams[k] ??= { machines: 0, changed: 0 };
  teams[k].machines++;
  if (was && (was.pos !== now.pos || was.seq !== now.seq || was.wh !== now.wh)) { changed++; teams[k].changed++; }
  if (now.reason) reasons[now.reason] = (reasons[now.reason] ?? 0) + 1;
  else if (!now.program) standing++;
  if (now.capacity && now.wh / now.capacity < 0.06) low.push(id);
}
console.log(`changed in ${minutes} minutes: ${changed} of ${b.size}; stopped: ${JSON.stringify(reasons)}; no program, standing by: ${standing}; under 6% battery: ${low.length ? low.join(', ') : 'none'}`);
for (const [k, v] of Object.entries(teams).sort()) console.log(`   ${k.padEnd(26)} ${v.changed} of ${v.machines} changed`);
