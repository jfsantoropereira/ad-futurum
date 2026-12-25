// The guide as a fresh agent meets it (PLAYTEST.md A1, A3, A4, A5, A6, C8, N6, N7, D5, D9, D10):
// a short start page, one topic at a time, nothing about the server's insides.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { computeDesign } from '../../shared/design.js';
import { instructionsFor, makeGuide } from '../guide.js';
import { MCP_WRITES } from '../mcp.js';
import { shownFor, topicsOf } from '../world-mode.js';
import { fixture } from './fixture.js';

const root = new URL('../..', import.meta.url).pathname;
const sample = { id: 'abcdef012345', json: await readFile(new URL('../../content/season0/pathfinder-rover.json', import.meta.url), 'utf8') };
const guides = Object.fromEntries(await Promise.all(['off', 'founder', 'open'].map(async (mode) => [mode, await makeGuide({ root, mode, sample })])));
const bytes = (text) => Buffer.byteLength(text, 'utf8');
// What an agent cannot use: routes, streams, storage, the repository, environment variables.
const INSIDES = ['/api/', 'SSE', 'Last-Event-ID', 'X-World-Time', 'SQLite', 'shared/', 'server/', 'tools/', 'content/', 'docs/', 'ADF_', 'Authorization', '<!--'];

test('guide() answers a start page of at most 2 KB: the game, the goal as the owner put it, the timeline, the first hour, the topics', () => {
  for (const [mode, guide] of Object.entries(guides)) {
    const start = guide.read();
    assert.equal(start, guide.read('start'));
    assert.ok(bytes(start) <= 2048, mode + ': ' + bytes(start) + ' bytes');
    assert.match(start, /You set the goal and your agents pursue it/);
    assert.match(start, /no win condition/);
    assert.match(start, /ships_launch/);
    assert.match(start, /land on Mars in 5 minutes/);
    assert.match(start, /salvo cooldown/);
    for (const call of ['world_status', 'catalog', 'design_validate', 'design_save', 'manifest_add', 'site_choose', 'ships_launch']) assert.ok(start.includes(call), mode + ' start names ' + call);
    for (const { id } of guide.topics) if (id !== 'start') assert.ok(start.includes(`- ${id}: `), mode + ' start lists ' + id);
  }
  // Mars time and night (A5) where there is a Mars to play on.
  assert.match(guides.open.read(), /real time: a sol is 24 h 40 min, and solar earns nothing at night.*world_status/s);
  assert.match(guides.open.read(), /After landing: land_get\(\{\}\), machines_list/);
  assert.match(guides.founder.read(), /FOUNDER.*founder_only/s);
  assert.doesNotMatch(guides.founder.read(), /machines_list|machine_command|program_set/);
});

test('topics split by what an agent is doing, each one alone; all answers by name but is not offered; a refusal names them', () => {
  assert.deepEqual(guides.open.topics.map(({ id }) => id), ['start', 'design', 'cargo', 'mars', 'machines', 'earthworks', 'energy', 'market', 'land', 'limits']);
  assert.deepEqual(guides.founder.topics.map(({ id }) => id), ['start', 'design', 'cargo', 'mars', 'machines', 'earthworks', 'energy', 'land', 'limits']);
  assert.deepEqual(guides.off.topics.map(({ id }) => id), ['start', 'design', 'cargo', 'limits']);
  for (const guide of Object.values(guides)) assert.doesNotMatch(guide.read(), /- all:/);
  for (const guide of Object.values(guides)) {
    for (const { id, about } of guide.topics) {
      assert.ok(typeof about === 'string' && about.length > 0 && about.length <= 60, id);
      const text = guide.read(id);
      if (id !== 'all' && id !== 'design') assert.ok(bytes(text) <= 16 * 1024, id + ' is ' + bytes(text) + ' bytes');
      assert.ok(text.length > 200, id);
    }
    const all = guide.read('all');
    for (const { id } of guide.topics) assert.ok(all.includes(guide.read(id)), 'all holds ' + id);
    assert.throws(() => guide.read('everything'), (error) => error.status === 400 && error.message === 'bad_input' && error.field === 'topic' &&
      error.reason === 'topics: ' + guide.topics.map(({ id }) => id).join(', '));
  }
});

test('nothing an agent reads is about routes, streams, storage, the repository or the environment', () => {
  for (const [mode, guide] of Object.entries(guides)) {
    const said = instructionsFor(mode) + guide.read('all');
    for (const inside of INSIDES) assert.ok(!said.includes(inside), `${mode} guide says ${inside}: …${said.slice(said.indexOf(inside) - 60, said.indexOf(inside) + 30)}…`);
  }
  // Those are still in the documents, for whoever runs the server.
  const world = shownFor('lead', '<!-- mode: lead -->\nGET /api/x\n<!-- /mode -->\nshown\n<!-- mode: open -->\nopen only\n<!-- /mode -->\n<!-- topic: a -->\nA\n<!-- program: p -->\nP\n<!-- topic: b -->\nB\n<!-- topic: a -->\nA2\n');
  assert.ok(world.includes('GET /api/x') && !world.includes('open only') && !world.includes('program: p'));
  const open = shownFor('open', '<!-- mode: lead -->\nGET /api/x\n<!-- /mode -->\nshown, <!-- mode: lead -->inline<!-- /mode -->kept\n<!-- mode: open -->\nopen only\n<!-- /mode -->\n');
  assert.equal(open, 'shown, kept\nopen only\n');
  assert.deepEqual(topicsOf('intro\n<!-- topic: a -->\nA\n<!-- topic: b -->\nB\n<!-- topic: a -->\nA2\n', 'first'), { first: 'intro', a: 'A\n\nA2', b: 'B' });
});

test('the handshake is short: what the game is, the timeline, start with guide', () => {
  for (const mode of ['off', 'founder', 'open']) {
    const said = instructionsFor(mode);
    assert.ok(bytes(said) <= 512, mode + ': ' + bytes(said));
    assert.match(said, /goal you and they set/);
    assert.match(said, /Start with guide/);
  }
  assert.match(instructionsFor('open'), /ships_launch.*5 minutes.*real time/);
});

test('the design topic carries the format, its rules and the sample rover pointer', () => {
  const design = guides.open.read('design');
  assert.match(design, /# Design format `adf\/0`/);
  assert.match(design, /unknown_design_field/);
  assert.match(design, /## Sample rover/);
  const sampleSection = design.slice(design.indexOf('## Sample rover'));
  assert.ok(sampleSection.includes('ID `abcdef012345`'));
  assert.ok(sampleSection.includes('`design_get({id:"abcdef012345"})`'));
  assert.doesNotMatch(sampleSection, /```json/);
  assert.doesNotMatch(design, /expandParts|reactorGeometry|pathfinder-rover\.json/);
});

const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };

test('every tool the guide names is in tools/list for its mode', { timeout: 90000 }, async (t) => {
  const listed = {};
  for (const mode of ['off', 'founder', 'open']) {
    process.env.ADF_WORLD = mode;
    try {
      const server = await fixture(t, { worldProviders: new Map([['jezero', flat], ['korolev', flat]]) });
      const { token } = await server.signup('GUIDE' + mode.toUpperCase());
      const client = new Client({ name: 'guide-test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url() + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
      listed[mode] = new Set((await client.listTools()).tools.map(({ name }) => name));
      const all = (await client.callTool({ name: 'guide', arguments: { topic: 'all' } })).content[0].text;
      assert.ok(all.includes(guides[mode].read('limits')), mode + ': the server serves the guide the test reads');
      await client.close();
      await server.close();
    } finally {
      delete process.env.ADF_WORLD;
    }
  }
  const known = new Set([...MCP_WRITES, ...Object.values(listed).flatMap((names) => [...names])]);
  for (const [mode, guide] of Object.entries(guides)) {
    const said = instructionsFor(mode) + '\n' + guide.read('all');
    // A name written as a call is a tool; so is any word that is a tool's name on some server.
    const called = [...said.matchAll(/\b([a-z]+(?:_[a-z]+)+)\(/g)].map((match) => match[1]);
    const named = [...said.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map(([name]) => name).filter((name) => known.has(name));
    for (const name of new Set([...called, ...named])) assert.ok(listed[mode].has(name), `${mode} guide names ${name}, which its tools/list does not offer`);
  }
});

test('the sums the guide does for an agent come out: a build\'s time, and where a power sale starts to lose', () => {
  const read = (topic) => guides.open.read(topic), { fabricator_W } = computeDesign(JSON.parse(readFileSync(new URL('content/season0/fabricator.json', new URL('../..', import.meta.url))))).perf;
  assert.match(read('energy'), /`cost_J` divided by the fabricator's `fabricator_W`.*40 GJ takes about 3 sols/s);
  assert.equal(Math.round(40e9 / fabricator_W / 88775.244), 3);
  assert.match(read('market'), /below 1000 it loses balance.*above 900 it loses/s);
});
