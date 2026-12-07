// Upgrade from the live code to this tree, roll back, and roll forward again,
// on a copy of the newest hourly backup. Reads the live folder, writes only
// under the directory given.
//
//   node tools/harden/rehearse2.mjs <work dir on persistent disk> [port]
//
// The live code first makes the player state an upgrade must carry (accounts
// under names the new filter reserves, an agent key, a draft, a published
// design, a design its author deleted while another ship carried it). Then the
// candidate starts on the same file, then the live code again, then the candidate.
import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer as candidate } from '../../server/index.js';

const LIVE = process.env.ADF_LIVE ?? '/srv/workspaces/personal/scratch/2026-11-25-new-project-idea-let-s-5d41ed0a';
const { startServer: previous } = await import(path.join(LIVE, 'server/index.js'));
const backups = '/home/admin/adf-backups/hourly';
const work = path.resolve(process.argv[2] ?? '');
assert.ok(process.argv[2] && !work.startsWith('/tmp'), 'give a work directory off /tmp');
const port = Number(process.argv[3] ?? 4481), origin = 'http://127.0.0.1:' + port;
const dataDir = path.join(work, 'data'), dataFile = path.join(dataDir, 'adf.db');
await rm(dataDir, { recursive: true, force: true });
await mkdir(dataDir, { recursive: true });
const files = await Promise.all((await readdir(backups)).filter((name) => name.endsWith('.db'))
  .map(async (name) => ({ name, time: (await stat(path.join(backups, name))).mtimeMs })));
const newest = files.sort((a, b) => b.time - a.time)[0].name;
await copyFile(path.join(backups, newest), dataFile);

const kept = ['players', 'agent_keys', 'ships', 'ship_cargo', 'designs'];
const more = ['sessions', 'identities', 'identity_grants', 'manifest', 'design_stats'];
function inspect(tables = [...kept, ...more]) {
  const db = new DatabaseSync(dataFile, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    return Object.fromEntries(tables.map((name) => [name, db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()]));
  } finally { db.close(); }
}
const counts = (rows) => Object.fromEntries(Object.entries(rows).map(([name, list]) => [name, list.length]));
const query = (sql, ...args) => {
  const db = new DatabaseSync(dataFile, { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
async function request(route, { token, body, method = body === undefined ? 'GET' : 'POST', status = 200 } = {}) {
  const headers = { ...(token && { Authorization: 'Bearer ' + token }), ...(body !== undefined && { 'Content-Type': 'application/json' }) };
  const res = await fetch(origin + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(35000) });
  const type = res.headers.get('content-type') ?? '';
  const answer = res.status === 204 ? undefined : type.includes('image/png') ? Buffer.from(await res.arrayBuffer()) : await res.json().catch(() => null);
  assert.equal(res.status, status, `${method} ${route} answered ${res.status} ${JSON.stringify(answer)?.slice(0, 120)}`);
  return answer;
}
const say = (...words) => console.log(...words);
const box = (name, width) => ({ name, parts: [{ type: 'box', material: 'aluminum', size: [width, 0.2, 0.5] }] });
const opts = { dataDir, port, publicUrl: origin };
const admin = 'rehearsal-only-admin-key';
const password = 'only for the rehearsal';
let server;
const stop = async () => { await server?.close(); server = null; };

try {
  const original = inspect();
  say('backup', newest, JSON.stringify(counts(original)));

  // --- the live code, on the copy -------------------------------------------------
  server = await previous({ ...opts, dev: false });
  assert.deepEqual(inspect(), original, 'the live code starts on its own backup without changing a row');
  const signup = (name) => request('/api/auth/signup', { body: { name, password }, status: 201 });
  const owner = await signup('Space Cadet'), buyer = await signup('Leon'), mod = await signup('Moderator'), third = await signup('Third Pilot');
  const key = (await request('/api/auth/keys', { token: owner.token, body: {}, status: 201 })).secret;
  const save = async (who, design) => (await request('/api/designs', { token: who.token, body: { design } })).id;
  const draft = await save(owner, { ...box('Older Draft', 1), notes: 'a field the live code accepts' });
  const shown = await save(owner, box('Past Build', 1.1));
  const gone = await save(owner, box('Later Deleted', 1.2));
  for (const id of [shown, gone]) await request(`/api/designs/${id}/publish`, { token: owner.token, body: {} });
  for (const id of [shown, gone]) await request('/api/manifest/items', { token: buyer.token, body: { design_id: id, add: 1 } });
  await request('/api/manifest/items', { token: owner.token, body: { design_id: draft, add: 2 } });
  await request('/api/designs/' + gone, { token: owner.token, method: 'DELETE', status: 204 });
  const founderDesign = (await request('/api/designs?published=1&limit=100')).designs.find((row) => row.owner.name === 'FOUNDER').id;
  await request('/api/manifest/items', { token: buyer.token, body: { design_id: founderDesign, add: 1 } });
  const retired = query("SELECT design_id id FROM seed_designs WHERE instr(file, '@') > 0").map(({ id }) => id);
  const liveLoads = [];
  for (const id of retired) liveLoads.push((await fetch(origin + '/api/manifest/items', { method: 'POST', headers: { Authorization: 'Bearer ' + third.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ design_id: id, add: 1 }) })).status);
  await stop();
  // A ship that took a founder design on board before the design was retired: the row a live ship would have.
  {
    const db = new DatabaseSync(dataFile);
    const ship = db.prepare('SELECT s.id FROM ships s JOIN players p ON p.id = s.account_id WHERE p.name = ?').get('Leon').id;
    db.prepare('INSERT INTO ship_cargo (ship_id, design_id, slot, qty) VALUES (?, ?, -1, 1)').run(ship, retired[0]);
    db.close();
  }
  const before = inspect();
  say('live code: four accounts, a key, a draft, a published design, a deleted one still on a ship; retired founder designs', retired.length,
    'loaded anew on live:', JSON.stringify(liveLoads));
  const withdrawnRow = query('SELECT active, published FROM design_owners WHERE design_id = ?', gone)[0];
  say('  the deleted design\'s owner row as live leaves it:', JSON.stringify(withdrawnRow));

  // --- upgrade ---------------------------------------------------------------------
  const env = { ...process.env, ADF_ADMIN_KEY: admin };
  server = await candidate({ ...opts, dev: true, env });
  const after = inspect();
  for (const table of [...kept, ...more]) assert.deepEqual(after[table], before[table], table + ' changed on upgrade');
  say('UPGRADE: rows unchanged before any write:', JSON.stringify(counts(after)));
  // Old credentials, and names the new filter reserves or once refused.
  for (const who of [owner, buyer, mod, third]) assert.equal((await request('/api/me', { token: who.token })).player.id, who.player.id);
  assert.equal((await request('/api/me', { token: key })).player.name, 'Space Cadet');
  for (const name of ['Space Cadet', 'Leon', 'Moderator']) await request('/api/auth/signin', { body: { name, password } });
  assert.equal((await request('/api/auth/signup', { body: { name: 'Support', password }, status: 409 })).error, 'name_reserved');
  // Every design readable by its owner; founder designs (listed and retired) by anyone.
  const owners = query(`SELECT o.design_id id, o.active, o.published, p.name FROM design_owners o JOIN players p ON p.id = o.owner_id`);
  const tokens = { 'Space Cadet': owner.token, Leon: buyer.token, Moderator: mod.token, 'Third Pilot': third.token };
  let readable = 0;
  for (const row of owners) {
    assert.ok(row.name === 'FOUNDER' || tokens[row.name], 'no credential for ' + row.name);
    const record = await request('/api/designs/' + row.id, { token: tokens[row.name] });
    assert.deepEqual(record.design, JSON.parse(query('SELECT json FROM designs WHERE id = ?', row.id)[0].json));
    readable++;
  }
  say('  every design read by its owner (founder designs by anyone):', readable, 'of', owners.length, 'owner rows,', before.designs.length, 'designs');
  // Item 5. Retired founder designs: read by id, not listed, not loaded anew, kept by the ship that holds one.
  const listed = new Set((await request('/api/designs?limit=100')).designs.map(({ id }) => id));
  const anew = [];
  for (const id of retired) {
    assert.equal((await request('/api/designs/' + id)).owner.name, 'FOUNDER');
    assert.ok(!listed.has(id));
    anew.push((await fetch(origin + '/api/manifest/items', { method: 'POST', headers: { Authorization: 'Bearer ' + third.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ design_id: id, add: 1 }) })).status);
  }
  assert.deepEqual(anew, retired.map(() => 404));
  const held = await request('/api/manifest/items', { token: buyer.token, body: { design_id: retired[0], add: 1 } });
  assert.equal(held.items.find((item) => item.design_id === retired[0]).qty, 2);
  await request('/api/manifest/items', { token: buyer.token, body: { design_id: retired[0], add: -1 } });
  say('  retired founder designs:', retired.length, 'read by id; listed 0; loaded anew', JSON.stringify(anew), '(live code:', JSON.stringify(liveLoads) + '); the ship that holds one adds and removes copies');
  // A withdrawn design is not public; the cargo that holds it keeps it.
  await request('/api/designs/' + gone, { status: 404 });
  await request('/api/designs/' + gone, { token: third.token, status: 404 });
  await request('/api/manifest/items', { token: third.token, body: { design_id: gone, add: 1 }, status: 404 });
  const cargo = await request('/api/manifest', { token: buyer.token });
  assert.deepEqual(cargo.items.map((item) => item.design_id).sort(), [shown, gone, founderDesign, retired[0]].sort());
  assert.equal(cargo.fits, true);
  // Drafts are private; the published one is public.
  await request('/api/designs/' + draft, { status: 404 });
  await request('/api/designs/' + draft, { token: buyer.token, status: 404 });
  assert.equal((await request('/api/designs/' + draft, { token: owner.token })).design.notes, 'a field the live code accepts');
  await request('/api/designs/' + shown);
  say('  withdrawn design: 404 for a visitor and another player, not loadable anew, still on the ship that held it; draft private; published design public');
  // The old key over MCP: a save with its pictures.
  const client = new Client({ name: 'rehearsal', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { Authorization: 'Bearer ' + key } } }));
  const saved = await client.callTool({ name: 'design_save', arguments: { design: box('Candidate Build', 1.3) } });
  assert.ok(!saved.isError, saved.content[0].text);
  const pictures = saved.content.filter(({ type }) => type === 'image').length;
  await client.close();
  const candidateId = saved.structuredContent.id;
  say('  old agent key over MCP: saved', candidateId, 'with', pictures, 'pictures', JSON.stringify(saved.structuredContent.previews));
  // Moderation: hide, the hold on the owner, suspend.
  await request(`/api/admin/designs/${shown}/hide`, { token: admin, method: 'POST', status: 204 });
  await request('/api/designs/' + shown, { status: 404 });
  const again = await save(owner, box('Past Build', 1.1001));
  assert.equal((await request(`/api/designs/${again}/publish`, { token: owner.token, body: {}, status: 403 })).error, 'publish_held');
  await request(`/api/admin/accounts/${mod.player.id}/suspend`, { token: admin, method: 'POST', status: 204 });
  await request('/api/auth/signin', { body: { name: 'Moderator', password }, status: 401 });
  const stats = await request('/api/admin/stats', { token: admin });
  say('  moderation: hidden design 404, its owner\'s changed copy cannot be published (publish_held), suspended account cannot sign in; storage', JSON.stringify(stats.storage));
  await stop();

  // --- rollback ----------------------------------------------------------------------
  const upgraded = inspect();
  server = await previous({ ...opts, dev: false });
  const rolled = inspect();
  for (const table of [...kept, ...more]) assert.deepEqual(rolled[table], upgraded[table], table + ' changed on rollback');
  say('ROLLBACK: the live code starts on the upgraded file; rows unchanged:', JSON.stringify(counts(rolled)));
  assert.equal((await request('/api/designs/' + candidateId, { token: key })).design.name, 'Candidate Build');
  assert.ok((await request('/api/manifest', { token: buyer.token })).items.length === 4);
  const lost = {
    draft_public_again: (await fetch(origin + '/api/designs/' + draft)).status,
    hidden_design_public_again: (await fetch(origin + '/api/designs/' + shown)).status,
    held_owner_publishes: (await fetch(origin + `/api/designs/${again}/publish`, { method: 'POST', headers: { Authorization: 'Bearer ' + owner.token } })).status,
    suspended_account_signs_in: (await fetch(origin + '/api/auth/signin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Moderator', password }) })).status,
    reserved_name_accepted: (await fetch(origin + '/api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Support', password }) })).status,
  };
  say('  what rolling back gives up (HTTP status on the old code):', JSON.stringify(lost));
  await stop();

  // --- forward again -------------------------------------------------------------------
  const back = inspect();
  server = await candidate({ ...opts, dev: true, env });
  const forward = inspect();
  for (const table of [...kept, ...more]) assert.deepEqual(forward[table], back[table], table + ' changed on the second upgrade');
  await request('/api/designs/' + shown, { status: 404 });
  await request('/api/designs/' + draft, { status: 404 });
  await request('/api/auth/signin', { body: { name: 'Moderator', password }, status: 401 });
  const unpublished = await request(`/api/designs/${again}/unpublish`, { token: owner.token, body: {} });
  assert.equal(unpublished.published, false);
  assert.equal((await request(`/api/designs/${again}/publish`, { token: owner.token, body: {}, status: 403 })).error, 'publish_held');
  say('FORWARD AGAIN: rows unchanged; the hide, the hold and the suspension made before the rollback are in force again;',
    'what was published during the rollback stays as the old code left it until its owner or a moderator acts');
  say('ok');
} finally {
  await stop();
  await rm(dataDir, { recursive: true, force: true });
}
