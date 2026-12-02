// The render queue at its line limit, with a stand-in renderer (75 ms a picture, two at a time):
// 1,100 accounts made at 20 addresses keep asking for pictures nobody has drawn (each account a new
// one every four seconds), which is more accounts than there are lines. An honest account at an
// address of its own then saves five times: two pictures each, asked for as an agent's design_save
// asks (waiting up to 6 s), then again as told until both have come.
//
//   TREE=<tree> node tools/harden/render-groups.mjs <scratch dir off /tmp>
//
// The queue is the module itself (server/previews.js of TREE, this tree by default).
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';

const tree = process.env.TREE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { makePreviews, RENDER } = await import(path.join(tree, 'server/previews.js'));
const dir = path.join(path.resolve(process.argv[2]), 'render-groups-' + process.pid);
mkdirSync(dir, { recursive: true });
const previews = makePreviews(dir, () => 'http://unused', { draw: async () => { await pause(75); return Buffer.alloc(200, 1); } });
await previews.ready;
const options = { view: 'iso', w: 640, h: 480 }, hex = (n) => n.toString(16).padStart(12, '0');
const ACCOUNTS = 1100, ADDRESSES = 20;
let next = 1, stop = false;
const crowd = Array.from({ length: ACCOUNTS }, async (_, a) => {
  await pause(Math.random() * 4000);
  while (!stop) {
    previews.get(hex(next++), options, '{}', { who: 'player:crowd' + a, group: '203.0.113.' + a % ADDRESSES, anonymous: false, wait_ms: 0 }).catch(() => {});
    await pause(4000);
  }
});
await pause(6000);
console.log(`${ACCOUNTS} accounts at ${ADDRESSES} addresses asking; limits ${JSON.stringify(RENDER)}`);
console.log('queue:', JSON.stringify(previews.stats()));
const honest = { who: 'player:honest', group: '198.51.100.1', anonymous: false };
for (let save = 0; save < 5; save++) {
  const ids = [hex(0xa00000000000 + save * 2), hex(0xa00000000000 + save * 2 + 1)], started = Date.now();
  const first = await Promise.all(ids.map((id) => previews.get(id, options, '{}', { ...honest, wait_ms: 6000 })));
  const said = first.map((r) => r.png ? 'picture' : r.dropped ? 'not queued' : 'rendering').join(', ');
  let asks = 1, got = first.filter((r) => r.png).length;
  while (got < 2 && Date.now() - started < 90000) {
    await pause(2000);
    asks++;
    got = (await Promise.all(ids.map((id) => previews.get(id, options, '{}', { ...honest, wait_ms: 6000 })))).filter((r) => r.png).length;
  }
  console.log(`honest save ${save}: with the save: ${said}; both pictures after ${((Date.now() - started) / 1000).toFixed(1)} s and ${asks} ask(s)` + (got < 2 ? ' (NOT in 90 s)' : ''));
  await pause(3000);
}
console.log('queue at the end:', JSON.stringify(previews.stats()));
stop = true;
await previews.close();
await Promise.all(crowd);
rmSync(dir, { recursive: true, force: true });
process.exit(0);
