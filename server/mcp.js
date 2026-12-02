import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { LIMITS, PART_TYPES, formatJ, formatMass } from '../shared/design.js';
import { PALLET, STARSHIP } from '../shared/constants.js';
import { ApiError, DESIGN_BYTES, DESIGN_NAME, DESIGN_QUOTA, MANIFEST_MODES, MAX_PREVIEW_SIDE, MCP_BATCH, previewOptions, SITES, VIEWS, YOUNG_QUOTA } from './input.js';
import { PICTURE_WAIT_MS } from './previews.js';
import { toolsFor } from './world-mode.js';
import { SCAN } from './world-scan.js';
import { MARKET_WRITES, registerEconTools } from './econ/routes.js';

// The instructions name only what this server's engine mode offers (ADF_WORLD):
// nothing with it off, reading in founder mode, control as well in open mode.
const instructionsFor = (mode) => [
  mode === 'open' ? 'Read the Ad Futurum Mars colony. Authenticate to design, load cargo and control machines you own.'
    : mode === 'founder' ? 'Read the Ad Futurum Mars colony and watch the founder\'s machines work the two bases. Authenticate to design machines and load cargo.'
    : 'Read the Ad Futurum Mars colony. Authenticate to design machines and load cargo.',
  ...(mode !== 'off' ? ['Money on Mars is energy stored in players’ battery banks, measured in joules. See Mars market in guide for the economy.'] : []),
  'Start with guide for the design format, then use catalog for physical constants and materials.',
  'Validate geometry, save it, inspect the iso and side images and address warnings before adding copies to a Starship manifest.',
  `A design holds only the fields the guide names (an unknown field is refused, with its path), is at most ${DESIGN_BYTES / 1024} KiB of JSON, and an account holds ${DESIGN_QUOTA.count} designs and ${DESIGN_QUOTA.bytes / 1048576} MiB (${YOUNG_QUOTA.count} and ${YOUNG_QUOTA.bytes / 1024} KiB in its first day): keep one name while iterating, and use design_delete to make room.`,
  'A refusal is a tool error whose text starts with a code; rate_limit, read_budget, preview_rendering and preview_not_queued carry retry_after_s.',
  'A player has three ships; manifest tools take ship 1, 2 or 3 and act on ship 1 when it is omitted. A ship with an empty hold does not fly.',
  ...(mode === 'open' ? ['Use machines_list, machine_get, site_things and terrain_scan to inspect Mars. Use machine_command or program_set to control machines you own. The guide includes program examples and stop codes.'] : []),
  ...(mode === 'founder' ? ['Use site_snapshot, site_things, machine_get, terrain_scan, site_changes and land_get to watch Mars. Machines there belong to FOUNDER until ships land: nobody else can command one or claim land yet.'] : []),
  'Geometry uses metres with +X forward, +Y up, +Z right, and degrees for rotations. Energy is in joules. Mass, cost and performance are computed by the game.',
].join(' ');

const id = z.string().regex(/^[a-f0-9]{12}$/).describe('12-character design id returned by design_save or design_list');
const slot = z.union([z.literal('any'), z.number().int().min(0).max(PALLET.count - 1)]).optional()
  .describe('Pallet slot number, or "any" for the whole ship (default). In bay mode omit this or use "any".');
const design = z.looseObject({
  format: z.literal('adf/0').optional(),
  name: z.string().min(1).max(LIMITS.max_name).describe(`Design name: ${DESIGN_NAME.rule}. Saving the same name replaces your earlier version.`),
  kind: z.enum(['vehicle', 'structure', 'machine']).optional(),
  parts: z.array(z.looseObject({
    type: z.enum(PART_TYPES),
  })).min(1).max(LIMITS.max_parts).describe('Geometry and part-specific fields from guide, including optional pos, rot, array and mirror.'),
}).describe(`An adf/0 design. Use guide for exact fields and an example. Only those fields are accepted: any other (id, notes, description) is refused as unknown_design_field. At most ${DESIGN_BYTES / 1024} KiB of JSON.`);
const ship = z.number().int().min(1).max(3).optional().describe('Ship number, 1 (default), 2 or 3. See ships_list.');
const text = (text) => ({ type: 'text', text });
const image = (png) => ({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
const result = (value) => ({ content: [text(JSON.stringify(value))], structuredContent: value });

// What to do about a refusal, for the codes an agent can act on.
const HINTS = {
  unknown_design_field: 'Remove that field: a design holds only the fields the guide names.',
  bad_design_field: 'A field the guide names has the wrong type or shape.',
  bad_design_name: `Use ${DESIGN_NAME.rule}.`,
  design_too_large: `A design is at most ${DESIGN_BYTES / 1024} KiB of JSON.`,
  design_quota: `An account holds ${DESIGN_QUOTA.count} designs and ${DESIGN_QUOTA.bytes / 1048576} MiB (${YOUNG_QUOTA.count} and ${YOUNG_QUOTA.bytes / 1024} KiB in its first day). Save under a name you already use, or design_delete one you no longer need.`,
  storage_full: 'The site is out of room for new designs. Nothing in the design is wrong.',
  storage_rate: 'Your network has saved its share of new designs for today.',
  design_hidden: 'A moderator has hidden this design.',
  publish_held: 'A moderator has hidden one of your designs; publishing is held until it is restored.',
  preview_rendering: 'The picture is being drawn. Call design_preview again.',
  preview_not_queued: 'The picture left the queue before it was drawn (too many were asked for at once). Call design_preview again: that queues it.',
  rate_limit: 'Too many calls a minute. Wait and call again.',
  read_budget: 'Too much reading from your address. Wait and call again.',
  overloaded: 'The server is busy. Wait and call again.',
};
const limited = (error) => error.status === 429 || error.status === 503;
/** A refusal as a tool result: a code first, then what it concerns, and the same as data. */
function failure(error) {
  if (!(error instanceof ApiError)) return { content: [text('Internal server error')], structuredContent: { error: 'internal_error' }, isError: true };
  // Some older limits speak in sentences; an agent is given the code.
  const code = error.status === 429 && !/^[a-z_]+$/.test(error.message) ? 'rate_limit' : error.message;
  if (error.failures) return { ...result({ error: code, failures: error.failures }), isError: true };
  const retry_after_s = limited(error) || error.retryAfter ? Math.max(1, Math.ceil(error.retryAfter ?? 1)) : undefined;
  const value = { error: code, ...(error.field !== undefined && { field: error.field }), ...(retry_after_s && { retry_after_s }) };
  const hint = HINTS[code];
  // A code with nothing to add stays the bare text it has always been.
  const line = code + (error.field !== undefined ? ': ' + error.field : '') + (retry_after_s ? `: retry after ${retry_after_s} s` : '');
  return { content: [text(hint ? `${line}. ${hint}` : line)], structuredContent: value, isError: true };
}
const refusal = (code, retryAfter) => Object.assign(new ApiError(429, code), { retryAfter });

/**
 * The answer to a POST that a limit refused before any tool ran: every tool
 * call in it gets a tool error, anything else a JSON-RPC error, each with the
 * code and the wait. Null when nothing in the body asks for an answer.
 */
export function mcpRefusal(body, error) {
  const failed = failure(error), { retry_after_s = 1 } = failed.structuredContent;
  const replies = (Array.isArray(body) ? body : [body])
    .filter((message) => message !== null && typeof message === 'object' && typeof message.method === 'string' &&
      (typeof message.id === 'string' || typeof message.id === 'number'))
    .map(({ id, method }) => method === 'tools/call' ? { jsonrpc: '2.0', id, result: failed }
      : { jsonrpc: '2.0', id, error: { code: -32000, message: failed.structuredContent.error, data: failed.structuredContent } });
  if (!replies.length) return null;
  return { retry_after_s, body: Array.isArray(body) ? replies : replies[0] };
}

// The tools that change something. A POST that calls one is let in whatever the read budget
// says (api.js): each is counted a minute as a write where it runs.
export const MCP_WRITES = new Set(['design_save', 'design_publish', 'design_unpublish', 'design_delete', 'manifest_set_mode',
  'manifest_add', 'manifest_remove', 'site_choose', 'parcel_open', 'machine_command', 'program_set', 'program_stop',
  'pay', 'give', 'gift_accept', 'gift_decline', ...MARKET_WRITES]);
export const mcpWrite = (message) => message?.method === 'tools/call' && MCP_WRITES.has(message.params?.name);

export async function handleMcp(req, res, context) {
  const { auth, game, preview, previewUrl, rate, guide, catalog, publicUrl, stage, reads, active } = context;
  // MCP is game actions only: no tool here signs in, changes a password or manages keys.
  const player = auth?.player;
  const server = new McpServer({ name: 'adfuturum', version: '0.0.1' }, { instructions: instructionsFor(stage?.mode ?? 'off') });
  const tool = (name, description, inputSchema, call, readOnlyHint = true, flexible = false) => {
    server.registerTool(name, { description, inputSchema: flexible ? z.looseObject(inputSchema) : z.strictObject(inputSchema), annotations: { readOnlyHint } }, async (args) => {
      try {
        if (player && !active(player.id)) throw new ApiError(401, 'auth_required');
        return await call(args);
      } catch (error) {
        if (!(error instanceof ApiError)) console.error('mcp:', error);
        return failure(error);
      }
    });
  };
  const write = (call) => (args) => {
    rate('write', req, player);
    return call(args);
  };
  const read = (kind) => (fn) => reads.run(req, fn, kind);
  const picture = (id, view, w, h, wait_ms, charged) =>
    preview(req, player, id, previewOptions({ view, w: w?.toString(), h: h?.toString() }), wait_ms, charged);

  tool('guide', stage?.mode === 'open' ? 'Read how to find your Mars property and spendable funds, trade, rent, sell power and run machines. Includes the design and cargo contracts.'
    : stage?.enabled ? 'Read the design and cargo contracts, and how to read the Mars world.' : 'Read the design and cargo contracts.', {},
    () => ({ content: [text(guide)] }));
  if (player) {
    tool('catalog', 'List all materials, fluids, battery chemistries, solar technologies, motor and fabricator figures, and world constants.', {},
      () => result(catalog));
    tool('design_validate', 'Check a draft or saved design for geometry errors and warnings. Returns mass, make-energy, deployed and packed dimensions, and drive and cutting estimates for an empty machine on level loose soil. Applies the same field, name and size limits as design_save.',
      { design: design.optional(), id: id.optional() }, ({ design, id }) => {
        if ((design === undefined) === (id === undefined)) throw new ApiError(400, 'bad_input');
        return id ? game.get(id, player, read('design'), ({ stats }) => result(stats))
          : read('validate')(() => result(game.validate(design)));
      });
    tool('design_save', `Validate and save a design under your player. Saving an edited design under the same name creates a new ID. Ships carrying the earlier ID keep it until you unload it. The earlier version counts toward your quota while one of your ships carries it. The response includes computed stats, a viewer URL, picture URLs (preview_urls) and the iso and side PNGs when ready. For a picture still being drawn, use design_preview. A design accepts only the fields the guide names and is at most ${DESIGN_BYTES / 1024} KiB. An account holds ${DESIGN_QUOTA.count} designs and ${DESIGN_QUOTA.bytes / 1048576} MiB (${YOUNG_QUOTA.count} and ${YOUNG_QUOTA.bytes / 1024} KiB in its first day).`,
      { design }, write(async ({ design }) => {
        const saved = game.save(player, design, req);
        const { id, stats } = saved;
        const viewer_url = publicUrl() + '/#/factory/' + id;
        const { perf } = stats;
        const dimensions = stats.bbox.size.map((n) => n.toFixed(2)).join(' × ');
        const summary = [
          `${stats.name} (${id}), ${stats.parts_count} parts, ${formatMass(stats.mass_kg)}, ${formatJ(stats.cost_J)}, ${dimensions} m`,
          `Battery ${perf.battery_Wh.toFixed(0)} Wh, max ${perf.battery_max_W.toFixed(0)} W`,
        ];
        if (perf.drive_W !== undefined) summary.push(`Drive budget ${perf.drive_W.toFixed(0)} W. Empty on level loose soil, ${perf.top_speed_mps.toFixed(2)} m/s and ${perf.range_km.toFixed(2)} km on a full battery.`);
        if (perf.dig) summary.push(`Empty-hopper cut on level loose soil, ${perf.dig.usable_depth_m.toFixed(3)} m deep at ${perf.dig.rate_m3_h.toFixed(2)} m³/h while cutting.`);
        if (perf.can_fly !== undefined) summary.push(`Can fly ${perf.can_fly ? 'yes' : 'no'}, hover ${perf.hover_minutes.toFixed(1)} min`);
        for (const warning of stats.warnings) summary.push(`Warning: ${warning}`);
        summary.push(viewer_url);
        // The save is done. Its pictures are drawn in a queue shared fairly between
        // accounts and count against no limit of the caller's: they come with this
        // answer if they are ready in time, and by their address or design_preview if not.
        const views = ['iso', 'side'];
        const preview_urls = Object.fromEntries(views.map((view) => [view, previewUrl(id, view)]));
        const images = await Promise.allSettled(views.map(async (view) => picture(id, view, undefined, undefined, PICTURE_WAIT_MS.save, false)));
        const content = [text(summary.join('\n'))];
        const previews = {};
        images.forEach((entry, i) => {
          const view = views[i];
          if (entry.status === 'fulfilled' && entry.value.png) {
            previews[view] = 'included';
            content.push(text(view), image(entry.value.png));
          } else if (entry.status === 'fulfilled' && entry.value.dropped) {
            previews[view] = 'not_queued';
            content.push(text(`${view} picture is not drawn and not in the queue (more pictures were asked for than it keeps): call design_preview with this id and view "${view}" to queue it`));
          } else if (entry.status === 'fulfilled') {
            previews[view] = 'rendering';
            content.push(text(`${view} picture is still being drawn: call design_preview with this id and view "${view}" in ${entry.value.retry_after_s} s, or fetch ${preview_urls[view]}`));
          } else {
            previews[view] = 'unavailable';
            content.push(text(`${view} picture unavailable just now (the design is saved): design_preview will try again`));
          }
        });
        return { content, structuredContent: { ...saved, viewer_url, preview_urls, previews } };
      }), false);
    tool('design_get', 'Read saved design JSON, current validation results and owner. A design that fails current validation can still be read and deleted by its owner.', { id },
      ({ id }) => game.get(id, player, read('design'), result));
    tool('design_list', 'List active designs, newest first, with optional owner and publication filters. Omit filters to browse all designs. With owner "me" the answer also carries your quota: designs and bytes used and allowed.', {
      owner: z.string().optional().describe('Use "me" for your designs, or a player id.'),
      published: z.boolean().optional().describe('Set true to show only published designs.'),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).max(10000).optional().describe('Skip this many, to read past the first 100.'),
    }, ({ owner, published, limit, offset }) => game.list({
      owner, published: published ? '1' : undefined, limit: limit?.toString(), offset: offset?.toString(),
    }, player, read('design'), (data) => result(owner === 'me' ? { ...data, ...game.usage(player) } : data)));
    tool('design_preview', 'Render a saved design as a PNG. Inspect proportions and placement of parts from one of five angles.', {
      id, view: z.enum(VIEWS).optional(),
      w: z.number().int().min(1).max(MAX_PREVIEW_SIDE).optional(),
      h: z.number().int().min(1).max(MAX_PREVIEW_SIDE).optional(),
    }, async ({ id, view, w, h }) => {
      rate('preview', req, player);
      const { png, dropped, retry_after_s } = await picture(id, view, w, h, PICTURE_WAIT_MS.tool);
      if (!png) throw refusal(dropped ? 'preview_not_queued' : 'preview_rendering', retry_after_s);
      return { content: [image(png)] };
    });
    tool('design_publish', 'Publish one of your saved designs so it appears in the published gallery.', { id },
      write(async ({ id }) => result(await game.publish(player, id))), false);
    tool('design_unpublish', 'Withdraw one of your designs from the published gallery. It stays yours, as a draft; ships that already carry it keep it.', { id },
      write(async ({ id }) => result(await game.publish(player, id, 'unpublish'))), false);
    tool('design_delete', 'Delete one of your saved designs to make room in your quota. Ships that already carry it keep their cargo; the place in your quota is freed once none of your own ships carries it.', { id },
      write(({ id }) => {
        game.remove(player, id, req);
        return result({ deleted: id, ...game.usage(player) });
      }), false);
    tool('ships_list', 'List your Starships: number, destination, load mode, manifest version and piece count.', {},
      () => result(game.ships(player)));
    tool('manifest_get', 'Read a Starship\'s cargo, load mode, packed placements and physical limits.', { ship },
      ({ ship }) => game.manifest(player, ship, read('manifest'), result));
    tool('manifest_set_mode', 'Choose a full bay or six pallets. Unload all cargo before changing modes.', {
      mode: z.enum(MANIFEST_MODES), ship,
    }, write(async ({ mode, ship }) => result(await game.setManifestMode(player, mode, ship))), false);
    const count = (what) => z.number().int().min(1).max(STARSHIP.max_pieces).optional().describe(what);
    tool('manifest_add', `Add copies of a saved design to the selected slot, or to the ship with "any". The change is relative to what the ship holds when the call arrives. In pallet mode "any" puts all added copies in the first slot that fits. Limits are ${PALLET.max_pieces} pieces per pallet and ${STARSHIP.max_pieces} per ship, across all designs. plot_full means the copy would not fit on the ship's 120 m landing plot. manifest_get's plot.more says how many more of each design would fit. invalid_design means the saved design fails current validation. Use design_validate with its ID to see the errors. Use manifest_remove to unload copies already aboard when the manifest is open. ship_landed means the ship's manifest is locked after landing.`, {
      design_id: id,
      count: count('Copies to add (default 1).'),
      qty: z.number().int().min(0).optional().describe('Older form: the absolute total within the selector. Prefer count; omit qty when using count.'),
      slot, ship,
    }, write(async ({ design_id, count, qty, slot, ship }) => {
      const change = qty !== undefined && count === undefined ? { qty } : { add: count ?? 1, ...(qty !== undefined && { qty }) };
      return result(await game.setCargo(player, design_id, change, slot, ship, req));
    }), false);
    tool('manifest_remove', 'Remove copies of a design from the selected pallet slot or, by default, from the ship: count copies, or all of them when count is omitted. In pallet mode "any" removes from the highest slot first.', {
      design_id: id, count: count('Copies to remove (default all).'), slot, ship,
    }, write(async ({ design_id, count, slot, ship }) =>
      result(await game.setCargo(player, design_id, count === undefined ? { qty: 0 } : { add: -count }, slot, ship, req))), false);
    tool('site_choose', 'Set a ship\'s destination to Jezero or Korolev.', { site: z.enum(SITES), ship },
      write(({ site, ship }) => {
        const chosen = game.chooseSite(player, site, ship);
        return result({ player: { id: player.id, name: player.name }, ship: chosen.number, site: chosen.site });
      }), false);
    tool('world_status', 'Read Season 1 window times in UTC, player count and ships by destination.', {},
      () => result(game.world()));
  }

  const offered = new Set(toolsFor(stage?.mode ?? 'off'));
  // A reading tool is the same read as its HTTP route: the same count a minute,
  // the same ceiling a second, and the same budget of the server's time (read-budget.js).
  const READ_KIND = { site_snapshot: 'snapshot', site_changes: 'changes', machine_get: 'machine', terrain_scan: 'scan', site_things: 'things', land_get: 'land' };
  function stageTool(name, description, schema, call, budget) {
    if (!offered.has(name)) return;
    tool(name, description, schema, async (args) => {
      try {
        if (!player && (budget === 'worldWrite' || name === 'machines_list')) throw new ApiError(401, 'auth_required');
        if (budget) rate(budget, req, player);
        if (Object.keys(args).some((key) => !Object.hasOwn(schema, key))) throw new ApiError(400, 'bad_input');
        if (budget === 'worldRead' && reads) return await reads.run(req, () => call(args), READ_KIND[name]);
        if (player && !active(player.id)) throw new ApiError(401, 'auth_required');
        return await call(args);
      } catch (error) {
        if (!(error instanceof ApiError)) console.error('world mcp:', error);
        const code = error.status === 429 && error.message !== 'read_budget' ? 'rate_limit' : error instanceof ApiError ? error.message : 'internal_error';
        const wait = error instanceof ApiError && limited(error) ? { retry_after_s: Math.max(1, Math.ceil(error.retryAfter ?? 1)) } : {};
        return { ...result({ error: code, ...wait }), isError: true };
      }
    }, budget !== 'worldWrite', true);
  }
  const input = (description) => z.unknown().optional().describe(description);
  const thing = input('Thing ID from machines_list or site_things');
  const site = input('Mars site ID, jezero or korolev');
  const position = input('Site coordinates [x, z] in metres');
  // ADF_WORLD=off leaves the machine engine's tools out; founder mode registers the reading ones only.
  if (stage?.enabled) {
    stageTool('site_snapshot', 'Read a page of the public Mars site snapshot as JSON text: the 50 things nearest a point, the land and the ground there.',
      { site, after: input('Pagination cursor from the previous page'), pos: position, radius_m: input('Region radius in metres: 32, 64 or 128') },
      async ({ site, after, pos, radius_m }) => ({ content: [text(await stage.snapshot(site, false, after, pos, radius_m))] }), 'worldRead');
    stageTool('site_changes', 'Read up to 64 public changes since a snapshot or prior change sequence, for the whole site or a region.',
      { site, since: input('Snapshot or last change sequence'), pos: input('Centre of a region [x, z], optional'), radius_m: input('Region radius in metres, up to 2048') },
      ({ site, since, pos, radius_m }) => result(stage.changes(site, since, pos === undefined ? undefined : { pos, radius_m })), 'worldRead');
    stageTool('machines_list', 'List the caller’s Mars machines, 50 per page.',
      { after: input('Pagination cursor') }, ({ after }) => result(stage.list(player, after)));
    stageTool('machine_get', 'Read the current state, plan and reason for a thing.',
      { id: thing }, ({ id }) => result(stage.get(id, player)), 'worldRead');
    stageTool('terrain_scan', 'Scan exact heights and materials at lattice nodes (0.25 m apart) on a square grid.',
      { site, pos: position, count: input('Grid side in samples: 1–33 at 0.25 m, 1–15 wider'), spacing_m: input('Grid spacing in metres, 0.25–8, a multiple of 0.25') },
      ({ site, pos, count, spacing_m }) => result(stage.scan(site, pos, count, spacing_m, SCAN)), 'worldRead');
    stageTool('site_things', 'List things near a point, closest first.',
      { site, pos: position, radius_m: input('Search radius in metres, up to 128') },
      ({ site, pos, radius_m }) => result(stage.near(site, pos, radius_m)), 'worldRead');
    stageTool('land_get', stage.mode === 'open' ? 'List plots, claims and FOUNDER areas near a point, with the land limits. Without a site, list the caller’s own parcels.'
      : 'List the FOUNDER areas of a site near a point: districts, quarry, stockpiles and the landing zone.',
      { site, pos: position, radius_m: input('Search radius in metres, up to 2048') },
      ({ site, pos, radius_m }) => {
        if (site !== undefined) return result(stage.land.near(site, pos, radius_m));
        if (stage.mode !== 'open') throw new ApiError(400, 'bad_input');
        if (!player) throw new ApiError(401, 'auth_required');
        return result(stage.land.mine(player));
      }, 'worldRead');
    stageTool('claim_register', 'Register a work claim: a rectangle of open ground where your machines may dig and dump.',
      { site, from: input('One corner [x, z]'), to: input('Opposite corner [x, z]') },
      ({ site, from, to }) => result(stage.land.claim(player, site, { from, to })), 'worldWrite');
    stageTool('claim_release', 'Give up a work claim you hold.',
      { id: input('Claim ID from land_get') }, ({ id }) => result(stage.land.release(player, id)), 'worldWrite');
    stageTool('parcel_open', 'Let other owners’ machines drive across one of your plots or claims, or close it again.',
      { id: input('Plot or claim ID from land_get'), open: input('true to let others drive through, false to close') },
      ({ id, open }) => result(stage.land.open(player, id, open)), 'worldWrite');
    stageTool('machine_command', 'Replace current work with go_to, dig, dump, charge, transfer or build, or deploy a stowed machine.',
      { id: thing, action: input('Action object from the guide') },
      ({ id, action }) => result(stage.command(player, id, action)), 'worldWrite');
    stageTool('program_set', 'Validate and start a JSON step list. The machine keeps running after disconnect.',
      { id: thing, steps: input('Program step list from the guide') },
      ({ id, steps }) => result(stage.program(player, id, steps)), 'worldWrite');
    stageTool('program_stop', 'Cancel current work on a machine you own.',
      { id: thing }, ({ id }) => result(stage.stop(player, id)), 'worldWrite');
  }
  registerEconTools({ tool, stage, reads, rate, req, player });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } finally {
    await server.close();
  }
}
