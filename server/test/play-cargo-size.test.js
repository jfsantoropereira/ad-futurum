// The design size cap fits a design of the part limit's explicit parts, and the
// request limits fit the cap (alignment REPORT.md C4).
import assert from 'node:assert/strict';
import test from 'node:test';
import { newDesign } from '../design-input.js';
import { BODY_LIMIT, DESIGN_BODY_LIMIT, DESIGN_BYTES, designContent } from '../input.js';
import { validateIncomingDesign } from '../design-input.js';
import { LIMITS } from '../../shared/design.js';
import { fixture } from './fixture.js';

process.env.ADF_WORLD = 'off';

// Parts as an agent writes them: full-precision numbers, a turn, a colour and a stowed pose.
const part = (i) => ({ type: 'box', material: 'aluminum', shell: 0.004, color: '#8d9197',
  size: [0.30000000000000004, 0.20000000000000001, 0.1234567890123456],
  pos: [(i % 30) * 0.4 + 0.012345678901234, Math.floor(i / 30) * 0.3 + 0.10000000000000002, -0.98765432109876543],
  rot: [0, 12.345678901234567, 0], stowed: { pos: [(i % 30) * 0.4 + 0.012345678901234, Math.floor(i / 30) * 0.3 + 0.1, 0], rot: [0, 0, 0] } });
const large = { format: 'adf/0', name: 'Many Parts', kind: 'structure', parts: Array.from({ length: LIMITS.max_parts }, (_, i) => part(i)) };

test('a design of the part limit\'s explicit parts is not too large, over HTTP too (REPORT C4)', async (t) => {
  const bytes = Buffer.byteLength(designContent(large).json);
  assert.ok(bytes > 100 * 1024, String(bytes));
  assert.ok(bytes <= DESIGN_BYTES, `${bytes} > ${DESIGN_BYTES}`);
  assert.ok(newDesign(large).stats.ok);
  // One of the largest designs with room around it fits a request that carries designs; no more (round 2, 7).
  assert.equal(DESIGN_BODY_LIMIT, DESIGN_BYTES + 64 * 1024);
  assert.ok(DESIGN_BODY_LIMIT < BODY_LIMIT);

  const f = await fixture(t);
  const { token } = await f.signup('Big Designer');
  // Sent compact, as JSON clients send it: within the request limit.
  const saved = await fetch(f.url() + '/api/designs', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ design: large }) });
  const body = await saved.json();
  assert.equal(saved.status, 200, JSON.stringify(body).slice(0, 200));
  assert.equal(body.stats.parts_count, LIMITS.max_parts);
});

test('an oversized design is refused before it is canonicalised: a 1.5 MB colour never reaches the hash (round 2, 7)', () => {
  const touched = [];
  const after = {};
  Object.defineProperty(after, 'type', { enumerable: true, get() { touched.push('type'); return 'box'; } });
  const design = { format: 'adf/0', name: 'Paint', kind: 'structure',
    parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum', color: 'x'.repeat(1.5 * 1024 * 1024) }, after] };
  assert.throws(() => validateIncomingDesign(design), (error) => error.status === 413 && error.message === 'design_too_large' &&
    error.detail.max_bytes === DESIGN_BYTES);
  assert.deepEqual(touched, [], 'nothing past the oversized part was read');
  // The bound never refuses what fits: the largest design above passes it.
  assert.ok(validateIncomingDesign(large).stats.ok);
});
