import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { ECON } from '../shared/constants.js';
import { point } from '../shared/sim/program.js';
import { MATERIALS } from '../shared/materials.js';
import { PROVING_COURSE_VERSION } from '../shared/terrain/proving-ground.js';
import { BODY_LIMIT, designContent, makeDesign, requireValue, SITES } from './input.js';
// (a layout's program may use the world's own actions, such as a digger's escape)
import { validateWorldProgram as validateProgram } from './world-program.js';
import { plotRoom } from './landing.js';

const fileName = /^[\w.-]+\.json$/i;
const layoutKey = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const isKey = (value) => typeof value === 'string' && layoutKey.test(value);
const isPoint = (value) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);
const MAX_LINK_POINTS = 1000;
const MAX_LINK_WIDTH_M = { cable: 1, road: 100 };
const MAX_CONDUCTOR_AREA_MM2 = 100000;

function loadLinks(raw, placements) {
  requireValue(Array.isArray(raw), 'Invalid links list');
  const byKey = new Map(placements.filter(({ key }) => key !== undefined).map((p) => [p.key, p]));
  const ids = new Set();
  return raw.map((link) => {
    const { id, type, width_m, points, conductor } = link ?? {};
    requireValue(isKey(id) && !ids.has(id), 'Invalid or duplicate link id');
    ids.add(id);
    requireValue(type === 'cable' || type === 'road', 'Invalid link type');
    requireValue(Number.isFinite(width_m) && width_m > 0 && width_m <= MAX_LINK_WIDTH_M[type], 'Invalid link width');
    requireValue(Array.isArray(points) && points.length >= 2 && points.length <= MAX_LINK_POINTS,
      `A link needs 2..${MAX_LINK_POINTS} points`);
    const endpoints = {};
    const path = points.map((point, i) => {
      if (isPoint(point)) return point;
      requireValue(i === 0 || i === points.length - 1, 'Only link endpoints can reference placements');
      const placement = byKey.get(point?.placement);
      requireValue(placement, 'Invalid link endpoint');
      endpoints[i === 0 ? 'from_placement_id' : 'to_placement_id'] = placement.id;
      return placement.pos;
    });
    let length_m = 0;
    for (let i = 1; i < path.length; i++) {
      length_m += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    }
    requireValue(Number.isFinite(length_m) && length_m > 0, 'Invalid link length');
    const geometry = { id, type, width_m, points: path, length_m, ...endpoints };
    if (type === 'road') {
      requireValue(conductor === undefined, 'Roads cannot specify a conductor');
      return geometry;
    }
    const { material, area_mm2 } = conductor ?? {};
    requireValue(material === 'copper' || material === 'aluminum', 'Invalid cable conductor material');
    requireValue(Number.isFinite(area_mm2) && area_mm2 > 0 && area_mm2 <= MAX_CONDUCTOR_AREA_MM2,
      'Invalid cable conductor area');
    const diameter_m = 2 * Math.sqrt(area_mm2 / Math.PI) / 1000;
    requireValue(width_m >= diameter_m, 'Cable width is smaller than its conductor diameter');
    const metal = MATERIALS[material];
    const mass_kg = length_m * (area_mm2 * 1e-6) * metal.density;
    const cost_J = mass_kg * metal.energy * 1e6 * (1 + ECON.structure_manufacturing_factor);
    requireValue(Number.isFinite(cost_J) && cost_J > 0, 'Invalid cable mass or cost');
    return { ...geometry, conductor: { material, area_mm2 }, mass_kg, cost_J };
  });
}

// One way only: a content file rolled back must not move every ship back again.
const machineToStructure = (a, b) => (a?.kind ?? 'machine') === 'machine' && b?.kind === 'structure' &&
  designContent({ ...a, kind: null }).json === designContent({ ...b, kind: null }).json;

export const publicReactorId = (site, number) => `public-${site}-reactor-${number}`;

export function seedSeason0(store, dir) {
  const founder = store.ensureFounder();
  const seeds = new Map();
  let files;
  try {
    files = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && fileName.test(entry.name)).map((entry) => entry.name).sort();
  } catch (error) {
    console.warn(`season0: ${error.code === 'ENOENT' ? 'content directory missing' : 'cannot read content directory'}`);
    return seeds;
  }

  const seedFile = (file, load) => {
    try {
      const full = path.join(dir, file);
      requireValue(statSync(full).size <= BODY_LIMIT, 'File too large');
      load(JSON.parse(readFileSync(full, 'utf8')));
    } catch (error) {
      const reason = error instanceof SyntaxError ? 'Invalid JSON' : error.code ? 'Cannot import file' : error.message;
      console.warn(`season0: ${file}: ${reason.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  };

  const isDesignFile = (name) => !name.startsWith('site-') && name !== 'seed-proofs.json';
  const designFiles = files.filter(isDesignFile);
  const seededHashes = new Map();
  const retyped = [];
  for (const file of designFiles) {
    seedFile(file, (design) => {
      const content = designContent(design);
      const existing = store.seededDesign(file);
      const data = existing?.id === content.id && existing.json === content.json
        ? { ...content, name: design.name }
        : makeDesign(design, content);
      store.transaction(() => store.seedDesign(file, founder.id, data));
      seededHashes.set(createHash('sha256').update(content.json).digest('hex'), content.id);
      // A machine corrected only into a structure (the Feed bin, so that it can be a
      // delivery bin) is the same object typed right: moved to after every design is in.
      if (existing && existing.id !== content.id && machineToStructure(JSON.parse(existing.json), design)) {
        retyped.push({ file, from: existing.id, to: content.id });
      }
    });
  }

  // Pre-seed verified MuJoCo proving-ground proofs for seeded adf/1 vehicles so they
  // ship and appear proved immediately on startup without weakening the proving gate.
  if (files.includes('seed-proofs.json') && typeof store.saveDesignProof === 'function') {
    seedFile('seed-proofs.json', (proofs) => {
      requireValue(proofs && typeof proofs === 'object' && !Array.isArray(proofs), 'Invalid seed proofs');
      store.transaction(() => {
        for (const [key, proof] of Object.entries(proofs)) {
          const hash = proof?.content_hash ?? key;
          const designId = seededHashes.get(hash);
          if (!designId || proof?.passed !== true || proof?.course_version !== PROVING_COURSE_VERSION) continue;
          if (store.hasPassingDesignProof?.(hash, PROVING_COURSE_VERSION)) continue;
          store.saveDesignProof({
            design_id: designId,
            content_hash: hash,
            course_version: PROVING_COURSE_VERSION,
            passed: true,
            metrics: proof.metrics ?? {},
            replay: proof.replay ?? null,
            proved_at: typeof proof.proved_at === 'string' ? proof.proved_at : new Date().toISOString(),
            wall_ms: Number.isFinite(proof.wall_ms) ? proof.wall_ms : 0,
          });
        }
      });
    });
  }

  // Ships that carry the old one carry the corrected one from now on, while the window is
  // open and only where the hold still fits its landing plot: a structure's keep-out is
  // larger than a machine's. One line for each ship left as it was.
  for (const { file, from, to } of retyped) {
    if (!store.retypeCargo) continue;
    const result = store.transaction(() => store.retypeCargo(from, to, (cargo) => plotRoom(store, cargo)?.fits ?? true));
    if (result.closed) console.warn(`season0: ${file}: the window has closed; ships carrying ${from} keep it`);
    for (const { ship_id, account, number } of result.kept) {
      console.warn(`season0: ${file}: ship ${number} of ${account} (${ship_id}) keeps ${from}: with ${to} its hold would not fit its landing plot`);
    }
  }

  for (const site of SITES) {
    const file = `site-${site}.json`;
    if (!files.includes(file)) {
      console.warn(`season0: ${file}: file missing`);
      continue;
    }
    seedFile(file, (data) => {
      requireValue(Array.isArray(data?.placements), 'Missing placements list');
      const keys = new Set();
      const placements = data.placements.map((placement, index) => {
        const { file, pos, rot_y = 0, name, key } = placement ?? {};
        requireValue(typeof file === 'string' && fileName.test(file) && !file.startsWith('site-'), 'Invalid design filename');
        const design = store.seededDesign(file);
        requireValue(design, `Unknown design ${file}`);
        requireValue(isPoint(pos), 'Invalid placement position');
        requireValue(Number.isFinite(rot_y), 'Invalid placement rotation');
        requireValue(name === undefined || (typeof name === 'string' && name.length > 0 && name.length <= 120), 'Invalid placement name');
        requireValue(key === undefined || (isKey(key) && !keys.has(key)), 'Invalid or duplicate placement key');
        if (key !== undefined) keys.add(key);
        const id = `season0-${site}-${key === undefined ? index + 1 : 'key-' + key}`;
        return { id, key, designId: design.id, name: name ?? JSON.parse(design.json).name, pos, rot_y };
      });
      const links = loadLinks(data.links === undefined ? [] : data.links, placements);
      const machines = data.machines ?? [];
      requireValue(Array.isArray(machines), 'Invalid machines list');
      const machineKeys = new Set();
      const machineSeeds = machines.map((machine) => {
        const { key, file, pos, rot_y = 0, name, program, deployed = true, battery_fraction = 1 } = machine ?? {};
        requireValue(isKey(key) && !machineKeys.has(key), 'Invalid or duplicate machine key');
        machineKeys.add(key);
        requireValue(typeof file === 'string' && fileName.test(file) && !file.startsWith('site-'), 'Invalid design filename');
        const design = store.seededDesign(file);
        requireValue(design, `Unknown design ${file}`);
        requireValue(point(pos) && Number.isFinite(rot_y), 'Invalid machine position');
        requireValue(name === undefined || (typeof name === 'string' && name.length > 0 && name.length <= 120), 'Invalid machine name');
        requireValue(typeof deployed === 'boolean' && Number.isFinite(battery_fraction) &&
          battery_fraction >= 0 && battery_fraction <= 1, 'Invalid machine state');
        requireValue(program === undefined || !validateProgram(program), 'Invalid machine program');
        return { id: `season0-${site}-machine-${key}`, kind: 'machine', site, owner: founder, design_id: design.id,
          name: name ?? JSON.parse(design.json).name, pos, heading: rot_y, deployed, battery_fraction, program };
      });
      store.transaction(() => store.replaceSite(site, founder.id, placements, links));
      seeds.set(site, [
        ...placements.map(({ id, designId, name, pos, rot_y }) =>
          ({ id, site, design_id: designId, name, pos, heading: rot_y, owner: founder, kind: 'placement' })),
        ...machineSeeds,
      ]);
    });
  }

  // The public reactors: PUBLIC's placements of a stock design, where the
  // site's landing file puts them (tools/landing/spots.mjs).
  for (const site of SITES) {
    const file = path.join(dir, '../landing', `${site}.json`);
    let listed;
    try { listed = JSON.parse(readFileSync(file, 'utf8')).public_reactors; } catch (error) {
      if (error.code !== 'ENOENT') console.warn(`season0: landing/${site}.json: ${error instanceof SyntaxError ? 'Invalid JSON' : 'Cannot import file'}`);
      continue;
    }
    try {
      const design = store.seededDesign(listed?.design_file);
      requireValue(design && Array.isArray(listed.positions) && listed.positions.every(({ pos }) => point(pos)), 'Invalid public reactors');
      const owner = store.ensurePublic(), name = 'Public ' + JSON.parse(design.json).name.toLowerCase();
      seeds.set(site, [...(seeds.get(site) ?? []), ...listed.positions.map(({ pos }, i) =>
        ({ id: publicReactorId(site, i + 1), site, design_id: design.id, name: `${name} ${i + 1}`, pos, heading: 0, owner, kind: 'placement' }))]);
    } catch (error) {
      console.warn(`season0: landing/${site}.json: ${error.message.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }

  store.transaction(() => {
    store.retireStaleSeeds(founder.id, designFiles);
  });
  return seeds;
}
