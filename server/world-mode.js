// How much of the machine engine runs. ADF_WORLD takes:
//
//   off      no routes, no MCP tools, no scheduler, no terrain grids read.
//   founder  the default. FOUNDER's machines work the sites and everyone may
//            watch. Nobody else commands a machine, sets a program, claims
//            land or is given a plot: those answer `founder_only`.
//   open     players command their own machines and use their landing plots.
//
// Any other value is taken as `off` and reported once, so a typing mistake in
// a unit file cannot switch player control on.
export const WORLD_MODES = ['off', 'founder', 'open'];

const reported = new Set();

export function worldMode(env = process.env) {
  const raw = env.ADF_WORLD;
  if (raw === undefined || raw === '') return 'founder';
  if (WORLD_MODES.includes(raw)) return raw;
  if (!reported.has(raw)) {
    reported.add(raw);
    console.error('world: ADF_WORLD=%s is not one of %s; the engine stays off', JSON.stringify(String(raw).slice(0, 40)), WORLD_MODES.join(', '));
  }
  return 'off';
}

// The guide's documents (docs/WORLD.md, docs/DESIGN_FORMAT.md) mark what only one mode offers:
//   <!-- mode: open -->      ... <!-- /mode -->
//   <!-- mode: founder -->   ... <!-- /mode -->
//   <!-- mode: lead -->      ... <!-- /mode -->   (for whoever runs the server: shown to no agent)
// Blocks do not nest. Everything else is true in both. A reader is shown only what its server
// allows, and none of the lead's: routes, streams, storage, files in the repository.
// `<!-- topic: id -->` starts the part of a document that belongs to one guide topic (topicsOf).
export function shownFor(mode, text) {
  return text.replace(/<!-- mode: (open|founder|lead) -->\n?([\s\S]*?)<!-- \/mode -->\n?/g, (_all, only, body) => only === mode ? body : '')
    // Notes to the doc's own readers and the tests' program markers are not for agents; topic markers stay for topicsOf.
    .replace(/<!--(?! topic: )[\s\S]*?-->\n?/g, '')
    .replace(/\n{3,}/g, '\n\n');
}

// The world's part of the guide: nothing at all with the engine off.
export function guideFor(mode, text) {
  if (mode === 'off') return '';
  return shownFor(mode, text);
}

/** A document's text by topic, in document order: { id: text }. Text before the first marker goes to `first`. */
export function topicsOf(text, first) {
  const out = {};
  const parts = text.split(/<!-- topic: ([\w-]+) -->\n?/);
  for (let i = 0; i < parts.length; i += 2) {
    const id = i === 0 ? first : parts[i - 1], body = parts[i].trim();
    if (body) out[id] = out[id] ? out[id] + '\n\n' + body : body;
  }
  return out;
}

// What a mode offers over MCP. Tools not listed are not registered.
export const READ_TOOLS = ['site_snapshot', 'site_changes', 'machine_get', 'terrain_scan', 'site_minerals', 'site_things', 'land_get'];
export const OPEN_TOOLS = [...READ_TOOLS, 'machines_list', 'parcel_open', 'machine_command', 'program_set', 'program_stop'];
export const toolsFor = (mode) => mode === 'open' ? OPEN_TOOLS : mode === 'founder' ? READ_TOOLS : [];
