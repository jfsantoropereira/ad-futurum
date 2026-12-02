#!/usr/bin/env node
// A design saved with an agent key arrives on the stand and cargo changes
// made through the API arrive on the rack.
//   BASE=http://127.0.0.1:4423 node tools/factory/cargo-live.mjs
import assert from 'node:assert/strict';
import { api, player, manifest, setMode, addCargo, save, shelf, launch, open, shot, until, tapButton } from './lib.mjs';

const token = await player('CargoLive');
assert.equal((await setMode(token, 'pallets')).status, 200);
const agent = await api('auth/keys', token, 'POST', {});
assert.equal(agent.status, 201);

const browser = await launch();
try {
  let connected;
  const page = await open(browser, '/#/factory', {
    token,
    before: (p) => {
      connected = p.waitForResponse((response) => response.ok() && new URL(response.url()).pathname === '/api/events');
    },
  });
  await connected;
  await until(page, () => !window.__adf.scene.test.state().stale);
  const design = await save(agent.data.secret, 'Agent Cart', [
    { type: 'box', material: 'aluminum', shell: 0.003, size: [1.4, 0.12, 0.8], pos: [0, 0.4, 0], color: '#e8e2d6' },
    { type: 'wheel', radius: 0.28, width: 0.14, motor_w: 300, pos: [0.5, 0.28, 0.46], mirror: 'xz' },
    { type: 'battery', size: [0.5, 0.12, 0.4], pos: [0, 0.52, 0] },
    { type: 'computer', size: [0.2, 0.1, 0.15], pos: [-0.5, 0.51, 0] },
    { type: 'starlink', pos: [0.45, 0.5, 0] },
  ], { kind: 'vehicle' });
  await until(page, (id) => window.__adf.scene.test.state().design === id, design);
  console.log('agent design', await shot(page, 'live-arrive', 15));

  await tapButton(page, 'Load');
  await until(page, () => !window.__adf.scene.test.state().busy);
  assert.deepEqual(shelf(await manifest(token), design), [[0, 1]]);
  const update = await addCargo(agent.data.secret, design, 2, 5);
  assert.equal(update.status, 200);
  await until(page, (version) => window.__adf.scene.test.state().version === version, update.data.version);
  await tapButton(page, 'Ship');
  console.log('manifest update', await shot(page, 'live-manifest'));
  assert.deepEqual(page.errors, []);
} finally {
  await browser.close();
}
