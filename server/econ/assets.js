import { millijoules } from '../../shared/sim/state.js';
import { ApiError } from '../input.js';

export const heldDesign = (thing) => Boolean(thing.designHold || thing.frozen_bank || thing.reason === 'invalid_design');

export function performance(econ, thing) {
  if (heldDesign(thing)) return undefined;
  const row = econ.market.design(thing.design_id);
  return row ? JSON.parse(row.stats_json).perf : undefined;
}

export function placementBank(econ, thing) {
  return thing.kind === 'placement' && thing.deployed &&
    (thing.frozen_bank === true || thing.designHold?.bank === true || performance(econ, thing)?.battery_Wh > 0);
}

export function ownedPlot(store, owner, site, [x, z]) {
  return store.plots(owner, site).find(({ rect: [x0, z0, x1, z1] }) => x >= x0 && x <= x1 && z >= z0 && z <= z1);
}

export function checkPlotPromise(store, owner, site, item, time) {
  if (item.thing.kind !== 'placement') return;
  const plot = ownedPlot(store, owner, site, item.state.pos);
  const promise = plot && store.plotPromise(plot.id, time);
  if (promise) throw new ApiError(409, 'plot_promised', [{ plot: plot.id, kind: promise.kind, id: promise.id }]);
}

export function plotBundle(econ, stage, site, owner, plot, time, check = false) {
  const store = econ.market, parcel = store.plots(owner, site).find(({ id }) => id === plot);
  if (!parcel) return [];
  const [x0, z0, x1, z1] = parcel.rect;
  const list = [];
  for (const { id } of store.estates(owner, site)) {
    const item = stage.marketThing(id, time), [x, z] = item.state.pos;
    if (x < x0 || x > x1 || z < z0 || z > z1) continue;
    const rental = store.rental(id);
    if (item.thing.kind === 'placement' && check &&
        (rental?.lessor_id === owner || store.placementPledge(id, owner, time))) {
      throw new ApiError(409, 'placement_promised', [{ thing: id }]);
    }
    if (item.thing.owner.id !== owner || rental) continue;
    if (item.thing.kind === 'machine' && store.promised('thing', id, time)) continue;
    list.push(item);
  }
  return list;
}

// A sale, gift, rental or foreclosure uses the same physical transfer.
// The caller supplies its own price or offsetting title entry.
export function transferAssets(econ, stage, grid, { site, from, owner, items, plot, time, completing }) {
  grid.settleAssets(site, from, items.map(({ thing }) => thing), time);
  let mJ = 0;
  for (const { thing } of items) {
    const { id } = thing;
    if (plot && thing.kind === 'placement') econ.market.withdrawThing(id);
    const { state } = stage.setOwner(id, owner, time);
    if (!placementBank(econ, thing)) continue;
    mJ += millijoules(state.battery_Wh);
    econ.market.closeSocket(id);
  }
  if (plot) {
    stage.setParcelOwner(plot, owner, time);
    grid.reconcilePlots(site, from, time, completing);
  }
  return { from, to: owner.id, mJ };
}
