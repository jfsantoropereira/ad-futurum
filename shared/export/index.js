// Unified multi-format exporter dispatcher for `adf/1` designs (`.step`, `.usda`, `.usdz`, `.mjcf`, `.urdf`, `.glb`).

import { exportAdf1ToMjcf } from './mjcf.js';
import { exportAdf1ToUsda, exportAdf1ToUsdz, packUsdz } from './usd.js';
import { exportAdf1ToUrdf } from './urdf.js';
import { exportAdf1ToGlb } from './glb.js';
import {
  sampleTerrainPatch,
  extractVoxelBoxesFromChunks,
  exportTerrainPatchToUsda,
  exportTerrainPatchToUsdz,
  exportTerrainPatchToMjcf,
} from './terrain.js';

const encoder = new TextEncoder();

export const EXPORT_FORMATS = Object.freeze({
  step: { ext: 'step', mime: 'application/step', binary: true },
  usda: { ext: 'usda', mime: 'text/plain; charset=utf-8', binary: false },
  usdz: { ext: 'usdz', mime: 'model/vnd.usdz+zip', binary: true },
  mjcf: { ext: 'mjcf.xml', mime: 'application/xml; charset=utf-8', binary: false },
  urdf: { ext: 'urdf', mime: 'application/xml; charset=utf-8', binary: false },
  glb:  { ext: 'glb', mime: 'model/gltf-binary', binary: true },
});

export const SUPPORTED_EXPORT_FORMATS = Object.freeze(Object.keys(EXPORT_FORMATS));

/**
 * Emit a single format (`step | usda | usdz | mjcf | urdf | glb`) as `{ bytes: Uint8Array, text?: string, mime, ext }`.
 */
export function exportAdf1Format(fmt, resolved, stats, artifacts = {}) {
  const spec = EXPORT_FORMATS[fmt];
  if (!spec) {
    throw new RangeError(`Unsupported export format "${fmt}" (expected ${SUPPORTED_EXPORT_FORMATS.join(', ')})`);
  }
  const linkMeshes = artifacts.linkMeshes ?? artifacts.link_meshes ?? {};

  switch (fmt) {
    case 'step': {
      if (!artifacts.stepBytes || artifacts.stepBytes.byteLength === 0) {
        throw new Error('STEP export requires evaluated B-Rep stepBytes');
      }
      return { bytes: new Uint8Array(artifacts.stepBytes), mime: spec.mime, ext: spec.ext, binary: true };
    }
    case 'usda': {
      const text = exportAdf1ToUsda(resolved, stats, { linkMeshes });
      return { bytes: encoder.encode(text), text, mime: spec.mime, ext: spec.ext, binary: false };
    }
    case 'usdz': {
      const bytes = exportAdf1ToUsdz(resolved, stats, { linkMeshes });
      return { bytes, mime: spec.mime, ext: spec.ext, binary: true };
    }
    case 'mjcf': {
      const text = exportAdf1ToMjcf(resolved, stats, { linkMeshes });
      return { bytes: encoder.encode(text), text, mime: spec.mime, ext: spec.ext, binary: false };
    }
    case 'urdf': {
      const text = exportAdf1ToUrdf(resolved, stats);
      return { bytes: encoder.encode(text), text, mime: spec.mime, ext: spec.ext, binary: false };
    }
    case 'glb': {
      const bytes = exportAdf1ToGlb(resolved, stats, { linkMeshes });
      return { bytes, mime: spec.mime, ext: spec.ext, binary: true };
    }
    default:
      throw new RangeError(`Unsupported export format "${fmt}"`);
  }
}

export {
  exportAdf1ToMjcf,
  exportAdf1ToUsda,
  exportAdf1ToUsdz,
  packUsdz,
  exportAdf1ToUrdf,
  exportAdf1ToGlb,
  sampleTerrainPatch,
  extractVoxelBoxesFromChunks,
  exportTerrainPatchToUsda,
  exportTerrainPatchToUsdz,
  exportTerrainPatchToMjcf,
};
