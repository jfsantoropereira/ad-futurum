import { REFINING_RECIPES } from '../shared/refining.js';
import { isFluid, isSolidResource } from '../shared/resources.js';
import { EPS, hopperSpace } from '../shared/sim/model.js';
import { actionProblem, clip, programProblem } from '../shared/sim/explain.js';
import { point, PROGRAM_LIMITS, STOP_REASONS, validateProgram } from '../shared/sim/program.js';
import { publicState } from '../shared/sim/state.js';
import { PUBLIC } from '../shared/constants.js';
import { CELL_M } from '../shared/ground.js';
import { buildRefusal } from './world-fab.js';
import { refineRefusal } from './world-refine.js';
import { ownLand } from './world-dig.js';

// Steps an `adf/1` vehicle runs in a live MuJoCo bubble, and the ways the physics can end
// one early. A program may handle these in a step's `on` map like any other stop reason.
export const PHYSICAL_STEPS = Object.freeze(['go_to', 'drive', 'dig', 'dump', 'grade']);
export const PHYSICAL_FAILURES = Object.freeze(['stalled', 'high_centered', 'tipped', 'browned_out']);

export function validBuild(action, handlers = false) {
  return action?.kind === 'build' && !Array.isArray(action) && typeof action.design_id === 'string' && /^[0-9a-f]{12}$/.test(action.design_id) &&
    Object.keys(action).every((key) => key === 'kind' || key === 'design_id' || handlers && key === 'on');
}

const positiveQty = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1e7;

export function validRefine(action, handlers = false) {
  if (action?.kind !== 'refine' || Array.isArray(action)) return false;
  if (typeof action.recipe !== 'string' || !Object.hasOwn(REFINING_RECIPES, action.recipe)) return false;
  const hasBatches = action.batches !== undefined, hasTarget = action.target_kg !== undefined;
  if (hasBatches === hasTarget) return false;
  if (hasBatches && !positiveQty(action.batches)) return false;
  if (hasTarget && !positiveQty(action.target_kg)) return false;
  return Object.keys(action).every((key) =>
    key === 'kind' || key === 'recipe' || key === 'batches' || key === 'target_kg' || handlers && key === 'on');
}

export function validEscapeDig(action, handlers = false) {
  return action?.kind === 'dig' && point(action.escape) &&
    Object.keys(action).every((key) => key === 'kind' || key === 'escape' || handlers && key === 'on');
}

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const got = (v) => v === undefined ? 'nothing' : typeof v === 'string' ? JSON.stringify(clip(v)) : Array.isArray(v) ? 'an array' : typeof v;

// Why a build, a refine, or an escape dig was refused; undefined for any other step.
function worldStepProblem(v, at, handlers) {
  if (!record(v)) return undefined;
  const check = (allowed, key, ok, expected) => {
    const unknown = Object.keys(v).find((k) => !allowed.includes(k));
    if (unknown === 'on' && !handlers) return { field: at + '.on', reason: 'on (fallback steps) works in programs only; use program_set' };
    if (unknown !== undefined) return { field: `${at}.${clip(unknown)}`, reason: `unknown key for ${v.kind === 'dig' ? 'an escape dig' : v.kind}; allowed: ${allowed.join(', ')}`,
      detail: { allowed: allowed.join(', ') } };
    return ok ? null : { field: `${at}.${key}`, reason: `${v[key] === undefined ? 'missing; ' : ''}expected ${expected}${v[key] === undefined ? '' : ', got ' + got(v[key])}` };
  };
  const on = handlers ? ['on'] : [];
  if (v.kind === 'build') return check(['kind', 'design_id', ...on], 'design_id', validBuild(v, handlers),
    'a design id (12 hex characters) of a design the fabricator can make');
  if (v.kind === 'refine') {
    const allowed = ['kind', 'recipe', 'batches', 'target_kg', ...on];
    const unknown = Object.keys(v).find((k) => !allowed.includes(k));
    if (unknown === 'on' && !handlers) return { field: at + '.on', reason: 'on (fallback steps) works in programs only; use program_set' };
    if (unknown !== undefined) {
      return { field: `${at}.${clip(unknown)}`, reason: `unknown key for refine; allowed: ${allowed.join(', ')}`, detail: { allowed: allowed.join(', ') } };
    }
    const recipes = Object.keys(REFINING_RECIPES);
    if (typeof v.recipe !== 'string' || !Object.hasOwn(REFINING_RECIPES, v.recipe)) {
      return {
        field: at + '.recipe',
        reason: `${v.recipe === undefined ? 'missing; ' : ''}expected a refining recipe id${v.recipe === undefined ? '' : ', got ' + got(v.recipe)}`,
        detail: { allowed: recipes.join(', ') },
      };
    }
    if (v.batches !== undefined && v.target_kg !== undefined) {
      return { field: at + '.target_kg', reason: 'give batches or target_kg, not both' };
    }
    if (v.batches === undefined && v.target_kg === undefined) {
      return { field: at + '.batches', reason: 'missing; give batches or target_kg (a positive number up to 1e7)', detail: { min_exclusive: 0, max: 1e7 } };
    }
    if (v.batches !== undefined && !positiveQty(v.batches)) {
      return { field: at + '.batches', reason: `expected a positive number up to 1e7, got ${got(v.batches)}`, detail: { min_exclusive: 0, max: 1e7 } };
    }
    if (v.target_kg !== undefined && !positiveQty(v.target_kg)) {
      return { field: at + '.target_kg', reason: `expected a positive number up to 1e7, got ${got(v.target_kg)}`, detail: { min_exclusive: 0, max: 1e7 } };
    }
    return null;
  }
  if (v.kind === 'dig' && v.escape !== undefined) return check(['kind', 'escape', ...on], 'escape', validEscapeDig(v, handlers),
    `[x, z] in metres, the point to dig a way out towards`);
  return undefined;
}

/** Why machine_command refused `action`: { field, reason, detail }. */
export function commandProblem(action) {
  const at = 'action';
  if (record(action) && (action.kind === 'wait' || action.kind === 'load')) {
    return { field: at + '.kind', reason: `${action.kind} works in programs only; use program_set` };
  }
  if (record(action) && action.on_full !== undefined && (action.kind === 'dig' || action.kind === 'grade')) {
    return { field: at + '.on_full', reason: 'on_full works in programs only; use program_set with the next step after it' };
  }
  return worldStepProblem(action, at, false) ?? actionProblem(action, at, { deploy: true, extra: ['build', 'refine'], omit: ['wait', 'load'], omitKeys: ['on_full'] }) ??
    { field: at, reason: 'not an action this machine takes' };
}

/** Why program_set refused `steps` with `code`: { field, reason, detail }. */
export function worldProgramProblem(steps, code, options) {
  const found = programProblem(steps, 'steps', { ...options, extra: ['build', 'refine'], leaf: (v, at) => worldStepProblem(v, at, true) });
  if (found?.code === code) return { field: found.field, reason: found.reason, ...(found.detail && { detail: found.detail }) };
  return { field: 'steps', reason: code === 'program_limit' ? 'the program is too large' : 'not a valid program; see the guide for step shapes' };
}

const snap = (v) => Math.round(v / CELL_M) * CELL_M;
const nobody = (site, id) => ({ code: 'no_receiver', reason: `no thing ${id} at ${site.id}`, detail: { thing: id, site: site.id } });

// What a step's target can never do: the planner would stop on it with `code`.
// Never charge levels, orders or a thing's place in a queue. `full` is for a command,
// which runs at once: it also judges land rights, missing things and designs, which a
// program's later step may find changed (land landed or bought, a thing built, a design
// saved). A program step is refused only for a target that exists and can never serve.
function stepTarget(site, thing, spec, step, at, full) {
  const owner = thing.owner.id;
  // A thing held for an invalid design or a books error has no model to judge until it recovers.
  const held = (other) => other?.designHold || other?.booksHold;
  // A target's numbers come from its design: only for the caller's own things, or a design
  // the caller may read anyway. Otherwise the kind is all a refusal says.
  const numbers = (other, values) => other.owner.id === owner || site.readableDesign?.(other.design_id, owner) ? values : {};
  if (step.kind === 'transfer') {
    const other = site.things.get(step.to);
    if (!other) return full ? { field: at + '.to', ...nobody(site, step.to) } : null;
    if (other.id === thing.id) return { field: at + '.to', code: 'no_receiver', reason: 'a machine cannot transfer to itself', detail: { thing: other.id } };
    if (held(other)) return null;
    const m = site.model(other.design_id), hopper_m3 = m.hopper_m3 ?? 0, tank_m3 = m.tank_m3 ?? 0;
    if (step.resource && isFluid(step.resource)) {
      if (!(tank_m3 > 0)) {
        return { field: at + '.to', code: 'no_receiver', reason: `${other.id} has no tank to take ${step.resource}`,
          detail: { thing: other.id, kind: other.kind, ...numbers(other, { tank_m3: 0 }) } };
      }
    } else if (step.resource === 'soil' || (step.resource && isSolidResource(step.resource))) {
      if (!(hopper_m3 > 0)) {
        return { field: at + '.to', code: 'no_receiver', reason: `${other.id} has no hopper to take ${step.resource}`,
          detail: { thing: other.id, kind: other.kind, ...numbers(other, { hopper_m3: 0 }) } };
      }
    } else if (!(hopper_m3 > 0 || tank_m3 > 0)) {
      return { field: at + '.to', code: 'no_receiver', reason: `${other.id} has no hopper or tank to take cargo`,
        detail: { thing: other.id, kind: other.kind, ...numbers(other, { hopper_m3: 0, tank_m3: 0 }) } };
    }
  } else if (step.kind === 'discharge') {
    const other = site.things.get(step.to);
    if (!other) return full ? { field: at + '.to', ...nobody(site, step.to) } : null;
    if (held(other)) return null;
    const battery_Wh = site.model(other.design_id).battery_Wh ?? 0;
    if (other.kind !== 'placement' || !(battery_Wh > 0)) {
      return { field: at + '.to', code: 'no_receiver', reason: 'only a battery bank (a placement with a battery) takes a discharge',
        detail: { thing: other.id, kind: other.kind, ...numbers(other, { battery_Wh }) } };
    }
    if (other.owner.name === PUBLIC.name || other.owner.id === site.founder) {
      return { field: at + '.to', code: 'no_receiver', reason: `${other.owner.name}'s banks take no discharge`, detail: { thing: other.id, owner: other.owner.name } };
    }
    if (thing.kind !== 'machine') return { field: at + '.kind', code: 'no_receiver', reason: 'only a machine discharges', detail: { thing: thing.id, kind: thing.kind } };
    if (!(spec.charge_W > 0)) return { field: at + '.kind', code: 'no_receiver', reason: 'this machine has no charger to give through', detail: { thing: thing.id, charge_W: 0 } };
  } else if (step.kind === 'charge') {
    const source = site.things.get(step.source);
    if (!source) return !full ? null : { field: at + '.source', code: 'no_charge', reason: `no thing ${step.source} at ${site.id}`, detail: { thing: step.source, site: site.id } };
    if (held(source)) return null;
    const m = site.model(source.design_id);
    if (source.id === thing.id || source.kind !== 'placement' || !(m.battery_Wh > 0 || m.solar_W > 0 || m.reactor_W > 0)) {
      return { field: at + '.source', code: 'no_charge', reason: 'charge from a battery bank or a generator: a placement with a battery, solar panels or a reactor',
        detail: { thing: source.id, kind: source.kind, ...numbers(source, { battery_Wh: m.battery_Wh ?? 0, solar_W: m.solar_W ?? 0, reactor_W: m.reactor_W ?? 0 }) } };
    }
    if (!(spec.charge_W > 0)) return { field: at + '.kind', code: 'no_charge', reason: 'this machine has no charger', detail: { thing: thing.id, charge_W: 0 } };
    if (source.owner.name === PUBLIC.name) {
      if (thing.kind !== 'machine') return { field: at + '.source', code: 'no_charge', reason: 'public reactors charge machines only', detail: { thing: source.id } };
      if (spec.charge_W < PUBLIC.floor_W) {
        return { field: at + '.source', code: 'no_charge', reason: `public reactors serve machines that charge at ${PUBLIC.floor_W} W or more; this one charges at ${spec.charge_W} W`,
          detail: { thing: source.id, charge_W: spec.charge_W, floor_W: PUBLIC.floor_W } };
      }
    }
  } else if (step.kind === 'dig' && step.escape === undefined && full) {
    // The box the dig planner asks rights for.
    const lo = step.from.map((x, i) => snap(Math.min(x, step.to[i]))), hi = step.from.map((x, i) => snap(Math.max(x, step.to[i])));
    if (!site.land.mayWork(owner, [...lo, ...hi])) {
      const fromOk = site.land.mayWork(owner, [snap(step.from[0]), snap(step.from[1]), snap(step.from[0]), snap(step.from[1])]);
      return { field: at + (fromOk ? '.to' : '.from'), code: 'no_rights', reason: 'a dig must lie wholly on your own plot or claim',
        detail: { x0_m: lo[0], z0_m: lo[1], x1_m: hi[0], z1_m: hi[1], ...ownLand(site, owner, [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2]) } };
    }
  } else if (step.kind === 'dump' && full) {
    const r = step.radius_m ?? PROGRAM_LIMITS.dump_default_radius_m, [x, z] = step.pos, box = [x - r, z - r, x + r, z + r];
    // Refused only when no land of the owner's is anywhere in reach: the planner tries every side of the pile.
    if (!site.land.near(box).some((p) => p.owner.id === owner && (p.kind === 'area') === (owner === site.founder))) {
      return { field: at + '.pos', code: 'no_rights', reason: 'a dump must be on your own plot or claim, and none is within radius_m of pos',
        detail: { radius_m: r, ...ownLand(site, owner, step.pos) } };
    }
  } else if (step.kind === 'build') {
    const found = buildRefusal(site, thing, spec, step.design_id, { full });
    if (found) return { field: at + (found.stop === 'design_not_found' || found.stop === 'no_room' || found.stop === 'placement_on_rented_plot' || found.stop === 'earth_only_component' ? '.design_id' : '.kind'),
      code: found.stop, reason: found.reason, detail: found.detail };
  } else if (step.kind === 'refine') {
    const found = refineRefusal(site, thing, spec, step, { full });
    if (found) return { field: at + (found.stop === 'wrong_apparatus' || found.stop === 'storage_full' ? '.recipe' : '.kind'),
      code: found.stop, reason: found.reason, detail: found.detail };
  }
  return null;
}

/**
 * The first step whose target can never work, as { status, code, field, reason, detail }, or null.
 * A step with its own fallback for that stop reason is left to it. `root` is 'action' for a command.
 */
export function targetProblem(site, thing, spec, program, root) {
  function walk(steps, at) {
    for (let i = 0; i < (steps?.length ?? 0); i++) {
      const step = steps[i], here = root === 'action' ? root : `${at}[${i}]`;
      const found = stepTarget(site, thing, spec, step, here, root === 'action');
      if (found && step.on?.[found.code] === undefined) return { status: found.code === 'design_not_found' ? 404 : 409, ...found };
      for (const [why, list] of Object.entries(step.on ?? {})) {
        const inner = walk(list, `${here}.on.${why}`);
        if (inner) return inner;
      }
      const inner = step.kind === 'repeat' ? walk(step.steps, here + '.steps')
        : step.kind === 'if' ? walk(step.then, here + '.then') ?? walk(step.else, here + '.else') : null;
      if (inner) return inner;
    }
    return null;
  }
  return walk(program, root);
}

export function validateWorldProgram(program, options) {
  const reason = validateProgram(program, options);
  if (reason !== 'bad_program') return reason;
  // The shared validator still owns program shape, nesting and fallback rules.
  // World actions validate like leaf steps with the same fallback lists.
  let remaining = PROGRAM_LIMITS.steps, hasWorldAction = false;
  function steps(list, depth) {
    if (!Array.isArray(list) || depth > PROGRAM_LIMITS.depth || list.length > remaining) return list;
    remaining -= list.length;
    return list.map((step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
      let checked = step;
      const physical = PHYSICAL_STEPS.includes(step.kind);
      if (validBuild(step, true) || validRefine(step, true) || validEscapeDig(step, true)) {
        hasWorldAction = true;
        checked = { kind: 'go_to', pos: [0, 0], ...(step.on !== undefined && { on: step.on }) };
      }
      if (checked.on && typeof checked.on === 'object' && !Array.isArray(checked.on)) {
        // A physical failure is checked as a spare stop reason, so the shared validator
        // judges the step and its branch as it would any other fallback.
        const spare = STOP_REASONS.filter((why) => !Object.hasOwn(checked.on, why));
        checked = {
          ...checked, on: Object.fromEntries(Object.entries(checked.on).map(([why, branch]) => {
            let key = why;
            if (physical && PHYSICAL_FAILURES.includes(why) && spare.length) {
              key = spare.shift();
              hasWorldAction = true;
            }
            return [key, steps(branch, depth + 1)];
          })),
        };
      }
      if (checked.kind === 'repeat') return { ...checked, steps: steps(checked.steps, depth + 1) };
      if (checked.kind === 'if') return { ...checked, then: steps(checked.then, depth + 1), else: steps(checked.else, depth + 1) };
      return checked;
    });
  }
  const checked = steps(program, 1);
  if (!hasWorldAction) return reason;
  return validateProgram(checked, options) ?? (JSON.stringify(program).length > PROGRAM_LIMITS.bytes ? 'program_limit' : null);
}

const compiled = new WeakMap();

function compile(program) {
  const existing = compiled.get(program);
  if (existing) return existing;
  const code = [];
  function walk(steps) {
    for (const step of steps) {
      const at = code.length;
      code.push({ step });
      if (step.on) {
        // The action, a jump over its fallbacks, then each fallback list.
        const jumps = [{}];
        code.push(jumps[0]);
        code[at].on = {};
        for (const reason of Object.keys(step.on).sort()) {
          code[at].on[reason] = code.length;
          walk(step.on[reason]);
          const jump = {};
          code.push(jump);
          jumps.push(jump);
        }
        for (const jump of jumps) jump.jump = code.length;
      } else if (step.kind === 'repeat') {
        walk(step.steps);
        code.push({ jump: at, repeat: true });
        code[at].skip = code.length;
      } else if (step.kind === 'if') {
        walk(step.then);
        const jump = {};
        code.push(jump);
        code[at].skip = code.length;
        if (step.else) walk(step.else);
        jump.jump = code.length;
      }
    }
  }
  walk(program);
  compiled.set(program, code);
  return code;
}

function test(condition, model, state) {
  switch (condition.kind) {
    case 'hopper_full': return hopperSpace(model, state) <= EPS;
    case 'hopper_empty': return state.load_m3 <= EPS;
    case 'battery_below': return state.battery_Wh < model.battery_Wh * condition.fraction;
  }
}

// The cursor is copied with the thing and survives process restarts.
export function instruction(thing, model, time, repeatStarts, budget = 160) {
  const code = compile(thing.program), state = publicState(thing.state);
  while (budget-- > 0) {
    const entry = code[thing.pc];
    if (!entry) return { stop: 'done' };
    if (entry.jump !== undefined) {
      thing.pc = entry.jump;
      if (entry.repeat) {
        const loop = code[entry.jump];
        if (repeatStarts.get(entry.jump) === time) {
          if (loop.step.until) return { stop: 'idle_loop' };
          delete thing.loops[entry.jump];
          thing.pc = loop.skip;
        }
      }
      continue;
    }
    const { step, skip } = entry;
    if (step.kind === 'if') {
      thing.pc = test(step.condition, model, state) ? thing.pc + 1 : skip;
      continue;
    }
    if (step.kind === 'repeat') {
      const pc = thing.pc, passes = thing.loops[pc] ?? 0;
      const done = step.until ? test(step.until, model, state) : passes >= step.times;
      if (done) {
        delete thing.loops[pc];
        thing.pc = skip;
      } else {
        repeatStarts.set(pc, time);
        if (step.times !== undefined) thing.loops[pc] = passes + 1;
        thing.pc++;
      }
      continue;
    }
    return { step, on: entry.on };
  }
  return { yield: true };
}

export function finishAction(thing) {
  thing.pc++;
  thing.work = null;
}

/** Continue at a step's fallback for this reason, if it has one. */
export function fallback(thing, handlers, reason) {
  if (handlers?.[reason] === undefined) return false;
  thing.pc = handlers[reason];
  thing.work = null;
  return true;
}
