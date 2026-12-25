import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { digest, EPOCH, harness, sameDigest } from './world-fixture.js';
import { random, run, scenario } from './world-scenario.js';

test('SIGKILL at random moments leaves the same events, things, ground and meter totals as an unbroken run', { timeout: 120000 }, async (t) => {
  const end = EPOCH + 600000;
  const reference = await run(t, (h) => h.at(end));
  const expected = digest(reference.dir);
  const seed = Number(process.env.ADF_KILL_SEED ?? Date.now() % 100000);
  t.diagnostic('SIGKILL seed ' + seed);
  const rnd = random(seed);
  const child = fileURLToPath(new URL('./world-child.mjs', import.meta.url));
  for (let trial = 0; trial < 3; trial++) {
    const h = await harness(t, { withMeter: true });
    scenario(h);
    h.close();
    let last = EPOCH;
    const clocks = [];
    for (let k = 0; k < 6 && last < end - 60000; k++) {
      const proc = spawn(process.execPath, [child, h.dir, String(last + 500), String(end - 61000), '--announce'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const exited = once(proc, 'exit');
      // From its first step on, so that every kill meets a world that is writing.
      assert.match(String((await Promise.race([once(proc.stdout, 'data'), exited]))[0]), /stepping/);
      await new Promise((resolve) => setTimeout(resolve, rnd() * 250));
      proc.kill('SIGKILL');
      await exited;
      const db = new DatabaseSync(path.join(h.dir, 'adf.db'), { readOnly: true });
      last = Math.min(end, db.prepare('SELECT time FROM world_runtime').get()?.time ?? last);
      db.close();
      clocks.push(last - EPOCH);
    }
    // Come back within a minute of the last durable moment, so nothing is paused.
    await h.open(Math.min(end, last + 1000));
    await h.at(end);
    h.close();
    sameDigest(expected, digest(h.dir), 'seed ' + seed + ', trial ' + (trial + 1) + ', durable clocks ' + clocks.join(', ') + ' ms');
  }
});
