import { createHash } from 'node:crypto';
import { computeDesign, LIMITS } from '../shared/design.js';
import '../shared/v3/compat.js';

export const BODY_LIMIT = 2 * 1024 * 1024;
export const MANIFEST_MODES = ['bay', 'pallets'];
export const SITES = ['jezero', 'korolev'];
export const VIEWS = ['iso', 'front', 'side', 'top', 'back'];
export const MAX_PREVIEW_SIDE = 1600;
export const PREVIEW_SIZES = [[320, 240], [640, 480], [960, 720]];
// Room for a design of LIMITS.max_parts explicit parts: 320 bytes a part (stock parts
// take 80 to 210 as canonical JSON; full-precision numbers and a stowed pose take more),
// and 4 KiB for the rest, in whole KiB.
export const PART_BYTES = 320;
export const DESIGN_BYTES = Math.ceil((LIMITS.max_parts * PART_BYTES + 4096) / 1024) * 1024;
export const DESIGN_QUOTA = { count: 200, bytes: 4 * 1024 * 1024 };
// An account's first day: enough to design in earnest, little enough that
// accounts made by the hundred cannot each bring four megabytes with them.
export const YOUNG_QUOTA = { age_ms: 86400000, count: 50, bytes: 512 * 1024 };
// What the names of new designs may hold after a first letter or digit.
export const DESIGN_NAME = { pattern: /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .,:_'()+&#/–-]*$/u,
  rule: "letters, digits, spaces and . , : _ ' ( ) + & # / -, starting with a letter or digit" };
// JSON-RPC messages one POST to /mcp may carry.
export const MCP_BATCH = 8;
// A request that carries designs (/api/designs, /mcp): one of the largest designs, sent
// compact, with 64 KiB for what is around it (JSON-RPC, other messages of a batch). Read
// before sign-in is checked, so it is kept to that: a batch of several of the largest
// designs does not fit one request, and is sent as one request each.
export const DESIGN_BODY_LIMIT = DESIGN_BYTES + 64 * 1024;

export class ApiError extends Error {
  constructor(status, message, failures) {
    super(message);
    this.status = status;
    this.failures = failures;
  }
}

/**
 * A refusal that says what it concerns. `field` is the path of the argument at fault
 * (for example "action.pos" or "steps[2].to"), `reason` a short plain phrase, and `detail`
 * a flat object of the numbers and ids behind it. All three reach the caller, over HTTP
 * and over MCP alike.
 */
export function refusal(status, code, { field, reason, detail, retryAfter } = {}) {
  const error = new ApiError(status, code);
  if (field !== undefined) error.field = field;
  if (reason !== undefined) error.reason = reason;
  if (detail !== undefined) error.detail = detail;
  if (retryAfter !== undefined) error.retryAfter = retryAfter;
  return error;
}

export function requireValue(condition, message) {
  if (!condition) throw new ApiError(400, message);
}

export function designId(value) {
  requireValue(typeof value === 'string' && /^[a-f0-9]{12}$/.test(value), 'Invalid design id');
  return value;
}

export function siteName(value) {
  requireValue(SITES.includes(value), 'Invalid site');
  return value;
}

/** Ship number from a body or query value. Absent means ship 1, so old callers keep working. */
export function shipNumber(value) {
  if (value === undefined || value === null) return 1;
  const number = typeof value === 'string' && /^\d$/.test(value) ? Number(value) : value;
  requireValue(number === 1 || number === 2 || number === 3, 'Invalid ship');
  return number;
}

// Callsigns that would pass for the game, its founder, the people who run it
// or the firms and agencies it is about. Compared after folding: lower case,
// separators dropped, digits that stand in for letters read as those letters
// (F0under, Adm1n), digits around a word dropped (Admin1, SpaceX2026).
// Whole names and whole words only, never a part of a word and never a near
// miss: Leon, Elton, Melon, Armin, Stuff and Space Cadet are ordinary names.
//
// An identity is reserved wherever it stands as a word or as a run of words
// (Founder, The Founder, Fo under, SpaceX Official, Elon Musk Jr, Ad Futurum).
const IDENTITIES = ['founder', 'cofounder', 'admin', 'administrator', 'sysadmin', 'moderator', 'spacex', 'elonmusk',
  'nasa', 'adfuturum'];
// A role is an ordinary word too (Staff Sgt, Support Crew, System Shock), so
// it is reserved only when the name says nothing else: alone (Staff, Support,
// S-y-s-t-e-m), with a number (Support 1, Staff 2) or with other roles and
// filler (Official Staff, The Mod Team). Dev is also a given name: alone it
// is a person's name and passes, in company (Dev Team, Real Dev) it is the role.
const ROLES = ['official', 'staff', 'support', 'helpdesk', 'system', 'sysop', 'root', 'mod', 'mods', 'operator',
  'owner', 'developer', 'dev', 'devs', 'security', 'gamemaster', 'elon', 'musk'];
const GIVEN_NAMES = ['dev'];
const FILLER = ['the', 'a', 'of', 'team', 'game', 'bot', 'real', 'mr', 'ad', 'futurum'];
const LOOK_ALIKES = { 0: 'o', 1: 'i', 2: 'z', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b', 9: 'g', l: 'i' };
const fold = (text) => text.toLowerCase().replace(/[0-9l]/g, (c) => LOOK_ALIKES[c]);
const strip = (word) => word.replace(/^\d+(?=\D)|(?<=\D)\d+$/g, '');
const identities = new Set(IDENTITIES.map(fold)), roles = new Set(ROLES.map(fold));
const plain = new Set([...roles, ...identities, ...FILLER.map(fold)]);

function reservedWords(words) {
  const whole = words.join('');
  if (GIVEN_NAMES.includes(whole)) return false;
  if (identities.has(whole) || roles.has(whole)) return true;
  for (let from = 0; from < words.length; from++) {
    for (let to = from + 1, run = ''; to <= words.length; to++) {
      run += words[to - 1];
      if (identities.has(run)) return true;
    }
  }
  return words.some((word) => roles.has(word)) && words.every((word) => plain.has(word));
}

export function reservedCallsign(name) {
  const words = name.split(/[ _-]+/).filter(Boolean);
  // A number standing alone is a letter in disguise (A-D-M-1-N) or says nothing (Support 1 is Support).
  const worded = words.filter((word) => !/^\d+$/.test(word));
  // A digit at the edge of a word is either a letter in disguise (0fficial) or a tag (Admin1): both readings.
  return reservedWords(words.map(fold)) || reservedWords(words.map((word) => fold(strip(word)))) ||
    (worded.length < words.length && reservedWords(worded.map(fold)));
}

/**
 * Callsign rules: 2-20 of [A-Za-z0-9 _-], spaces collapsed, unique ignoring
 * case, not reserved. Only new names pass through here: an account made before
 * a word was reserved keeps its name and signs in as before.
 */
export function callsign(raw) {
  // Names that differ only by spacing would look identical on screen.
  if (typeof raw !== 'string' || !/^[A-Za-z0-9 _-]{2,24}$/.test(raw)) throw new ApiError(400, 'bad_name');
  const name = raw.trim().replace(/ +/g, ' ');
  if (!/^[A-Za-z0-9 _-]{2,20}$/.test(name)) throw new ApiError(400, 'bad_name');
  // Its own code: the name is not free and never will be, which is not what "taken" tells a player.
  if (reservedCallsign(name)) throw new ApiError(409, 'name_reserved');
  return name;
}

export function int(value, min, max, label) {
  requireValue(Number.isInteger(value) && value >= min && value <= max, `Invalid ${label}`);
  return value;
}

function queryInt(value, fallback, min, max, label) {
  if (value === undefined) return fallback;
  requireValue(typeof value === 'string' && /^\d+$/.test(value), `Invalid ${label}`);
  return int(Number(value), min, max, label);
}

export function designFilters({ owner, published, limit, offset }, player) {
  if (owner === 'me') {
    if (!player) throw new ApiError(401, 'Player key required');
    owner = player.id;
  }
  requireValue(owner === undefined || (typeof owner === 'string' && /^[a-f0-9-]{36}$/.test(owner)), 'Invalid owner');
  requireValue(published === undefined || published === '1', 'Invalid published filter');
  // `offset` pages through a long list (an account's 200 designs are two pages of 100).
  return { owner, published: published === '1', limit: queryInt(limit, 50, 1, 100, 'limit'), offset: queryInt(offset, 0, 0, 10000, 'offset') };
}

export function previewOptions({ view = 'iso', w, h }) {
  requireValue(VIEWS.includes(view), 'Invalid view');
  const width = queryInt(w, 640, 1, MAX_PREVIEW_SIDE, 'width');
  const height = queryInt(h, 480, 1, MAX_PREVIEW_SIDE, 'height');
  // Minimise the difference in both dimensions, keeping old URLs valid.
  const [pw, ph] = PREVIEW_SIZES.reduce((best, size) =>
    Math.hypot(width - size[0], height - size[1]) < Math.hypot(width - best[0], height - best[1]) ? size : best);
  return { view, w: pw, h: ph };
}

function canonicalJson(value, depth = 0) {
  requireValue(depth <= 32, 'Design JSON is too deeply nested');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    requireValue(Number.isFinite(value), 'Design numbers must be finite');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map((entry) => canonicalJson(entry, depth + 1)).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => {
    return JSON.stringify(key) + ':' + canonicalJson(value[key], depth + 1);
  }).join(',') + '}';
}

export function designContent(design) {
  const json = canonicalJson(design);
  requireValue(Buffer.byteLength(json) < BODY_LIMIT, 'Design JSON is too large');
  const id = createHash('sha256').update(json).digest('hex').slice(0, 12);
  return { id, json };
}

export function makeDesign(design, content) {
  const stats = computeDesign(design);
  if (!stats.ok) throw new ApiError(400, stats.errors[0]);
  return { ...(content ?? designContent(design)), stats };
}
