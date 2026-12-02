// The recommended price (MARKET.md, rule 7), as the server works it out in
// one place (server/econ/recommendation.js): a thing made on Mars is worth
// what was drawn to make it and its soil (`embodied_mJ`, on its row); one
// made on Earth, its design's make-energy (`cost_J`, no shipping). A plot
// adds its groundwork, which is not a public read: the plot card leaves it
// out and the market's own rows (which include it) are shown as they come.

export const SOIL_KG_M3 = 1500;       // docs/WORLD.md: bank and loose density taken as equal

/** Joules, or null when neither is known. row: a thing row; stats: its design's stats. */
export function recommended(row, stats) {
  const e = row?.embodied_mJ;
  if (Number.isSafeInteger(e) && e >= 0) return e / 1000;
  return stats?.cost_J ?? null;
}
