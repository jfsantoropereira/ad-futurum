// Staged `'cad'` pipeline registration for `adf/1` designs (Orch 1).
// Registers with `registerV3Stage('cad', ...)` from `shared/v3/pipeline.js`,
// runs exact B-Rep evaluation in the pooled OCCT worker threads, computes
// deterministic SHA-256 `content_hash`, and caches STEP + tessellated mesh artifacts.

import { createHash } from 'node:crypto';
import {
  ADF1_FORMAT,
  emptyV3StatsExtensions,
  validateAdf1Structure,
} from '../v3/contract.js';
import { registerV3Stage, evaluateAdf1 } from '../v3/pipeline.js';
import { getCadPool } from './pool.js';

const ARTIFACT_CACHE_LIMIT = 64;
const artifactCache = new Map();

/**
 * Deterministic canonical JSON serialization (keys sorted recursively) for hashing.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

/**
 * Compute deterministic SHA-256 hex digest over a resolved `adf/1` design.
 */
export function contentHashForDesign(resolved) {
  return createHash('sha256').update(canonicalJson(resolved)).digest('hex');
}

function getCachedArtifact(hash) {
  const hit = artifactCache.get(hash);
  if (!hit) return null;
  artifactCache.delete(hash);
  artifactCache.set(hash, hit);
  return hit;
}

function setCachedArtifact(hash, entry) {
  if (artifactCache.size >= ARTIFACT_CACHE_LIMIT) {
    const oldest = artifactCache.keys().next().value;
    artifactCache.delete(oldest);
  }
  artifactCache.set(hash, entry);
}

export function clearCadArtifactCache() {
  artifactCache.clear();
}

/**
 * Run exact B-Rep CAD evaluation for a resolved `adf/1` design and return both
 * JSON-clean `stats` and heavy binary artifacts (`stepBytes`, `link_meshes`).
 */
export async function evaluateCadArtifacts(resolved, options = {}) {
  const content_hash = contentHashForDesign(resolved);
  const wantStep = options.includeStep !== false;
  const wantMeshes = options.includeMeshes !== false;

  if (!options.noCache) {
    const cached = getCachedArtifact(content_hash);
    if (
      cached &&
      (!wantStep || cached.stepBytes !== null) &&
      (!wantMeshes || cached.link_meshes !== null)
    ) {
      return {
        content_hash,
        stats: structuredClone(cached.stats),
        stepBytes: cached.stepBytes,
        link_meshes: cached.link_meshes,
      };
    }
  }

  const pool = options.pool ?? getCadPool();
  const res = await pool.evaluate(resolved, {
    includeStep: wantStep,
    includeMeshes: wantMeshes,
    meshTolerance: options.meshTolerance,
    angularTolerance: options.angularTolerance,
    timeoutMs: options.timeoutMs,
  });

  const stats = {
    format: ADF1_FORMAT,
    name: resolved.name,
    kind: resolved.kind ?? 'vehicle',
    content_hash,
    mass_kg: res.mass_kg,
    cost_J: res.cost_J,
    com: res.com,
    bbox: res.bbox,
    stowed_bbox: res.stowed_bbox,
    battery_Wh: res.battery_Wh,
    drive_W: res.drive_W,
    v3: {
      ...emptyV3StatsExtensions(),
      links_physics: res.links_physics,
      exports: {
        content_hash,
        step_bytes: res.stepBytes ? res.stepBytes.byteLength : 0,
        usda_bytes: 0,
        usdz_bytes: 0,
        mjcf_bytes: 0,
        urdf_bytes: 0,
      },
    },
  };

  const entry = {
    content_hash,
    stats,
    stepBytes: res.stepBytes ?? null,
    link_meshes: res.link_meshes ?? null,
  };
  if (!options.noCache) setCachedArtifact(content_hash, entry);

  return {
    content_hash,
    stats: structuredClone(stats),
    stepBytes: entry.stepBytes,
    link_meshes: entry.link_meshes,
  };
}

/**
 * Staged pipeline handler registered under `'cad'`.
 */
export async function cadPipelineStage(resolved, options = {}) {
  try {
    const { stats } = await evaluateCadArtifacts(resolved, options);
    return { stats, errors: [], warnings: [] };
  } catch (err) {
    return {
      stats: null,
      errors: [`cad: ${err?.message ?? String(err)}`],
      warnings: [],
    };
  }
}

/**
 * Register the B-Rep `'cad'` stage in `shared/v3/pipeline.js`.
 */
export function registerCadStage() {
  registerV3Stage('cad', cadPipelineStage);
}

/**
 * Convenience helper: ensure `'cad'` stage is registered, validate, evaluate,
 * and return `{ ok, errors, warnings, resolved, stats, content_hash, stepBytes, link_meshes }`.
 */
export async function evaluateAdf1WithCad(rawDesign, options = {}) {
  registerCadStage();
  const check = validateAdf1Structure(rawDesign);
  if (!check.ok) {
    return {
      ok: false,
      errors: check.errors,
      warnings: check.warnings,
      resolved: check.resolved,
      stats: null,
      content_hash: null,
      stepBytes: null,
      link_meshes: null,
    };
  }
  const evalRes = await evaluateAdf1(rawDesign, options);
  if (!evalRes.ok) {
    return {
      ...evalRes,
      content_hash: null,
      stepBytes: null,
      link_meshes: null,
    };
  }
  const content_hash = evalRes.stats?.content_hash ?? contentHashForDesign(evalRes.resolved);
  const cached = getCachedArtifact(content_hash);
  return {
    ...evalRes,
    content_hash,
    stepBytes: cached?.stepBytes ?? null,
    link_meshes: cached?.link_meshes ?? null,
  };
}

// Auto-register the B-Rep CAD stage when this module is imported.
registerCadStage();
