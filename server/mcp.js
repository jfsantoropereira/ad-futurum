import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { LIMITS, PART_TYPES, formatJ, formatMass } from '../shared/design.js';
import { PALLET, STARSHIP } from '../shared/constants.js';
import { MINERAL_KEYS } from '../shared/materials.js';
import { REFINING_RECIPES } from '../shared/refining.js';
import { ENTRY_SIDES, PROGRAM_LIMITS, STOP_REASONS } from '../shared/sim/program.js';
import { SLEEP_FRACTION } from '../shared/sim/state.js';
import { ApiError, refusal, DESIGN_BYTES, DESIGN_NAME, DESIGN_QUOTA, MANIFEST_MODES, MAX_PREVIEW_SIDE, previewOptions, SITES, VIEWS, YOUNG_QUOTA } from './input.js';
import { instructionsFor } from './guide.js';
import { PICTURE_WAIT_MS } from './previews.js';
import { toolsFor } from './world-mode.js';
import { SCAN } from './world-scan.js';
import { MARKET_WRITES, registerEconTools } from './econ/routes.js';
import { registerV3McpTools, v3McpWriteNames } from './v3/mount.js';

const id = z.string().regex(/^[a-f0-9]{12}$/).describe('12-character design id returned by design_save or design_list');
const slot = z.union([z.literal('any'), z.number().int().min(0).max(PALLET.count - 1)]).optional()
  .describe('Pallet slot number, or "any" for the whole ship (default). In bay mode omit this or use "any".');
// What a call is held to here, where tools/list shows more than that (shown()): the handler
// judges the rest and answers with its own codes.
const CHECKS = new WeakMap();
const shown = (schema, check) => (CHECKS.set(schema, check), schema);

const adf0Design = z.looseObject({
  format: z.literal('adf/0').optional().describe('Format tag, adf/0 (structures and non-vehicle machines only; new vehicles require format "adf/1")'),
  name: z.string().min(1).max(LIMITS.max_name).describe(`Design name: ${DESIGN_NAME.rule}. Saving the same name replaces your earlier version.`),
  kind: z.enum(['structure', 'machine']).optional().describe('structure (a placement on a plot) or machine; new vehicles require format "adf/1"'),
  parts: z.array(z.looseObject({
    type: z.enum(PART_TYPES).describe('Part type'),
  })).min(1).max(LIMITS.max_parts).describe('Geometry and part-specific fields from guide, including optional pos, rot, array and mirror.'),
});
const adf1Design = z.looseObject({
  format: z.literal('adf/1').describe('Format tag, adf/1 (required for all new vehicles; parametric B-Rep articulated CAD, suspension joints, equality linkages, thermal, MuJoCo physics, and methalox propulsion)'),
  name: z.string().min(1).max(LIMITS.max_name).describe(`Design name: ${DESIGN_NAME.rule}. Saving the same name replaces your earlier version.`),
  kind: z.enum(['vehicle', 'structure', 'machine', 'flyer']).optional().describe('vehicle, structure, machine, or flyer'),
  links: z.array(z.looseObject({
    id: z.string().min(1).describe('Link slug id'),
    solids: z.array(z.looseObject({ material: z.string(), cad: z.looseObject({ op: z.string() }) })).min(1),
  })).min(1).describe('Articulated rigid body links with parametric B-Rep CAD solids'),
  joints: z.array(z.looseObject({ id: z.string(), type: z.string() })).optional().describe('Kinematics joints (fixed, revolute, continuous, prismatic) with optional actuators, stowed_q, and suspension fields (joint_stiffness, springref, joint_damping, armature)'),
  equality: z.array(z.looseObject({ type: z.string() })).optional().describe('Optional kinematic equality constraints (connect, joint, weld), max 32'),
  components: z.array(z.looseObject({ id: z.string().optional(), type: z.string(), link: z.string() })).optional().describe('Functional V3 components (battery, solar_panel, reactor, fabricator, ISRU, wheel_drive with friction/tire_stiffness/tire_damping, hopper_bay, scoop_edge, radiator, heater, heat_exchanger, thruster, tank, landing_leg, cargo_bay, lidar, imu, computer, starlink, ...)'),
});
const designDescription = `An adf/1 design (required for all new vehicles, with articulated links and suspension joints) or an adf/0 structure/machine design. Use guide({topic:"design"}) for exact fields and examples. Only documented fields are accepted. At most ${DESIGN_BYTES / 1024} KiB of JSON.`;
// Runtime check still lets non-adf/1 kind:"vehicle" drafts reach validateIncomingDesignAsync
// so callers get the explicit retirement error rather than a generic Zod union mismatch.
const adf0RetiredVehicle = z.looseObject({
  format: z.string().refine((value) => value !== 'adf/1').optional(),
  kind: z.literal('vehicle'),
});
const designShown = z.union([adf0Design, adf1Design]).describe(designDescription);
const designCheck = z.union([adf0Design, adf1Design, adf0RetiredVehicle]);
const design = shown(designShown, designCheck);
const optionalDesign = shown(designShown.optional().describe(designDescription), designCheck.optional());
const ship = z.number().int().min(1).max(3).optional().describe('Ship number, 1 (default), 2 or 3. See ships_list.');
const text = (text) => ({ type: 'text', text });
const image = (png) => ({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
// A reply once, as JSON text: every client shows the text to the model, and the same JSON again
// as structuredContent doubled every read (C9). A refusal keeps its data (failure()).
const result = (value) => ({ content: [text(JSON.stringify(value))] });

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
  preview_unavailable: 'Pictures cannot be drawn just now; the design itself is unaffected. Call design_preview later.',
  design_not_found: 'Find your designs with design_list({owner:"me"}).',
  invalid_design: 'design_validate lists every error with its part.',
  unproved_vehicle: 'Run design_prove with this design id (or the draft) until passed is true; checks and failures say which zone failed and why. Every edit is a new id and needs its own run.',
  proving_busy: 'One proving run at a time per account. Wait and call design_prove again.',
  physics_unavailable: 'The physics workers that run the proving ground are offline. Wait and call again; nothing about the design is wrong.',
  rate_limit: 'Too many calls a minute. Wait and call again.',
  read_budget: 'Your read budget is spent. Wait and call again.',
  overloaded: 'The server is busy. Wait and call again.',
  throttled: 'Your planning share at this site is used up for now: commands, programs and market writes draw on it. Wait and call again.',
  earth_only_component: 'Only ISRU-fabricable parts can be built on Mars; import Earth-only parts or redesign without them (see design_validate manufacturability and catalog.material_fabrication).',
  missing_feedstock: 'Stock the fabricator with the missing refined feedstocks from catalog.recipes; raw dirt cannot be fabricated directly.',
  missing_input: 'Transfer the required raw ores or intermediate feedstocks/fluids to this refinery before running the recipe.',
  not_refinery: 'Deploy a structure with an ISRU apparatus part, storage (hopper or tank), computer and starlink.',
  wrong_apparatus: 'Run this recipe on a refinery equipped with the matching apparatus type from catalog.recipes.',
  nothing_to_launch: 'Load at least one Starship with landable cargo via manifest_add before calling ships_launch.',
  launch_cooldown: 'Wait until next_salvo_at for your next 3-ship salvo to unlock; check ships_list for cooldown status.',
  ship_in_transit: 'This Starship has launched and is in transit to Mars; its manifest and destination are locked.',
};
// A code that means something else when a machine stops with it (409) than when a design save is refused (507).
const MACHINE_HINTS = {
  storage_full: 'The refinery has no tank for fluid outputs, no hopper for solid ones, or no room left: transfer stock out, add storage or run fewer batches.',
};
// Waits a refusal does not carry but its mechanism fixes: `overloaded` is a ceiling a second (read-budget.js, world.js).
const WAITS = { overloaded: 1 };
// Older checks throw a sentence where a code belongs. The agent gets a code, the argument it is
// about (the first of these the call gave) and the sentence as the reason.
const designArg = ['id', 'design_id'];
const SENTENCES = {
  'Design not found': ['design_not_found', designArg],
  'Invalid design id': ['bad_input', designArg],
  'Design belongs to another player': ['not_owner', designArg],
  'Player key required': ['auth_required'],
  'Rate limit reached': ['rate_limit'],
  'Invalid site': ['bad_input', ['site']],
  'Invalid ship': ['bad_input', ['ship']],
  'Invalid quantity': ['bad_input', ['count', 'qty']],
  'Invalid slot': ['bad_input', ['slot']],
  'Slots require pallet mode': ['bad_input', ['slot']],
  'Invalid manifest mode': ['bad_input', ['mode']],
  'Invalid view': ['bad_input', ['view']],
  'Invalid width': ['bad_input', ['w']],
  'Invalid height': ['bad_input', ['h']],
  'Invalid owner': ['bad_input', ['owner']],
  'Invalid limit': ['bad_input', ['limit']],
  'Invalid offset': ['bad_input', ['offset']],
  'Invalid published filter': ['bad_input', ['published']],
  'Design JSON is too large': ['design_too_large', ['design']],
  'Design JSON is too deeply nested': ['bad_design_field', ['design']],
  'Design numbers must be finite': ['bad_design_field', ['design']],
  ...Object.fromEntries(['Preview browser unavailable', 'Preview timed out', 'Render page unavailable', 'Preview render failed',
    'Preview render unavailable', 'Preview queue closed'].map((sentence) => [sentence, ['preview_unavailable']])),
};
const BY_STATUS = { 400: 'bad_input', 401: 'auth_required', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'too_large', 429: 'rate_limit', 503: 'unavailable', 504: 'unavailable' };
// Tools whose own sentences are a design's geometry errors (design-input.js newDesign).
const DESIGN_TOOLS = new Set(['design_save', 'design_validate']);
const limited = (error) => error.status === 429 || error.status === 503;

/**
 * A refusal as a tool result, the same shape for every tool. The text is `code: field: reason`,
 * the wait, then what to do and the numbers; the data is { error, field, reason, detail,
 * retry_after_s }, each only when there is one. `args` and `name` are the call's, so that
 * an older sentence can be told as a code about one of its arguments.
 */
function failure(error, args = {}, name) {
  if (!(error instanceof ApiError)) return { content: [text('internal_error')], structuredContent: { error: 'internal_error' }, isError: true };
  const plain = /^[a-z][a-z0-9_]*$/.test(error.message);
  const [code, fields] = plain ? [error.message]
    : SENTENCES[error.message] ?? (error.status === 400 && DESIGN_TOOLS.has(name) ? ['invalid_design', ['design']] : [BY_STATUS[error.status] ?? 'bad_input']);
  const field = error.field ?? fields?.find((key) => args?.[key] !== undefined) ?? fields?.[0];
  const reason = error.reason ?? (plain ? undefined : error.message);
  // A wait is told only when the server knows it: never a guess.
  const wait = error.retryAfter ?? (limited(error) ? WAITS[code] : undefined);
  const retry_after_s = wait === undefined ? undefined : Math.max(1, Math.ceil(wait));
  const hint = (error.status === 409 && MACHINE_HINTS[code]) || HINTS[code];
  const value = { error: code, ...(error.extra ?? {}), ...(field !== undefined && { field }), ...(reason !== undefined && { reason }),
    ...(error.detail !== undefined && { detail: error.detail }), ...(error.failures && { failures: error.failures }),
    ...(retry_after_s !== undefined && { retry_after_s }) };
  const line = [code, field, reason].filter((part) => part !== undefined).join(': ') +
    (retry_after_s !== undefined ? `: retry after ${retry_after_s} s` : '') + (hint ? `. ${hint}` : '');
  // Clients that show the model only the text still get the numbers behind the refusal.
  const numbers = error.detail !== undefined || error.failures ? '\n' + JSON.stringify({ detail: error.detail, failures: error.failures }) : '';
  return { content: [text(line + numbers)], structuredContent: value, isError: true };
}
const retryLater = (code, retryAfter) => Object.assign(new ApiError(429, code), { retryAfter });

// A zod message as a short phrase: "Too small: expected ..." reads "too small: expected ...".
const plainIssue = (message) => message.replace(/^Invalid input: /, '').replace('expected record', 'expected object')
  .replace(/^[A-Z]/, (letter) => letter.toLowerCase());
const pathOf = (key, path) => key + path.map((part) => typeof part === 'number' ? `[${part}]` : '.' + String(part)).join('');
/**
 * A call's arguments against its tool's schema, checked here rather than in the SDK so that a
 * wrong one is refused like any other: bad_input naming the argument.
 */
function checkArgs(shape, args) {
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(shape, key)) {
      throw refusal(400, 'bad_input', { field: key, reason: 'unknown argument; this tool takes ' + (Object.keys(shape).join(', ') || 'none') });
    }
  }
  const out = {};
  for (const [key, schema] of Object.entries(shape)) {
    const checked = (CHECKS.get(schema) ?? schema).safeParse(args[key]);
    if (!checked.success) {
      const [issue] = checked.error.issues;
      const unknown = issue.code === 'unrecognized_keys';
      throw refusal(400, 'bad_input', {
        field: pathOf(key, unknown ? [...issue.path, issue.keys[0]] : issue.path),
        reason: args[key] === undefined ? 'required' : unknown ? 'unknown field' : plainIssue(issue.message),
      });
    }
    if (checked.data !== undefined) out[key] = checked.data;
  }
  return out;
}

/**
 * An argument of a world or market tool. tools/list shows `schema` with its description and
 * whether it is required; a call is held here only to `check` (by default the schema itself),
 * and never to presence, so that the handler still answers a missing or out-of-range value
 * with its own code. A check must accept everything the handler accepts.
 */
const arg = (schema, description, { required = false, check = schema } = {}) =>
  shown((required ? schema : schema.optional()).describe(description), check.optional());
const point = (description) => z.array(z.number()).length(2).describe(description);
const cursor = z.union([z.string(), z.number(), z.null()]);
// What tools/list shows for a cursor: the two scalar kinds a page hands back. (A list of types in
// one `type` is valid JSON Schema, but some tool bridges take only one.)
const cursorShown = z.union([z.string(), z.int().min(0)]);
const siteArg = (required = true, description = 'Mars site: jezero or korolev') =>
  arg(z.enum(SITES), description, { required, check: z.string() });
const thingArg = (description = 'Thing ID from machines_list, site_things or market_list holdings', required = true) =>
  arg(z.string(), description, { required });
const afterArg = (description = 'Cursor: the after value of the previous page, as it was given') => arg(cursorShown, description, { check: cursor });

// The actions a machine takes (shared/sim/program.js validAction, server/world-program.js), as
// tools/list shows them. A step list nested in repeat, if or on is shown by kind only.
const P = PROGRAM_LIMITS;
const nested = z.array(z.looseObject({})).min(1).describe('Steps, as in the program; at least one');
const ACTIONS = {
  go_to: [{ pos: point('Destination [x, z], metres') }, 'Drive to a point.'],
  dig: [{
    from: point('One corner [x, z]'), to: point(`Opposite corner, at most ${P.dig_span_m} m from from on each axis`),
    depth_m: z.number().min(0.005).max(P.dig_depth_m).optional().describe('Depth below the ground. Give depth_m or height_m, not both'),
    height_m: z.number().optional().describe('Absolute level to cut to, instead of depth_m'),
    entry: z.enum(ENTRY_SIDES).optional().describe('Side the lanes start from; default the lowest side'),
  }, 'Cut a rectangle; the hopper fills.', true],
  dig_escape: [{ escape: point(`Reachable ground within ${P.dig_span_m} m`) }, 'dig with escape instead of from/to: cut a ramp out from where the machine stands.'],
  dump: [{ pos: point('Centre of the pile [x, z]'),
    radius_m: z.number().min(P.dump_radius_m[0]).max(P.dump_radius_m[1]).optional().describe(`Pile radius, default ${P.dump_default_radius_m}`) }, 'Tip the hopper onto a small pile.'],
  stockpile: [{ polygon: z.array(z.array(z.number()).length(2)).min(P.heap_points[0]).max(P.heap_points[1]).describe('Footprint corners [[x, z], ...]'),
    height_m: z.number().min(P.heap_height_m[0]).max(P.heap_height_m[1]).optional().describe('Heap height limit'),
    feed: point('Where machines tip; default the middle of the first edge').optional() }, 'Build an engineered heap (FOUNDER only).'],
  grade: [{ from: point('Start of the strip centre line'), to: point(`End, ${P.strip_m[0]}-${P.strip_m[1]} m from from`),
    width_m: z.number().min(P.strip_width_m[0]).max(P.strip_width_m[1]).describe('Strip width'),
    heights: z.array(z.number()).length(2).optional().describe('Levels at the two ends; default the best fit to the ground'),
    crossfall: z.number().min(-P.crossfall).max(P.crossfall).optional().describe('Cross slope'),
    tolerance_m: z.number().min(P.tolerance_m[0]).max(P.tolerance_m[1]).optional().describe('Allowed error, default 0.05') }, 'Cut and fill a strip to a profile.', true],
  sinter: [{ from: point('Start of the strip centre line'), to: point(`End, ${P.strip_m[0]}-${P.strip_m[1]} m from from`),
    width_m: z.number().min(P.strip_width_m[0]).max(P.strip_width_m[1]).describe('Strip width'),
    thickness_m: z.number().min(P.thickness_m[0]).max(P.thickness_m[1]).optional().describe('Slab thickness, default 0.05') }, 'Sinter a strip into a slab.'],
  charge: [{ source: z.string().describe('Your generator or bank, a public reactor (market_list book reactors) or a socket (book sockets)'),
    to_fraction: z.number().gt(0).max(1).optional().describe('Stop at this battery fraction') },
  `Drive to within ${P.charge_range_m} m of the source's keep-out and charge.`],
  discharge: [{ to: z.string().describe('Your bank, or a bank with an open power buy order'),
    to_fraction: z.number().min(SLEEP_FRACTION).max(1).optional().describe(`Battery fraction to keep; default the ${SLEEP_FRACTION * 100}% sleep floor`),
    order: z.int().min(1).optional().describe('Power buy order ID to be paid by') }, 'Give the battery to a bank.'],
  transfer: [{ to: z.string().describe('Your hopper, tank, refinery or fabricator, or a bin with an open soil order'),
    seconds: z.number().min(1).max(P.wait_s).describe('How long to wait for the receiver'),
    order: z.int().min(1).optional().describe('Soil order ID to be paid by'),
    resource: z.string().optional().describe('Optional resource key ("soil", "all", or any ore/feedstock/fluid key from catalog); default transfers legacy soil, or all stock/ore if soil is empty'),
    kg: z.number().gt(0).max(1e7).optional().describe('Optional mass limit in kg when transferring a specific resource') },
  'Give soil, raw ores, feedstocks or fluids to another thing. Two of your placements on the same plot transfer directly by pipe, without driving.'],
  build: [{ design_id: z.string().regex(/^[0-9a-f]{12}$/).describe('A published design or one of yours') }, 'A deployed fabricator builds a design.'],
  refine: [{ recipe: z.enum(Object.keys(REFINING_RECIPES)).describe('Refining recipe ID from catalog.recipes'),
    batches: z.number().gt(0).max(1e7).optional().describe('Number of recipe batches (give batches or target_kg, not both)'),
    target_kg: z.number().gt(0).max(1e7).optional().describe('Target kg of primary output (give batches or target_kg, not both)') },
  'A deployed refinery runs a mass- and energy-conserving ISRU/refining recipe.'],
};
const variant = ([fields, about], kind, extra = {}) =>
  z.strictObject({ kind: z.literal(kind === 'dig_escape' ? 'dig' : kind), ...fields, ...extra }).describe(about);
const ON = z.looseObject({}).describe('{"<stop reason>": [steps]}: run instead when the action stops with that reason');
const ON_FULL = z.literal('next').describe('Go on to the next step when the hopper fills');
const condition = z.union([
  z.strictObject({ kind: z.literal('hopper_full') }), z.strictObject({ kind: z.literal('hopper_empty') }),
  z.strictObject({ kind: z.literal('battery_below'), fraction: z.number().min(0).max(1).describe('Battery fraction, 0 to 1') }),
]).describe('A condition, checked between actions');
const COMMAND = z.union([
  z.strictObject({ kind: z.literal('deploy') }).describe('Unfold a stowed machine where it stands.'),
  ...Object.entries(ACTIONS).map(([kind, entry]) => variant(entry, kind)),
]);
const STEP = z.union([
  ...Object.entries(ACTIONS).map(([kind, entry]) => variant(entry, kind, { on: ON.optional(), ...(entry[2] && { on_full: ON_FULL.optional() }) })),
  z.strictObject({ kind: z.literal('wait'), seconds: z.number().min(1).max(P.wait_s).describe('Seconds') }).describe('Wait.'),
  z.strictObject({ kind: z.literal('load'), seconds: z.number().min(1).max(P.wait_s).describe('Seconds at most') }).describe('Stand still to be loaded until full.'),
  z.strictObject({ kind: z.literal('repeat'), times: z.int().min(1).max(P.repeat).optional().describe('Passes; or give until'),
    until: condition.optional(), steps: nested }).describe('Repeat steps.'),
  z.strictObject({ kind: z.literal('if'), condition, then: nested, else: nested.optional() }).describe('Branch on a condition.'),
]);

/** The SDK's own check would refuse a wrong argument as a bare sentence; ours runs in each tool instead (checkArgs). */
class GameServer extends McpServer {
  async validateToolInput(_tool, args) {
    return args ?? {};
  }
}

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
export const MCP_WRITES = new Set(['design_save', 'design_publish', 'design_unpublish', 'design_delete', 'ships_launch', 'manifest_set_mode',
  'manifest_add', 'manifest_remove', 'site_choose', 'parcel_open', 'machine_command', 'program_set', 'program_stop',
  'pay', 'give', 'gift_accept', 'gift_decline', ...MARKET_WRITES, ...v3McpWriteNames()]);
export const mcpWrite = (message) => message?.method === 'tools/call' && MCP_WRITES.has(message.params?.name);

export async function handleMcp(req, res, context) {
  const { auth, game, store, preview, previewUrl, rate, guide, catalog, publicUrl, stage, reads, active } = context;
  // MCP is game actions only: no tool here signs in, changes a password or manages keys.
  const player = auth?.player;
  const server = new GameServer({ name: 'adfuturum', version: '0.0.1' }, { instructions: instructionsFor(stage?.mode ?? 'off') });
  const tool = (name, description, inputSchema, call, readOnlyHint = true) => {
    server.registerTool(name, { description, inputSchema: z.strictObject(inputSchema), annotations: { readOnlyHint } }, async (args) => {
      try {
        if (player && !active(player.id)) throw new ApiError(401, 'auth_required');
        return await call(checkArgs(inputSchema, args));
      } catch (error) {
        if (!(error instanceof ApiError)) console.error('mcp:', error);
        return failure(error, args, name);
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

  tool('guide', 'Read how to play. Without a topic: the start page (the goal, the timeline, a first hour of calls and the list of topics). With a topic: that part of the rules.',
    { topic: z.string().optional().describe('One of: ' + guide.topics.map(({ id }) => id).join(', ') + '.') },
    ({ topic }) => ({ content: [text(guide.read(topic))] }));
  if (player) {
    tool('catalog', 'List all materials, fluids, battery chemistries, solar technologies, motor and fabricator figures, ISRU apparatus, raw ores, feedstocks and refined fluids, material and part fabrication rules (which feedstocks each is made of, which must come from Earth), refining recipes, and world constants.', {},
      () => result(catalog));
    tool('design_validate', 'Check a draft or saved design (adf/1 required for all new vehicles with articulated links and suspension joints; adf/0 for structures/machines or grandfathered saved ids) for geometry, structural, thermal, and propulsion errors and warnings. Returns mass, make-energy, deployed and packed dimensions, drive and cutting estimates for an empty machine on level loose soil, V3 physics/thermal/propulsion stats for adf/1, and can_ship: whether one copy can ever be loaded and landed (cannot_ship says why not). Applies the same field, name and size limits as design_save.',
      { design: optionalDesign, id: id.optional() }, async ({ design, id }) => {
        if ((design === undefined) === (id === undefined)) throw refusal(400, 'bad_input', { field: 'design', reason: 'give either design or id' });
        if (id) return game.get(id, player, read('design'), ({ stats }) => result(stats));
        return result(await read('validate')(() => game.validateAsync(design)));
      });
    tool('design_save', `Validate and save an adf/1 design (required for all new vehicles, with articulated links and suspension joints) or an adf/0 structure/machine design under your player. Saving an edited design under the same name creates a new ID. Ships carrying the earlier ID keep it until you unload it. The earlier version counts toward your quota while one of your ships carries it. The response includes computed stats, a viewer URL, picture URLs (preview_urls) and the iso and side PNGs when ready. For a picture still being drawn, use design_preview. A design accepts only the fields the guide names (unknown fields answer unknown_design_field) and is at most ${DESIGN_BYTES / 1024} KiB. An account holds ${DESIGN_QUOTA.count} designs and ${DESIGN_QUOTA.bytes / 1048576} MiB (${YOUNG_QUOTA.count} and ${YOUNG_QUOTA.bytes / 1024} KiB in its first day).`,
      { design }, write(async ({ design }) => {
        const saved = await game.saveAsync(player, design, req);
        const { id, stats } = saved;
        const viewer_url = publicUrl() + '/#/factory/' + id;
        const { perf } = stats;
        const dimensions = stats.bbox.size.map((n) => n.toFixed(2)).join(' × ');
        const summary = [
          `${stats.name} (${id}), ${stats.parts_count} parts, ${formatMass(stats.mass_kg)}, ${formatJ(stats.cost_J)}, ${dimensions} m`,
          `Battery ${perf.battery_Wh.toFixed(0)} Wh, max ${perf.battery_max_W.toFixed(0)} W`,
        ];
        if (perf.drive_W !== undefined) summary.push(`Drive budget ${perf.drive_W.toFixed(0)} W. Empty on level loose soil, ${(perf.top_speed_mps ?? 0).toFixed(2)} m/s and ${(perf.range_km ?? 0).toFixed(2)} km on a full battery.`);
        if (perf.dig) summary.push(`Empty-hopper cut on level loose soil, ${perf.dig.usable_depth_m.toFixed(3)} m deep at ${perf.dig.rate_m3_h.toFixed(2)} m³/h while cutting.`);
        if (perf.can_fly !== undefined) summary.push(`Can fly ${perf.can_fly ? 'yes' : 'no'}, hover ${perf.hover_minutes.toFixed(1)} min`);
        if (stats.v3?.propulsion?.has_propulsion) {
          const p = stats.v3.propulsion;
          summary.push(`Methalox propulsion: ${(p.thrust_n / 1000).toFixed(1)} kN, Isp ${p.isp_s.toFixed(0)} s, Mars TWR ${(p.takeoff_twr ?? p.twr_mars ?? 0).toFixed(2)}, delta-v ${(p.delta_v_mps ?? 0).toFixed(0)} m/s`);
        }
        if (stats.v3?.thermal) {
          const th = stats.v3.thermal;
          summary.push(`Thermal: Korolev night heater ${(th.night_heater_W_korolev ?? 0).toFixed(0)} W, radiator ${(th.radiator_area_m2 ?? 0).toFixed(2)} m², max steady ${(th.max_steady_K ?? 0).toFixed(0)} K`);
        }
        if (saved.can_ship === false) summary.push(`Cannot ship: ${saved.cannot_ship?.reason ?? 'it fits no Starship or landing plot'}`);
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
      limit: z.number().int().min(1).max(100).optional().describe('Designs a page, default 50'),
      offset: z.number().int().min(0).max(10000).optional().describe('Skip this many, to read past the first 100.'),
    }, ({ owner, published, limit, offset }) => game.list({
      owner, published: published ? '1' : undefined, limit: limit?.toString(), offset: offset?.toString(),
    }, player, read('design'), (data) => result(owner === 'me' ? { ...data, ...game.usage(player) } : data)));
    tool('design_preview', 'Render a saved design as a PNG. Inspect proportions and placement of parts from one of five angles.', {
      id, view: z.enum(VIEWS).optional().describe('Camera angle, default iso'),
      w: z.number().int().min(1).max(MAX_PREVIEW_SIDE).optional().describe('Width in pixels; the picture is the nearest of 320x240, 640x480 (default) and 960x720'),
      h: z.number().int().min(1).max(MAX_PREVIEW_SIDE).optional().describe('Height in pixels, as for w'),
    }, async ({ id, view, w, h }) => {
      rate('preview', req, player);
      const { png, dropped, retry_after_s } = await picture(id, view, w, h, PICTURE_WAIT_MS.tool);
      if (!png) throw retryLater(dropped ? 'preview_not_queued' : 'preview_rendering', retry_after_s);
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
    // What a load change answers: what the ship now holds and what room is left. Where each piece
    // sits (hundreds of rows on a full ship) and the ship's constants are manifest_get's to give.
    const loaded = ({ placements, ship: { number, site }, ...rest }) => ({ ...rest, ship: { number, site }, placements_count: placements.length });
    tool('ships_list', 'List your current salvo Starships: number, salvo, status (loading, in_transit, landed, unused), destination, load mode, manifest version, piece count, launched_at and lands_at timestamps, landed status and plot, landing_plot (where it landed or its reserved/expected spot with the nearest public reactor), kept (cargo left aboard at landing), transit (why a loaded ship did not land), and top-level cooldown status for your next salvo.', {},
      () => result(game.ships(player)));
    tool('ships_launch', 'Launch all currently loaded Starships (1-3 ships with landable cargo) in your active salvo immediately. Launched ships lock their manifests and arrive on Mars after transit_seconds (default 300 s); empty ships in the salvo are retired as unused, and a fresh salvo of 3 Starships unlocks after cooldown_days. Refused with nothing_to_launch if no ship has landable cargo, or launch_cooldown while waiting for your next salvo.', {},
      write(async () => result(await game.launchSalvo(player))), false);
    tool('manifest_get', 'Read a Starship\'s cargo, load mode, packed placements and physical limits. After landing it also lists kept: cargo left aboard, with why.', { ship },
      ({ ship }) => game.manifest(player, ship, read('manifest'), result));
    tool('manifest_set_mode', 'Choose a full bay or six pallets. Unload all cargo before changing modes.', {
      mode: z.enum(MANIFEST_MODES).describe('bay: one cargo cylinder; pallets: six discs, slots 0-5'), ship,
    }, write(async ({ mode, ship }) => result(await game.setManifestMode(player, mode, ship))), false);
    const count = (what) => z.number().int().min(1).max(STARSHIP.max_pieces).optional().describe(what);
    tool('manifest_add', `Add copies of a saved design to the selected slot, or to the ship with "any". The change is relative to what the ship holds when the call arrives. In pallet mode "any" puts all added copies in the first slot that fits. Limits are ${PALLET.max_pieces} pieces per pallet and ${STARSHIP.max_pieces} per ship, across all designs. plot_full means the copy would not fit on the ship's 120 m landing plot. The reply gives what is aboard, the mass and plot.more (how many more of each design would fit); manifest_get also gives where each piece sits. invalid_design means the saved design fails current validation. Use design_validate with its ID to see the errors. Use manifest_remove to unload copies already aboard before launching via ships_launch. Refused with ship_in_transit after launch, launch_cooldown on an unused ship in cooldown, or ship_landed once landed.`, {
      design_id: id,
      count: count('Copies to add (default 1).'),
      qty: z.number().int().min(0).optional().describe('Older form: the absolute total within the selector. Prefer count; omit qty when using count.'),
      slot, ship,
    }, write(async ({ design_id, count, qty, slot, ship }) => {
      const change = qty !== undefined && count === undefined ? { qty } : { add: count ?? 1, ...(qty !== undefined && { qty }) };
      return result(loaded(await game.setCargo(player, design_id, change, slot, ship, req)));
    }), false);
    tool('manifest_remove', 'Remove copies of a design from the selected pallet slot or, by default, from the ship: count copies, or all of them when count is omitted. In pallet mode "any" removes from the highest slot first. Refused with ship_in_transit after launch, launch_cooldown on an unused ship in cooldown, or ship_landed once landed.', {
      design_id: id, count: count('Copies to remove (default all).'), slot, ship,
    }, write(async ({ design_id, count, slot, ship }) =>
      result(loaded(await game.setCargo(player, design_id, count === undefined ? { qty: 0 } : { add: -count }, slot, ship, req)))), false);
    tool('site_choose', 'Set a ship\'s destination to Jezero or Korolev.', { site: z.enum(SITES).describe('jezero or korolev'), ship },
      write(({ site, ship }) => {
        const chosen = game.chooseSite(player, site, ship);
        return result({ player: { id: player.id, name: player.name }, ship: chosen.number, site: chosen.site });
      }), false);
    tool('world_status', 'Read where the season stands: active in-transit salvos (transits) with arrival times and reserved spots, live launch_config (transit_seconds and cooldown_days), the launch window, sol length, each site\'s local solar hour, daylight and traits, player count and ships by destination. Times are ISO text with the same instant in Unix milliseconds (*_ms).', {},
      () => result(game.world()));
  }

  const offered = new Set(toolsFor(stage?.mode ?? 'off'));
  // A reading tool is the same read as its HTTP route: the same count a minute,
  // the same ceiling a second, and the same budget of the server's time (read-budget.js).
  const READ_KIND = { site_snapshot: 'snapshot', site_changes: 'changes', machine_get: 'machine', terrain_scan: 'scan', site_minerals: 'minerals', site_things: 'things', land_get: 'land' };
  function stageTool(name, description, schema, call, budget) {
    if (!offered.has(name)) return;
    tool(name, description, schema, async (args) => {
      if (!player && (budget === 'worldWrite' || name === 'machines_list')) throw new ApiError(401, 'auth_required');
      if (budget) rate(budget, req, player);
      if (budget === 'worldRead' && reads) return await reads.run(req, () => call(args), READ_KIND[name]);
      return await call(args);
    }, budget !== 'worldWrite');
  }
  const pos = (description, required = true) => arg(point(description), description, { required });
  // ADF_WORLD=off leaves the machine engine's tools out; founder mode registers the reading ones only.
  if (stage?.enabled) {
    // An agent is given short rows unless it asks: the full row repeats its state and carries whole plans.
    const rows = arg(z.enum(['compact', 'full']), 'compact (default): each thing once, without its plan; full: with the packed plan and segments. machine_get gives one thing in full', { check: z.string() });
    stageTool('site_snapshot', 'Read a page of the public Mars site snapshot as JSON text: the 50 things nearest a point, the land and the ground there.',
      { site: siteArg(), after: afterArg('Cursor: the after value of the previous page'), pos: pos('Centre [x, z] in metres; default [0, 0]', false),
        radius_m: arg(z.number().min(1).max(128), 'Region radius in metres: 32, 64 or 128', { check: z.number() }) },
      async ({ site, after, pos, radius_m }) => ({ content: [text(await stage.snapshot(site, false, after, pos, radius_m))] }), 'worldRead');
    stageTool('site_changes', 'Read up to 64 public changes since a snapshot or prior change sequence, for the whole site or a region.',
      { site: siteArg(), since: arg(z.int().min(0), 'seq of a snapshot or of the last change read', { required: true, check: z.number() }),
        pos: pos('Centre of a region [x, z]; omit for the whole site', false), radius_m: arg(z.number().min(1).max(2048), 'Region radius in metres, up to 2048', { check: z.number() }),
        rows },
      ({ site, since, pos, radius_m, rows }) => result(stage.changes(site, since, pos === undefined ? undefined : { pos, radius_m }, { rows: rows ?? 'compact' })), 'worldRead');
    stageTool('machines_list', 'List the caller’s Mars machines, 50 per page.',
      { after: arg(z.string(), 'Cursor: the after value of the previous page') }, ({ after }) => result(stage.list(player, after)));
    stageTool('machine_get', 'Read the current state, plan and reason for a thing.',
      { id: thingArg() }, ({ id }) => result(stage.get(id, player)), 'worldRead');
    stageTool('terrain_scan', 'Scan exact heights and materials at lattice nodes (0.25 m apart) on a square grid. Also gives the minerals at the centre (mineral_assay, depth_profile) and, with include_minerals, each node\'s (cell_minerals).',
      { site: siteArg(), pos: pos('Centre [x, z] in metres'), count: arg(z.int().min(1).max(33), 'Grid side in samples: 1–33 at 0.25 m, 1–15 wider', { check: z.number() }),
        spacing_m: arg(z.number().min(0.25).max(8), 'Grid spacing in metres, 0.25–8, a multiple of 0.25', { check: z.number() }),
        include_minerals: arg(z.boolean(), 'Include per-cell mineral breakdown in cell_minerals alongside center mineral_assay and depth_profile', { check: z.boolean() }),
        depth_m: arg(z.number().min(0).max(10), 'Target assay depth below surface in metres (0 to 10; default 0)', { check: z.number() }) },
      ({ site, pos, count, spacing_m, include_minerals, depth_m }) => result(stage.scan(site, pos, count, spacing_m, SCAN,
        { ...(include_minerals !== undefined && { include_minerals }), ...(depth_m !== undefined && { depth_m }) })), 'worldRead');
    stageTool('site_minerals', 'Prospect a Mars site (jezero or korolev) for minerals and water ice, from NASA orbital and rover data: its named geological zones with their expected depth strata, and an assay grid of at most 25 x 25 cells over a region or the whole site, with the richest hotspots.',
      { site: siteArg(), pos: pos('Centre [x, z] in metres for a regional grid; omit for full-site overview', false),
        radius_m: arg(z.number().min(10).max(50000), 'Half-span radius in metres around pos (10 to 50000)', { check: z.number() }),
        bbox: arg(z.array(z.number()).length(4), 'Bounding box [x0, z0, x1, z1] in metres; overrides pos and radius_m', { check: z.array(z.number()) }),
        step_m: arg(z.number().min(5).max(5000), 'Grid spacing in metres (5 to 5000); clamped so grid is at most 25x25', { check: z.number() }),
        depth_m: arg(z.number().min(0).max(10), 'Assay depth below surface in metres (0 to 10; default 0.5)', { check: z.number() }),
        mineral: arg(z.enum(MINERAL_KEYS), 'Optional mineral key to highlight and rank hotspots: ' + MINERAL_KEYS.join(', '), { check: z.string() }) },
      ({ site, pos, radius_m, bbox, step_m, depth_m, mineral }) => result(stage.minerals(site, { ...(pos && { pos }), ...(radius_m !== undefined && { radius_m }),
        ...(bbox && { bbox }), ...(step_m !== undefined && { step_m }), ...(depth_m !== undefined && { depth_m }), ...(mineral && { mineral }) })), 'worldRead');
    stageTool('site_things', 'List things near a point, closest first.',
      { site: siteArg(), pos: pos('Centre [x, z] in metres'), radius_m: arg(z.number().min(0).max(128), 'Search radius in metres, up to 128', { check: z.number() }), rows },
      ({ site, pos, radius_m, rows }) => result(stage.near(site, pos, radius_m, { rows: rows ?? 'compact' })), 'worldRead');
    stageTool('land_get', (stage.mode === 'open' ? 'List plots, claims and FOUNDER areas near a point, with the land limits. Without a site, list the caller’s own parcels.'
      : 'List the FOUNDER areas of a site near a point: districts, quarry, stockpiles and the landing zone.'),
      { site: siteArg(stage.mode !== 'open', stage.mode === 'open' ? 'Mars site: jezero or korolev. Omit to list your own parcels' : undefined),
        pos: pos('Centre [x, z] in metres; default [0, 0]', false), radius_m: arg(z.number().min(1).max(2048), 'Search radius in metres, up to 2048', { check: z.number() }) },
      ({ site, pos, radius_m }) => {
        if (site !== undefined) return result(stage.land.near(site, pos, radius_m));
        if (stage.mode !== 'open') throw refusal(400, 'bad_input', { field: 'site', reason: 'required' });
        if (!player) throw new ApiError(401, 'auth_required');
        return result(stage.land.mine(player));
      }, 'worldRead');
    stageTool('claim_register', 'Register a work claim: a rectangle of open ground where your machines may dig and dump.',
      { site: siteArg(), from: pos('One corner [x, z]'), to: pos('Opposite corner [x, z]') },
      ({ site, from, to }) => result(stage.land.claim(player, site, { from, to })), 'worldWrite');
    stageTool('claim_release', 'Give up a work claim you hold.',
      { id: arg(z.string(), 'Claim ID from land_get', { required: true }) }, ({ id }) => result(stage.land.release(player, id)), 'worldWrite');
    stageTool('parcel_open', 'Let other owners’ machines drive across one of your plots or claims, or close it again.',
      { id: arg(z.string(), 'Plot or claim ID from land_get', { required: true }),
        open: arg(z.boolean(), 'true to let others drive through, false to close', { required: true }) },
      ({ id, open }) => result(stage.land.open(player, id, open)), 'worldWrite');
    stageTool('machine_command', 'Replace a machine’s current work with one action, or deploy a stowed machine. Each kind of action and its fields are in the action schema. wait, load and on_full are for programs only (program_set).',
      { id: thingArg('Machine ID from machines_list'),
        action: arg(COMMAND, 'One action: an object with kind and that kind’s fields', { required: true, check: z.record(z.string(), z.unknown()) }) },
      ({ id, action }) => result(stage.command(player, id, action)), 'worldWrite');
    stageTool('program_set', `Validate and start a program: a list of steps run in order. The machine keeps running after disconnect. At most ${P.steps} steps, ${P.depth} levels and ${P.bytes / 1024} KiB.`,
      { id: thingArg('Machine ID from machines_list'),
        steps: arg(z.array(STEP).min(1), 'Steps: actions as in machine_command (deploy excepted), each with an optional on map, and wait, load, repeat and if. Stop reasons for on: ' + STOP_REASONS.join(', '),
          { required: true, check: z.array(z.unknown()) }) },
      ({ id, steps }) => result(stage.program(player, id, steps)), 'worldWrite');
    stageTool('program_stop', 'Cancel current work on a machine you command.',
      { id: thingArg('Machine ID from machines_list') }, ({ id }) => result(stage.stop(player, id)), 'worldWrite');
  }
  registerEconTools({ tool, arg, stage, reads, rate, req, player });
  registerV3McpTools({ tool, arg, stage, game, store, reads, rate, req, player, previewUrl, publicUrl });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } finally {
    await server.close();
  }
}
