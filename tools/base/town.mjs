// The core of a Season 0 base as a small town: one avenue, the six districts
// of the approved plan in their order on both sides, cross-streets between
// them, a plaza where the road from the landing zone comes in, and staked
// reserve beyond the far end. Each district is sized to what stands in it and
// the working room round it (aisles a carrier with an 8 m pallet or a handler
// can turn in, fire separation round the propellant tanks), not to a round
// number. Used by layout2.mjs, which puts this plan onto the ground.
//
// Frame of the plan: u along the avenue from its start, v across it, positive
// to the right of the direction of travel. A district's own frame: du along the
// avenue from the district floor's start, dv from its avenue-side edge outward.

export const TOWN = {
  // A carrier with an 8 m pallet passing a carrier coming back empty (3.1 m), a metre clear between
  // them and to each kerb: 8 + 3.1 + 3 = 14.1 m. Loaded carriers all run one way, in from the ships.
  avenue_w: 14,
  verge_m: 4,          // between the kerb and a district edge: the feeder trench (at 1.2 m) and the lamp posts (at 2.5 m)
  street_w: 10,        // one carrier with an 8 m pallet, a metre clear each side: the streets are one-way
  plaza: [48, 48],     // along, across: carriers from the ships turn and queue here (a carrier with its pallet turns in 20 m)
  reserve_len: 180,    // staked ground beyond the far end for the next blocks
  reserve_deep: 110,   // the same reserve when it lies beside the town instead (arrange: reserveAt 'left')
  lamp_pitch: 30,      // street lighting along the avenue, staggered sides (EST: 6 m posts)
  // fire separation (EST, after NFPA 55's bulk oxygen tables scaled to 27 m3 vessels)
  tank_clear_m: 20,    // a propellant tank to anything that is not a tank
  lox_ch4_m: 15,       // between the oxygen row and the methane row
};
const V0 = TOWN.avenue_w / 2 + TOWN.verge_m;   // district edge from the avenue axis

/**
 * District plans. Each returns { len, depth, items, platforms, piles, sintered }
 * in the district's own frame. items: { key, file, du, dv, r (deg, 0 = design
 * +X along the avenue), extra }. platforms: flat graded pads, every building
 * stands on one. piles: stockpile areas (heaps are tipped inside them).
 */
export function plans(man, spares = {}) {
  const P = {};
  const item = (key, file, du, dv, r = 0, extra = {}) => ({ key, file, du, dv, r, extra });
  const pad = (id, du0, du1, dv0, dv1, extra = {}) => ({ id, du0, du1, dv0, dv1, ...extra });

  // industry: process rows along the avenue, each row two slots. A regolith
  // plant (feed bin + intake + kiln + condenser) takes slot A; a propellant
  // plant (electrolyser + Sabatier + liquefier) slot B, or A when the row has
  // no regolith plant. Modules bolt end to end on 7 m; the feed bin's
  // conveyor head sits over the intake hopper. Behind the rows the stockpile
  // yard: run-of-quarry feed behind the feed bins, the kiln's dry tailings
  // behind the kilns. The quarry road comes into the yard, not the avenue.
  {
    const nReg = man['regolith-intake'] || 0, nProp = man['prop-electrolyser'] || 0;
    const rows = Math.max(nReg, Math.ceil((nReg + nProp) / 2));
    const X0 = 9, A = [X0 + 9.45, X0 + 16.45, X0 + 23.45], B = [X0 + 33.45, X0 + 40.45, X0 + 47.45];
    const pitch = 26, first = 9;                     // 14 m row pads, 12 m handler aisle between
    const items = [], platforms = [];
    let p = 0;
    for (let j = 0; j < rows; j++) {
      const dv = first + j * pitch;
      if (j < nReg) {
        const g = `regolith-${j + 1}`;
        items.push(item(`feed-bin-${j + 1}`, 'feed-bin', X0, dv, 0, { group: g }));
        ['regolith-intake', 'regolith-kiln', 'regolith-condenser'].forEach((f, k) => items.push(item(`${g}-${f.split('-')[1]}`, f, A[k], dv, 0, { group: g, module: k + 1 })));
      } else if (p < nProp) {
        const g = `propellant-${++p}`;
        ['prop-electrolyser', 'prop-sabatier', 'prop-liquefier'].forEach((f, k) => items.push(item(`${g}-${f.split('-')[1]}`, f, A[k], dv, 0, { group: g, module: k + 1 })));
      }
      if (p < nProp) {
        const g = `propellant-${++p}`;
        ['prop-electrolyser', 'prop-sabatier', 'prop-liquefier'].forEach((f, k) => items.push(item(`${g}-${f.split('-')[1]}`, f, B[k], dv, 0, { group: g, module: k + 1 })));
      }
      platforms.push(pad(`pad-line-${j + 1}`, X0 - 6, B[2] + 3.2 + 4, dv - 7, dv + 7));
    }
    const rowsEnd = first + (rows - 1) * pitch + 7;
    // deep enough that the tailings to date lie in heaps no higher than a hauler tips (4 m, as tools/mars/layout.mjs lays them)
    const yard0 = rowsEnd + 4, yard1 = yard0 + 44;
    const len = B[2] + 3.2 + 4 + 18;
    items.push(item('hub-industry', 'power-hub', len - 8, 8, 0));
    platforms.push(pad('pad-hub-industry', len - 14, len - 2, 3, 13));
    P.industry = {
      len, depth: yard1 + 2, items, platforms,
      piles: [
        { id: 'stockpile-feed', name: 'Run-of-quarry feed', du0: 2, du1: 32, dv0: yard0, dv1: yard1, material: 'feed' },
        { id: 'stockpile-tailings', name: 'Dry tailings from the kilns', du0: 34, du1: len - 2, dv0: yard0, dv1: yard1, material: 'tailings' },
      ],
      yard: { du: 17, dv: (yard0 + yard1) / 2 },       // where the quarry road comes in
    };
  }

  // storage: the tank farm at the avenue front, oxygen and methane in two
  // rows of their own with 15 m between them; behind it, 20 m clear of any
  // tank, the storage row: the cable reels (laid-out ones and spares) and the
  // spare modules, still on their decks.
  {
    const nL = man['tank-lox'] || 0, nC = man['tank-ch4'] || 0, tp = 4.5, half = 2.25;
    const items = [], platforms = [];
    const lox0 = 8 + half, loxEnd = lox0 + (nL - 1) * tp;
    const ch40 = loxEnd + half + TOWN.lox_ch4_m + half, ch4End = ch40 + (nC - 1) * tp;
    for (let i = 0; i < nL; i++) items.push(item(`lox-${i + 1}`, 'tank-lox', lox0 + i * tp, 12, 90, { group: 'tank-farm-lox' }));
    for (let i = 0; i < nC; i++) items.push(item(`ch4-${i + 1}`, 'tank-ch4', ch40 + i * tp, 12, 90, { group: 'tank-farm-ch4' }));
    platforms.push(pad('pad-tank-lox', lox0 - half - 4, loxEnd + half + 4, 3, 21, { note: 'bund and transfer bay' }));
    platforms.push(pad('pad-tank-ch4', ch40 - half - 4, ch4End + half + 4, 3, 21, { note: 'bund and transfer bay' }));
    // storage row
    const row = [];
    // a reel whose cable is laid keeps its drums and stand for the next run; the spare reels are full
    const laid = man['cable-reel'] || 0, spareReels = spares['cable-reel'] || 0;
    for (let i = 0; i < laid + spareReels; i++) row.push(['cable-reel', `reel-${i + 1}`, i < laid ? 'laid' : 'spare', 5]);
    for (const [k, q] of Object.entries(spares)) if (k !== 'cable-reel') for (let i = 0; i < q; i++) row.push([k, `spare-${k}-${i + 1}`, 'spare', 7.5]);
    const rowDv = 15.6 + TOWN.tank_clear_m + 6;
    let du = 6;
    for (const [file, key, state, w] of row) { items.push(item(key, file, du + w / 2, rowDv, 0, { group: 'storage-row', stored: state })); du += w; }
    platforms.push(pad('pad-storage-row', 2, du + 3, rowDv - 6, rowDv + 6));
    P.storage = { len: Math.max(ch4End + half + 8, du + 6), depth: rowDv + 8, items, platforms, piles: [] };
  }

  // compute: the data centres in two rows facing the avenue, the hub beside.
  {
    const n = man['data-centre'] || 0, per = Math.ceil(n / 2), items = [];
    for (let i = 0; i < n; i++) { const r = Math.floor(i / per), k = i % per; items.push(item(`dc-${i + 1}`, 'data-centre', 7.35 + k * 5, 9 + r * 13.4, 0, { group: 'compute' })); }
    const end = 7.35 + (per - 1) * 5 + 1.35 + 3;
    items.push(item('hub-compute', 'power-hub', end + 8, 8, 0));
    P.compute = { len: end + 16, depth: 9 + 13.4 + 2.7 + 6, items, platforms: [pad('pad-compute', 3, end, 3, 9 + 13.4 + 2.7 + 3), pad('pad-hub-compute', end + 2, end + 14, 3, 13)], piles: [] };
  }

  // cargo: the laydown grid, 10 m slots for 8 m decks, at the avenue front where the
  // town sees its cargo; behind it an aisle a carrier with a pallet turns in, entered
  // from the cross-street. The empty decks are stacked ten high, nearest the avenue first.
  {
    const cols = 6, rows = 4, aisle = 20;
    const slots = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) slots.push({ du: 6 + 5 + c * 10, dv: 2 + 5 + r * 10 });
    P.cargo = { len: 6 + cols * 10 + 6, depth: 2 + aisle + rows * 10 + 4, items: [], slots, platforms: [pad('pad-yard', 3, 6 + cols * 10 + 3, 2, 2 + aisle + rows * 10 + 2, { note: 'laydown grid: 10 m slots at the avenue front, the back 20 m an aisle' })], piles: [] };
  }

  // vehicles: the depots side by side at the back on sintered floors, their
  // bays opening onto a marked apron where the fleet parks and charges.
  {
    const n = man.depot || 0, items = [], sintered = [];
    let du = 6;
    for (let i = 0; i < n; i++) { items.push(item(`depot-${i + 1}`, 'depot', du + 13.3, 32.3, 0, { group: 'depots' })); sintered.push({ id: `floor-depot-${i + 1}`, key: `depot-${i + 1}` }); du += 28.1 + 8; }
    const end = du - 8;
    items.push(item('hub-vehicles', 'power-hub', end + 10, 8, 0));
    P.vehicles = { len: end + 18, depth: 32.3 + 6.3 + 6, items, sintered,
      platforms: [pad('pad-apron', 3, end + 2, 2, 25, { note: 'parking and charging apron: 6 m bays' }), pad('pad-hub-vehicles', end + 4, end + 16, 3, 13)], piles: [] };
  }

  // power: the battery banks side by side, the main hub at the end toward the street.
  {
    const n = man['battery-bank'] || 0, items = [];
    for (let i = 0; i < n; i++) items.push(item(`battery-${i + 1}`, 'battery-bank', 7.8 + i * 3.6, 11, 90, { group: 'batteries' }));
    const end = 7.8 + (n - 1) * 3.6 + 0.95 + 3;
    items.push(item('hub-main', 'power-hub', end + 9, 9, 0));
    P.power = { len: end + 18, depth: 24, items, platforms: [pad('pad-batteries', 3, end, 3, 19), pad('pad-hub-main', end + 3, end + 15, 3, 15)], piles: [] };
  }
  return P;
}

/**
 * Columns along the avenue. plaza: 'start' (at u < 0) or 'end'. Returns the
 * u range of each column, each district's floor (anchored to the plaza side
 * of its column) and area (the whole column to the side's depth), streets,
 * plaza, avenue and reserve, all in (u, v).
 */
export function arrange(P, names, plazaAt, reserveAt = 'far') {
  const S = TOWN.street_w;
  const colLen = [0, 1, 2].map((i) => Math.max(P[names.left[i]].len, P[names.right[i]].len));
  const depth = { left: Math.max(...names.left.map((n) => P[n].depth)), right: Math.max(...names.right.map((n) => P[n].depth)) };
  const cols = [];
  let u = 10;
  for (let i = 0; i < 3; i++) { cols.push([u, u + colLen[i]]); u += colLen[i] + S; }
  const coreEnd = cols[2][1];
  const D = {};
  for (const side of ['left', 'right']) names[side].forEach((id, i) => {
    const [c0, c1] = cols[i], p = P[id], sg = side === 'left' ? -1 : 1;
    const u0 = plazaAt === 'end' ? c1 - p.len : c0;
    D[id] = { id, side, sg, col: i, u0, u1: u0 + p.len, depth: p.depth, area: [c0, c1, V0, V0 + depth[side]] };
  });
  const [pl, pw] = TOWN.plaza;
  const plaza = plazaAt === 'end' ? [coreEnd + 10, coreEnd + 10 + pl] : [-pl, 0];
  const av = plazaAt === 'end' ? [-S - 4, plaza[1]] : [plaza[0], coreEnd + S + 4];
  const streets = [];
  const vSpan = [-(V0 + depth.left), V0 + depth.right];
  // (streets stop 2 m short of the blocks' back edge, so that they end inside the town's areas)
  const sSpan = [vSpan[0] + 2, vSpan[1] - 2];
  for (let i = 0; i < 2; i++) streets.push({ id: `street-${i + 1}`, u: cols[i][1] + S / 2, v: sSpan });
  // the far end: a street closing the blocks, then the reserve
  const farU = plazaAt === 'end' ? cols[0][0] - S / 2 - 2 : cols[2][1] + S / 2 + 2;
  streets.push({ id: 'street-end', u: farU, v: sSpan });
  const R = TOWN.reserve_len;
  // The reserve: beyond the far end, across the town's width; or ('left') behind the two
  // blocks of the left side furthest from the plaza, when the far end is wanted for something else.
  let reserve = { u: plazaAt === 'end' ? [farU - S / 2 - 8 - R, farU - S / 2 - 8] : [farU + S / 2 + 8, farU + S / 2 + 8 + R], v: vSpan };
  if (reserveAt === 'left') {
    const span = plazaAt === 'end' ? [farU - S / 2, cols[1][1]] : [cols[1][0], farU + S / 2];
    reserve = { u: span, v: [vSpan[0] - 8 - TOWN.reserve_deep, vSpan[0] - 8] };
  }
  return { cols, D, plaza: { u: plaza, v: [-pw / 2, pw / 2] }, avenue: av, streets, reserve, reserveAt, vSpan, depth, V0, far: farU };
}
