import { LIMITS, computeDesign } from '../shared/design.js';
import { reactorThermalWarning } from '../shared/sim/thermal.js';
import { isAdf1 } from '../shared/v3/contract.js';
import { computeAdf1Design } from '../shared/v3/compat.js';
import { evaluateAdf1WithCad } from '../shared/cad/evaluate.js';
import { ApiError, DESIGN_BYTES, DESIGN_NAME, designContent, refusal, requireValue } from './input.js';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string';
const number = Number.isFinite;
const bool = (value) => typeof value === 'boolean';
const vector = (length) => (value) =>
  Array.isArray(value) && value.length === length && value.every(number);
const xyz = vector(3);
const common = { type: text, pos: xyz, rot: xyz, color: text, mirror: text };
const fields = (keys, check) => Object.fromEntries(keys.split(' ').map((key) => [key, check]));
const shell = { material: text, shell: number };
const radial = { radius: number, height: number };
const load = { ...shell, size: xyz };
const parts = {
  box: load, wedge: load, cylinder: { ...shell, ...radial, radius_top: number, open: bool },
  capsule: { ...shell, ...radial }, sphere: { ...shell, radius: number }, hemisphere: { ...shell, radius: number },
  battery: { size: xyz, ...radial, chem: text },
  motor: { power_w: number, radius: number },
  wheel: { ...fields('radius width motor_w', number), steer: bool, material: text },
  rotor: fields('radius blades motor_w chord', number),
  scoop: { ...fields('width depth motor_w', number), material: text },
  hopper: load, solar_panel: { size: vector(2), tech: text }, reactor: { power_w: number }, fabricator: { size: xyz },
  co2_capture: { size: xyz }, water_extractor: { size: xyz }, electrolyzer: { size: xyz },
  sabatier_reactor: { size: xyz }, smelter: { size: xyz },
  tank: { ...shell, ...radial, contents: text, fill: number },
  computer: { size: xyz, power_w: number }, light: { radius: number, power_w: number },
  antenna: { radius: number }, starlink: { size: vector(2) },
};
const arrayFields = { count: xyz, step: xyz };
const stowedFields = { pos: xyz, rot: xyz, size: xyz };

function invalidField(reason, field) {
  const error = new ApiError(400, reason);
  error.field = field;
  throw error;
}

function check(value, schema, path) {
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(schema, key)) invalidField('unknown_design_field', path + key.slice(0, 64));
    if (!schema[key](value[key])) invalidField('bad_design_field', path + key);
  }
}

const tooLarge = () => refusal(413, 'design_too_large', { reason: `a design is at most ${DESIGN_BYTES / 1024} KiB of JSON`,
  detail: { max_bytes: DESIGN_BYTES } });

/**
 * At least how many bytes `value` takes as canonical JSON, counted only until that
 * passes `limit`: strings and keys by their length (a UTF-8 byte or more each, with
 * quotes), anything else as a byte. Lets an oversized design be refused before it is
 * canonicalised and hashed. Nesting past canonicalJson's own limit is left to it.
 */
function lowerBound(value, limit, depth = 0) {
  if (typeof value === 'string') return value.length + 2;
  if (value === null || typeof value !== 'object' || depth > 32) return 1;
  let total = 2;
  for (const [key, entry] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    total += (typeof key === 'string' ? key.length + 3 : 1) + lowerBound(entry, limit - total, depth + 1);
    if (total > limit) return total;
  }
  return total;
}

function checkDesignName(design) {
  requireValue(typeof design.name === 'string' && design.name === design.name.trim() &&
    design.name.length <= LIMITS.max_name && DESIGN_NAME.pattern.test(design.name),
  'bad_design_name');
}

export const ADF0_VEHICLE_RETIRED_ERROR =
  'adf/0 vehicle designs are retired: new vehicles require format "adf/1" with articulated links and suspension joints (joint_stiffness, springref, joint_damping, armature, equality); call guide({topic:"design"}) for working suspension templates.';

function earthOnlyPartsWarning(stats) {
  const earthParts = stats?.manufacturability?.earth_only_parts;
  if (!Array.isArray(earthParts) || !earthParts.length) return null;
  const labels = [];
  const seen = new Set();
  for (const part of earthParts) {
    const label = part.material ? `${part.type} (${part.material})` : part.type;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  const kg = stats.manufacturability?.earth_only_kg;
  const kgText = Number.isFinite(kg) && kg > 0 ? ` (${Math.round(kg * 100) / 100} kg)` : '';
  return `earth_only_parts: ${labels.join(', ')}${kgText} must ship from Earth and cannot be fabricated via Mars ISRU`;
}

function withValidationWarnings(design, stats) {
  if (!stats?.ok) return stats;
  const existing = Array.isArray(stats.warnings) ? stats.warnings : [];
  const extra = [];
  const earthWarning = earthOnlyPartsWarning(stats);
  if (earthWarning && !existing.includes(earthWarning)) extra.push(earthWarning);
  const reactorWarning = reactorThermalWarning(design, stats);
  if (reactorWarning && !existing.includes(reactorWarning)) extra.push(reactorWarning);
  if (!extra.length) return stats;
  return { ...stats, warnings: [...existing, ...extra] };
}

// Only incoming designs use the storage schema. Previously stored content keeps
// its original bytes and id and is recomputed by storage as needed.
export function validateIncomingDesign(design) {
  if (lowerBound(design, DESIGN_BYTES) > DESIGN_BYTES) throw tooLarge();
  if (isAdf1(design)) {
    checkDesignName(design);
    const content = designContent(design);
    if (Buffer.byteLength(content.json) > DESIGN_BYTES) throw tooLarge();
    return { ...content, stats: withValidationWarnings(design, computeAdf1Design(design)) };
  }
  // New vehicles must author articulated adf/1 links and suspension joints;
  // already-saved adf/0 vehicles remain grandfathered in storage.
  if (object(design) && design.kind === 'vehicle') {
    return { stats: { ok: false, errors: [ADF0_VEHICLE_RETIRED_ERROR], warnings: [] } };
  }
  if (!object(design) || !Array.isArray(design.parts) || !design.parts.length ||
      design.parts.length > LIMITS.max_parts || !design.parts.every(object)) return { stats: computeDesign(design) };
  check(design, { format: text, name: text, kind: text, parts: Array.isArray }, '');
  checkDesignName(design);
  for (const [i, part] of design.parts.entries()) {
    if (typeof part.type !== 'string' || !Object.hasOwn(parts, part.type)) return { stats: computeDesign(design) };
    const path = `parts[${i}].`;
    check(part, { ...common, ...parts[part.type], array: object, stowed: object }, path);
    if (part.array) check(part.array, arrayFields, path + 'array.');
    if (part.stowed) check(part.stowed, stowedFields, path + 'stowed.');
  }
  const content = designContent(design);
  if (Buffer.byteLength(content.json) > DESIGN_BYTES) throw tooLarge();
  return { ...content, stats: withValidationWarnings(design, computeDesign(design)) };
}

/**
 * Async validation that uses the full OCCT B-Rep CAD worker + staged V3 pipeline
 * for `adf/1` designs (producing exact inertia & convex collider hulls) while keeping
 * `adf/0` synchronous and untouched.
 */
export async function validateIncomingDesignAsync(design) {
  if (lowerBound(design, DESIGN_BYTES) > DESIGN_BYTES) throw tooLarge();
  if (!isAdf1(design)) return validateIncomingDesign(design);
  checkDesignName(design);
  const content = designContent(design);
  if (Buffer.byteLength(content.json) > DESIGN_BYTES) throw tooLarge();
  const cadEval = await evaluateAdf1WithCad(design, { includeStep: false, includeMeshes: false });
  return { ...content, stats: withValidationWarnings(design, computeAdf1Design(design, cadEval)) };
}

export function newDesign(design) {
  const entry = validateIncomingDesign(design);
  if (!entry.stats.ok) throw new ApiError(400, entry.stats.errors[0]);
  return entry;
}

export async function newDesignAsync(design) {
  const entry = await validateIncomingDesignAsync(design);
  if (!entry.stats.ok) throw new ApiError(400, entry.stats.errors[0]);
  return entry;
}
