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

test('limits are told per account, and no topic keeps the old size cap or address-group limits', () => {
  for (const [mode, guide] of Object.entries(guides)) {
    const limits = guide.read('limits');
    assert.match(limits, /Limits are per account: a signed-in agent's counts and read budget are its account's own/, mode);
    assert.equal(limits.split('per account').length - 1, 1, mode + ': said once');
    for (const { id } of guide.topics) {
      const text = guide.read(id);
      assert.ok(!/32 KiB/.test(text), `${mode} ${id} says 32 KiB`);
      assert.ok(!/per address group/.test(text), `${mode} ${id} counts a limit per address group`);
    }
    assert.match(guide.read('design'), /at most 192 KiB of JSON/);
  }
  // What changed since the guide was first written, where an agent doing that thing looks.
  const read = (topic) => guides.open.read(topic);
  assert.match(read('cargo'), /manifest changes and site_choose on it answer ship_landed \(field ship\)/);
  assert.match(read('cargo'), /landing_plot.*kept.*unreached.*transit/s);
  assert.match(read('cargo'), /field design_id.*failures.*detail\.unplaced_design_id/s);
  assert.match(read('design'), /can_ship.*cannot_ship/s);
  assert.match(read('design'), /design_superseded or design_deleted/);
  assert.match(read('limits'), /rate_limit, read_budget, throttled .* and overloaded .* carry retry_after_s/);
  assert.match(read('machines'), /To a bin or fabricator it drives there first, then waits beside it/);
  assert.match(read('machines'), /receiver_busy.*bin_full/s);
  assert.match(read('machines'), /program_stop` works wherever the machine stands/);
  assert.match(read('mars'), /next_sunrise_at/);
  assert.match(read('land'), /ship_number/);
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

test('review round: what the guide said wrongly or left out is put right where an agent looks', () => {
  const read = (topic) => guides.open.read(topic);
  // Landing spots are outside every FOUNDER area, and ships_list shows where a ship would land.
  assert.doesNotMatch(read('land'), /landing_zone"` in `land_get/);
  assert.match(read('land'), /outside every FOUNDER area.*`landing_plot`/s);
  // Only some replies are JSON text.
  assert.match(read('limits'), /guide answers text, design_preview a picture/);
  assert.doesNotMatch(read('limits'), /A reply that is not a refusal is JSON text/);
  // Every write that draws on the owner pool can answer throttled.
  assert.match(read('limits'), /`program_stop`, and each market write, `pay`, `give`, gift reply and `redeem`/);
  // Nothing an MCP caller cannot meet; FOUNDER's heap is marked.
  assert.doesNotMatch(read('limits'), /region_required|plot_limit/);
  assert.match(read('limits'), /Heap \(FOUNDER only\)/);
  // The balance is banks and title, and the hour is in world_status.
  assert.match(read('start'), /battery banks \(structures with a battery\) plus what others owe you/);
  // The shipping figures an agent meets at once.
  assert.match(read('cargo'), /17\.24 m high.*15\.41 t.*a pallet 50/s);
  assert.match(read('cargo'), /unload_first/);
  for (const topic of ['cargo', 'design']) assert.match(read(topic), /3,481 W is the most that\s+ships/, topic);
  assert.doesNotMatch(read('all'), /3\.5 kWe|test range|browser rover|preview_urls/);
  // Design: the refusals of a machine without a computer or a link, the bounds, the default kind.
  assert.match(read('design'), /`no_computer` or `no_link`/);
  assert.doesNotMatch(guides.founder.read('design'), /no_computer/);
  assert.match(read('design'), /machine \(default\)/);
  assert.match(read('design'), /0\.002 to\s+400 m/);
  // Said once: window_closed and ship_landed in cargo; the refusal shape in limits.
  assert.equal(read('cargo').split('ship_landed').length - 1, 1);
  assert.equal(read('limits').split('code: field: reason').length - 1, 1);
  assert.doesNotMatch(read('cargo'), /Joules are reported/);
  // Said in energy, not again in market.
  assert.match(read('energy'), /without a charge plan sleeps after about a sol and a half/);
  assert.doesNotMatch(read('market'), /without a charge plan|lands at 30% charge/);
  // Machines: on keys, wait and load, and the compact rows of each tool.
  assert.match(read('machines'), /except `wait` and `load` may carry `"on"/);
  assert.match(read('mars'), /`site_changes` takes `rows` too; its compact rows leave out only the `plan`/);
  assert.match(read('earthworks'), /at your own bin, `bin_full`.*A foreign bin without room/s);
});

test('round 4: what the second replay looked for', () => {
  const read = (topic) => guides.open.read(topic);
  // Where design_validate, design_get and design_save put errors and warnings.
  assert.match(read('design'), /`design_validate` answers these fields at the top of its reply, errors and\s+warnings included; `design_get` has them under `stats`/);
  assert.doesNotMatch(read('design'), /`design_validate`'s `stats\.errors`/);
  // Fixed thicknesses an author cannot set.
  assert.match(read('design'), /Flat, 4 cm thick, facing \+Y/);
  assert.match(read('design'), /6 cm thick/);
  // Orders: what is left, and a loop that ends with the order.
  assert.match(read('market'), /read remaining_m3 \(what is left\), not m3/);
  assert.match(read('machines'), /"until": \{"kind": "hopper_full"\}/);
  assert.match(read('machines'), /`detail\.why` says which/);
  // A machine's power sale settles when its discharge ends.
  assert.match(read('market'), /settles when the discharge ends: until then the order shows its whole remaining_J and no link, so watch the machine’s row/);
  // Unreached, the compact load reply, the named books, approach sides and reach.
  assert.match(read('cargo'), /Unreached pieces work, but no machine of that hold can drive to them/);
  assert.match(read('cargo'), /placements_count; manifest_get gives where each piece sits/);
  assert.match(read('market'), /each read with market_list\(\{site, book\}\): offers, rentals, loans, orders, sockets, trades, deliveries, holdings, reactors/);
  assert.match(read('machines'), /`blocked_by` \(`clear` for a free one\)/);
  assert.match(read('machines'), /`in_reach`/);
  // On-demand salvo launch and cooldown.
  assert.match(read('start'), /call ships_launch \(guide topic cargo\)/);
  assert.match(read('cargo'), /call ships_launch when ready/);
  assert.match(read('cargo'), /launch_config\.cooldown_days/);
});

test('the sums the guide does for an agent come out: a build\'s time, and where a power sale starts to lose', () => {
  const read = (topic) => guides.open.read(topic), { fabricator_W } = computeDesign(JSON.parse(readFileSync(new URL('content/season0/fabricator.json', new URL('../..', import.meta.url))))).perf;
  assert.match(read('energy'), /`cost_J` divided by the fabricator's `fabricator_W`.*40 GJ takes about 3 sols/s);
  assert.equal(Math.round(40e9 / fabricator_W / 88775.244), 3);
  assert.match(read('market'), /below 1000 it loses balance.*above 900 it loses/s);
});
