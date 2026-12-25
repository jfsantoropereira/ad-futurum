// The engine gives one world however its clock is stepped, stopped or killed.
// (Files of their own, so that they run beside world-engine.test.js.)
import assert from 'node:assert/strict';
import test from 'node:test';
import { digest, EPOCH, sameDigest } from './world-fixture.js';
import { END, random, run } from './world-scenario.js';

test('one step, small steps, random steps, restarts and reads give the same events, things, ground and meter totals', { timeout: 120000 }, async (t) => {
  const kinds = new Set();
  const reference = await run(t, (h) => h.at(END), undefined, kinds);
  const expected = digest(reference.dir);
  for (const kind of ['drive', 'dig', 'dump', 'charge', 'transfer', 'load', 'cycle', 'waiting']) assert.ok(kinds.has(kind), 'the scenario exercises ' + kind);
  const rnd = random(12345);
  const variants = {
    '1 s steps': async (h) => { for (let at = EPOCH; at < END; at += 1000) await h.at(at); await h.at(END); },
    'random steps, with reads after each': async (h, { ids }) => {
      let at = EPOCH;
      while (at < END) {
        await h.at(at = Math.min(END, at + 1 + Math.floor(rnd() * 9000)));
        for (const id of ids) h.world.get(id);
        h.world.snapshot('jezero', true);
        h.world.scan('jezero', [6, 0], 9, 1);
        h.world.tiles('jezero', [6, 0], 3);
      }
    },
    'random steps with restarts': async (h) => {
      let at = EPOCH;
      while (at < END) {
        await h.at(at = Math.min(END, at + 1 + Math.floor(rnd() * 50000)));
        h.close();
        await h.open();
      }
    },
    'a 59 s outage': async (h) => { await h.at(EPOCH + 400000); h.close(); await h.open(EPOCH + 459000); await h.at(END); },
  };
  for (const [name, stepper] of Object.entries(variants)) sameDigest(expected, digest((await run(t, stepper)).dir), name);
  // Accounts and things made in the opposite order: the same world, numbered differently.
  sameDigest(digest(reference.dir, { loose: true }), digest((await run(t, (h) => h.at(END), { reverse: true })).dir, { loose: true }), 'reversed order');
});

test('an outage over a minute pauses every machine the same way however the server comes back', { timeout: 120000 }, async (t) => {
  const down = EPOCH + 400000, up = down + 61000;
  const runs = {
    'one step before and after': async (h) => { await h.at(down); h.close(); await h.open(up); await h.at(END); },
    '1 s steps before and after': async (h) => {
      for (let at = EPOCH; at <= down; at += 1000) await h.at(at);
      h.close();
      await h.open(up);
      for (let at = up; at < END; at += 1000) await h.at(at);
      await h.at(END);
    },
    'restarted again while resuming': async (h) => { await h.at(down); h.close(); await h.open(up); await h.at(up + 5000); h.close(); await h.open(); await h.at(END); },
  };
  let expected;
  for (const [name, stepper] of Object.entries(runs)) {
    const result = digest((await run(t, stepper)).dir);
    if (!expected) {
      expected = result;
      assert.ok(result.events.some((row) => row.includes('link_down')), 'machines were paused');
    } else sameDigest(expected, result, name);
  }
});
