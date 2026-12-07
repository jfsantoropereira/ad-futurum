// Orchestrator 1 (CAD & Isaac Sim Export) server routes & MCP tools.
// Owned exclusively by Orch 1 (`feat/cad-usd-isaac-export`).
//
// Mounts:
//   - GET  /api/designs/:id/export/:fmt   (step | usda | usdz | mjcf | urdf | glb)
//   - POST /api/v3/designs/evaluate       (B-Rep CAD + staged V3 pipeline evaluation)
//   - GET  /api/sites/:site/terrain-export (local Mars terrain + site_voxels patch)
// MCP Tools:
//   - design_evaluate_v3
//   - design_export
//   - terrain_export

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ApiError, refusal, SITES } from '../input.js';
import { SCAN } from '../world-scan.js';
import { isAdf1, validateAdf1Structure } from '../../shared/v3/contract.js';
import {
  registerCadStage,
  evaluateAdf1WithCad,
  contentHashForDesign,
} from '../../shared/cad/evaluate.js';
import { CAD_BUSY_MESSAGE, closeCadPool } from '../../shared/cad/pool.js';
import {
  EXPORT_FORMATS,
  SUPPORTED_EXPORT_FORMATS,
  exportAdf1Format,
  extractVoxelBoxesFromChunks,
  exportTerrainPatchToUsda,
  exportTerrainPatchToUsdz,
  exportTerrainPatchToMjcf,
} from '../../shared/export/index.js';

// Register the B-Rep `'cad'` pipeline stage whenever the server loads Orch 1.
registerCadStage();

export const MCP_WRITES = [];

const MEMORY_CACHE_MAX = 128;
const exportMemoryCache = new Map();

function memCacheGet(key) {
  const hit = exportMemoryCache.get(key);
  if (!hit) return null;
  exportMemoryCache.delete(key);
  exportMemoryCache.set(key, hit);
  return hit;
}

function memCacheSet(key, val) {
  if (exportMemoryCache.size >= MEMORY_CACHE_MAX) {
    const oldest = exportMemoryCache.keys().next().value;
    exportMemoryCache.delete(oldest);
  }
  exportMemoryCache.set(key, val);
}

/** A full CAD queue, whether it was thrown or folded into a pipeline error string. */
function isCadBusy(errOrResult) {
  if (!errOrResult) return false;
  if (errOrResult.code === 'cad_busy') return true;
  const errors = Array.isArray(errOrResult.errors) ? errOrResult.errors : [];
  return errors.some((e) => typeof e === 'string' && e.includes(CAD_BUSY_MESSAGE));
}

function cadBusyRefusal() {
  return refusal(503, 'cad_busy', { reason: 'CAD workers are all busy, try again shortly', retryAfter: 1 });
}

/**
 * Await CAD work and charge the caller its wall time. reads.run() only charges the synchronous
 * part of a call, and CAD evaluation runs on worker threads after it returns.
 */
async function chargedCad(reads, req, kind, fn) {
  const t0 = Date.now();
  try {
    return await reads.run(req, fn, kind);
  } catch (err) {
    if (isCadBusy(err)) throw cadBusyRefusal();
    throw err;
  } finally {
    reads.spend(req, Math.max(1, Date.now() - t0));
  }
}

function safeSlug(name, fallback = 'design') {
  const s = String(name || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return s || fallback;
}

function resolveCacheDir(env) {
  const configured = env?.ADF_EXPORT_CACHE_DIR;
  if (!configured || typeof configured !== 'string') return null;
  return path.resolve(configured);
}

async function generateExportCached(rawDesign, fmt, { cacheDir = null } = {}) {
  const spec = EXPORT_FORMATS[fmt];
  if (!spec) {
    throw refusal(400, 'bad_input', {
      field: 'format',
      reason: `unsupported format "${fmt}" (expected ${SUPPORTED_EXPORT_FORMATS.join(', ')})`,
    });
  }
  if (!isAdf1(rawDesign)) {
    throw refusal(400, 'adf1_required', {
      field: 'design',
      reason: 'CAD and robotics export requires an adf/1 design',
    });
  }

  const check = validateAdf1Structure(rawDesign);
  if (!check.ok) {
    throw refusal(400, 'invalid_design', {
      field: 'design',
      reason: check.errors[0] || 'Invalid adf/1 design',
      detail: { errors: check.errors, warnings: check.warnings },
    });
  }

  const hash = contentHashForDesign(check.resolved);
  const cacheKey = `${hash}:${fmt}`;
  const memHit = memCacheGet(cacheKey);
  if (memHit) return { ...memHit, content_hash: hash, cached: true };

  const diskPath = cacheDir ? path.join(cacheDir, `${hash}.${spec.ext}`) : null;
  if (diskPath && existsSync(diskPath)) {
    try {
      const bytes = new Uint8Array(readFileSync(diskPath));
      const entry = {
        bytes,
        text: spec.binary ? undefined : new TextDecoder().decode(bytes),
        mime: spec.mime,
        ext: spec.ext,
        binary: spec.binary,
        name: check.resolved.name,
      };
      memCacheSet(cacheKey, entry);
      return { ...entry, content_hash: hash, cached: true };
    } catch {
      // Fall through and regenerate if disk read fails
    }
  }

  const evaluated = await evaluateAdf1WithCad(rawDesign, {
    includeStep: fmt === 'step',
    includeMeshes: fmt !== 'urdf' && fmt !== 'step',
  });
  if (!evaluated.ok) {
    if (isCadBusy(evaluated)) throw cadBusyRefusal();
    throw refusal(400, 'invalid_design', {
      field: 'design',
      reason: evaluated.errors[0] || 'CAD evaluation failed',
      detail: { errors: evaluated.errors, warnings: evaluated.warnings },
    });
  }

  const exported = exportAdf1Format(fmt, evaluated.resolved, evaluated.stats, {
    stepBytes: evaluated.stepBytes,
    linkMeshes: evaluated.link_meshes,
  });

  const entry = {
    bytes: exported.bytes,
    text: exported.text,
    mime: exported.mime,
    ext: exported.ext,
    binary: exported.binary,
    name: evaluated.resolved.name,
  };
  memCacheSet(cacheKey, entry);

  if (diskPath) {
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(diskPath, exported.bytes);
    } catch {
      // Non-fatal: memory cache still holds the artifact
    }
  }

  return { ...entry, content_hash: hash, cached: false };
}

function buildSiteTerrainPatch(stage, site, { x = 0, z = 0, radius_m = 16, spacing_m = 1 }) {
  if (!stage?.enabled) {
    throw new ApiError(404, 'world_off');
  }
  if (!SITES.includes(site)) {
    throw refusal(400, 'bad_input', { field: 'site', reason: `expected one of ${SITES.join(', ')}` });
  }
  const cx = Number(x);
  const cz = Number(z);
  if (!Number.isFinite(cx) || !Number.isFinite(cz)) {
    throw refusal(400, 'bad_input', { field: 'x', reason: 'x and z must be finite numbers' });
  }

  const clampedRadius = Math.max(1, Math.min(64, Number.isFinite(Number(radius_m)) ? Number(radius_m) : 16));
  let spacing = Number.isFinite(Number(spacing_m)) ? Number(spacing_m) : 1;
  // Quantize spacing to quarter-metre lattice and stay within SCAN bounds
  spacing = Math.max(SCAN.min_spacing_m, Math.min(SCAN.max_spacing_m, Math.round(spacing / 0.25) * 0.25));
  const maxCount = spacing <= SCAN.min_spacing_m ? SCAN.max_count : SCAN.max_sparse_count;
  let count = Math.min(maxCount, Math.max(3, Math.floor((2 * clampedRadius) / spacing) + 1));
  if (count % 2 === 0) count = Math.max(3, count - 1);

  const scanRes = stage.scan(site, [cx, cz], count, spacing, SCAN);
  const heights = new Float32Array(scanRes.cells.length);
  let minH = Infinity;
  let maxH = -Infinity;
  for (let i = 0; i < scanRes.cells.length; i++) {
    const h = Number(scanRes.cells[i]?.[0]) || 0;
    heights[i] = h;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }

  const effectiveRadius = ((scanRes.count - 1) * scanRes.spacing_m) / 2;
  let voxels = [];
  if (typeof stage.voxelsText === 'function') {
    try {
      const parsed = JSON.parse(stage.voxelsText(site, [cx, cz], Math.max(8, Math.ceil(effectiveRadius))));
      voxels = extractVoxelBoxesFromChunks(parsed.chunks ?? [], [cx, cz], effectiveRadius);
    } catch {
      voxels = [];
    }
  }

  return {
    site,
    center: [
      scanRes.origin[0] + effectiveRadius,
      scanRes.origin[1] + effectiveRadius,
    ],
    origin: scanRes.origin,
    radius_m: effectiveRadius,
    spacing_m: scanRes.spacing_m,
    count: scanRes.count,
    heights,
    min_h: minH,
    max_h: maxH,
    voxels,
  };
}

export function mountRoutes(app, ctx) {
  const { stage, game, reads, optional, visitor, player, limit, parseDesign, env } = ctx;
  const cacheDir = resolveCacheDir(env);
  // CAD evaluation and export cost worker-thread seconds: rate-limit them like world reads.
  const readLimit = limit ? [limit('worldRead')] : [];

  const bodyGate = (req, res, next) => {
    reads.admit(req);
    reads.spend(req, (Number(req.get('content-length')) || 0) / 250000);
    next();
  };
  const noStore = (_req, res, next) => {
    if (!res.hasHeader('Cache-Control')) res.set('Cache-Control', 'private, no-store');
    next();
  };

  // POST /api/v3/designs/evaluate — full B-Rep CAD + V3 staged pipeline evaluation
  app.post('/api/v3/designs/evaluate', noStore, optional, ...readLimit, bodyGate, parseDesign, optional, async (req, res, next) => {
    try {
      const rawDesign = req.body?.design ?? (req.body?.format === 'adf/1' ? req.body : null);
      if (!rawDesign || typeof rawDesign !== 'object') {
        throw refusal(400, 'bad_input', { field: 'design', reason: 'adf/1 design object required' });
      }
      const out = await chargedCad(reads, req, 'validate', () => evaluateAdf1WithCad(rawDesign));
      if (!out.ok) {
        if (isCadBusy(out)) throw cadBusyRefusal();
        return res.status(400).json({
          ok: false,
          errors: out.errors,
          warnings: out.warnings,
        });
      }
      return res.json({
        ok: true,
        content_hash: out.content_hash,
        warnings: out.warnings,
        stats: out.stats,
      });
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/designs/:id/export/:fmt — multi-format CAD / Isaac Sim / MuJoCo / URDF / GLB export
  app.get('/api/designs/:id/export/:fmt', noStore, optional, ...readLimit, async (req, res, next) => {
    try {
      const fmt = String(req.params.fmt || '').toLowerCase();
      if (!EXPORT_FORMATS[fmt]) {
        throw refusal(400, 'bad_input', {
          field: 'fmt',
          reason: `expected one of ${SUPPORTED_EXPORT_FORMATS.join(', ')}`,
        });
      }

      const record = await game.get(req.params.id, player(res), (fn) => reads.run(req, fn, 'design'));
      const exported = await chargedCad(reads, req, 'validate', () => generateExportCached(record.design, fmt, { cacheDir }));

      const etag = `"${exported.content_hash.slice(0, 24)}-${fmt}"`;
      res.set('ETag', etag);
      if (record.published) {
        res.set('Cache-Control', 'public, max-age=3600, immutable');
      } else {
        res.set('Cache-Control', 'private, max-age=300');
      }
      const held = req.get('If-None-Match')?.split(',').map((t) => t.trim().replace(/^W\//, ''));
      if (held?.includes(etag) || held?.includes('*')) {
        return res.status(304).end();
      }

      const fname = `${safeSlug(exported.name, req.params.id)}.${exported.ext}`;
      res.set('Content-Type', exported.mime);
      res.set('Content-Disposition', `attachment; filename="${fname}"`);
      res.set('X-Content-Hash', exported.content_hash);
      res.set('Content-Length', String(exported.bytes.byteLength));
      return res.end(Buffer.from(exported.bytes));
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/sites/:site/terrain-export — local Mars terrain + site_voxels patch for Isaac Sim / MuJoCo
  app.get('/api/sites/:site/terrain-export', visitor, limit('worldRead'), async (req, res, next) => {
    try {
      const site = req.params.site;
      const fmt = String(req.query.format ?? req.query.fmt ?? 'usda').toLowerCase();
      if (fmt !== 'usda' && fmt !== 'usdz' && fmt !== 'mjcf') {
        throw refusal(400, 'bad_input', { field: 'format', reason: 'expected usda, usdz, or mjcf' });
      }
      const patch = reads.run(
        req,
        () => buildSiteTerrainPatch(stage, site, {
          x: req.query.x ?? 0,
          z: req.query.z ?? 0,
          radius_m: req.query.radius_m ?? 16,
          spacing_m: req.query.spacing_m ?? 1,
        }),
        'scan',
      );

      let bytes, mime, ext;
      if (fmt === 'mjcf') {
        const xml = exportTerrainPatchToMjcf(patch);
        bytes = Buffer.from(xml, 'utf8');
        mime = 'application/xml; charset=utf-8';
        ext = 'mjcf.xml';
      } else if (fmt === 'usdz') {
        bytes = Buffer.from(exportTerrainPatchToUsdz(patch));
        mime = 'model/vnd.usdz+zip';
        ext = 'usdz';
      } else {
        const usda = exportTerrainPatchToUsda(patch);
        bytes = Buffer.from(usda, 'utf8');
        mime = 'text/plain; charset=utf-8';
        ext = 'usda';
      }

      const fname = `mars_${safeSlug(site, 'site')}_terrain.${ext}`;
      res.set('Cache-Control', 'public, max-age=10');
      res.set('Content-Type', mime);
      res.set('Content-Disposition', `attachment; filename="${fname}"`);
      res.set('Content-Length', String(bytes.byteLength));
      return res.end(bytes);
    } catch (err) {
      return next(err);
    }
  });
}

export function registerMcpTools(ctx) {
  const { tool, arg, stage, game, reads, req, player } = ctx;
  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const read = (kind) => (fn) => reads.run(req, fn, kind);

  tool(
    'design_evaluate_v3',
    'Evaluate a parametric B-Rep `adf/1` design through the OCCT CAD kernel and registered V3 physics stages. Returns exact mass, 3x3/principal inertias, deployed & stowed bounding boxes, convex collider hulls, and deterministic SHA-256 content_hash.',
    {
      design: arg(z.looseObject({ format: z.literal('adf/1') }), 'An adf/1 design JSON object', { required: true }),
    },
    async ({ design }) => {
      const out = await chargedCad(reads, req, 'validate', () => evaluateAdf1WithCad(design));
      if (!out.ok && isCadBusy(out)) throw cadBusyRefusal();
      return result({
        ok: out.ok,
        content_hash: out.content_hash,
        errors: out.errors,
        warnings: out.warnings,
        stats: out.stats,
      });
    },
    true,
  );

  tool(
    'design_export',
    'Export a saved or draft `adf/1` design to CAD/robotics formats: step, usda, usdz (64B-aligned), mjcf (MuJoCo 4.1), urdf (ROS2/Isaac), or glb (glTF 2.0). Text formats return utf8 content; binary formats return base64.',
    {
      format: arg(z.enum(SUPPORTED_EXPORT_FORMATS), 'Export format: step, usda, usdz, mjcf, urdf, or glb', { required: true }),
      id: arg(z.string().regex(/^[a-f0-9]{12}$/), 'Saved 12-char design id (give either id or design)'),
      design: arg(z.looseObject({ format: z.literal('adf/1') }), 'Inline adf/1 design JSON (give either id or design)'),
    },
    async ({ format, id, design }) => {
      if ((id === undefined) === (design === undefined)) {
        throw refusal(400, 'bad_input', { field: 'design', reason: 'give either id or design' });
      }
      let targetDesign = design;
      if (id !== undefined) {
        const rec = await game.get(id, player, read('design'));
        targetDesign = rec.design;
      }
      const exported = await chargedCad(reads, req, 'validate', () => generateExportCached(targetDesign, format));
      return result({
        format,
        content_hash: exported.content_hash,
        mime: exported.mime,
        ext: exported.ext,
        bytes_length: exported.bytes.byteLength,
        cached: exported.cached,
        encoding: exported.binary ? 'base64' : 'utf8',
        content: exported.binary
          ? Buffer.from(exported.bytes).toString('base64')
          : exported.text,
      });
    },
    true,
  );

  tool(
    'terrain_export',
    'Export a local Mars site terrain heightfield + solid `site_voxels` patch around (x, z, radius_m) as OpenUSD (.usda/.usdz) or MuJoCo (.mjcf) for local Isaac Sim or MuJoCo simulation.',
    {
      site: arg(z.enum(SITES), 'Mars site: jezero or korolev', { required: true, check: z.string() }),
      x: arg(z.number(), 'Center X coordinate in metres', { required: true }),
      z: arg(z.number(), 'Center Z coordinate in metres', { required: true }),
      radius_m: arg(z.number().min(1).max(64), 'Patch half-width radius in metres (default 16)'),
      spacing_m: arg(z.number().min(0.25).max(8), 'Grid spacing in metres (default 1)'),
      format: arg(z.enum(['usda', 'usdz', 'mjcf']), 'Output format: usda (default), usdz, or mjcf'),
    },
    ({ site, x, z: zCoord, radius_m = 16, spacing_m = 1, format = 'usda' }) => {
      const patch = read('scan')(() => buildSiteTerrainPatch(stage, site, { x, z: zCoord, radius_m, spacing_m }));
      const binary = format === 'usdz';
      const content = format === 'mjcf'
        ? exportTerrainPatchToMjcf(patch)
        : format === 'usdz'
          ? Buffer.from(exportTerrainPatchToUsdz(patch)).toString('base64')
          : exportTerrainPatchToUsda(patch);
      return result({
        site,
        format,
        center: patch.center,
        radius_m: patch.radius_m,
        spacing_m: patch.spacing_m,
        count: patch.count,
        voxel_boxes: patch.voxels.length,
        encoding: binary ? 'base64' : 'utf8',
        content,
      });
    },
    true,
  );
}

export function attachUpgrade(_server, _ctx) {}

export async function close() {
  exportMemoryCache.clear();
  await closeCadPool();
}
