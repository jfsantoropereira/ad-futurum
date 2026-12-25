// A world left running for the SIGKILL test: steps its clock in a loop until it is killed.
import { readFileSync, writeSync } from 'node:fs';
import { closedCut, deadlineRows, deliveryOffer, flat, openMeteredStore } from './world-fixture.js';
import { makeWorld } from '../world.js';
import { BUDGET } from '../world-sched.js';

const [dir, start, until] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
let t = start;
const midMeter = process.argv.includes('--mid-meter'), midDelivery = process.argv.includes('--mid-delivery');
const midBuild = process.argv.includes('--mid-build');
const livePlan = process.argv.includes('--live-plan');
const afterTransfer = process.argv.includes('--after-transfer');
const { store, meter, connection } = openMeteredStore(dir, (_rows, _charges, deliveries) => {
  if (!midMeter && !(midDelivery && deliveries.length) && !(midBuild && _rows.some((row) => row.kind === 'build'))) return;
  writeSync(1, midBuild ? 'in build transaction\n' : midDelivery ? 'in delivery transaction\n' : 'in meter transaction\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
const deadlines = process.argv.includes('--mid-deadline') && deadlineRows(connection);
const timers = deadlines ? {
  next: (skip) => deadlines.next(skip),
  fire(id, time) {
    const data = deadlines.fire(id, time);
    world.setOwner(data.thing, store.player(data.owner), time);
    writeSync(1, 'in deadline transaction\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
} : undefined;
const midEscape = process.argv.includes('--mid-escape'), provider = midEscape ? closedCut : flat;
const world = await makeWorld(store, new Map([['jezero', provider], ['korolev', provider]]), { mode: 'open', auto: livePlan, now: () => t,
  devPlacement: true, areas: new Map(), meter, timers, ...(midDelivery && { delivery: () => deliveryOffer }),
  // Commit the settlement in its own turn, ahead of the peer's next forecast.
  ...(afterTransfer && { budget: { ...BUDGET, turn_ms: 0 } }) });
if (afterTransfer) {
  let settled = false;
  const event = store.stage.event;
  store.stage.event = (site, time, view, id) => {
    const seq = event.call(store.stage, site, time, view, id);
    if (id === 'hauler' && view.things.some(({ id, plan }) => id === 'loader' && !plan.length)) settled = true;
    return seq;
  };
  const transaction = store.stageTransaction;
  store.stageTransaction = (work) => {
    const result = transaction.call(store, work);
    if (settled) {
      writeSync(1, 'transfer committed\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return result;
  };
}
const landing = process.argv.indexOf('--mid-landing');
if (landing !== -1) {
  const write = store.stage.writeThing;
  store.stage.writeThing = (...args) => {
    write(...args);
    writeSync(1, 'in landing transaction\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  world.landShips(JSON.parse(readFileSync(process.argv[landing + 1], 'utf8')));
}
const recordedLanding = process.argv.indexOf('--land-and-kill');
if (recordedLanding !== -1) {
  const plan = JSON.parse(readFileSync(process.argv[recordedLanding + 1], 'utf8'));
  world.landShips({ ...plan, record: ({ landed }) => {
    store.recordShips(plan.time, plan.landings.filter(({ ship_id }) => landed.includes(ship_id)));
  } });
  writeSync(1, 'landing committed\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (process.argv.includes('--mid-reroute')) {
  const write = store.stage.writeThing;
  store.stage.writeThing = (thing, ...args) => {
    write(thing, ...args);
    if (!thing.routeCut) return;
    writeSync(1, 'in route transaction\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
}
if (midEscape) {
  const write = store.stage.logBites;
  store.stage.logBites = (site, seq, time, bites) => {
    write(site, seq, time, bites);
    if (!bites.some(({ kind }) => kind === 'grade')) return;
    writeSync(1, 'in escape transaction\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
}
if (livePlan) {
  while (world.runTurn()) { /* publish the first live plan at the supplied clock */ }
  writeSync(1, JSON.stringify({ epoch: world.epoch, start: world.get('rover').thing.plan.find(({ kind }) => kind === 'drive').t0 }) + '\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
let announce = process.argv.includes('--announce');
while (t < until) {
  t += 41;
  while (world.runTurn()) { /* keep going */ }
  store.stageTransaction(() => store.stage.runtime(t, t));
  if (announce) writeSync(1, 'stepping\n');
  announce = false;
}
// Past the point the test compares at: idle until killed.
setInterval(() => {}, 1000);
