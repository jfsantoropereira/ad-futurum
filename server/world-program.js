import { EPS, hopperSpace } from '../shared/sim/model.js';
import { point, PROGRAM_LIMITS, validateProgram } from '../shared/sim/program.js';
import { publicState } from '../shared/sim/state.js';

export function validBuild(action, handlers = false) {
  return action?.kind === 'build' && !Array.isArray(action) && typeof action.design_id === 'string' && /^[0-9a-f]{12}$/.test(action.design_id) &&
    Object.keys(action).every((key) => key === 'kind' || key === 'design_id' || handlers && key === 'on');
}

export function validEscapeDig(action, handlers = false) {
  return action?.kind === 'dig' && point(action.escape) &&
    Object.keys(action).every((key) => key === 'kind' || key === 'escape' || handlers && key === 'on');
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
      if (validBuild(step, true) || validEscapeDig(step, true)) {
        hasWorldAction = true;
        checked = { kind: 'go_to', pos: [0, 0], ...(step.on !== undefined && { on: step.on }) };
      }
      if (checked.on && typeof checked.on === 'object' && !Array.isArray(checked.on)) checked = {
        ...checked, on: Object.fromEntries(Object.entries(checked.on).map(([why, branch]) => [why, steps(branch, depth + 1)])),
      };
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
