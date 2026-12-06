import { millijoules } from '../../shared/sim/state.js';
import { ApiError } from '../input.js';
import { joules, millis } from './money.js';

export const EMPTY_ASSETS = Object.freeze({
  machines_embodied_mJ: 0,
  structures_embodied_mJ: 0,
  machine_batteries_mJ: 0,
  cargo_inventory_mJ: 0,
  active_builds_mJ: 0,
  groundwork_mJ: 0,
});

function blankAssets() {
  return {
    machines_embodied_mJ: 0,
    structures_embodied_mJ: 0,
    machine_batteries_mJ: 0,
    cargo_inventory_mJ: 0,
    active_builds_mJ: 0,
    groundwork_mJ: 0,
  };
}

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

/**
 * Value every physical asset at `site` at `time`, in exact integer millijoules,
 * grouped by owner ID. Deployed/frozen placement banks are excluded from
 * `machine_batteries_mJ` because their stored energy is already counted in `bank_mJ`.
 */
export function siteAssetValuations(econ, stage, site, time, { exclude = new Set(), only } = {}) {
  const byOwner = new Map();
  const participants = new Set();
  const allowed = (id) => id && !exclude.has(id) && (only === undefined || id === only);
  const bucket = (id) => {
    participants.add(id);
    let entry = byOwner.get(id);
    if (!entry) {
      entry = blankAssets();
      byOwner.set(id, entry);
    }
    return entry;
  };

  const designCosts = new Map();
  const designCost_mJ = (designId) => {
    if (designCosts.has(designId)) return designCosts.get(designId);
    const row = econ.market.design(designId);
    const J = row ? JSON.parse(row.stats_json).cost_J : null;
    const mJ = Number.isFinite(J) && J >= 0 ? millis(J) : 0;
    designCosts.set(designId, mJ);
    return mJ;
  };

  // 1. Plots & site groundwork (groundwork follows its parcel's current owner).
  const plots = econ.market.sitePlots?.(site) ?? [];
  const groundworkByPlot = new Map(
    (econ.market.siteGroundwork?.(site) ?? []).map((row) => [row.plot_id, row.mJ]),
  );
  for (const plot of plots) {
    if (!allowed(plot.owner_id)) continue;
    const entry = bucket(plot.owner_id);
    const mJ = groundworkByPlot.get(plot.id) ?? 0;
    if (Number.isSafeInteger(mJ) && mJ > 0) entry.groundwork_mJ += mJ;
  }

  // 2. Physical things: hardware, non-bank batteries, stockpiled cargo/soil, active builds.
  if (typeof stage?.marketThing === 'function') {
    const rentals = new Map((econ.market.activeRentals?.(site) ?? []).map((r) => [r.id, r]));
    const rows = econ.market.siteThings?.(site) ?? [];
    for (const row of rows) {
      const rental = rentals.get(row.id);
      const opOwnerId = row.owner_id;
      const hwOwnerId = rental?.lessor_id ?? opOwnerId;
      if (!allowed(opOwnerId) && !allowed(hwOwnerId)) continue;

      const { thing, state } = stage.marketThing(row.id, time);
      const opOwner = thing.owner?.id ?? opOwnerId;
      const hwOwner = rental?.lessor_id ?? opOwner;

      if (allowed(hwOwner)) {
        const hardware_mJ = Number.isSafeInteger(thing.embodied_mJ) && thing.embodied_mJ >= 0
          ? thing.embodied_mJ
          : designCost_mJ(thing.design_id);
        const hwBucket = bucket(hwOwner);
        if (thing.kind === 'machine') hwBucket.machines_embodied_mJ += hardware_mJ;
        else hwBucket.structures_embodied_mJ += hardware_mJ;
      }

      if (allowed(opOwner)) {
        const opBucket = bucket(opOwner);
        // CRITICAL: exclude placement banks — their stored battery is already counted in bank_J.
        if (!placementBank(econ, thing) && Number.isFinite(state?.battery_Wh) && state.battery_Wh > 0) {
          opBucket.machine_batteries_mJ += millijoules(state.battery_Wh);
        }
        // Stockpiled soil, raw ores, refined feedstocks & fluids (already live-adjusted for active builds/refining/feeds).
        if (Number.isSafeInteger(thing.soil_mJ) && thing.soil_mJ > 0) {
          opBucket.cargo_inventory_mJ += thing.soil_mJ;
        }
        if (thing.stock_mJ && typeof thing.stock_mJ === 'object') {
          for (const mJ of Object.values(thing.stock_mJ)) {
            if (Number.isSafeInteger(mJ) && mJ > 0) opBucket.cargo_inventory_mJ += mJ;
          }
        }
        // In-progress fabrications: power drawn so far + soil feedstock already consumed into the build.
        if (thing.build && Number.isSafeInteger(thing.build.used_mJ) && thing.build.used_mJ >= 0) {
          let build_mJ = thing.build.used_mJ;
          if (Number.isSafeInteger(row.fab_soil_mJ) && row.fab_soil_mJ > 0 &&
              Number.isSafeInteger(thing.build.total_mJ) && thing.build.total_mJ > 0) {
            const to = Math.min(1, thing.build.used_mJ / thing.build.total_mJ);
            build_mJ += Math.floor(row.fab_soil_mJ * to);
          }
          opBucket.active_builds_mJ += build_mJ;
        }
      }
    }
  }

  return { byOwner, participants };
}

export function ownerAssetValuation(econ, stage, site, ownerId, time) {
  return siteAssetValuations(econ, stage, site, time, { only: ownerId }).byOwner.get(ownerId) ?? EMPTY_ASSETS;
}

/**
 * Combine an account's money view (`showMoney` output with `*_mJ` and whole `*_J`)
 * with its physical embodied assets (`*_mJ`) into a zero-double-counting net worth breakdown:
 *   liquid_bank_J + escrow_J === bank_J
 *   net_worth_J === liquid_bank_J + escrow_J + title_J + assets_embodied_J === bank_J + title_J + assets_embodied_J
 */
export function composeNetWorth(account, assets = EMPTY_ASSETS) {
  const machines_embodied_mJ = assets.machines_embodied_mJ ?? 0;
  const structures_embodied_mJ = assets.structures_embodied_mJ ?? 0;
  const machine_batteries_mJ = assets.machine_batteries_mJ ?? 0;
  const cargo_inventory_mJ = assets.cargo_inventory_mJ ?? 0;
  const active_builds_mJ = assets.active_builds_mJ ?? 0;
  const groundwork_mJ = assets.groundwork_mJ ?? 0;
  const assets_embodied_mJ =
    machines_embodied_mJ +
    structures_embodied_mJ +
    machine_batteries_mJ +
    cargo_inventory_mJ +
    active_builds_mJ +
    groundwork_mJ;

  const bank_mJ = account.bank_mJ ?? 0;
  const title_mJ = account.title_mJ ?? 0;
  const escrow_mJ = account.held_mJ ?? 0;
  const liquid_bank_mJ = bank_mJ - escrow_mJ;
  const net_worth_mJ = bank_mJ + title_mJ + assets_embodied_mJ;

  const assets_breakdown = {
    machines_embodied_J: Math.floor(joules(machines_embodied_mJ)),
    structures_embodied_J: Math.floor(joules(structures_embodied_mJ)),
    machine_batteries_J: Math.floor(joules(machine_batteries_mJ)),
    cargo_inventory_J: Math.floor(joules(cargo_inventory_mJ)),
    active_builds_J: Math.floor(joules(active_builds_mJ)),
    groundwork_J: Math.floor(joules(groundwork_mJ)),
  };
  const assets_embodied_J =
    assets_breakdown.machines_embodied_J +
    assets_breakdown.structures_embodied_J +
    assets_breakdown.machine_batteries_J +
    assets_breakdown.cargo_inventory_J +
    assets_breakdown.active_builds_J +
    assets_breakdown.groundwork_J;
  const escrow_J = account.held_J ?? 0;
  const liquid_bank_J = (account.bank_J ?? 0) - escrow_J;
  const net_worth_J = liquid_bank_J + escrow_J + (account.title_J ?? 0) + assets_embodied_J;

  return {
    net_worth_J,
    net_worth_mJ,
    liquid_bank_J,
    liquid_bank_mJ,
    escrow_J,
    escrow_mJ,
    assets_embodied_J,
    assets_embodied_mJ,
    assets_breakdown,
  };
}
