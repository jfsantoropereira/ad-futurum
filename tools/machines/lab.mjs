// A founder world on the real ground with a clock stepped by hand: the bench the
// programs in tools/base/programs.mjs were worked out on, and what check.mjs runs.
//   const lab = await openLab({ dir, start, content })
//   await lab.to(ms); lab.world; lab.status(id); lab.close()
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { openStore } from '../../server/storage.js';
import { seedSeason0 } from '../../server/season0.js';
import { loadElevation } from '../../server/elevation.js';
import { makeWorld } from '../../server/world.js';
import { loadSiteAreas, loadSiteFeeds } from '../../server/world-land.js';
import { SITES } from '../../server/input.js';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
let providers;

export async function openLab({ dir = mkdtempSync(path.join(tmpdir(), 'adf-lab-')), start = Date.UTC(2026, 10, 27, 12), content = path.join(ROOT, 'content/season0'), onTurn, quiet = false } = {}) {
  providers ??= await loadElevation(ROOT, undefined, 'founder');
  let time = start;
  const store = openStore(dir, 7);
  const warn = console.warn;
  if (quiet) console.warn = () => {};
  const seeds = seedSeason0(store, content);
  const world = await makeWorld(store, providers, { mode: 'founder', auto: false, now: () => time, seeds, onTurn,
    areas: loadSiteAreas(SITES, content), feeds: loadSiteFeeds(SITES, content), rebase: 'reset' });
  console.warn = warn;
  const lab = {
    dir, store, world, providers,
    get time() { return time; },
    async to(t) {
      if (t > time) time = t;
      while (world.runTurn()) await yieldTurn();
    },
    async run(ms, step = 5000) {
      const end = time + ms;
      while (time < end) await lab.to(Math.min(end, time + step));
    },
    machines(site) {
      const out = [];
      let after = '';
      for (;;) {
        const page = world.admin.machines(site, after);
        out.push(...page.machines);
        if (!page.after) break;
        after = page.after;
      }
      return out;
    },
    close() { world.close(); store.close(); },
  };
  return lab;
}
