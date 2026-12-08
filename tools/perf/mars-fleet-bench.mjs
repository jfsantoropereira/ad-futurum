#!/usr/bin/env node
// Headless Playwright/Chromium benchmark & visual verification for Mars adf/1 fleet rendering.
// Spins up an isolated local Vite + static mock server on 127.0.0.1:0 (never touches production)
// and injects a synthetic 150-300 adf/1 vehicle fleet into Jezero across Near, Mid, and Far rings.
//
// Usage:
//   node tools/perf/mars-fleet-bench.mjs [--fleet 200] [--frames 45] [--out /tmp/perf-out] [--label after] [--viewports desktop,mobile]

import http from 'node:http';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const has = (name) => args.includes('--' + name);

const FLEET_SIZE = Math.max(30, Number(opt('fleet', 200)));
const MEASURED_FRAMES = Math.max(15, Number(opt('frames', 45)));
const OUT_DIR = opt('out', '');
const LABEL = opt('label', 'run');
const VIEWPORTS = opt('viewports', 'desktop,mobile').split(',').filter(Boolean);
const NO_SHOTS = has('no-shots');

const CENTER_X = 1850;
const CENTER_Z = -4250;

function buildSyntheticFleet(count) {
  const files = ['pathfinder-rover.json', 'pathfinder-rover-b.json', 'pathfinder-rover-c.json'];
  const nearCount = Math.min(20, Math.max(8, Math.round(count * 0.10)));
  const midCount = Math.min(Math.round(count * 0.40), count - nearCount);
  const farCount = Math.max(0, count - nearCount - midCount);

  const machines = [];
  let idx = 0;

  // Deterministic pseudo-random helper
  const rng = (seed) => {
    let s = (seed * 2654435761) >>> 0;
    s = Math.imul(s ^ (s >>> 16), 2246822507) >>> 0;
    s = Math.imul(s ^ (s >>> 13), 3266489909) >>> 0;
    return ((s ^ (s >>> 16)) >>> 0) / 4294967296;
  };

  // Ring 1: Near cluster (6m .. 44m) in visible arcs around CENTER
  for (let i = 0; i < nearCount; i++, idx++) {
    const ring = i < 8 ? 0 : 1;
    const r = ring === 0 ? 7 + (i % 8) * 1.4 : 20 + ((i - 8) / Math.max(1, nearCount - 8)) * 24;
    const angle = (i / Math.max(1, nearCount)) * Math.PI * 2 + 0.3;
    const x = +(CENTER_X + Math.cos(angle) * r).toFixed(2);
    const z = +(CENTER_Z + Math.sin(angle) * r).toFixed(2);
    const rot_y = Math.round(((angle * 180) / Math.PI + 90) % 360);
    machines.push({
      key: `bench-adf1-${String(idx).padStart(3, '0')}`,
      file: files[idx % files.length],
      name: `Pathfinder N${i + 1}`,
      pos: [x, z],
      rot_y,
      _ring: 'near',
    });
  }

  // Ring 2: Mid cluster (65m .. 215m)
  for (let i = 0; i < midCount; i++, idx++) {
    const t = i / Math.max(1, midCount);
    const r = 68 + t * 145 + (rng(idx + 17) - 0.5) * 10;
    const angle = i * 2.399963229728653; // golden angle for uniform disc spread
    const x = +(CENTER_X + Math.cos(angle) * r).toFixed(2);
    const z = +(CENTER_Z + Math.sin(angle) * r).toFixed(2);
    const rot_y = Math.round(rng(idx + 91) * 360);
    machines.push({
      key: `bench-adf1-${String(idx).padStart(3, '0')}`,
      file: files[idx % files.length],
      name: `Pathfinder M${i + 1}`,
      pos: [x, z],
      rot_y,
      _ring: 'mid',
    });
  }

  // Ring 3: Far cluster (265m .. 540m)
  for (let i = 0; i < farCount; i++, idx++) {
    const t = i / Math.max(1, farCount);
    const r = 270 + t * 260 + (rng(idx + 31) - 0.5) * 18;
    const angle = (idx + 5) * 2.399963229728653;
    const x = +(CENTER_X + Math.cos(angle) * r).toFixed(2);
    const z = +(CENTER_Z + Math.sin(angle) * r).toFixed(2);
    const rot_y = Math.round(rng(idx + 131) * 360);
    machines.push({
      key: `bench-adf1-${String(idx).padStart(3, '0')}`,
      file: files[idx % files.length],
      name: `Pathfinder F${i + 1}`,
      pos: [x, z],
      rot_y,
      _ring: 'far',
    });
  }

  return machines;
}

function tintAdf1Design(baseDesign, name, primaryHex, stripeHex) {
  const copy = JSON.parse(JSON.stringify(baseDesign));
  copy.name = name;
  for (const link of copy.links || []) {
    for (const solid of link.solids || []) {
      if (solid.color === '#eceae4') solid.color = primaryHex;
      else if (solid.color === '#d97724') solid.color = stripeHex;
    }
  }
  return copy;
}

async function startLocalServer(fleet) {
  const contentDir = path.join(ROOT, 'content');
  const rawSite = JSON.parse(await readFile(path.join(contentDir, 'season0/site-jezero.json'), 'utf8'));
  const rawRover = JSON.parse(await readFile(path.join(contentDir, 'season0/pathfinder-rover.json'), 'utf8'));

  const synthSite = {
    ...rawSite,
    machines: fleet.map(({ _ring, ...rest }) => rest),
  };
  const roverB = tintAdf1Design(rawRover, 'Pathfinder Rocker-Bogie B', '#dce5ee', '#2c7fb8');
  const roverC = tintAdf1Design(rawRover, 'Pathfinder Rocker-Bogie C', '#e6dec8', '#b8422c');

  const fsAllow = [ROOT];
  try { fsAllow.push(realpathSync(path.join(ROOT, 'node_modules'))); } catch { /* ignore */ }

  const vite = await createViteServer({
    configFile: path.join(ROOT, 'vite.config.js'),
    server: { middlewareMode: true, hmr: false, ws: false, fs: { allow: fsAllow } },
    appType: 'mpa',
    logLevel: 'error',
  });

  const mime = {
    '.json': 'application/json; charset=utf-8',
    '.bin': 'application/octet-stream',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const p = urlObj.pathname;

    // Synthetic site layout & adf/1 design variants
    if (p === '/content/season0/site-jezero.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(synthSite));
      return;
    }
    if (p === '/content/season0/pathfinder-rover-b.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(roverB));
      return;
    }
    if (p === '/content/season0/pathfinder-rover-c.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(roverC));
      return;
    }

    // Serve remaining /content/* from local worktree
    if (p.startsWith('/content/')) {
      const rel = p.slice('/content/'.length);
      if (rel.includes('..')) { res.writeHead(403); res.end(); return; }
      try {
        const buf = await readFile(path.join(contentDir, rel));
        res.writeHead(200, { 'Content-Type': mime[path.extname(rel)] || 'application/octet-stream' });
        res.end(buf);
        return;
      } catch {
        res.writeHead(404);
        res.end();
        return;
      }
    }

    // Clean mock responses for API endpoints (keeps headless bench offline & zero console errors)
    if (p.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      if (p === '/api/presence') {
        res.end(JSON.stringify({ now: new Date().toISOString(), viewers: 1, ships: 0, transits: [] }));
        return;
      }
      if (p === '/api/session') {
        res.end(JSON.stringify({ spectator: true, player: null }));
        return;
      }
      if (p === '/api/designs/batch') {
        const ids = (urlObj.searchParams.get('ids') || '').split(',').filter(Boolean);
        const designs = {};
        for (const id of ids) {
          if (id === 'bench-landed-design') designs[id] = { id, design: roverB };
        }
        res.end(JSON.stringify({ designs, retry: [] }));
        return;
      }
      if (p === '/api/designs/bench-landed-design') {
        res.end(JSON.stringify({ design: roverB }));
        return;
      }
      if (p.endsWith('/landed')) {
        res.end(JSON.stringify({ time: Date.now(), things: [] }));
        return;
      }
      if (p.endsWith('/reactors')) {
        res.end(JSON.stringify({ time: Date.now(), reactors: [] }));
        return;
      }
      if (p.endsWith('/land')) {
        res.end(JSON.stringify({ time: Date.now(), plots: [], parcels: [] }));
        return;
      }
      if (p.endsWith('/snapshot')) {
        res.end(JSON.stringify({ time: Date.now(), seq: 1, epoch: 'bench', center: [CENTER_X, CENTER_Z], terrain: { version: 'none' }, things: [] }));
        return;
      }
      if (p.endsWith('/tiles')) {
        res.end(JSON.stringify({ tiles: [], bites: [], more: false }));
        return;
      }
      if (p.endsWith('/voxels')) {
        res.end(JSON.stringify({ chunks: [], truncated: false }));
        return;
      }
      res.end('{}');
      return;
    }

    vite.middlewares(req, res, () => {
      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await vite.close();
    },
  };
}

function summarize(arr) {
  if (!arr.length) return { p50: 0, p95: 0, avg: 0, max: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    p50: +s[Math.floor(s.length * 0.5)].toFixed(2),
    p95: +s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(2),
    avg: +avg.toFixed(2),
    max: +s[s.length - 1].toFixed(2),
  };
}

async function runViewport(browser, port, vpName, vpCfg) {
  const context = await browser.newContext({
    viewport: { width: vpCfg.width, height: vpCfg.height },
    deviceScaleFactor: vpCfg.dpr,
    isMobile: vpCfg.mobile,
    hasTouch: vpCfg.mobile,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text();
      if (!/WebSocket|ws:\/\/|EventSource|ERR_CONNECTION/i.test(txt)) errors.push('console: ' + txt);
    }
  });

  const url = `http://127.0.0.1:${port}/#/mars/jezero?at=15.5&debug=1`;
  const tLoad0 = performance.now();
  await page.goto(url, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => window.__adf?.ready === true && window.__adf?.scene?.machines?.ready === true, null, { timeout: 180000 });
  const loadMs = Math.round(performance.now() - tLoad0);

  // Settle terrain & hill shadow bake
  await page.evaluate(async () => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const sc = window.__adf.scene;
    for (let i = 0; i < 60; i++) {
      await frame();
      sc?.light?.heightShadow?.flush?.();
      if (i >= 15 && !((sc?.terrain?.stats?.pending || 0) > 0 || sc?.light?.busy === true)) break;
    }
  });

  const envInfo = await page.evaluate(() => {
    const r = window.__adf.renderer;
    return {
      coarsePointer: typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
      windowDpr: window.devicePixelRatio,
      rendererDpr: +r.getPixelRatio().toFixed(3),
      drawingBuffer: [r.domElement.width, r.domElement.height],
      perf: window.__adf.perf ? { ...window.__adf.perf } : null,
      geometries: r.info.memory.geometries,
      textures: r.info.memory.textures,
      programs: r.info.programs?.length ?? 0,
      machinesCount: window.__adf.scene.machines.list.length,
    };
  });

  async function measureView({ name, tx, tz, dist, pitch, yaw, fov, frames, v3Mode, shotName }) {
    // Move camera and settle 8 frames so LOD & shadow framing stabilize
    await page.evaluate(async ({ tx, tz, dist, pitch, yaw, fov }) => {
      const sc = window.__adf.scene;
      sc.orbit.goal = null;
      sc.orbit.tx = tx;
      sc.orbit.tz = tz;
      sc.orbit.dist = dist;
      sc.orbit.pitch = pitch;
      sc.orbit.yaw = yaw;
      sc.orbit.fov = fov || null;
      sc.orbit.ty = 0;
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      for (let i = 0; i < 8; i++) await frame();
    }, { tx, tz, dist, pitch, yaw, fov });

    const data = await page.evaluate(async ({ frames, v3Mode }) => {
      const sc = window.__adf.scene;
      const r = window.__adf.renderer;
      const rig = sc.light;
      const machines = sc.machines;
      const vp = machines.v3Poses;
      const terrain = sc.terrain;
      const camPos = sc.camera.position;

      // Clear all leftover V3 poses from earlier views so no stale far/near poses bleed across modes
      for (const m of machines.list) vp.clearPose(m.id);
      await new Promise((res) => requestAnimationFrame(res));

      // Pick near & far machines relative to the live camera and actual LOD tiers
      const byCamDist = machines.list
        .map((m) => ({ m, d: Math.hypot(m.x - camPos.x, m.z - camPos.z) }))
        .sort((a, b) => a.d - b.d);

      const nearList = byCamDist
        .filter(({ m, d }) => m.tier === 'near' || (m.tier == null && d < 65))
        .slice(0, 6)
        .map(({ m }) => m);
      const farList = byCamDist
        .filter(({ m, d }) => (m.tier === 'far' || d > 290) && d > 260)
        .slice(0, 40)
        .map(({ m }) => m);

      const activeStream = v3Mode === 'near+far'
        ? [...nearList, ...farList]
        : v3Mode === 'far-only'
          ? farList
          : [];

      // Compute rest local link poses from one design instance or approximate chassis pose
      const basePoses = new Map();
      for (const m of activeStream) {
        const gy = terrain.heightAt(m.pos[0], m.pos[1]);
        const linkOrder = (m.design?.links || []).map((l) => l.id);
        basePoses.set(m.id, { x: m.pos[0], y: gy + 0.88, z: m.pos[1], linkOrder });
      }

      const origSetRT = r.setRenderTarget.bind(r);
      let shadowPasses = 0, contactPasses = 0;
      r.setRenderTarget = (t, ...a) => {
        if (t === rig.targets.shadow) shadowPasses++;
        else if (t === rig.targets.contact) contactPasses++;
        return origSetRT(t, ...a);
      };

      const frameMs = [];
      const drawCalls = [];
      const triangles = [];
      const tStart = performance.now();
      let prevT = tStart;
      let lastPoseMs = 0;

      // Wait one frame before starting measurement
      await new Promise((res) => requestAnimationFrame(res));
      prevT = performance.now();
      const tMeasure0 = prevT;

      for (let i = 0; i < frames; i++) {
        const now = performance.now();
        // Inject synthetic 20 Hz V3 pose frames with wall-clock elapsed phase so motion/s is frame-rate independent
        if (activeStream.length && (now - lastPoseMs >= 48 || i === 0)) {
          lastPoseMs = now;
          const phase = ((now - tMeasure0) / 1000) * 2.4;
          const batch = [];
          for (let k = 0; k < activeStream.length; k++) {
            const m = activeStream[k];
            const bp = basePoses.get(m.id);
            const dx = Math.sin(phase + k * 0.5) * 0.6;
            const dz = Math.cos(phase + k * 0.5) * 0.6;
            const yawRad = phase * 0.25 + k * 0.3;
            const qy = Math.sin(yawRad * 0.5);
            const qw = Math.cos(yawRad * 0.5);
            const links = bp.linkOrder.map((lid, li) => {
              if (li === 0) return [bp.x + dx, bp.y, bp.z + dz, qw, 0, qy, 0];
              // Offset child links roughly around chassis so articulated wheels/arms move visibly
              const ox = (li % 3 - 1) * 0.65;
              const oy = li <= 1 ? 0.5 : -0.45;
              const oz = (li % 2 ? 0.65 : -0.65);
              return [bp.x + dx + ox, bp.y + oy, bp.z + dz + oz, qw, 0, qy, 0];
            });
            batch.push({ id: m.id, link_ids: bp.linkOrder, links, status: 'driving' });
          }
          vp.ingestFrame({ type: 'pose_frame', site: 'jezero', machines: batch }, now);
        }

        await new Promise((res) => requestAnimationFrame(res));
        const after = performance.now();
        frameMs.push(after - prevT);
        prevT = after;
        drawCalls.push(r.info.render.calls);
        triangles.push(r.info.render.triangles);
      }

      const elapsedS = Math.max(0.001, (performance.now() - tMeasure0) / 1000);
      r.setRenderTarget = origSetRT;

      return {
        frames,
        elapsedS: +elapsedS.toFixed(2),
        frameMs,
        drawCalls,
        triangles,
        shadowPasses,
        contactPasses,
        shadowPerSec: +(shadowPasses / elapsedS).toFixed(2),
        contactPerSec: +(contactPasses / elapsedS).toFixed(2),
        shadowPerFrame: +(shadowPasses / frames).toFixed(3),
        contactPerFrame: +(contactPasses / frames).toFixed(3),
        streamTargets: { near: nearList.length, far: farList.length },
        memory: {
          geometries: r.info.memory.geometries,
          textures: r.info.memory.textures,
          programs: r.info.programs?.length ?? 0,
        },
        dprAfter: +r.getPixelRatio().toFixed(3),
        perf: window.__adf.perf ? { ...window.__adf.perf } : null,
        machineStats: { ...machines.stats },
      };
    }, { frames, v3Mode });

    if (OUT_DIR && !NO_SHOTS && shotName) {
      await mkdir(OUT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(OUT_DIR, shotName) });
    }

    const ft = summarize(data.frameMs);
    const dc = summarize(data.drawCalls);
    const tri = summarize(data.triangles);
    return {
      name,
      v3Mode,
      frames: data.frames,
      elapsedS: data.elapsedS,
      fpsAvg: +(1000 / Math.max(0.1, ft.avg)).toFixed(1),
      frameMs: ft,
      drawCalls: dc,
      trianglesAvg: Math.round(tri.avg),
      shadowPasses: data.shadowPasses,
      contactPasses: data.contactPasses,
      shadowPerSec: data.shadowPerSec,
      contactPerSec: data.contactPerSec,
      shadowPerFrame: data.shadowPerFrame,
      contactPerFrame: data.contactPerFrame,
      streamTargets: data.streamTargets,
      memory: data.memory,
      dprAfter: data.dprAfter,
      perf: data.perf,
      machineStats: data.machineStats,
      shot: (OUT_DIR && !NO_SHOTS && shotName) ? path.join(OUT_DIR, shotName) : null,
    };
  }

  const views = [];
  views.push(await measureView({
    name: 'closeup-articulated',
    tx: CENTER_X, tz: CENTER_Z, dist: 24, pitch: 18, yaw: 35, fov: 48,
    frames: MEASURED_FRAMES,
    v3Mode: 'near+far',
    shotName: `closeup-${vpName}.png`,
  }));

  views.push(await measureView({
    name: 'far-v3-shadow-isolation',
    tx: CENTER_X, tz: CENTER_Z, dist: 45, pitch: 22, yaw: 35, fov: 48,
    frames: MEASURED_FRAMES,
    v3Mode: 'far-only',
    shotName: null,
  }));

  views.push(await measureView({
    name: 'mid-instanced-cluster',
    tx: CENTER_X + 75, tz: CENTER_Z - 55, dist: 145, pitch: 24, yaw: 40, fov: 46,
    frames: MEASURED_FRAMES,
    v3Mode: 'none',
    shotName: `mid-${vpName}.png`,
  }));

  views.push(await measureView({
    name: 'far-overview',
    tx: CENTER_X, tz: CENTER_Z, dist: 430, pitch: 28, yaw: 35, fov: 48,
    frames: MEASURED_FRAMES,
    v3Mode: 'none',
    shotName: `far-${vpName}.png`,
  }));

  // Verify picking, follow, landed adf/1 lifecycle (pick, setHidden, drop ghost/pose cleanup) + clean dispose leak check
  const lifecycle = await page.evaluate(async ({ cx, cz }) => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const sc = window.__adf.scene;
    const r = window.__adf.renderer;
    const cam = sc.camera;
    const el = r.domElement;

    // Move close to CENTER so near machines and landed test rover are in view
    sc.orbit.goal = null;
    sc.orbit.tx = cx; sc.orbit.tz = cz; sc.orbit.dist = 24; sc.orbit.pitch = 18; sc.orbit.yaw = 35; sc.orbit.ty = 0;
    for (let i = 0; i < 6; i++) await frame();

    // Test follow & pick API safety on founder machine
    const m0 = sc.machines.list[0];
    const followFn = sc.machines.follow(m0);
    const followPos = followFn ? followFn() : null;
    sc.machines.follow(null);

    // Feed a synthetic landed adf/1 rover, verify build -> pick -> setHidden -> drop (zero ghost & pose cleared)
    let landedCheck = null;
    if (sc.landed) {
      const landedId = 'bench-landed-rover-1';
      sc.landed.feed([{
        id: landedId,
        design_id: 'bench-landed-design',
        site: 'jezero',
        kind: 'machine',
        name: 'Landed Bench Rover',
        owner: { name: 'PLAYER1' },
        deployed: true,
        state: { pos: [cx + 2, cz + 2], heading: 0 },
      }]);
      // Wait for async design fetch + build + LOD tick
      for (let i = 0; i < 60; i++) {
        await frame();
        const st = sc.landed.stats();
        if (st.articulated + st.mid + st.far > 0) break;
      }
      const afterFeed = sc.landed.stats();
      // Project landed rover to screen coords and test landed.pick
      const rect = el.getBoundingClientRect();
      const row = sc.landed.rows().find((x) => x.thing.id === landedId);
      const gy = sc.terrain.heightAt(cx + 2, cz + 2);
      const proj = cam.position.clone().set(cx + 2, gy + 0.8, cz + 2).project(cam);
      const px = (proj.x + 1) / 2 * rect.width + rect.left;
      const py = (1 - proj.y) / 2 * rect.height + rect.top;
      const pickedId = sc.landed.pick(px, py, el, cam);

      // Inject a V3 pose for the landed rover so we can verify drop clears its pose buffer
      const linkOrder = (m0.design?.links || []).map((l) => l.id);
      sc.machines.v3Poses.ingestFrame({
        type: 'pose_frame',
        site: 'jezero',
        machines: [{
          id: landedId,
          link_ids: linkOrder,
          links: linkOrder.map(() => [cx + 2, gy + 0.88, cz + 2, 1, 0, 0, 0]),
          status: 'driving',
        }],
      }, performance.now());
      await frame();

      // Test setHidden detaches articulated rig
      sc.landed.setHidden(landedId);
      await frame();
      const whileHidden = sc.landed.stats();
      sc.landed.setHidden(null);
      await frame();

      // Drop via deployed:false and verify zero ghosts & pose buffer cleared
      sc.landed.feed([{ id: landedId, site: 'jezero', owner: { name: 'PLAYER1' }, deployed: false }]);
      for (let i = 0; i < 4; i++) await frame();
      const afterDrop = sc.landed.stats();
      const poseClearedOnDrop = !sc.machines.v3Poses.hasPose(landedId);

      landedCheck = {
        builtOk: (afterFeed.articulated + afterFeed.mid + afterFeed.far) >= 1,
        pickedOk: pickedId === landedId,
        hiddenDetachedOk: whileHidden.articulated === 0 && whileHidden.mid === 0 && whileHidden.far === 0,
        dropNoGhostOk: afterDrop.things === 0 && afterDrop.articulated === 0 && afterDrop.mid === 0 && afterDrop.far === 0,
        poseClearedOnDrop,
      };
    }

    // Measure geometries before and after machines.dispose() & landed.dispose()
    const beforeDisposeGeos = r.info.memory.geometries;
    sc.landed?.dispose();
    sc.machines.dispose();
    const afterDisposeGeos = r.info.memory.geometries;
    return {
      followedOk: Boolean(followPos && Number.isFinite(followPos.x) && Number.isFinite(followPos.z)),
      landedCheck,
      beforeDisposeGeos,
      afterDisposeGeos,
      freedGeos: beforeDisposeGeos - afterDisposeGeos,
    };
  }, { cx: CENTER_X, cz: CENTER_Z });

  await context.close();
  return { viewport: vpName, config: vpCfg, loadMs, env: envInfo, views, lifecycle, errors };
}

const fleet = buildSyntheticFleet(FLEET_SIZE);
const server = await startLocalServer(fleet);
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'],
});

const VP_PRESETS = {
  desktop: { width: 1280, height: 800, dpr: 1, mobile: false },
  mobile: { width: 390, height: 844, dpr: 3, mobile: true },
};

const results = { label: LABEL, fleetSize: FLEET_SIZE, measuredFrames: MEASURED_FRAMES, timestamp: new Date().toISOString(), viewports: {} };

try {
  for (const name of VIEWPORTS) {
    const cfg = VP_PRESETS[name];
    if (!cfg) continue;
    console.log(`\n=== [${LABEL}] Running ${name} (${cfg.width}x${cfg.height} @ dpr=${cfg.dpr}, fleet=${FLEET_SIZE} adf/1) ===`);
    const res = await runViewport(browser, server.port, name, cfg);
    results.viewports[name] = res;
    console.log(`  load: ${res.loadMs} ms | coarse=${res.env.coarsePointer} | rendererDpr=${res.env.rendererDpr} (native=${res.env.windowDpr}) | buf=${res.env.drawingBuffer.join('x')} | geos=${res.env.geometries} progs=${res.env.programs}`);
    for (const v of res.views) {
      console.log(
        `  [${v.name.padEnd(24)}] calls=${v.drawCalls.avg} (max ${v.drawCalls.max}) | tris=${v.trianglesAvg} | ` +
        `ms p50=${v.frameMs.p50} p95=${v.frameMs.p95} (~${v.fpsAvg} fps) | ` +
        `shadow=${v.shadowPasses} (${v.shadowPerSec}/s, ${v.shadowPerFrame}/f) contact=${v.contactPasses} (${v.contactPerSec}/s) | ` +
        `geos=${v.memory.geometries} dpr=${v.dprAfter}` +
        (v.machineStats?.adf1Near != null ? ` | adf1(N/M/F)=${v.machineStats.adf1Near}/${v.machineStats.adf1Mid}/${v.machineStats.adf1Far}` : ''),
      );
    }
    console.log(`  lifecycle: followedOk=${res.lifecycle.followedOk} landed=${JSON.stringify(res.lifecycle.landedCheck)} geos before/after dispose=${res.lifecycle.beforeDisposeGeos}->${res.lifecycle.afterDisposeGeos} (freed ${res.lifecycle.freedGeos}) | errors=${res.errors.length}`);
    if (res.errors.length) console.log('  ERRORS:', res.errors.slice(0, 10));
  }

  if (OUT_DIR) {
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(path.join(OUT_DIR, `results-${LABEL}.json`), JSON.stringify(results, null, 2));
    console.log(`\nWrote ${path.join(OUT_DIR, `results-${LABEL}.json`)}`);
  }
} finally {
  await browser.close();
  await server.close();
}
