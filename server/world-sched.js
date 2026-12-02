// Whose machine is planned next, and how much planning anyone may use.
//
// Work is counted in units: one slice of a forecast or a route search, plus a
// fixed charge for each plan written. The deadline gates queue admission.
//
// - Every owner has a pool that refills at `owner_rate` units a second for each
//   ship landed and holds `owner_burst_s` seconds of it. Planning is paid for
//   afterwards; an owner whose pool is overdrawn waits until it has refilled.
// - Every machine has its own smaller pool, so one machine's searches use at
//   most `machine_share` of a one-ship pool.
// - A due job is `eligible` once both pools allow it. Replaying a logical clock
//   (tests, catch-up) runs eligible jobs in strict time order, which makes the
//   result independent of how time was stepped. The live scheduler instead
//   serves eligible owners by least service received (start-time fair
//   queueing, weighted by ships), a slice at a time, so an owner with little
//   to do is never queued behind owners with a lot.
import { Heap } from '../shared/sim/heap.js';

export const BUDGET = {
  owner_rate: 60,
  owner_burst_s: 60,
  machine_share: 0.25,
  machine_burst_s: 60,
  // Charged per plan written, on top of the slices it took to make.
  plan_units: 2,
  command_units: 60,
  // Work inside a slice is counted (nodes of ground worked out, strides of a
  // route walked) and billed at this many counts a unit: about 0.1 ms of CPU.
  work_per_unit: 10000,
  // FOUNDER's pool counts as this many ships.
  founder_ships: 16,
  // Live scheduler: units and CPU time one turn may spend, in total and on one site.
  turn_units: 600,
  site_share: 0.75,
  // Stop starting new work once this much wall time has elapsed.
  turn_ms: 6,
  // What one owner gets before the next owner is served: this many slices, or
  // the first slice that ends after this much CPU time.
  quantum: 24,
  quantum_ms: 1,
  // Share of a core the live scheduler may use while it has work waiting. A
  // turn that used c ms is followed by c / duty - c ms of rest.
  duty: 0.6,
  // While an eligible job has waited longer than late_ms, the share rises to this.
  late_ms: 250,
  late_duty: 0.9,
};

const earlier = (a, b) => a.at < b.at || (a.at === b.at && (a.phase < b.phase || (a.phase === b.phase && a.id < b.id)));
const lessServed = (a, b) => a.served < b.served || (a.served === b.served && a.id < b.id);
const byTime = () => new Heap((a, b) => earlier(a.head, b.head), (o) => o.id);

export class Scheduler {
  constructor({ ships, founder, budget = BUDGET } = {}) {
    this.budget = budget;
    this.ships = ships;
    this.founder = founder;
    this.owners = new Map();
    this.chronological = byTime();
    this.waiting = byTime();
    // Keep a separate queue per site so a full site never makes selection
    // scan and reinsert its owners on every job at another site.
    this.eligible = new Map();
    this.virtual = 0;
    this.size = 0;
  }

  owner(owner, site) {
    const id = owner + ':' + site;
    let o = this.owners.get(id);
    if (!o) {
      o = { id, owner, site, tag: -Infinity, served: 0, jobs: new Heap(earlier, (job) => job.id), head: null };
      this.owners.set(id, o);
    }
    return o;
  }

  weight(owner, site) {
    return owner === this.founder ? this.budget.founder_ships : this.ships(owner, site);
  }

  // When an owner's first job may start, as the entry the heaps order by.
  place(o) {
    this.waiting.remove(o.id);
    this.eligible.get(o.site)?.remove(o.id);
    this.chronological.remove(o.id);
    const first = o.jobs.first;
    if (!first) {
      o.head = null;
      if (o.tag === -Infinity) this.owners.delete(o.id);
      return;
    }
    o.head = { at: first.free ? first.at : Math.max(first.at, o.tag), phase: first.phase, id: first.id };
    this.chronological.push(o);
    this.waiting.push(o);
  }

  /** Queue a machine. `due` is when its plan ends, `tag` when its own pool allows more. */
  push({ id, owner, site, due, phase, tag = -Infinity, free = false }) {
    const o = this.owner(owner, site);
    if (!o.jobs.index.has(id)) this.size++;
    o.jobs.push({ id, owner, site, due, phase, free, at: free ? due : Math.max(due, tag) });
    this.place(o);
  }

  remove(id, owner, site) {
    const o = this.owners.get(owner + ':' + site);
    if (!o || !o.jobs.remove(id)) return;
    this.size--;
    this.place(o);
  }

  /** When the earliest job may start. */
  next() {
    return this.chronological.first?.head.at ?? Infinity;
  }

  /** The job to run in a replay up to `until`: strict order of start time. */
  logical(until) {
    const o = this.chronological.first;
    return o && o.head.at <= until ? { ...o.jobs.first, start: o.head.at } : null;
  }

  /** The job to run now for the live scheduler, skipping sites that have had their share of the turn. */
  live(now, full, before = Infinity, deadline = Infinity, accept) {
    const ready = () => this.waiting.first?.head.at <= now && this.waiting.first.head.at < before;
    let admitted = 0;
    while (ready()) {
      if (++admitted % 32 === 0 && performance.now() >= deadline) return undefined;
      const o = this.waiting.pop();
      // An owner back from idling does not bank the time it was away.
      o.served = Math.max(o.served, this.virtual);
      let queue = this.eligible.get(o.site);
      if (!queue) this.eligible.set(o.site, queue = new Heap(lessServed, (owner) => owner.id));
      queue.push(o);
    }
    let best = null;
    for (const [site, queue] of this.eligible) {
      if (full?.(site)) continue;
      const blocked = [];
      while (queue.first && accept && !accept(queue.first.jobs.first)) {
        blocked.push(queue.pop());
        if (performance.now() >= deadline) break;
      }
      const o = queue.first;
      for (const owner of blocked) queue.push(owner);
      if (performance.now() >= deadline) return undefined;
      if (o && o.head.at < before && (!best || lessServed(o, best))) best = o;
    }
    if (!best) return null;
    this.virtual = best.served;
    return { ...best.jobs.first, start: best.head.at };
  }

  /** Record slices the live scheduler gave an owner, finished or not. */
  serve(owner, site, units) {
    const o = this.owners.get(owner + ':' + site);
    if (!o) return;
    o.served += units / Math.max(1, this.weight(owner, site));
    const queue = this.eligible.get(site);
    if (queue?.index.has(o.id)) queue.push(o);
  }

  /**
   * Pay for a finished job at time t. Returns the owner's and the machine's
   * new tags: neither may start another job before its tag.
   */
  charge(owner, site, machineTag, units, t, command = false) {
    const b = this.budget, o = this.owner(owner, site);
    const cost = command ? b.command_units : units + b.plan_units;
    const rate = b.owner_rate * Math.max(1, this.weight(owner, site));
    o.tag = Math.max(o.tag, t - b.owner_burst_s * 1000) + Math.ceil(cost * 1000 / rate);
    const share = b.owner_rate * b.machine_share;
    const tag = Math.max(machineTag ?? -Infinity, t - b.machine_burst_s * 1000) + Math.ceil(cost * 1000 / share);
    this.place(o);
    return { owner: o.tag, machine: tag };
  }

  restore(owner, site, tag) {
    const o = this.owner(owner, site);
    o.tag = tag;
    this.place(o);
  }

  tag(owner, site) {
    return this.owners.get(owner + ':' + site)?.tag ?? -Infinity;
  }
}
