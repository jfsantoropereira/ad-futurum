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
    env: { ...process.env, ADF_ADMIN_KEY: ADMIN_KEY },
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

  await t.test('404 with no detail for unknown, malformed, hidden, or suspended designs', async () => {
    const answer = async (id) => { const res = await api.request('/d/' + id); return [res.status, await res.text()]; };
    const moderate = async (route) => assert.equal((await api.request('/api/admin/' + route, { method: 'POST', token: ADMIN_KEY })).status, 204, route);
    for (const id of ['000000000000', 'not-a-design-id', '%3Cscript%3Ealert(1)%3C%2Fscript%3E']) assert.deepEqual(await answer(id), [404, 'Not found'], id);
    await api.json(`/api/designs/${saved.id}/publish`, { method: 'POST', token: alice.token });
    await moderate(`designs/${saved.id}/hide`);
    assert.deepEqual(await answer(saved.id), [404, 'Not found'], 'hidden');
    await moderate(`designs/${saved.id}/unhide`);
    assert.equal((await answer(saved.id))[0], 200, 'shown again');
    await moderate(`accounts/${alice.player.id}/suspend`);
    assert.deepEqual(await answer(saved.id), [404, 'Not found'], 'its owner is suspended');
  });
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
