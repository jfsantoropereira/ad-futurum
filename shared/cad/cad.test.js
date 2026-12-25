import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADF1_FORMAT,
  ADF1_LIMITS,
  validateAdf1Structure,
} from '../v3/contract.js';
import { evaluateAdf1, registeredV3Stages } from '../v3/pipeline.js';
import { initCadKernel, buildCadShape, disposeCadObject } from './kernel.js';
import { extractShapeInertia, quatWxyzToMat3 } from './inertia.js';
import { evaluateAdf1WithCad, contentHashForDesign } from './evaluate.js';
import { closeCadPool, CadWorkerPool } from './pool.js';
import { makeSixLinkRoverAdf1 } from './rover-fixture.js';

after(async () => {
  await closeCadPool();
});

describe('Orch 1: Parametric B-Rep CAD Kernel & Exact 3x3 Inertia', () => {
  it('recovers exact 3x3 inertia tensor (< 1e-9 error) on boxes, rotated boxes, and cylinders', async () => {
    const { oc } = await initCadKernel();

    // 1. Uniform box 2.0 x 1.0 x 0.5 at density 2700 kg/m^3
    const rho = 2700;
    const box = buildCadShape(oc, { op: 'box', size: [2.0, 1.0, 0.5] });
    try {
      const p = extractShapeInertia(oc, box, rho);
      const m = 2.0 * 1.0 * 0.5 * rho;
      assert.ok(Math.abs(p.mass_kg - m) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[0][0] - (m / 12) * (1.0 ** 2 + 0.5 ** 2)) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[1][1] - (m / 12) * (2.0 ** 2 + 0.5 ** 2)) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[2][2] - (m / 12) * (2.0 ** 2 + 1.0 ** 2)) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[0][1]) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[0][2]) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[1][2]) < 1e-9);
    } finally {
      disposeCadObject(box);
    }

    // 2. Rotated box (non-zero off-diagonal terms!) — verify R * diag(principal) * R^T == inertia_3x3
    const rotBox = buildCadShape(oc, { op: 'box', size: [2.0, 0.8, 0.4], rot: [25, 40, -15] });
    try {
      const p = extractShapeInertia(oc, rotBox, rho);
      assert.ok(Math.abs(p.inertia_3x3[0][1]) > 1e-2, 'expected non-zero off-diagonal Ixy');
      assert.ok(Math.abs(p.inertia_3x3[0][2]) > 1e-2, 'expected non-zero off-diagonal Ixz');

      const R = quatWxyzToMat3(p.principal_quat);
      const d = p.principal_inertia;
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          const recon = R[i][0] * d[0] * R[j][0] + R[i][1] * d[1] * R[j][1] + R[i][2] * d[2] * R[j][2];
          assert.ok(
            Math.abs(recon - p.inertia_3x3[i][j]) < 1e-9,
            `reconstruction mismatch at [${i}][${j}]: ${recon} vs ${p.inertia_3x3[i][j]}`,
          );
        }
      }
      // Principal eigenvalues must match unrotated box inertias (sorted)
      const m = 2.0 * 0.8 * 0.4 * rho;
      const expectedSorted = [
        (m / 12) * (0.8 ** 2 + 0.4 ** 2),
        (m / 12) * (2.0 ** 2 + 0.4 ** 2),
        (m / 12) * (2.0 ** 2 + 0.8 ** 2),
      ].sort((a, b) => a - b);
      const actualSorted = [...d].sort((a, b) => a - b);
      for (let k = 0; k < 3; k++) {
        assert.ok(Math.abs(actualSorted[k] - expectedSorted[k]) < 1e-9);
      }
    } finally {
      disposeCadObject(rotBox);
    }

    // 3. Cylinder along +Y: radius 0.4, height 1.2
    const r = 0.4, h = 1.2;
    const cyl = buildCadShape(oc, { op: 'cylinder', radius: r, height: h });
    try {
      const p = extractShapeInertia(oc, cyl, 1000);
      const m = Math.PI * r * r * h * 1000;
      const Iyy = 0.5 * m * r * r;
      const Ixx = (1 / 12) * m * (3 * r * r + h * h);
      assert.ok(Math.abs(p.mass_kg - m) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[1][1] - Iyy) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[0][0] - Ixx) < 1e-9);
      assert.ok(Math.abs(p.inertia_3x3[2][2] - Ixx) < 1e-9);
    } finally {
      disposeCadObject(cyl);
    }
  });

  it('supports every adf/1 CAD primitive, sketch, extrude, revolve, loft, boolean, shell, fillet, chamfer, and transform op', async () => {
    const { oc } = await initCadKernel();

    const cases = [
      { name: 'wedge', node: { op: 'wedge', size: [1, 0.5, 0.4] }, expectedVol: 0.1 },
      { name: 'frustum', node: { op: 'cylinder', radius: 0.4, radius_top: 0.2, height: 0.9 }, expectedVol: (Math.PI * 0.9 / 3) * (0.16 + 0.08 + 0.04) },
      { name: 'capsule', node: { op: 'capsule', radius: 0.2, height: 1.0 }, expectedVol: Math.PI * 0.04 * 0.6 + (4 / 3) * Math.PI * 0.008 },
      { name: 'sphere', node: { op: 'sphere', radius: 0.3 }, expectedVol: (4 / 3) * Math.PI * 0.027 },
      { name: 'hemisphere', node: { op: 'hemisphere', radius: 0.3 }, expectedVol: (2 / 3) * Math.PI * 0.027 },
      { name: 'extrude_rect_XY', node: { op: 'extrude', plane: 'XY', depth: 0.5, sketch: { kind: 'rect', size: [1, 0.6] } }, expectedVol: 0.3 },
      { name: 'extrude_circle_YZ', node: { op: 'extrude', plane: 'YZ', depth: 0.4, sketch: { kind: 'circle', radius: 0.25 } }, expectedVol: Math.PI * 0.0625 * 0.4 },
      { name: 'extrude_polygon_XZ', node: { op: 'extrude', plane: 'XZ', depth: 0.2, sketch: { kind: 'polygon', points: [[0, 0], [1, 0], [0, 1]] } }, expectedVol: 0.1 },
      {
        name: 'extrude_path_XZ',
        node: {
          op: 'extrude', plane: 'XZ', depth: 0.2,
          sketch: { kind: 'path', start: [0, 0], segments: [{ to: [1, 0] }, { to: [1, 0.5] }, { to: [0, 0.5] }], closed: true },
        },
        expectedVol: 0.1,
      },
      {
        name: 'revolve_180',
        node: {
          op: 'revolve', axis: 'Y', angle: 180,
          sketch: { kind: 'polygon', points: [[0.2, -0.5], [0.4, -0.5], [0.4, 0.5], [0.2, 0.5]] },
        },
        expectedVol: 0.5 * Math.PI * (0.16 - 0.04) * 1.0,
      },
      {
        name: 'loft',
        node: {
          op: 'loft', plane: 'XZ',
          sections: [
            { offset: -0.3, sketch: { kind: 'rect', size: [0.8, 0.8] } },
            { offset: 0.3, sketch: { kind: 'circle', radius: 0.25 } },
          ],
        },
      },
      {
        name: 'boolean_intersect',
        node: {
          op: 'boolean', mode: 'intersect',
          a: { op: 'box', size: [1, 1, 1] },
          b: { op: 'box', pos: [0.5, 0, 0], size: [1, 1, 1] },
        },
        expectedVol: 0.5,
      },
      {
        name: 'shell_open_top',
        node: { op: 'shell', thickness: 0.05, open_faces: ['+Y'], target: { op: 'box', size: [1, 1, 1] } },
        expectedVol: 1 - 0.9 * 0.95 * 0.9,
      },
      {
        name: 'fillet',
        node: { op: 'fillet', radius: 0.04, target: { op: 'box', size: [0.5, 0.5, 0.5] } },
      },
      {
        name: 'chamfer',
        node: { op: 'chamfer', distance: 0.04, target: { op: 'box', size: [0.5, 0.5, 0.5] } },
      },
      {
        name: 'transform',
        node: { op: 'transform', pos: [1, 2, 3], rot: [0, 90, 0], target: { op: 'box', size: [0.4, 0.4, 0.4] } },
        expectedVol: 0.064,
      },
    ];

    for (const c of cases) {
      const shape = buildCadShape(oc, c.node);
      try {
        const phys = extractShapeInertia(oc, shape, 1);
        assert.ok(phys.volume_m3 > 0, `${c.name}: expected positive volume`);
        if (c.expectedVol !== undefined) {
          assert.ok(
            Math.abs(phys.volume_m3 - c.expectedVol) < 1e-6,
            `${c.name}: volume ${phys.volume_m3} != expected ${c.expectedVol}`,
          );
        }
      } finally {
        disposeCadObject(shape);
      }
    }
  });

  it('evaluates a 6-link articulated Mars rover through the pooled CAD worker stage with STEP & tiered colliders', async () => {
    assert.ok(registeredV3Stages().includes('cad'));

    const rover = makeSixLinkRoverAdf1();
    const check = validateAdf1Structure(rover);
    assert.equal(check.ok, true, check.errors.join('; '));

    const t0 = performance.now();
    const out = await evaluateAdf1WithCad(rover);
    const elapsedMs = performance.now() - t0;

    assert.equal(out.ok, true, `unexpected errors: ${out.errors.join('; ')}`);
    assert.equal(out.stats.format, ADF1_FORMAT);
    assert.equal(out.stats.v3.links_physics.length, 6);
    assert.ok(out.stats.mass_kg > 100, `expected realistic rover mass > 100 kg, got ${out.stats.mass_kg}`);
    assert.ok(out.stats.cost_J > 0);
    assert.ok(out.stats.battery_Wh > 10000);
    assert.equal(out.stats.drive_W, 1200 * 3 + 900 + 500);
    assert.equal(out.content_hash, contentHashForDesign(out.resolved));
    assert.match(out.content_hash, /^[a-f0-9]{64}$/);
    assert.ok(elapsedMs < ADF1_LIMITS.cad_timeout_ms, `evaluation took ${elapsedMs.toFixed(1)} ms`);

    // Verify stowed_bbox differs from deployed bbox because arm_boom & scoop_bucket fold via stowed_q!
    assert.ok(
      out.stats.stowed_bbox.max[0] < out.stats.bbox.max[0] - 0.5,
      `expected stowed X max (${out.stats.stowed_bbox.max[0]}) to fold inward from deployed (${out.stats.bbox.max[0]})`,
    );

    // Verify tiered collision decomposition invariants across all 6 links
    const byId = new Map(out.stats.v3.links_physics.map((l) => [l.id, l]));
    assert.equal(byId.get('wheel_fl').collider_hulls[0].kind, 'cylinder');
    assert.ok(byId.get('scoop_bucket').collider_hulls.length >= 4, 'constructive union scoop must keep >= 4 sub-solid wall hulls');
    assert.ok(byId.get('chassis').collider_hulls.length >= 1, 'CoACD chassis must emit convex hulls');

    for (const lp of out.stats.v3.links_physics) {
      assert.ok(lp.mass_kg > 0, `link ${lp.id} mass > 0`);
      assert.ok(lp.collider_hulls.length >= 1 && lp.collider_hulls.length <= ADF1_LIMITS.max_hull_count);
      for (const h of lp.collider_hulls) {
        if (h.kind === 'convex_hull') {
          assert.ok(h.vertices.length >= 4 && h.vertices.length <= ADF1_LIMITS.max_hull_verts);
        }
      }
    }

    // Verify lossless ISO-10303-21 STEP output
    assert.ok(out.stepBytes instanceof Uint8Array && out.stepBytes.byteLength > 1000);
    const stepText = new TextDecoder().decode(out.stepBytes);
    assert.ok(stepText.startsWith('ISO-10303-21;'), 'STEP must start with ISO-10303-21;');
    assert.ok(stepText.includes('END-ISO-10303-21;'), 'STEP must end with END-ISO-10303-21;');

    // Verify pipeline `evaluateAdf1` directly hits the registered `'cad'` stage and cache
    const out2 = await evaluateAdf1(rover);
    assert.equal(out2.ok, true);
    assert.equal(out2.stats.content_hash, out.content_hash);
    assert.equal(out2.stats.mass_kg, out.stats.mass_kg);
  });

  it('recycles workers cleanly when RSS threshold is exceeded', async () => {
    // Use an artificially tiny maxRssBytes (1 byte) to verify pool recycling works deterministically
    const pool = new CadWorkerPool({ maxWorkers: 1, maxRssBytes: 1 });
    try {
      const tinyDesign = validateAdf1Structure({
        format: ADF1_FORMAT,
        name: 'Tiny Cube',
        links: [{ id: 'base', root: true, solids: [{ material: 'steel', cad: { op: 'box', size: [0.2, 0.2, 0.2] } }] }],
      }).resolved;
      await pool.evaluate(tinyDesign, { includeStep: false, includeMeshes: false });
      assert.equal(pool.stats().recycled, 1);
    } finally {
      await pool.close();
    }
  });

  it('keeps a worker however large the rest of the process is', async () => {
    const cube = validateAdf1Structure({
      format: ADF1_FORMAT,
      name: 'Cube',
      links: [{ id: 'base', root: true, solids: [{ material: 'steel', cad: { op: 'box', size: [0.2, 0.2, 0.2] } }] }],
    }).resolved;
    const opts = { includeStep: false, includeMeshes: false };
    const mb = 1024 * 1024;
    const pool = new CadWorkerPool({ maxWorkers: 1 });
    try {
      await pool.evaluate(cube, opts);
      const [before] = pool.stats().rssBytes;
      assert.ok(before > 64 * mb, `the kernel's WASM memory must be counted, got ${before}`);

      // The server's own data, not the worker's.
      const ballast = Buffer.alloc(200 * mb, 1);
      pool.maxRssBytes = before + 100 * mb;
      await pool.evaluate(cube, opts);
      const { rssBytes: [after], recycled } = pool.stats();
      assert.equal(ballast.length, 200 * mb);
      assert.equal(recycled, 0);
      assert.ok(after < before + 100 * mb, `reported ${after} after ${before}`);
    } finally {
      await pool.close();
    }
  });
});
