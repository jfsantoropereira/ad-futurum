import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../index.js';
import { makeReadBudget } from '../read-budget.js';
import { openStore } from '../storage.js';
import { resolveRateScale } from '../world-rates.js';
import { makeSixLinkRoverAdf1 } from '../../shared/cad/rover-fixture.js';
import { PROVING_COURSE_VERSION } from '../../shared/terrain/proving-ground.js';

export const PASSWORD = 'correct horse battery';
export const root = fileURLToPath(new URL('../../', import.meta.url));
export const sample = JSON.parse(await readFile(new URL('../../content/season0/pathfinder-rover.json', import.meta.url), 'utf8'));
// The same rover in the adf/0 format: checked without the CAD kernel and driven by the engine's own planner.
export const sampleAdf0 = JSON.parse(await readFile(new URL('./fixtures/adf0/pathfinder-rover.json', import.meta.url), 'utf8'));
export const sampleAdf1 = makeSixLinkRoverAdf1();

// Host scheduling can make a read look expensive. Tests that exercise the
// budget supply their own limits and clock.
export function makeTestReadBudget() {
  const ample = { rate_ms: 5000, burst_ms: 50000 };
  return makeReadBudget({ limits: { group: ample, server: ample }, ceiling: {} });
}

export async function fixture(t, options = {}) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-server-test-'));
  let server;
  const close = async () => {
    await server?.close();
    server = null;
  };
  const start = async (overrides) => {
    assert.equal(server, null);
    const { readBudget = makeTestReadBudget(), rateScale = resolveRateScale(process.env.ADF_RATE_SCALE, 1), ...config } = { ...options, ...overrides };
    server = await startServer({ root, port: Number(process.env.PORT ?? 0), dev: false,
      dataDir: path.join(dir, 'data'), rateScale, ...config, readBudget });
  };
  const url = () => `http://127.0.0.1:${server.port}`;

  async function request(route, { method = 'GET', token, body, headers = {} } = {}) {
    return fetch(url() + route, {
      method,
      headers: {
        ...headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function json(route, options, status = 200) {
    const response = await request(route, options);
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body).slice(0, 200));
    return body;
  }
  // A password account signed in with a browser session: { token, expires_at, player }.
  const signup = (name, password = PASSWORD) => json('/api/auth/signup', { method: 'POST', body: { name, password } }, 201);
  // Opens the event stream with a one-use ticket, the way the browser does.
  async function eventStream(token) {
    const { ticket } = await json('/api/events/ticket', { method: 'POST', token });
    return fetch(url() + '/api/events?ticket=' + ticket, { signal: AbortSignal.timeout(5000) });
  }
  // Records a passing proving-ground proof for tests that run without a live MuJoCo worker.
  function proveDesign(designId, courseVersion = PROVING_COURSE_VERSION) {
    const st = openStore(path.join(dir, 'data'), 14);
    try {
      st.saveDesignProof({
        design_id: designId,
        content_hash: designId.padEnd(64, '0'),
        course_version: courseVersion,
        passed: true,
        metrics: { passed: true, summary: {}, checks: {}, failures: [] },
        replay: null,
        wall_ms: 1,
      });
    } finally {
      st.close();
    }
  }

  t.after(async () => {
    await close();
    await rm(dir, { recursive: true });
  });
  server = null;
  if (!options.manual) await start();
  return { close, start, url, request, json, signup, eventStream, proveDesign, dir };
}
