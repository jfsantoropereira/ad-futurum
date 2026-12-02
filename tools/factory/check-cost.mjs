#!/usr/bin/env node
// Draw calls and triangles for the worst cases (review item 9), and the
// lifecycle counts (item 11). Budget: 150 calls and 300k triangles on screen.
//   node tools/factory/check-cost.mjs [stand] [rack] [life]
import { player, setMode, addCargo, save, founderId, launch, open, step, state, hook, settle, until, tapButton, log, shot } from './lib.mjs';

const only = process.argv.slice(2);
const run = (n) => !only.length || only.includes(n);
const results = [];
const check = (name, ok, detail) => { results.push([name, ok]); log((ok ? 'PASS ' : 'FAIL ') + name, detail); };
const BUDGET = { calls: 150, triangles: 300000 };
const browser = await launch();

/** Every pass of the next renders: the picture, and the shadow and contact maps when they refresh. */
async function passes(p) {
  return p.evaluate(() => {
    const { scene, renderer } = window.__adf;
    const raw = renderer.render, frames = [];
    let cur = null;
    renderer.render = function (...args) {
      raw.apply(this, args);
      cur.push({ target: this.getRenderTarget()?.width || 'canvas', calls: this.info.render.calls, triangles: this.info.render.triangles });
    };
    // 50 frames covers the rig's periodic shadow refresh
    for (let i = 0; i < 50; i++) { cur = []; scene.update(0.016); scene.render(renderer); frames.push(cur); }
    renderer.render = raw;
    const idle = frames.find((f) => f.length === 1)?.[0];
    const refresh = frames.find((f) => f.length > 1) || [];
    return { idle, refresh, programs: renderer.info.programs.length, memory: { ...renderer.info.memory } };
  });
}

try {
  if (run('stand')) {
    const t = await player('Spheres600');
    const id = await save(t, '600 Spheres', [{ type: 'sphere', radius: 0.05, material: 'aluminum', array: { count: [10, 6, 10], step: [0.12, 0.12, 0.12] } }]);
    const p = await open(browser, '/#/factory/' + id, { token: t });
    await step(p, 80);
    const c = await passes(p);
    const s = await state(p);
    const png = await shot(p, '08-stand-600-spheres', 5);
    check('600 spheres on the stand within budget', c.idle.calls <= BUDGET.calls && c.idle.triangles <= BUDGET.triangles, { ...c, detail: s.detail, baked: s.baked, png });
    await p.context().close();
  }

  if (run('rack')) {
    const t = await player('Rack240');
    const id = await save(t, '20 spheres per piece', [{ type: 'sphere', radius: 0.005, material: 'aluminum', array: { count: [5, 2, 2], step: [0.012, 0.012, 0.012] } }]);
    const big = await save(t, 'Sphere Cluster', [{ type: 'sphere', radius: 0.12, material: 'aluminum', shell: 0.002, array: { count: [5, 2, 2], step: [0.3, 0.3, 0.3] } }]);
    await setMode(t, 'pallets');
    for (let s = 0; s < 6; s++) await addCargo(t, s % 2 ? big : id, 40, s);
    const p = await open(browser, '/#/factory/' + big, { token: t });
    await hook(p, 'focus', 'ship'); await step(p, 80);
    await until(p, () => window.__adf.scene.test.state().ship.copies === 240, null, 20000);
    const c = await passes(p);
    const s = await state(p);
    const png = await shot(p, '08-rack-240-pieces', 5);
    check('240 pieces on the rack within budget', c.idle.calls <= BUDGET.calls && c.idle.triangles <= BUDGET.triangles, { ...c, ship: s.ship, png });
    await p.context().close();
  }

  if (run('life')) {
    // item 11: round trips, picks, 50 pasted colours and a refusal interrupted by leaving
    const t = await player('Lifecycle');
    const pup = await founderId('Pup'), barrow = await founderId('Barrow');
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    const count = () => p.evaluate(() => { const r = window.__adf.renderer; window.__adf.scene.render?.(r); return { geometries: r.info.memory.geometries, textures: r.info.memory.textures, programs: r.info.programs.length, uses: r.info.programs.reduce((a, x) => a + x.usedTimes, 0) }; });
    const nav = async (h) => { await p.evaluate((h) => window.__adf.nav(h), h); await p.waitForFunction(() => window.__adf.ready === true); await settle(400); await step(p, 30); };
    // warm: every view once, the starbase too (scenes stay loaded once visited)
    await nav('#/starbase'); await nav('#/factory/' + barrow); await nav('#/factory/' + pup);
    await tapButton(p, 'Paste'); await p.locator('textarea').fill(JSON.stringify({ format: 'adf/0', name: 'Tint', parts: [{ type: 'box', material: 'aluminum', size: [1, 1, 1], color: '#123456' }] }));
    await settle(400); await step(p, 10); await p.keyboard.press('Escape'); await step(p, 10);
    await tapButton(p, 'Pallet', '.fx-env'); await step(p, 40); await tapButton(p, 'Pallet', '.fx-env'); await step(p, 40);
    await hook(p, 'focus', 'ship'); await step(p, 30); await hook(p, 'focus', 'design'); await step(p, 30);
    for (let i = 0; i < 4; i++) { await nav('#/starbase'); await nav('#/factory/' + (i % 2 ? pup : barrow)); }
    // from here on, everything has been drawn once: nothing may grow
    const start = await count();
    for (let i = 0; i < 6; i++) { await nav('#/starbase'); await nav('#/factory/' + (i % 2 ? pup : barrow)); }
    const trips = await count();
    await tapButton(p, 'Paste');
    for (let i = 0; i < 50; i++) {
      const color = '#' + (0x203040 + i * 0x030507).toString(16).padStart(6, '0').slice(-6);
      await p.locator('textarea').fill(JSON.stringify({ format: 'adf/0', name: 'Tint', parts: [{ type: 'box', material: 'aluminum', size: [1, 1, 1], color }] }));
      await p.evaluate(() => new Promise((r) => setTimeout(r, 300)));
      if (i % 10 === 9) await step(p, 3);
    }
    await p.keyboard.press('Escape'); await step(p, 20);
    await nav('#/factory/' + pup);
    const end = await count();
    log('lifecycle phases', { start, trips, end, programs: await p.evaluate(() => window.__adf.renderer.info.programs.map((x) => x.name + ':' + x.usedTimes)) });
    check('no growth over the lifecycle run', end.geometries <= start.geometries + 2 && end.programs <= start.programs && end.uses <= start.uses + 2, { start, end });
    // a refusal shake cut short by leaving leaves no yaw behind
    await p.route('**/api/manifest/items', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"window_closed"}' }));
    await tapButton(p, 'Load'); await settle(500); await step(p, 2);
    await nav('#/starbase'); await nav('#/factory/' + pup);
    const yaw = await p.evaluate(() => window.__adf.scene.scene.children.filter((o) => o.isGroup).map((o) => o.rotation.y).filter((y) => Math.abs(y) > 1e-6 && Math.abs(y) < 0.2));
    check('leaving during a refusal leaves no yaw', yaw.length === 0, { yaw });
    await p.context().close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok);
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`);
process.exit(failed.length ? 1 : 0);
