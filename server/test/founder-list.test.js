// The founder's public list is the content as it is now, each design once,
// even on a database an older server has written: retired versions are found
// by id and never listed.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { designContent, makeDesign } from '../input.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { temp } from './world-fixture.js';

const box = (name, size = [1, 1, 1]) => ({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size, material: 'aluminum' }] });

test('the founder lists each current design once, whatever an older server left behind', async (t) => {
  const dir = await temp(t), content = path.join(dir, 'content');
  await mkdir(content);
  const put = (file, design) => writeFile(path.join(content, file), JSON.stringify(design));
  await put('a.json', box('Alpha'));
  await put('b.json', box('Bravo'));
  const store = openStore(dir, 7);
  t.after(() => store.close());
  const founder = store.ensureFounder();
  const listed = () => store.designs({ owner: founder.id, published: true, limit: 100 }).map(({ id }) => id).sort();
  seedSeason0(store, content);
  const oldA = store.seededDesign('a.json').id, oldB = store.seededDesign('b.json').id;
  assert.deepEqual(listed(), [oldA, oldB].sort());

  // The next content changes Alpha, drops Bravo and adds Charlie.
  await put('a.json', box('Alpha', [2, 1, 1]));
  await rm(path.join(content, 'b.json'));
  await put('c.json', box('Charlie'));
  seedSeason0(store, content);
  const newA = store.seededDesign('a.json').id, c = store.seededDesign('c.json').id;
  assert.notEqual(newA, oldA);
  assert.deepEqual(listed(), [newA, c].sort());
  // Retired versions still resolve by id: cargo and agents may hold them.
  assert.ok(store.design(oldA) && store.design(oldB));

  // An older server on this database seeds its own files again, listing them beside the new ones...
  store.transaction(() => {
    for (const design of [box('Alpha'), box('Bravo')]) store.putDesign(founder.id, makeDesign(design, designContent(design)), true);
  });
  assert.ok(listed().length > 2);
  // ... and the next start of this server puts the list back.
  seedSeason0(store, content);
  assert.deepEqual(listed(), [newA, c].sort());
  const names = store.designs({ owner: founder.id, published: true, limit: 100 }).map((row) => JSON.parse(row.summary_json).name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(store.design(oldA) && store.design(oldB));
});
