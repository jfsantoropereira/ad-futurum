#!/usr/bin/env node
// Sets up a player for the cargo v2 factory screenshots: designs with stowed
// states (folding array, 9 m fabric dome), a reactor, an over-mass press, and
// optionally a mixed pallet load. Prints JSON { token, ids }.
//   node tools/factory/cargo-setup.mjs http://localhost:4415 Name [--load]
const [base, name = 'Cargo' + Math.floor(Math.random() * 1e5)] = process.argv.slice(2);
const load = process.argv.includes('--load');

async function call(path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(path + ' ' + r.status + ' ' + JSON.stringify(j)), { j });
  return j;
}

const panels = [0, 1, 2, 3, 4, 5].map((i) => ({
  type: 'solar_panel', tech: 'triple_junction', size: [2, 2.2], pos: [-5 + i * 2, 2.05, 0],
  stowed: { pos: [0.18 + i * 0.09, 1.47, 0], rot: [0, 0, 90] },
}));
const designs = {
  array: {
    format: 'adf/0', name: 'Fold Array 26', kind: 'structure',
    parts: [
      { type: 'box', material: 'aluminum', shell: 0.004, size: [1.2, 0.4, 2.4], pos: [0, 0.2, 0], color: '#c9ccd1' },
      { type: 'cylinder', material: 'aluminum', shell: 0.004, radius: 0.08, height: 1.6, pos: [0, 1.2, -0.5], color: '#3a3d44' },
      { type: 'battery', chem: 'lfp', size: [0.5, 0.3, 1.2], pos: [-0.32, 0.55, 0.5] },
      ...panels,
    ],
  },
  dome: {
    format: 'adf/0', name: 'Fabric Dome 9', kind: 'structure',
    parts: [
      { type: 'cylinder', material: 'fabric', shell: 0.004, radius: 4.5, height: 0.08, pos: [0, 0.04, 0], color: '#8a8f99', stowed: { pos: [0, 0.15, 0], size: [3.0, 0.3, 3.0] } },
      { type: 'hemisphere', material: 'fabric', shell: 0.004, radius: 4.5, pos: [0, 0.08, 0], color: '#efe6d4', stowed: { pos: [0, 0.65, 0], size: [2.6, 0.7, 2.6] } },
      { type: 'box', material: 'aluminum', shell: 0.003, size: [1.4, 2.1, 1.3], pos: [4.9, 1.05, 0], color: '#ff7a45', stowed: { pos: [2.3, 1.05, 0] } },
      { type: 'tank', radius: 0.3, height: 1.2, material: 'cfrp', shell: 0.004, contents: 'oxygen', fill: 0.9, pos: [0, 0.68, -2.0], rot: [90, 0, 0], stowed: { pos: [-2.2, 0.31, 0], rot: [0, 0, 90] } },
    ],
  },
  reactor: {
    format: 'adf/0', name: 'Kilo 10', kind: 'machine',
    parts: [
      { type: 'box', material: 'steel', shell: 0.006, size: [3.2, 0.3, 3.2], pos: [0, 0.15, 0], color: '#5c6068' },
      { type: 'reactor', power_w: 10000, pos: [0, 1.09, 0] },
      { type: 'computer', size: [0.4, 0.5, 0.3], pos: [1.3, 0.55, 1.3] },
      { type: 'starlink', pos: [1.3, 0.85, 1.3] },
    ],
  },
  press: {
    format: 'adf/0', name: 'Forge Press', kind: 'machine',
    parts: [
      { type: 'box', material: 'steel', size: [1.6, 1.0, 1.6], pos: [0, 0.5, 0], color: '#6b6f78' },
      { type: 'box', material: 'steel', shell: 0.02, size: [0.4, 1.4, 0.4], pos: [0.6, 1.7, 0.6], mirror: 'xz', color: '#9aa0a8' },
      { type: 'box', material: 'steel', shell: 0.02, size: [1.8, 0.3, 1.8], pos: [0, 2.55, 0], color: '#ff7a45' },
    ],
  },
};

const s = await call('/api/auth/signup', { method: 'POST', body: { name, password: 'factory test only' } });
const token = s.token;
const ids = {};
for (const [k, d] of Object.entries(designs)) ids[k] = (await call('/api/designs', { method: 'POST', token, body: { design: d } })).id;
const pub = (await call('/api/designs?published=1&limit=50')).designs;
for (const n of ['Pup', 'Barrow', 'Sprout', 'Comms mast', 'Lamp post', 'Regolith plant']) ids[n] = pub.find((d) => d.name === n)?.id;

if (load) {
  await call('/api/manifest', { method: 'PATCH', token, body: { mode: 'pallets', ship: 1 } });
  const put = (id, qty, slot) => call('/api/manifest/items', { method: 'POST', token, body: { design_id: id, qty, slot, ship: 1 } }).catch((e) => console.error('load', slot, e.j?.error));
  await put(ids.Pup, 3, 0); await put(ids.Barrow, 2, 0);
  await put(ids.dome, 1, 1);
  await put(ids.reactor, 1, 2); await put(ids.array, 2, 2);
  await put(ids.Sprout, 4, 3); await put(ids['Lamp post'], 3, 3);
  await put(ids.press, 1, 4);
}
console.log(JSON.stringify({ token, ids }));
