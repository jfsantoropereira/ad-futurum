// The guide's worked delivery loop (docs/WORLD.md, program: delivery): a machine that unloads
// into another owner's bin stands on that owner's plot and must drive home before it digs again,
// and the loop ends by itself, the load tipped at home, once the order is filled or gone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateProgram } from '../../shared/sim/program.js';
import { harness, make } from './world-fixture.js';

const guide = readFileSync(new URL('../../docs/WORLD.md', import.meta.url), 'utf8');
const delivery = JSON.parse(/<!-- program: delivery -->\s*```json\n([\s\S]*?)```/.exec(guide)[1]);

/** A buyer's order that takes `loads` whole loads and is then filled. */
async function sale(t, program, loads = Infinity) {
  let bin = null;
  const h = await harness(t, { delivery: (_seller, to) => to.id === 'bin' && bin.state.load_m3 < loads * 0.3
    ? { m3: 10, tag: { kind: 'delivery', id: 1, soil: 'any', m3: 10 } } : null });
  const seller = h.player('Seller'), buyer = h.player('Buyer');
  h.plot(seller, [0, 0]);
  h.plot(buyer, [130, 0]);
  const bank = h.design('battery-bank.json');
  h.add(make('bin', buyer, h.design('feed-bin.json'), { kind: 'placement', pos: [100, 0], time: h.time }),
    make('bank', seller, bank, { kind: 'placement', pos: [-30, -30], time: h.time }),
    make('digger', seller, h.design('starter-digger.json'), { pos: [40, 0], time: h.time, program }));
  bin = { get state() { return h.world.get('bin').state; } };
  return h;
}

test('the worked delivery loop drives home after each unload and keeps selling', { timeout: 120000 }, async (t) => {
  assert.equal(validateProgram(delivery), null);
  const h = await sale(t, delivery);
  const delivered = () => h.world.get('bin').state.load_m3;
  await h.until(() => delivered() > 1, 6 * 3600000, 20000);
  assert.ok(delivered() > 1, `the bin holds ${delivered()} m³; the digger is ${h.status('digger')}`);
  assert.ok(!h.status('digger').startsWith('stopped'), h.status('digger'));
});

test('once the order is filled the loop ends: the load is tipped at home and the program is done', { timeout: 120000 }, async (t) => {
  const h = await sale(t, delivery, 2);
  await h.until(() => h.status('digger').startsWith('stopped'), 12 * 3600000, 20000);
  assert.equal(h.status('digger'), 'stopped/done');
  const digger = h.world.get('digger');
  assert.equal(digger.state.load_m3, 0, 'the last load was tipped');
  assert.ok(Math.hypot(digger.state.pos[0] - 30, digger.state.pos[1] + 20) < 15, 'at home: ' + digger.state.pos);
  const delivered = h.world.get('bin').state.load_m3;
  assert.ok(delivered >= 0.6 && delivered < 1.5, 'two loads went in: ' + delivered);
});

test('without the drive home, the next dig from the buyer\'s plot stops the program with no_entry', { timeout: 120000 }, async (t) => {
  const [loop] = structuredClone(delivery);
  loop.steps = loop.steps.filter((step) => step.kind !== 'go_to');
  const h = await sale(t, [loop]);
  await h.until(() => h.status('digger').startsWith('stopped'), 6 * 3600000, 20000);
  assert.equal(h.status('digger'), 'stopped/no_entry');
  assert.ok(h.world.get('bin').state.load_m3 > 0, 'it did deliver once');
});
