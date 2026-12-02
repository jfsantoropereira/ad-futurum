import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

// Holdings and sockets ask "is this thing rented" once per row, on reads that are metered:
// the question must be answered from the asset index, never by scanning the market table.
test('the rental lookup uses the asset index', () => {
  const source = readFileSync(new URL('../econ/market-store.js', import.meta.url), 'utf8');
  const query = /rental: \(id\) => sql\(`([^`]+)`\)/.exec(source)?.[1];
  assert.ok(query, 'the rental lookup is where this test expects it');
  const db = new DatabaseSync(':memory:');
  db.exec(/CREATE TABLE IF NOT EXISTS econ_market \([^;]+;/.exec(source)[0]);
  db.exec('CREATE INDEX econ_market_asset ON econ_market(asset_kind, asset_id)');
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all('thing-1').map((row) => row.detail).join(' | ');
  assert.match(plan, /USING INDEX econ_market_asset/, plan);
});
