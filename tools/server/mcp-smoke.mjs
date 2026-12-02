import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [origin, outputDir] = process.argv.slice(2);
if (!origin) throw new Error('Usage: node tools/server/mcp-smoke.mjs <server URL> [preview output directory]');
const name = 'SDK-' + randomBytes(4).toString('hex');
const response = await fetch(new URL('/api/session', origin), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name }),
});
assert.equal(response.status, 200);
const { player, token } = await response.json();
const client = new Client({ name: 'adfuturum-mcp-smoke', version: '1.0.0' });
const endpoint = new URL('/mcp', origin);
const transport = new StreamableHTTPClientTransport(endpoint, {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});
const call = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.content?.[0]?.text);
  return result;
};

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.some(({ name }) => name === 'design_save'));
  assert.match((await call('guide')).content[0].text, /Design format/);
  const design = JSON.parse(await readFile(new URL('../../content/season0/pathfinder-rover.json', import.meta.url), 'utf8'));
  const saved = await call('design_save', { design });
  const { id, stats, viewer_url } = saved.structuredContent;
  // A plain reply is JSON text only: the server sends each reply once.
  const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);
  const { owner } = data(await call('design_get', { id }));
  assert.deepEqual(owner, player);
  await call('manifest_add', { design_id: id, qty: 1 });
  const manifest = data(await call('manifest_get'));
  assert.equal(manifest.fits, true);
  assert.deepEqual(manifest.items.map(({ design_id, qty }) => [design_id, qty]), [[id, 1]]);
  const images = saved.content.filter(({ type }) => type === 'image');
  console.log(JSON.stringify({
    player: player.name, tools: tools.length, design: design.name, id, viewer_url,
    mass_kg: stats.mass_kg, cost_J: stats.cost_J, preview_images: images.length,
    manifest: { fits: manifest.fits, placements: manifest.placements },
  }, null, 2));
  if (outputDir && images.length) {
    assert.equal(images.length, 2);
    await mkdir(outputDir, { recursive: true });
    for (const [index, view] of ['iso', 'side'].entries()) {
      await writeFile(path.join(outputDir, `${view}.png`), Buffer.from(images[index].data, 'base64'), { flag: 'wx' });
    }
  }
} finally {
  await client.close();
}
