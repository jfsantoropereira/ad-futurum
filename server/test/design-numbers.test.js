// Design numbers must be finite, whichever way a design comes in. The requests are written as text:
// JSON can hold a number too large to read (`1e999`), which arrives as Infinity.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { computeDesign } from '../../shared/design.js';
import { makeDesign } from '../input.js';
import { fixture } from './fixture.js';
import { harness, make } from './world-fixture.js';

const text = (bulge, name = 'Path') => `{"format":"adf/1","name":"${name}","kind":"structure","links":[{"id":"base","root":true,"solids":[{"material":"steel",
  "cad":{"op":"extrude","depth":0.2,"sketch":{"kind":"path","start":[0,0],"segments":[{"to":[0.4,0]},{"type":"arc","to":[0.4,0.4],"bulge":${bulge}},{"to":[0,0.4]}]}}}]}]}`;
const message = 'links[0].solids[0].cad.sketch.segments[1].bulge: must be a finite number';

test('every way in refuses a design with a number that is not finite', async (t) => {
  const f = await fixture(t), { token } = await f.signup('Alice');
  const post = (route, body) => fetch(f.url() + route, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body });
  const { secret } = await f.json('/api/auth/keys', { method: 'POST', token, body: { label: 'agent' } }, 201);
  const call = (name, design) => fetch(f.url() + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":{"design":${design}}}}` });
  for (const bad of ['1e999', '-1e999', 'null']) {
    // Checking and saving refuse such a number before the validator sees it.
    const said = bad === 'null' ? message : 'Design numbers must be finite';
    for (const [answer, status, expected] of [
      [await post('/api/designs/validate', `{"design":${text(bad)}}`), bad === 'null' ? 200 : 400, said],
      [await post('/api/designs', `{"design":${text(bad)}}`), 400, said],
      [await post('/api/v3/designs/evaluate', `{"design":${text(bad)}}`), 400, message],
      [await call('design_validate', text(bad)), 200, said],
      [await call('design_save', text(bad)), 200, said],
      [await call('design_evaluate_v3', text(bad)), 200, message],
    ]) {
      const body = await answer.text();
      assert.equal(answer.status, status, body.slice(0, 300));
      assert.ok(body.includes(expected), body.slice(0, 300));
    }
  }
  assert.equal((await f.json('/api/designs?owner=me', { token })).designs.length, 0, 'nothing was saved');
});

test('a stored design with a number that is not finite fails its check, and the world still opens', async (t) => {
  const h = await harness(t), owner = h.founder, data = makeDesign(JSON.parse(text('0.3', 'Stored')));
  h.store.transaction(() => h.store.putDesign(owner.id, data, true));
  h.plot(owner, [0, 0]);
  const design = { id: data.id, name: 'Stored', stats: data.stats }, buggy = h.shipped('starter-buggy.json');
  h.add(make('stored', owner, design, { kind: 'placement', pos: [0, 0] }), make('rover', owner, buggy, { pos: [30, 0] }));
  // The stored text has null in place of a number.
  const kept = data.json.replace('"bulge":0.3', '"bulge":null');
  assert.notEqual(kept, data.json);
  h.close();
  const db = new DatabaseSync(h.dir + '/adf.db');
  db.prepare('UPDATE designs SET json = ? WHERE id = ?').run(kept, data.id);
  db.prepare('DELETE FROM design_stats WHERE design_id = ?').run(data.id);
  db.close();
  await h.open();
  await h.at(h.time + 60_000);
  assert.deepEqual(['stored', 'rover'].map((id) => h.world.get(id).thing.id), ['stored', 'rover']);
  const stats = computeDesign(JSON.parse(kept));
  assert.equal(stats.ok, false);
  assert.equal(stats.errors[0], message);
});
