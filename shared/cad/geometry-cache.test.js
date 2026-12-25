import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADF1_FORMAT, validateAdf1Structure } from '../v3/contract.js';
import { GeometryCache, contentKey } from './geometry-cache.js';
import { CadWorkerPool } from './pool.js';
import { evaluateDesignInThread } from './worker.js';

const FULL = { includeStep: true, includeMeshes: true };
const keepNothing = () => new GeometryCache({ maxEntries: 0, maxBytes: 0 });

// A chassis with a cavity, two equal wheels and a tray made of several solids.
const buggy = () => ({
  format: ADF1_FORMAT,
  name: 'Buggy',
  links: [
    {
      id: 'chassis', root: true, collision: { mode: 'auto', max_hulls: 4, max_verts: 16 },
      solids: [{
        id: 'tub', material: 'aluminum',
        cad: { op: 'boolean', mode: 'cut', a: { op: 'box', size: [1, 0.3, 0.6] }, b: { op: 'box', size: [0.8, 0.3, 0.4], pos: [0, 0.1, 0] } },
      }],
    },
    ...['left', 'right'].map((id) => ({ id, solids: [{ material: 'steel', cad: { op: 'cylinder', radius: 0.2, height: 0.1, rot: [90, 0, 0] } }] })),
    {
      id: 'tray',
      solids: [
        { material: 'steel', cad: { op: 'wedge', size: [0.3, 0.1, 0.4] } },
        { material: 'titanium', cad: { op: 'extrude', plane: 'XY', depth: 0.1, sketch: { kind: 'circle', radius: 0.1 } } },
      ],
    },
  ],
  joints: [
    { id: 'jl', type: 'fixed', parent: 'chassis', child: 'left', parent_pos: [0.3, 0, -0.4] },
    { id: 'jr', type: 'fixed', parent: 'chassis', child: 'right', parent_pos: [0.3, 0, 0.4] },
    { id: 'jt', type: 'fixed', parent: 'chassis', child: 'tray', parent_pos: [0, 0.4, 0] },
  ],
  components: [{ type: 'battery', link: 'chassis', size: [0.3, 0.1, 0.2] }],
});

const edited = (change) => {
  const design = buggy();
  change?.(design);
  const { ok, errors, resolved } = validateAdf1Structure(design);
  assert.ok(ok, errors.join('; '));
  return resolved;
};
const evaluate = (design, geometryCache, options = FULL) => evaluateDesignInThread(design, { ...options, geometryCache });

/** A result without what differs between any two runs: memory, and the time and the order of colours in STEP. */
const comparable = ({ rssBytes, stepBytes, ...rest }) => ({
  ...rest,
  step: stepBytes && new TextDecoder().decode(stepBytes)
    .replace(/(FILE_NAME\('[^']*',')[^']*'/, '$1')
    .split(/#\d+ = MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION/)[0],
});

class Counting extends GeometryCache {
  hits = 0;
  misses = 0;
  get(key) {
    const value = super.get(key);
    if (value) this.hits += 1; else this.misses += 1;
    return value;
  }
}

describe('CAD geometry cache', () => {
  it('drops the least recently used entries, by count and by bytes', () => {
    const byCount = new GeometryCache({ maxEntries: 2, maxBytes: 1e6 });
    byCount.set('a', 1, 0);
    byCount.set('b', 2, 0);
    byCount.get('a');
    byCount.set('c', 3, 0);
    assert.deepEqual([...byCount.entries.keys()], ['a', 'c']);

    const byBytes = new GeometryCache({ maxEntries: 100, maxBytes: 10000 });
    for (let i = 0; i < 50; i++) byBytes.set(`k${i}`, i, 2000);
    assert.ok(byBytes.bytes <= 10000 && byBytes.entries.size >= 2);
    const kept = [...byBytes.entries.keys()];
    byBytes.set('huge', 0, 20000);
    assert.deepEqual([...byBytes.entries.keys()], kept, 'an entry over the limit must not push out the rest');
    byBytes.set('k49', 'again', 100);
    for (const key of kept) byBytes.delete(key);
    assert.equal(byBytes.bytes, 0);
  });

  it('gives different inputs different keys, also where JSON writes them the same', () => {
    const box = (x) => ({ op: 'box', size: [x, 1, 1] });
    const inputs = [0.3, 0.30000000000000004, 0, -0, null, Infinity, -Infinity, NaN, '0.3'].map(box);
    assert.equal(new Set(inputs.map((x) => contentKey(x))).size, inputs.length);
    assert.equal(contentKey(box(0.3), 1), contentKey(box(0.3), 1));
    assert.notEqual(contentKey('a', 'bc'), contentKey('ab', 'c'));
  });

  it('returns what a fresh evaluation returns, edit after edit on one cache', async () => {
    const cache = new GeometryCache();
    const first = (d) => d.links[0].solids[0];
    const edits = [
      null,
      (d) => { d.name = 'Renamed'; },
      (d) => { d.components[0].size[0] = 0.31; },
      (d) => { first(d).material = 'titanium'; },
      (d) => { first(d).color = '#123456'; },
      (d) => { first(d).cad.a.size[0] = 1.0000000000000002; },
      (d) => { first(d).cad.rot = [0, 5, 0]; },
      (d) => { d.links[0].collision.max_verts = 8; },
      (d) => { d.links[0].collision = { mode: 'convex_hull' }; },
      (d) => { d.links[3].solids.reverse(); },
      (d) => { d.links[3].solids.push({ material: 'steel', cad: { op: 'sphere', radius: 0.1 } }); },
      (d) => { d.links[3].solids.pop(); },
      (d) => { d.links[1].solids[0].cad.radius = 0.25; },
      null,
    ];
    for (const [i, change] of edits.entries()) {
      const design = edited(change);
      const options = i % 2 ? FULL : { includeStep: false, includeMeshes: false };
      assert.deepEqual(
        comparable(await evaluate(design, cache, options)),
        comparable(await evaluate(design, keepNothing(), options)),
        `edit ${i}`,
      );
    }
    for (const mesh of [{ meshTolerance: 0.1 }, { angularTolerance: 0.9 }]) {
      assert.deepEqual(
        comparable(await evaluate(edited(), cache, { ...FULL, ...mesh })),
        comparable(await evaluate(edited(), keepNothing(), { ...FULL, ...mesh })),
      );
    }
  });

  it('works out only what an edit changed', async () => {
    const cache = new Counting();
    const misses = async (change, options = { includeStep: false }) => {
      const before = cache.misses;
      await evaluate(edited(change), cache, options);
      return cache.misses - before;
    };
    assert.equal(await misses(), 7, 'four different solids and three different links');
    assert.equal(await misses(), 0);
    assert.equal(await misses((d) => { d.name = 'Renamed'; d.components[0].size[0] = 0.4; }), 0);
    assert.equal(await misses((d) => { d.links[0].solids[0].material = 'steel'; }), 1, 'the mass, not the hulls');
    assert.equal(await misses((d) => { d.links[0].collision.max_hulls = 3; }), 1, 'the hulls, not the solid');
    assert.equal(await misses((d) => { d.links[1].solids[0].cad.radius = 0.21; }), 2);
    assert.equal(await misses(null, { includeStep: false, meshTolerance: 0.02 }), 7);
    assert.equal(await misses(null, { includeStep: false, angularTolerance: 0.31 }), 7);
  });

  it('gives the same result when it drops entries in the middle of an evaluation', async () => {
    const clean = comparable(await evaluate(edited(), keepNothing()));
    for (const limits of [{ maxEntries: 1, maxBytes: 1e9 }, { maxEntries: 1e6, maxBytes: 4000 }]) {
      const cache = new GeometryCache(limits);
      const runs = [await evaluate(edited(), cache), ...await Promise.all([evaluate(edited(), cache), evaluate(edited(), cache)])];
      for (const run of runs) assert.deepEqual(comparable(run), clean);
      assert.ok(cache.entries.size <= limits.maxEntries && cache.bytes <= limits.maxBytes);
    }
  });

  it('shares nothing a caller could change', async () => {
    const cache = new GeometryCache();
    const clean = comparable(structuredClone(await evaluate(edited(), cache)));
    const wreck = (value) => {
      if (ArrayBuffer.isView(value)) return void value.fill(99);
      for (const [key, inner] of Object.entries(value)) {
        if (inner && typeof inner === 'object') wreck(inner);
        else value[key] = 'changed';
      }
    };
    wreck(await evaluate(edited(), cache));
    assert.deepEqual(comparable(await evaluate(edited(), cache)), clean);
  });

  it('keeps nothing of a solid the kernel refuses, and refuses it every time', async () => {
    const cache = new GeometryCache();
    const bad = edited((d) => {
      d.links[3].solids[1].cad = { op: 'fillet', radius: 0.4, target: { op: 'box', size: [0.3, 0.3, 0.3] } };
    });
    const refusal = async (c) => evaluate(bad, c).then(() => assert.fail('expected a refusal'), (err) => err.message);
    const message = await refusal(keepNothing());
    assert.equal(await refusal(cache), message);
    assert.equal(await refusal(cache), message);
    assert.deepEqual(comparable(await evaluate(edited(), cache)), comparable(await evaluate(edited(), keepNothing())));
  });

  it('still has its meshes after a worker has given a result away', async () => {
    const pool = new CadWorkerPool({ maxWorkers: 1 });
    try {
      const first = await pool.evaluate(edited(), FULL);
      const second = await pool.evaluate(edited(), FULL);
      assert.ok(first.link_meshes.chassis[0].vertices.length > 0);
      assert.deepEqual(comparable(second), comparable(first));
    } finally {
      await pool.close();
    }
  });
});
