// Recompute the newest hourly backup without changing its stored rows.
// Optionally pass an older adf-*.db to rerun a specific rehearsal.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { computeDesign, DESIGN_STATS_VERSION } from '../../shared/design.js';

const backups = (process.env.ADF_BACKUPS || 'backups/hourly');
const latest = () => readdirSync(backups).filter((name) => /^adf-\d{8}T\d{4}Z\.db$/.test(name)).sort().at(-1);
const input = process.argv[2];
const newest = input ? undefined : latest();
if (!input && !newest) throw new Error(`No hourly adf backup in ${backups}`);
const source = input ? resolve(input) : join(backups, newest);
const data = fileURLToPath(new URL('../../data/', import.meta.url));
mkdirSync(data, { recursive: true });
const copy = join(mkdtempSync(join(data, 'design-rehearse-')), 'adf.db');
copyFileSync(source, copy);
const db = new DatabaseSync(copy, { readOnly: true });

function diff(before, after) {
  if (before === after) return;
  if (typeof before === 'number' && typeof after === 'number') {
    const delta = after - before;
    if (Math.abs(delta) <= 1e-12 * Math.max(1, Math.abs(before), Math.abs(after))) return;
    return { before, after, delta };
  }
  if (before && after && typeof before === 'object' && typeof after === 'object') {
    const changes = Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])]
      .map((key) => [key, diff(before[key], after[key])]).filter(([, change]) => change !== undefined));
    return Object.keys(changes).length ? changes : undefined;
  }
  return { before: before ?? null, after: after ?? null };
}

const cargoSize = (stats) => (stats?.states?.stowed ?? stats)?.bbox?.size;
const report = {
  source, copy, stats_version: DESIGN_STATS_VERSION, baseline_versions: {},
  designs: 0, previously_invalid: 0, stopped_validating: 0, references_to_newly_invalid: { in_holds: 0, on_mars: 0 },
  changed: { mass: 0, make_energy: 0, packed_size: 0, center_of_mass: 0, performance: 0, added_warnings: 0 },
  entries: [],
};
try {
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  if (integrity !== 'ok') throw new Error(`Backup copy failed integrity check: ${integrity}`);
  const rows = db.prepare(`SELECT d.id, d.json, s.version, s.stats_json,
    EXISTS (SELECT 1 FROM seed_designs seed WHERE seed.design_id = d.id) AS seeded,
    EXISTS (SELECT 1 FROM design_owners o WHERE o.design_id = d.id AND o.active = 1 AND o.published = 1) AS published,
    COALESCE((SELECT SUM(c.qty) FROM ship_cargo c WHERE c.design_id = d.id), 0) AS in_holds,
    (SELECT count(*) FROM things t WHERE t.design_id = d.id) AS on_mars,
    (SELECT count(*) FROM placements p WHERE p.design_id = d.id) AS placements
    FROM designs d LEFT JOIN design_stats s ON s.design_id = d.id ORDER BY d.id`).all();
  report.designs = rows.length;
  report.published = rows.filter((row) => row.published).length;
  report.seeded = rows.filter((row) => row.seeded).length;
  for (const row of rows) {
    const design = JSON.parse(row.json);
    const before = row.stats_json ? JSON.parse(row.stats_json) : null;
    const after = computeDesign(design);
    const version = row.version ?? 'missing';
    report.baseline_versions[version] = (report.baseline_versions[version] ?? 0) + 1;
    if (before && !before.ok) report.previously_invalid++;
    if (before?.ok && !after.ok) {
      report.stopped_validating++;
      report.references_to_newly_invalid.in_holds += row.in_holds;
      report.references_to_newly_invalid.on_mars += row.on_mars;
    }
    const entry = {
      id: row.id, name: design.name, seeded: Boolean(row.seeded), published: Boolean(row.published),
      in_holds: row.in_holds, on_mars: row.on_mars, placements: row.placements,
      valid_before: before?.ok ?? null, valid_after: after.ok,
      ...(!after.ok && { errors: after.errors }),
    };
    if (before?.ok && after.ok) {
      const changes = {
        mass: diff(before.mass_kg, after.mass_kg),
        make_energy: diff(before.cost_J, after.cost_J),
        packed_size: diff(cargoSize(before), cargoSize(after)),
        center_of_mass: diff(before.com, after.com),
        performance: diff(before.perf, after.perf),
      };
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) continue;
        entry[key] = value;
        report.changed[key]++;
      }
    }
    const warnings = after.warnings.filter((warning) => !before?.warnings?.includes(warning));
    if (warnings.length) {
      entry.added_warnings = warnings;
      report.changed.added_warnings++;
    }
    report.entries.push(entry);
  }
} finally {
  db.close();
}
console.log(JSON.stringify(report, null, 2));
