import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { STARSHIP } from '../../shared/constants.js';
import { packLoad } from '../../shared/packer.js';
import { startServer } from '../../server/index.js';

const backups = (process.env.ADF_BACKUPS || 'backups/hourly');
const files = await Promise.all((await readdir(backups)).filter((name) => name.endsWith('.db'))
  .map(async (name) => ({ name, time: (await stat(path.join(backups, name))).mtimeMs })));
assert.ok(files.length, 'No hourly backup found');
const newest = files.sort((a, b) => b.time - a.time)[0].name;
const dir = await mkdtemp(fileURLToPath(new URL('./.rehearsal-', import.meta.url)));
const dbPath = path.join(dir, 'adf.db');
const tables = ['players', 'agent_keys', 'ships', 'ship_cargo', 'designs'];
function inspect() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const counts = Object.fromEntries(tables.map((table) => [table, db.prepare('SELECT count(*) n FROM ' + table).get().n]));
    const designs = db.prepare('SELECT id, json FROM designs ORDER BY id').all();
    const summary = db.prepare('SELECT summary_json FROM design_stats WHERE design_id = ?');
    const packing = designs.map(({ id }) => {
      const { cargo, name, mass_kg, cost_J } = JSON.parse(summary.get(id).summary_json);
      assert.ok(cargo, 'Missing packing geometry for ' + id);
      return packLoad([{ ...cargo, design_id: id, name, mass_kg, cost_J, qty: 1 }], STARSHIP);
    });
    const owners = db.prepare(`SELECT d.id, o.active, p.id owner, p.name callsign FROM designs d
      JOIN design_owners o ON d.id = o.design_id JOIN players p ON p.id = o.owner_id ORDER BY d.id, p.id`).all();
    return { counts, designs, packing, owners };
  } finally { db.close(); }
}

let server, browser;
try {
  await copyFile(path.join(backups, newest), dbPath);
  const before = inspect();
  for (let i = 1; i <= 2; i++) {
    server = await startServer({ port: 4481, dataDir: dir, dev: i === 2 });
    assert.deepEqual(inspect(), before);
    console.log(JSON.stringify({ backup: newest, start: i, counts: before.counts }));
    if (i === 1) await server.close();
  }
  const origin = 'http://127.0.0.1:4481';
  const read = async (route) => {
    const res = await fetch(origin + route);
    assert.equal(res.status, 200, route);
    return res.json();
  };
  const listed = new Set((await read('/api/designs?limit=100')).designs.map(({ id }) => id));
  const expected = new Set(before.owners.filter((row) => row.active).map(({ id }) => id));
  assert.deepEqual(listed, expected);
  // This hourly backup contains only founder designs. They use the public path.
  assert.ok(before.owners.every((row) => row.callsign === 'FOUNDER'));
  for (const { id, json } of before.designs) {
    const record = await read('/api/designs/' + id);
    assert.deepEqual(record.design, JSON.parse(json), id);
    assert.equal(record.stats.ok, true, id);
  }
  browser = await chromium.launch({ env: { ...process.env, TMPDIR: dir }, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-webgl'] });
  const page = await browser.newPage({ viewport: { width: 320, height: 240 } });
  for (const { id } of before.designs) {
    await page.goto(origin + '/render.html?id=' + id, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ready === true);
    assert.equal(await page.evaluate(() => window.__error), undefined, id);
  }
  const failures = before.packing.flatMap((result) => result.failures);
  console.log(JSON.stringify({ readable: before.designs.length, rendered: before.designs.length,
    listed: listed.size, retired: before.designs.length - listed.size,
    packingEvaluated: before.packing.length, fits: before.packing.length - failures.length, failures }));
} finally {
  await browser?.close();
  await server?.close();
  await rm(dir, { recursive: true });
}
