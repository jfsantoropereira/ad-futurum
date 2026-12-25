import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, sample } from './fixture.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const ADMIN_KEY = 'a'.repeat(32);
const crate = (name) => ({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] });

function meta(html, attr, key) {
  const pattern = new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`, 'i');
  return pattern.exec(html)?.[1] ?? null;
}

test('GET /d/<id> serves Open Graph and Twitter tags, redirect, and public preview PNG for a published design', async (t) => {
  const api = await fixture(t, {
    publicUrl: 'https://adfuturum.space/',
    preview: { draw: async () => PNG },
  });
  const alice = await api.signup('Alice');
  const design = crate("Alice & Bob's Rover");
  const saved = await api.json('/api/designs', { method: 'POST', token: alice.token, body: { design } });

  // Draft design is not public: 404 with no detail, even when the owner sends credentials.
  for (const headers of [{}, { Authorization: `Bearer ${alice.token}` }]) {
    const draft = await api.request(`/d/${saved.id}`, { headers });
    assert.equal(draft.status, 404);
    assert.equal(await draft.text(), 'Not found');
  }

  await api.json(`/api/designs/${saved.id}/publish`, { method: 'POST', token: alice.token });

  const page = await api.request(`/d/${saved.id}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') || '', /^text\/html\b/i);
  const html = await page.text();

  const escapedName = 'Alice &amp; Bob&#39;s Rover';
  const expectedUrl = `https://adfuturum.space/d/${saved.id}`;
  const expectedImage = `https://adfuturum.space/api/designs/${saved.id}/preview.png?view=iso`;
  const expectedTarget = `/#/factory/${saved.id}`;

  assert.ok(html.includes(`<title>${escapedName}</title>`));
  assert.equal(meta(html, 'property', 'og:type'), 'website');
  assert.equal(meta(html, 'property', 'og:site_name'), 'Ad Futurum');
  assert.equal(meta(html, 'property', 'og:url'), expectedUrl);
  assert.equal(meta(html, 'property', 'og:title'), escapedName);
  assert.equal(meta(html, 'property', 'og:image'), expectedImage);
  assert.equal(meta(html, 'property', 'og:image:type'), 'image/png');
  assert.equal(meta(html, 'name', 'twitter:card'), 'summary_large_image');
  assert.equal(meta(html, 'name', 'twitter:title'), escapedName);
  assert.equal(meta(html, 'name', 'twitter:image'), expectedImage);
  assert.ok(html.includes(`content="0;url=${expectedTarget}"`), 'meta refresh redirects to /#/factory/<id>');
  assert.ok(html.includes(`location.replace("${expectedTarget}")`), 'script redirects to /#/factory/<id>');
  assert.ok(html.includes(`href="${expectedTarget}"`), 'fallback link points to /#/factory/<id>');
  assert.ok(!html.includes("Alice & Bob's Rover"), 'design name must be HTML-escaped everywhere');

  // The preview address referenced in og:image answers with PNG bytes without sign-in.
  const imagePath = new URL(expectedImage).pathname + new URL(expectedImage).search;
  const preview = await api.request(imagePath);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('content-type') || '', /^image\/png\b/i);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), PNG);

  // Unpublishing returns /d/<id> to 404 with no detail.
  await api.json(`/api/designs/${saved.id}/unpublish`, { method: 'POST', token: alice.token });
  const unpublished = await api.request(`/d/${saved.id}`);
  assert.equal(unpublished.status, 404);
  assert.equal(await unpublished.text(), 'Not found');
});

test('GET /d/<id> serves seeded founder designs and falls back to local publicUrl', async (t) => {
  const api = await fixture(t, { preview: { draw: async () => PNG } });
  const { designs } = await api.json('/api/designs?published=1');
  const rover = designs.find((d) => d.name === sample.name);
  assert.ok(rover, `${sample.name} seed should exist`);

  const res = await api.request(`/d/${rover.id}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const port = new URL(api.url()).port;
  assert.equal(meta(html, 'property', 'og:title'), sample.name);
  assert.equal(meta(html, 'property', 'og:url'), `http://localhost:${port}/d/${rover.id}`);
  assert.equal(meta(html, 'property', 'og:image'), `http://localhost:${port}/api/designs/${rover.id}/preview.png?view=iso`);
});

test('GET /d/<id> answers 404 with no detail for unknown, malformed, hidden, or suspended designs', async (t) => {
  const api = await fixture(t, {
    publicUrl: 'https://adfuturum.space',
    env: { ...process.env, ADF_ADMIN_KEY: ADMIN_KEY },
    preview: { draw: async () => PNG },
  });
  const bob = await api.signup('Bob');
  const saved = await api.json('/api/designs', { method: 'POST', token: bob.token, body: { design: crate('Bob Rover') } });
  await api.json(`/api/designs/${saved.id}/publish`, { method: 'POST', token: bob.token });

  // Unknown and malformed ids return plain 404 without echoing input.
  for (const bad of ['000000000000', 'not-a-design-id', '%3Cscript%3Ealert(1)%3C%2Fscript%3E']) {
    const res = await api.request(`/d/${bad}`);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'Not found');
  }

  // Hidden design returns 404 with no detail; unhiding restores 200.
  assert.equal((await api.request(`/api/admin/designs/${saved.id}/hide`, { method: 'POST', token: ADMIN_KEY })).status, 204);
  const hidden = await api.request(`/d/${saved.id}`);
  assert.equal(hidden.status, 404);
  assert.equal(await hidden.text(), 'Not found');

  assert.equal((await api.request(`/api/admin/designs/${saved.id}/unhide`, { method: 'POST', token: ADMIN_KEY })).status, 204);
  const restored = await api.request(`/d/${saved.id}`);
  assert.equal(restored.status, 200);

  // Suspended owner's published design returns 404 with no detail.
  assert.equal((await api.request(`/api/admin/accounts/${bob.player.id}/suspend`, { method: 'POST', token: ADMIN_KEY })).status, 204);
  const suspended = await api.request(`/d/${saved.id}`);
  assert.equal(suspended.status, 404);
  assert.equal(await suspended.text(), 'Not found');
});

test('share page renderer escapes HTML metacharacters in every interpolated value', async () => {
  const { renderDesignSharePage } = await import('../share.js');
  const html = renderDesignSharePage({
    id: 'abcdef012345',
    name: '"><script>alert(1)</script>&\'',
    owner: '<b>Owner</b>"\'&',
    origin: 'https://adfuturum.space/foo"bar<baz>',
  });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<b>Owner</b>'));
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;&#39;'));
  assert.ok(html.includes('&lt;b&gt;Owner&lt;/b&gt;&quot;&#39;&amp;'));
  assert.ok(html.includes('https://adfuturum.space/foo&quot;bar&lt;baz&gt;/d/abcdef012345'));
});

test('the share page draws on the read budget like any design read', async () => {
  const { makeReadBudget } = await import('../read-budget.js');
  const { default: express } = await import('express');
  const { mountShare } = await import('../share.js');
  const { sendError } = await import('../api.js');
  // A budget with nothing in it: the first read is admitted on the floor, the next refused.
  const reads = makeReadBudget({ limits: { group: { rate_ms: 0, burst_ms: 0 }, subnet: { rate_ms: 0, burst_ms: 0 } } });
  const app = express();
  let looked = 0;
  mountShare(app, { reads, publicUrl: () => 'http://example.test', store: { design: () => { looked++; return null; } } });
  app.use(sendError);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/d/0123456789ab`;
    const answers = [];
    for (let i = 0; i < 3; i++) answers.push((await fetch(url)).status);
    assert.ok(answers.includes(429), 'a caller with no budget left is refused: ' + answers.join(' '));
    assert.ok(looked < 3, 'a refused request does not reach the store');
  } finally { server.close(); }
});
