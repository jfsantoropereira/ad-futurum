// All recommendations are make-energy in joules. A recorded build cost
// follows the thing across owners, and groundwork follows its parcel.
export function recommendedPrice(econ, { site, plot, things = [], design_id, soil }) {
  if (soil) {
    const totals = econ.market.soilCost(site);
    if (!totals) return null;
    const { dust, regolith, cost, dust_cost } = totals;
    const m3 = soil === 'dust' ? dust : soil === 'regolith' ? regolith : dust + regolith;
    const mJ = soil === 'dust' ? dust_cost : soil === 'regolith' ? cost - dust_cost : cost;
    return m3 > 0 ? mJ / 1000 / m3 : null;
  }
  const cost = (id) => {
    const row = econ.market.design(id);
    const J = row ? JSON.parse(row.stats_json).cost_J : null;
    return Number.isFinite(J) && J >= 0 ? J : null;
  };
  if (design_id) return cost(design_id);
  let J = plot ? econ.groundwork(site, plot) / 1000 : 0;
  for (const { thing } of things) {
    const embodied = thing.embodied_mJ;
    const part = Number.isSafeInteger(embodied) && embodied >= 0 ? embodied / 1000 : cost(thing.design_id);
    if (part === null) return null;
    J += part;
  }
  return J;
}
