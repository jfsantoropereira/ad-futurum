// Client side of the smooth 0.25 m SDF terrain mesher. The mesher itself is
// shared/terrain/sdf-mesher.js (pure JS, no DOM, no Three.js), so the server's
// physics patch and this renderer cut the same triangles from the same field.
// This file keeps the names older callers import: meshChunk, VOXEL_COLORS,
// AO_CURVE. meshChunk is the SDF mesher now; there is no greedy block mesh.
import { meshSdfChunk } from '../../../../shared/terrain/sdf-mesher.js';

export { meshSdfChunk };

/**
 * Vertex AO multipliers indexed by open-neighbor count (0..3):
 * 0 = fully occluded concave corner, 3 = fully open corner.
 */
export const AO_CURVE = Object.freeze([0.50, 0.68, 0.84, 1.0]);

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexRgb(hex) {
  const r = ((hex >> 16) & 255) / 255;
  const g = ((hex >> 8) & 255) / 255;
  const b = (hex & 255) / 255;
  return Object.freeze([srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)]);
}

/**
 * Mars cel-shaded material color lookup tables (indexed by VOXEL_MAT 0..15).
 * Stored in linear-sRGB [0..1] to match Three.js `new THREE.Color(hex)` and
 * `terrain.js` P-palette uniforms directly on `MeshToonMaterial({ vertexColors: true })`.
 *
 * VOXEL_MAT IDs:
 *   0: UNSET, 1: AIR, 2: DUST, 3: LOOSE, 4: REGOLITH, 5: ROCK, 6: ICE,
 *   7: ICE_CEMENTED, 8: GRADED, 9: PAVED, 10: ORE_IRON, 11: ORE_SILICA,
 *   12: ORE_SULFUR, 13: CONCRETE
 */
export const VOXEL_COLORS = Object.freeze({
  equatorial: Object.freeze([
    Object.freeze([0, 0, 0]), // 0: UNSET
    Object.freeze([0, 0, 0]), // 1: AIR
    hexRgb(0xe2ad7d),         // 2: DUST (pale warm ochre, between uCDust #dc9a6c & uCDustPale #eab788)
    hexRgb(0xa44624),         // 3: LOOSE (freshly dug rich sienna/terracotta spoil, high contrast vs regolith)
    hexRgb(0xc98155),         // 4: REGOLITH (exact terrain.js uCRegolith mid terracotta/ochre)
    hexRgb(0x7c5141),         // 5: ROCK (dark basalt/slate-brown exposed walls & bedrock, between uCRock & uCRockDark)
    hexRgb(0xd8edf6),         // 6: ICE (crisp pale glacier blue-white, between uCIce & uCIceBare)
    hexRgb(0x8b959e),         // 7: ICE_CEMENTED (cool dusty slate-blue regolith)
    hexRgb(0x9b8373),         // 8: GRADED (compacted warm grey-tan)
    hexRgb(0x4a494c),         // 9: PAVED (dark sintered basalt-grey slab)
    hexRgb(0x7a2e22),         // 10: ORE_IRON (deep rust hematite)
    hexRgb(0xdfd0b8),         // 11: ORE_SILICA (pale quartz-tan)
    hexRgb(0xd8b343),         // 12: ORE_SULFUR (ochre-yellow)
    hexRgb(0xb8b2a8),         // 13: CONCRETE (pale concrete grey)
    hexRgb(0xc98155),         // 14: reserved fallback
    hexRgb(0xc98155),         // 15: reserved fallback
  ]),
  polar: Object.freeze([
    Object.freeze([0, 0, 0]), // 0: UNSET
    Object.freeze([0, 0, 0]), // 1: AIR
    hexRgb(0xd7a685),         // 2: DUST (polar pale warm ochre, between uCDust #cf9a78 & uCDustPale #e0b596)
    hexRgb(0x964a32),         // 3: LOOSE (polar freshly dug rich sienna/terracotta spoil)
    hexRgb(0xb98466),         // 4: REGOLITH (exact polar uCRegolith)
    hexRgb(0x765044),         // 5: ROCK (polar dark basalt/slate-brown, between polar uCRock & uCRockDark)
    hexRgb(0xdcf0f8),         // 6: ICE (crisp Korolev glacier blue-white)
    hexRgb(0x8090a0),         // 7: ICE_CEMENTED (cool polar slate-blue regolith)
    hexRgb(0x8f7d73),         // 8: GRADED (compacted polar warm grey-tan)
    hexRgb(0x45464a),         // 9: PAVED (polar dark sintered basalt-grey slab)
    hexRgb(0x732e26),         // 10: ORE_IRON (deep rust hematite)
    hexRgb(0xd6ccbe),         // 11: ORE_SILICA (pale quartz-tan)
    hexRgb(0xccb04c),         // 12: ORE_SULFUR (ochre-yellow)
    hexRgb(0xb0b0ad),         // 13: CONCRETE (pale concrete grey)
    hexRgb(0xb98466),         // 14: reserved fallback
    hexRgb(0xb98466),         // 15: reserved fallback
  ]),
});

/**
 * Meshes chunk (cx, cy, cz) of a voxel world: the SDF mesher's output, plus
 * `quadCount` for callers written against the old greedy mesher.
 *
 * Old options are mapped: includeColumnBoundarySkirt (default true) asks the
 * mesher for skirts on the sides whose neighbour column has no edits (the
 * heightfield draws it). `skirts` / `skirt` are passed through unchanged.
 */
export function meshChunk(voxelWorld, cx, cy, cz, options = {}) {
  const opts = { ...options };
  if (opts.skirts === undefined && opts.skirt === undefined && options.includeColumnBoundarySkirt !== false) {
    if (typeof voxelWorld.hasEditsInColumn === 'function') {
      opts.skirts = {
        negX: !voxelWorld.hasEditsInColumn(cx - 1, cz),
        posX: !voxelWorld.hasEditsInColumn(cx + 1, cz),
        negZ: !voxelWorld.hasEditsInColumn(cx, cz - 1),
        posZ: !voxelWorld.hasEditsInColumn(cx, cz + 1),
      };
    } else {
      opts.skirt = true;
    }
  }
  const res = meshSdfChunk(voxelWorld, cx, cy, cz, opts);
  if (res && res.quadCount === undefined) res.quadCount = Math.floor((res.indexCount || 0) / 6);
  return res;
}
