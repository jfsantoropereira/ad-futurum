import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PALLET, STARSHIP } from '../../shared/constants.js';
import { computeDesign, eulerToMatrix, expandParts, partHalfExtents } from '../../shared/design.js';
import '../../shared/v3/compat.js';
import { cargoHullOffsets, PALLET_LOAD, packCargo, packLoad } from '../packer.js';

function designItem(design_id, design, qty = 1, stowed = false) {
  const stats = computeDesign(design);
  assert.ok(stats.ok, stats.errors.join(', '));
  // `stowed` packs the shape a design ships in, as the server does for cargo.
  const { bbox, hull } = (stowed && stats.states?.stowed) || stats, { mass_kg } = stats;
  return { design_id, design, qty, mass_kg, parts_count: stats.parts_count, size: bbox.size, hull,
    state: stowed && stats.states?.stowed ? 'stowed' : 'deployed',
    center: bbox.min.map((min, i) => min + bbox.size[i] / 2) };
}

function season0Item(design_id, qty, stowed) {
  const file = new URL(`../../content/season0/${design_id}.json`, import.meta.url);
  return designItem(design_id, JSON.parse(readFileSync(file, 'utf8')), qty, stowed);
}

function* ring(radius, height) {
  for (let i = 0; i < 64; i++) {
    const angle = i * Math.PI / 32;
    yield [radius * Math.cos(angle), height, radius * Math.sin(angle)];
  }
}

function* partSurface(part) {
  const [x, y, z] = partHalfExtents(part);
  switch (part.type) {
    case 'cylinder':
      yield* ring(part.radius, -y);
      yield* ring(part.radius_top ?? part.radius, y);
      break;
    case 'wheel':
      for (const width of [-z, z]) for (const [u, , v] of ring(x, 0)) yield [u, v, width];
      break;
    case 'sphere': case 'hemisphere': case 'capsule': case 'tank': {
      const segment = part.type === 'capsule' || part.type === 'tank' ? y - x : 0;
      for (let i = part.type === 'hemisphere' ? 0 : -16; i <= 16; i++) {
        const angle = i * Math.PI / 32;
        const latitude = x * Math.sin(angle);
        const radius = x * Math.cos(angle);
        if (i <= 0) yield* ring(radius, latitude - segment);
        if (i >= 0) yield* ring(radius, latitude + segment);
      }
      break;
    }
    default:
      for (const u of [-x, x]) for (const v of [-y, y]) for (const w of [-z, z]) yield [u, v, w];
  }
}

function* designSurface(item) {
  for (const part of expandParts(item.design, item.state)) {
    const matrix = eulerToMatrix(part.rot);
    const origin = part.pos.map((n, i) => n - item.center[i]);
    for (const point of partSurface(part)) {
      yield origin.map((n, i) => n + point.reduce((sum, value, j) => sum + value * matrix[3 * i + j], 0));
    }
  }
}

function checkBoxes(items, placements, ship = STARSHIP) {
  const boxes = [];
  const radius = ship.bay_diameter_m / 2;
  const eps = 1e-8;
  for (const { design_id, pos, rot_y, tilt } of placements) {
    const item = items.find((item) => item.design_id === design_id);
    const { size: [length, height, width], fragile } = item;
    assert.ok([0, 90, 180, 270].includes(rot_y));
    assert.ok(['none', 'x', 'z'].includes(tilt));
    const dims = tilt === 'z' ? [height, length, width] : tilt === 'x' ? [length, width, height] : item.size;
    const size = rot_y % 180 ? [dims[2], dims[1], dims[0]] : dims;
    const min = pos.map((p, i) => p - size[i] / 2);
    const max = pos.map((p, i) => p + size[i] / 2);
    assert.ok(min[1] >= -eps && max[1] <= ship.bay_height_m + eps);
    if (item.design) {
      const angle = rot_y * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
      for (const point of designSurface(item)) {
        const [x, y, z] = point;
        const [u, v, w] = tilt === 'z' ? [-y, x, z] : tilt === 'x' ? [x, z, -y] : point;
        const reach = Math.hypot(pos[0] + c * u + s * w, pos[2] - s * u + c * w);
        assert.ok(reach <= radius + eps, `${design_id} crosses the wall at ${reach} m`);
        assert.ok(pos[1] + v >= -eps && pos[1] + v <= ship.bay_height_m + eps);
      }
    } else {
      for (const x of [min[0], max[0]]) {
        for (const z of [min[2], max[2]]) assert.ok(Math.hypot(x, z) <= radius + eps);
      }
    }
    let supportedArea = 0;
    for (const below of boxes) {
      assert.ok(min.some((value, axis) =>
        value >= below.max[axis] - eps || max[axis] <= below.min[axis] + eps));
      if (below.fragile || Math.abs(below.max[1] - min[1]) > eps) continue;
      const x = Math.max(0, Math.min(max[0], below.max[0]) - Math.max(min[0], below.min[0]));
      const z = Math.max(0, Math.min(max[2], below.max[2]) - Math.max(min[2], below.min[2]));
      supportedArea += x * z;
    }
    if (min[1] > eps) assert.ok(supportedArea >= size[0] * size[2] - eps, `${design_id} lacks support`);
    boxes.push({ min, max, fragile });
  }
}

test('packs several items on a pallet and reports missing quantity and physical reason', () => {
  const items = [
    { design_id: 'crate', qty: 3, mass_kg: 7000, size: [2, 1, 2] },
    { design_id: 'tall', qty: 1, mass_kg: 10, size: [3, 4, 3] },
    { design_id: 'wide', qty: 1, mass_kg: 10, size: [8, 0.1, 8] },
    { design_id: 'exact', qty: 1, mass_kg: 10, size: [0.1, PALLET_LOAD.bay_height_m, 0.1] },
  ];
  const { placements, failures } = packLoad(items, PALLET_LOAD);
  assert.deepEqual(placements.map(({ design_id }) => design_id), ['crate', 'crate', 'exact']);
  assert.deepEqual(failures, [
    { design_id: 'crate', qty: 1, reason: 'mass' },
    { design_id: 'wide', qty: 1, reason: 'footprint' },
    { design_id: 'tall', qty: 1, reason: 'height' },
  ]);
  checkBoxes(items, placements, PALLET_LOAD);
  const exact = [{ ...items[3], mass_kg: PALLET_LOAD.payload_kg }];
  assert.deepEqual(packLoad(exact, PALLET_LOAD).failures, []);
});

// Six hundred distinct parts keep the offset-probe test at the design limit.
const bulkyAssembly = { name: 'Bulky assembly', parts: [
  { type: 'box', material: 'fabric', size: [0.002, 0.002, 0.002],
    array: { count: [599, 1, 1], step: [0.003, 0, 0] } },
  { type: 'box', material: 'fabric', shell: 0.001, size: [7, 7, 7] },
] };

test('one full ship pack stays within the 100 ms CPU budget', (t) => {
  const micro = { design_id: 'fabric', size: [0.002, 0.002, 0.002], mass_kg: 0.0000112 };
  const clustered = (count, height) => [
    { design_id: 'tall-crate', size: [5.6, height, 5.6], mass_kg: 500, qty: 1 },
    { design_id: 'blocked', size: [5.55, height, 5.55], mass_kg: 400, qty: 1 },
    ...Array.from({ length: count - 2 }, (_, i) => ({
      design_id: `crate-${i}`, qty: 1, mass_kg: 0.1,
      size: [0.16 + (i % 7) * 0.11, 0.002 + i * 0.002, 0.16 + (i % 43) * 0.06],
    })),
  ];
  const bay = () => packLoad(clustered(STARSHIP.max_pieces, STARSHIP.bay_height_m), STARSHIP);
  const pallets = () => Array.from({ length: PALLET.count }, (_, slot) => {
    const count = Math.min(PALLET.max_pieces, STARSHIP.max_pieces - slot * PALLET.max_pieces);
    return packLoad(count > 1 ? clustered(count, PALLET_LOAD.bay_height_m) : [], PALLET_LOAD);
  });
  const tiny = () => packLoad([{ ...micro, qty: STARSHIP.max_pieces }], STARSHIP);
  const bulky = designItem('bulky', bulkyAssembly);
  const complex = () => packLoad([
    ...Array.from({ length: 5 }, (_, i) => ({ ...bulky, design_id: `bulky-${i}`, mass_kg: 1000 })),
    { ...micro, qty: STARSHIP.max_pieces - 5 },
  ], STARSHIP);
  for (const [name, pack] of Object.entries({ bay, pallets, tiny, complex })) {
    // The cheapest of three: CPU time still grows when other programs fight over the caches.
    let packed, elapsed = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = process.threadCpuUsage();
      packed = pack();
      const { user, system } = process.threadCpuUsage(start);
      elapsed = Math.min(elapsed, (user + system) / 1000);
    }
    t.diagnostic(`${name} ${elapsed.toFixed(1)} ms CPU`);
    assert.ok(elapsed < 100, `${name} took ${elapsed.toFixed(1)} ms CPU`);
    if (name === 'bay') assert.equal(packed.failures[0].reason, 'footprint');
    if (name === 'tiny') assert.equal(packed.placements.length, STARSHIP.max_pieces);
    if (name === 'complex') assert.ok(packed.failures.some(({ reason }) => reason === 'packing_budget'));
  }
  assert.deepEqual(packLoad([{ ...micro, qty: 10001 }], STARSHIP), {
    placements: [], failures: [{ design_id: 'fabric', qty: 10001, reason: 'piece_limit' }],
  });
});

test('stored off-centre probes preserve placements and per-load budget failures', () => {
  const fitting = designItem('asymmetric', { name: 'Asymmetric', parts: [
    { type: 'sphere', radius: 3, material: 'fabric', shell: 0.001 },
    { type: 'sphere', radius: 0.05, material: 'fabric', pos: [3, 0, 3] },
  ] });
  const blocked = designItem('blocked', bulkyAssembly);
  const items = [fitting, ...Array.from({ length: 5 }, (_, i) => ({
    ...blocked, design_id: `blocked-${i}`, mass_kg: 1000,
  }))];
  const stored = items.map(({ design, ...item }) => ({ ...item, hullOffsets: cargoHullOffsets(design, computeDesign(design)) }));
  assert.ok(stored[0].hullOffsets[STARSHIP.bay_diameter_m / 2][1].shifted);
  assert.equal(packLoad(stored.slice(0, 1), STARSHIP).placements.length, 1);
  for (const envelope of [STARSHIP, PALLET_LOAD]) {
    const expected = packLoad(items, envelope);
    assert.ok(expected.failures.some(({ reason }) => reason === 'packing_budget'));
    assert.deepEqual(packLoad(stored, envelope), expected);
  }
});

test('packs deterministically without overlapping or crossing cylinder walls', () => {
  const items = [
    { design_id: 'long', qty: 3, size: [4, 2, 1] },
    { design_id: 'crate', qty: 3, size: [2, 2, 2] },
    { design_id: 'tiny', qty: 20, size: [0.2, 0.4, 0.6] },
  ];
  const packed = packCargo(items);
  assert.equal(packed.placements.length, 26);
  assert.deepEqual(packed.unplaced, []);
  assert.ok(packed.placements.every(({ tilt }) => tilt === 'none'));
  assert.deepEqual(packed, packCargo(items.toReversed()));
  checkBoxes(items, packed.placements);
});

test('places upright boxes on top and turns a rectangular box into a free side space', () => {
  const items = [
    { design_id: 'first', qty: 1, size: [1.5, 3, 4] },
    { design_id: 'long', qty: 3, size: [4, 3, 1.5] },
  ];
  const ship = { ...STARSHIP, bay_height_m: 6 };
  const { placements, unplaced } = packCargo(items, ship);
  assert.deepEqual(unplaced, []);
  assert.equal(placements.length, 4);
  assert.ok(placements.some(({ rot_y }) => rot_y === 90));
  assert.ok(placements.some(({ pos }) => pos[1] === 4.5));
  checkBoxes(items, placements, ship);
});

test('rejects boxes whose corners or height miss and reports each unplaced id once', () => {
  const items = [
    { design_id: 'corners', qty: 2, size: [7, 7, 7] },
    { design_id: 'height', qty: 1, size: [1, 18, 1] },
    { design_id: 'tall', qty: 3, size: [5, 10, 5] },
  ];
  const { placements, unplaced } = packCargo(items);
  assert.deepEqual(unplaced, ['corners', 'tall', 'height']);
  assert.equal(placements.length, 1);
  checkBoxes(items, placements);
});

test('supports a box across adjacent tops and leaves fragile tops clear', () => {
  const ship = { ...STARSHIP, bay_diameter_m: 5, bay_height_m: 3 };
  const base = { design_id: 'base', qty: 2, mass_kg: 10, size: [2, 2, 3] };
  const bridge = { design_id: 'bridge', qty: 1, mass_kg: 3, size: [4, 1, 3] };
  const items = [bridge, base];
  const { placements, unplaced } = packCargo(items, ship);
  assert.deepEqual(unplaced, []);
  assert.deepEqual(placements.map(({ design_id, pos }) => [design_id, pos[1]]),
    [['base', 1], ['base', 1], ['bridge', 2.5]]);
  checkBoxes(items, placements, ship);

  const fragile = [{ ...bridge, fragile: true }, { ...base, fragile: true }];
  const restricted = packCargo(fragile, ship);
  assert.deepEqual(restricted.unplaced, ['bridge']);
  assert.equal(restricted.placements.length, 2);
  checkBoxes(fragile, restricted.placements, ship);

  const uneven = [bridge, { ...base, qty: 1 },
    { ...base, design_id: 'tall-base', qty: 1, size: [2, 3, 3] }];
  const partial = packCargo(uneven, ship);
  assert.equal(partial.placements.length, 2);
  checkBoxes(uneven, partial.placements, ship);
});

test('accepts exact wall and ceiling contact', () => {
  const items = [{ design_id: 'exact', qty: 1, size: [4.8, STARSHIP.bay_height_m, 6.4] }];
  const { placements, unplaced } = packCargo(items);
  assert.equal(placements.length, 1);
  assert.equal(placements[0].pos[1], STARSHIP.bay_height_m / 2);
  assert.deepEqual(unplaced, []);
  checkBoxes(items, placements);
});

test('handles an empty bay, a lone oversized piece, and hundreds of small pieces', () => {
  assert.deepEqual(packCargo([]), { placements: [], unplaced: [] });
  assert.deepEqual(packCargo([{ design_id: 'wide', qty: 1, size: [18, 1, 0.01] }]),
    { placements: [], unplaced: ['wide'] });
  const items = [{ design_id: 'small', qty: 400, size: [0.2, 0.4, 0.6] }];
  const { placements, unplaced } = packCargo(items);
  assert.equal(placements.length, 400);
  assert.deepEqual(unplaced, []);
  checkBoxes(items, placements);
});

test('uses conservative hull radii for round and obliquely rotated parts', () => {
  const cone = { type: 'cylinder', radius: 2, radius_top: 1, height: 6, material: 'aluminum' };
  const wheel = { type: 'wheel', radius: 2, width: 6 };
  const dome = { type: 'hemisphere', radius: 2, material: 'aluminum' };
  const capsule = { type: 'capsule', radius: 2, height: 10, material: 'aluminum', rot: [0, 0, 90] };
  const tank = { ...capsule, type: 'tank' };
  const box = { type: 'box', size: [2, 4, 2], material: 'aluminum', rot: [0, 45, 0] };
  const spheres = { type: 'sphere', radius: 1, material: 'aluminum', pos: [4, 0, 0], mirror: 'x' };
  for (const [part, expected] of [
    [cone, [Math.sqrt(13), 2, Math.sqrt(13)]], [wheel, [Math.sqrt(13), Math.sqrt(13), 2]],
    [dome, [Math.sqrt(5), 2, Math.sqrt(5)]], [capsule, [2, 5, 5]], [tank, [2, 5, 5]],
    [box, [Math.sqrt(6), Math.sqrt(2), Math.sqrt(6)]], [spheres, [1, 5, 5]],
  ]) {
    const item = designItem(part.type, { name: part.type, parts: [part] });
    for (const [i, axis] of [...'xyz'].entries()) assert.ok(Math.abs(item.hull[axis] - expected[i]) < 1e-10, axis);
    const rotated = designItem(part.type, { name: part.type, parts: [{ ...part, rot: [23, -61, 48] }, dome, box] });
    for (const [x, y, z] of designSurface(rotated)) {
      assert.ok(Math.hypot(y, z) <= rotated.hull.x + 1e-9, part.type);
      assert.ok(Math.hypot(x, z) <= rotated.hull.y + 1e-9, part.type);
      assert.ok(Math.hypot(x, y) <= rotated.hull.z + 1e-9, part.type);
    }
  }
});

test('fits a 7.9 m cylinder but rejects an 8.1 m cylinder and a 7 m cube', () => {
  const cylinder = (diameter) => designItem(String(diameter), { name: 'Cylinder', parts: [
    { type: 'cylinder', radius: diameter / 2, height: 2, material: 'aluminum' },
  ] });
  const inside = cylinder(7.9);
  const { placements, unplaced } = packCargo([inside]);
  assert.deepEqual(unplaced, []);
  assert.equal(placements[0].tilt, 'none');
  checkBoxes([inside], placements);
  const cube = designItem('cube', { name: 'Cube', parts: [{ type: 'box', size: [7, 7, 7], material: 'aluminum' }] });
  for (const item of [cylinder(8.1), cube]) {
    assert.deepEqual(packCargo([item]), { placements: [], unplaced: [item.design_id] });
  }
});

test('admits a rotated sphere whose conservative bounding box exceeds the bay diameter', () => {
  const item = designItem('sphere', { name: 'Sphere', parts: [
    { type: 'sphere', radius: 3.95, rot: [32, 19, 43], material: 'aluminum' },
  ] });
  assert.ok(item.size[0] > STARSHIP.bay_diameter_m);
  const { placements, unplaced } = packCargo([item]);
  assert.deepEqual(unplaced, []);
  assert.equal(placements[0].tilt, 'none');
  checkBoxes([item], placements);
});

test('the five oversized Season 0 designs fit individually standing on end', () => {
  for (const id of ['habitat', 'greenhouse', 'regolith-plant', 'propellant-plant', 'tank-methane']) {
    const item = season0Item(id);
    const { placements, unplaced } = packCargo([item]);
    assert.deepEqual(unplaced, []);
    assert.equal(placements.length, 1, id);
    assert.equal(placements[0].tilt, 'z', id);
    checkBoxes([item], placements);
  }
});

test('raises +Z with X tilt and keeps the position at the box centre', () => {
  const item = designItem('crosswise', { name: 'Crosswise', parts: [
    { type: 'box', material: 'aluminum', size: [2, 3, 10], pos: [1, 4, 15] },
    { type: 'cylinder', material: 'aluminum', radius: 1, height: 3, pos: [1, 5, 19] },
  ] });
  const { placements, unplaced } = packCargo([item]);
  assert.deepEqual(unplaced, []);
  assert.equal(placements[0].tilt, 'x');
  assert.equal(placements[0].pos[1], 5);
  checkBoxes([item], placements);
});

test('stands flat cargo up when doing so packs more pieces', () => {
  const ship = { ...STARSHIP, bay_height_m: 6 };
  const panel = { design_id: 'panel', qty: 1, size: [5, 1, 4], fragile: true };
  assert.equal(packCargo([panel], ship).placements[0].tilt, 'none');
  const items = [{ ...panel, qty: 6 }];
  const { placements, unplaced } = packCargo(items, ship);
  assert.deepEqual(unplaced, []);
  assert.equal(placements.length, 6);
  assert.ok(placements.some(({ tilt }) => tilt !== 'none'));
  checkBoxes(items, placements, ship);
});

const season0Loads = [
  // The Data centre now carries a 21 m radiator mast (sized to reject its heat), which
  // ships folded; the packer takes the stowed shape, and this load fills 47% of the bay.
  { name: 'compute depots', count: 14, fill: 0.45, stowed: ['data-centre'], cargo: {
    'data-centre': 6, 'lamp-post': 4, 'starter-truck': 2, scout: 2,
  } },
  { name: 'polar grid support', count: 13, fill: 0.28, stowed: ['starter-flyer'], cargo: {
    'starter-flyer': 1, grader: 1, 'pathfinder-rover': 3, 'starter-digger': 2, 'lamp-post': 4, scout: 2,
  } },
  { name: 'ice excavation', count: 12, fill: 0.28, cargo: {
    'ice-rig': 1, excavator: 1, 'pathfinder-rover': 3, 'starter-digger': 2, 'lamp-post': 1, scout: 2, 'starter-truck': 2,
  } },
];

for (const { name, count, fill, cargo, stowed = [] } of season0Loads) {
  test(`packs Season 0 ${name} cargo`, () => {
    const items = Object.entries(cargo).map(([design_id, qty]) => season0Item(design_id, qty, stowed.includes(design_id)));
    const { placements, unplaced } = packCargo(items);
    assert.equal(placements.length, count);
    assert.deepEqual(unplaced, []);
    checkBoxes(items, placements);
    const volume = placements.reduce((sum, { design_id }) => {
      const { size: [x, y, z] } = items.find((item) => item.design_id === design_id);
      return sum + x * y * z;
    }, 0);
    const bayVolume = Math.PI * (STARSHIP.bay_diameter_m / 2) ** 2 * STARSHIP.bay_height_m;
    assert.ok(volume / bayVolume >= fill);
  });
}
