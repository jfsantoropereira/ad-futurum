// Fast, zero-DOM, zero-Three.js pure JS 6-direction greedy voxel mesher for
// Ad Futurum's Mars terrain. Produces chunk-local indexed geometry with baked
// 4-corner per-vertex ambient occlusion, Mars-palette vertex colors, crisp
// outward CCW normals, hidden-face culling, and column-boundary skirts.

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

// ---- Reusable module-level scratch TypedArrays (zero-allocation hot path) ----

const DEFAULT_CHUNK_SIZE = 16;
const DEFAULT_PADDED_SIZE = DEFAULT_CHUNK_SIZE + 2; // 18

let PADDED = new Uint8Array(DEFAULT_PADDED_SIZE * DEFAULT_PADDED_SIZE * DEFAULT_PADDED_SIZE);
let MASK_MAT = new Uint8Array(DEFAULT_CHUNK_SIZE * DEFAULT_CHUNK_SIZE);
let MASK_AO = new Uint16Array(DEFAULT_CHUNK_SIZE * DEFAULT_CHUNK_SIZE);

let scratchCapVerts = 16384; // 4096 quads initial capacity
let scratchPos = new Float32Array(scratchCapVerts * 3);
let scratchNrm = new Float32Array(scratchCapVerts * 3);
let scratchCol = new Float32Array(scratchCapVerts * 3);
let scratchAo = new Float32Array(scratchCapVerts);
let scratchMat = new Uint8Array(scratchCapVerts);
let scratchIdx = new Uint32Array((scratchCapVerts >> 2) * 6);

function ensureScratchBuffers(minVerts) {
  if (minVerts <= scratchCapVerts) return;
  let nextCap = scratchCapVerts;
  while (nextCap < minVerts) nextCap *= 2;

  const nextPos = new Float32Array(nextCap * 3);
  nextPos.set(scratchPos);
  scratchPos = nextPos;

  const nextNrm = new Float32Array(nextCap * 3);
  nextNrm.set(scratchNrm);
  scratchNrm = nextNrm;

  const nextCol = new Float32Array(nextCap * 3);
  nextCol.set(scratchCol);
  scratchCol = nextCol;

  const nextAo = new Float32Array(nextCap);
  nextAo.set(scratchAo);
  scratchAo = nextAo;

  const nextMat = new Uint8Array(nextCap);
  nextMat.set(scratchMat);
  scratchMat = nextMat;

  const nextIdx = new Uint32Array((nextCap >> 2) * 6);
  nextIdx.set(scratchIdx);
  scratchIdx = nextIdx;

  scratchCapVerts = nextCap;
}

function getWorkingScratch(chunkSize) {
  const paddedSide = chunkSize + 2;
  const paddedLen = paddedSide * paddedSide * paddedSide;
  const sliceLen = chunkSize * chunkSize;
  if (paddedLen > PADDED.length) {
    PADDED = new Uint8Array(paddedLen);
  }
  if (sliceLen > MASK_MAT.length) {
    MASK_MAT = new Uint8Array(sliceLen);
    MASK_AO = new Uint16Array(sliceLen);
  }
  return { padded: PADDED, maskMat: MASK_MAT, maskAo: MASK_AO };
}

function emptyResult(origin, t0) {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    colors: new Float32Array(0),
    ao: new Float32Array(0),
    materials: new Uint8Array(0),
    indices: new Uint16Array(0),
    vertexCount: 0,
    indexCount: 0,
    quadCount: 0,
    origin,
    buildMs: performance.now() - t0,
    empty: true,
  };
}

/**
 * Greedily meshes a single voxel chunk `(cx, cy, cz)` into chunk-local indexed
 * triangle buffers with 4-corner per-vertex AO and Mars material colors.
 *
 * @param {object} voxelWorld Duck-typed world with `getVoxel(vx, vy, vz)` and optional `hasEditsInColumn(cx, cz)`
 * @param {number} cx Chunk X index
 * @param {number} cy Chunk Y index
 * @param {number} cz Chunk Z index
 * @param {object} [options]
 * @param {boolean} [options.polar=false] Use polar Korolev palette instead of equatorial Jezero
 * @param {boolean} [options.includeColumnBoundarySkirt=true] Emit top-2-layer vertical skirt faces against inactive heightfield columns
 * @param {number} [options.voxelSize=0.5] Edge length of a single voxel in metres
 * @param {number} [options.chunkSize=16] Voxels along each chunk edge
 */
export function meshChunk(voxelWorld, cx, cy, cz, options = {}) {
  const t0 = performance.now();
  const polar = options.polar === true;
  const includeColumnBoundarySkirt = options.includeColumnBoundarySkirt !== false;
  const voxelSize = options.voxelSize ?? 0.5;
  const S = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const P = S + 2;
  const P2 = P * P;

  const bx = cx * S;
  const by = cy * S;
  const bz = cz * S;
  const origin = [bx * voxelSize, by * voxelSize, bz * voxelSize];

  const { padded, maskMat, maskAo } = getWorkingScratch(S);

  // Check whether any of the 4 horizontal neighbor columns are rendered by the
  // continuous heightfield rather than voxel chunks.
  const hasColFn = includeColumnBoundarySkirt && typeof voxelWorld.hasEditsInColumn === 'function';
  const skirtNegX = hasColFn && !voxelWorld.hasEditsInColumn(cx - 1, cz);
  const skirtPosX = hasColFn && !voxelWorld.hasEditsInColumn(cx + 1, cz);
  const skirtNegZ = hasColFn && !voxelWorld.hasEditsInColumn(cx, cz - 1);
  const skirtPosZ = hasColFn && !voxelWorld.hasEditsInColumn(cx, cz + 1);
  const anySkirt = skirtNegX || skirtPosX || skirtNegZ || skirtPosZ;

  // 1. Sample core SxSxS region first so completely empty air chunks exit early
  // without sampling the 1-voxel outer border halo.
  let hasSolidCore = false;
  let hasAir = false;
  for (let lz = 0; lz < S; lz++) {
    const wz = bz + lz;
    const zOff = (lz + 1) * P2;
    for (let ly = 0; ly < S; ly++) {
      const wy = by + ly;
      const yzOff = zOff + (ly + 1) * P;
      for (let lx = 0; lx < S; lx++) {
        const m = voxelWorld.getVoxel(bx + lx, wy, wz);
        padded[yzOff + lx + 1] = m;
        if (m >= 2) hasSolidCore = true;
        else hasAir = true;
      }
    }
  }

  if (!hasSolidCore && !anySkirt) {
    return emptyResult(origin, t0);
  }

  // 2. Sample the 1-voxel halo around the SxSxS core so all face-culling and
  // 4-corner AO lookups stay in-bounds within PADDED [0 .. S+1]^3.
  // z = 0 and z = S + 1 full planes (px in 0..S+1, py in 0..S+1)
  for (let py = 0; py < P; py++) {
    const wy = by + py - 1;
    const yOff = py * P;
    const zMaxOff = (S + 1) * P2 + yOff;
    for (let px = 0; px < P; px++) {
      const wx = bx + px - 1;
      const m0 = voxelWorld.getVoxel(wx, wy, bz - 1);
      const m1 = voxelWorld.getVoxel(wx, wy, bz + S);
      padded[yOff + px] = m0;
      padded[zMaxOff + px] = m1;
      if (m0 < 2 || m1 < 2) hasAir = true;
    }
  }
  // y = 0 and y = S + 1 strips for interior z (pz in 1..S, px in 0..S+1)
  for (let pz = 1; pz <= S; pz++) {
    const wz = bz + pz - 1;
    const zOff = pz * P2;
    const yMaxOff = zOff + (S + 1) * P;
    for (let px = 0; px < P; px++) {
      const wx = bx + px - 1;
      const m0 = voxelWorld.getVoxel(wx, by - 1, wz);
      const m1 = voxelWorld.getVoxel(wx, by + S, wz);
      padded[zOff + px] = m0;
      padded[yMaxOff + px] = m1;
      if (m0 < 2 || m1 < 2) hasAir = true;
    }
  }
  // x = 0 and x = S + 1 strips for interior y and z (pz in 1..S, py in 1..S)
  for (let pz = 1; pz <= S; pz++) {
    const wz = bz + pz - 1;
    const zOff = pz * P2;
    for (let py = 1; py <= S; py++) {
      const wy = by + py - 1;
      const row = zOff + py * P;
      const m0 = voxelWorld.getVoxel(bx - 1, wy, wz);
      const m1 = voxelWorld.getVoxel(bx + S, wy, wz);
      padded[row] = m0;
      padded[row + S + 1] = m1;
      if (m0 < 2 || m1 < 2) hasAir = true;
    }
  }

  // Completely solid volume surrounded on all 6 sides by solid voxels (and no
  // inactive column skirt boundary that could expose the top-2 surface layers).
  if (!hasAir && !anySkirt) {
    return emptyResult(origin, t0);
  }

  const palette = polar ? VOXEL_COLORS.polar : VOXEL_COLORS.equatorial;
  const strideY = P;
  const stride2Y = P + P;
  const aoCurve = AO_CURVE;

  // Ensure maskMat is clean for slice length S*S (it is cleared after each
  // populated slice, so this only guards the first call after a resize).
  maskMat.fill(0, 0, S * S);

  let vertCount = 0;
  let idxCount = 0;
  let quadCount = 0;

  // 3. Sweep all 3 axes (d = 0: X, 1: Y, 2: Z), both directions (+d and -d) per
  // slice plane s in [0 .. S].
  // Tangent axes (u, v) are chosen cyclically so (e_u x e_v) === +e_d:
  //   d = 0 (X): u = Y, v = Z  (e_y x e_z = +e_x)
  //   d = 1 (Y): u = Z, v = X  (e_z x e_x = +e_y)
  //   d = 2 (Z): u = X, v = Y  (e_x x e_y = +e_z)
  for (let d = 0; d < 3; d++) {
    let strideD, strideU, strideV;
    if (d === 0) {
      strideD = 1;
      strideU = P;
      strideV = P2;
    } else if (d === 1) {
      strideD = P;
      strideU = P2;
      strideV = 1;
    } else {
      strideD = P2;
      strideU = 1;
      strideV = P;
    }

    const negSkirtAxis = (d === 0 && skirtNegX) || (d === 2 && skirtNegZ);
    const posSkirtAxis = (d === 0 && skirtPosX) || (d === 2 && skirtPosZ);

    for (let s = 0; s <= S; s++) {
      const canPos = s > 0;
      const canNeg = s < S;
      const checkNegSkirt = s === 0 && negSkirtAxis;
      const checkPosSkirt = s === S && posSkirtAxis;

      const sliceBaseA = s * strideD + strideU + strideV;
      let hasFace = false;

      // Populate 2D slice mask (v outer, u inner)
      for (let lv = 0; lv < S; lv++) {
        const rowOff = lv * S;
        let idxA = sliceBaseA + lv * strideV;
        for (let lu = 0; lu < S; lu++, idxA += strideU) {
          const idxB = idxA + strideD;
          const mA = padded[idxA];
          const mB = padded[idxB];

          let faceMat = 0;
          let isNeg = 0;
          let nIdx = 0;

          if (canPos && mA >= 2) {
            if (mB < 2) {
              faceMat = mA;
              isNeg = 0;
              nIdx = idxB;
            } else if (checkPosSkirt) {
              // Top 2 solid layers at an inactive heightfield column seam
              if (padded[idxA + strideY] < 2) {
                faceMat = mA;
                isNeg = 0;
                nIdx = idxB;
              } else {
                const ly = d === 0 ? lu : lv;
                const above2 = ly < S - 1
                  ? padded[idxA + stride2Y]
                  : voxelWorld.getVoxel(
                      d === 0 ? bx + S - 1 : bx + lu,
                      by + S + 1,
                      d === 0 ? bz + lv : bz + S - 1
                    );
                if (above2 < 2) {
                  faceMat = mA;
                  isNeg = 0;
                  nIdx = idxB;
                }
              }
            }
          } else if (canNeg && mB >= 2) {
            if (mA < 2) {
              faceMat = mB;
              isNeg = 1;
              nIdx = idxA;
            } else if (checkNegSkirt) {
              if (padded[idxB + strideY] < 2) {
                faceMat = mB;
                isNeg = 1;
                nIdx = idxA;
              } else {
                const ly = d === 0 ? lu : lv;
                const above2 = ly < S - 1
                  ? padded[idxB + stride2Y]
                  : voxelWorld.getVoxel(
                      d === 0 ? bx : bx + lu,
                      by + S + 1,
                      d === 0 ? bz + lv : bz
                    );
                if (above2 < 2) {
                  faceMat = mB;
                  isNeg = 1;
                  nIdx = idxA;
                }
              }
            }
          } else if (checkNegSkirt && mA >= 2 && mB < 2) {
            // Pit dug flush to -d boundary bordering an inactive heightfield column:
            // emit inward-facing wall (+d) of the unedited neighbor's solid soil/rock.
            faceMat = mA;
            isNeg = 0;
            nIdx = idxB;
          } else if (checkPosSkirt && mB >= 2 && mA < 2) {
            // Pit dug flush to +d boundary bordering an inactive heightfield column:
            // emit inward-facing wall (-d) of the unedited neighbor's solid soil/rock.
            faceMat = mB;
            isNeg = 1;
            nIdx = idxA;
          }

          if (faceMat !== 0) {
            // 4-corner Minecraft vertex AO in the neighbor plane nIdx
            const sUm = padded[nIdx - strideU] >= 2 ? 1 : 0;
            const sUp = padded[nIdx + strideU] >= 2 ? 1 : 0;
            const sVm = padded[nIdx - strideV] >= 2 ? 1 : 0;
            const sVp = padded[nIdx + strideV] >= 2 ? 1 : 0;

            const ao0 = (sUm & sVm) ? 0 : 3 - sUm - sVm - (padded[nIdx - strideU - strideV] >= 2 ? 1 : 0);
            const ao1 = (sUp & sVm) ? 0 : 3 - sUp - sVm - (padded[nIdx + strideU - strideV] >= 2 ? 1 : 0);
            const ao2 = (sUp & sVp) ? 0 : 3 - sUp - sVp - (padded[nIdx + strideU + strideV] >= 2 ? 1 : 0);
            const ao3 = (sUm & sVp) ? 0 : 3 - sUm - sVp - (padded[nIdx - strideU + strideV] >= 2 ? 1 : 0);

            const cell = rowOff + lu;
            maskMat[cell] = faceMat;
            maskAo[cell] = ao0 | (ao1 << 2) | (ao2 << 4) | (ao3 << 6) | (isNeg << 8);
            hasFace = true;
          }
        }
      }

      if (!hasFace) continue;

      // 2D greedy rectangle merge across maskMat / maskAo
      const ps = s * voxelSize;
      for (let lv = 0; lv < S; lv++) {
        const rowOff = lv * S;
        for (let lu = 0; lu < S; ) {
          const cell = rowOff + lu;
          const mat = maskMat[cell];
          if (mat === 0) {
            lu++;
            continue;
          }
          const aoPack = maskAo[cell];

          // Expand width w along +u
          let w = 1;
          while (lu + w < S && maskMat[cell + w] === mat && maskAo[cell + w] === aoPack) {
            w++;
          }

          // Expand height h along +v
          let h = 1;
          expandH: while (lv + h < S) {
            const nextRow = (lv + h) * S + lu;
            for (let k = 0; k < w; k++) {
              if (maskMat[nextRow + k] !== mat || maskAo[nextRow + k] !== aoPack) {
                break expandH;
              }
            }
            h++;
          }

          // Clear consumed cells so maskMat is clean for the next slice
          for (let dv = 0; dv < h; dv++) {
            const clearRow = (lv + dv) * S + lu;
            for (let du = 0; du < w; du++) {
              maskMat[clearRow + du] = 0;
            }
          }

          // Emit merged quad
          ensureScratchBuffers(vertCount + 4);

          const ao0 = aoPack & 3;
          const ao1 = (aoPack >> 2) & 3;
          const ao2 = (aoPack >> 4) & 3;
          const ao3 = (aoPack >> 6) & 3;
          const isNeg = (aoPack >> 8) & 1;

          const pu0 = lu * voxelSize;
          const pu1 = (lu + w) * voxelSize;
          const pv0 = lv * voxelSize;
          const pv1 = (lv + h) * voxelSize;

          const vBase = vertCount;
          const pBase = vBase * 3;
          const pos = scratchPos;
          const nrm = scratchNrm;

          let nx = 0;
          let ny = 0;
          let nz = 0;

          if (d === 0) {
            // d=X, u=Y, v=Z
            nx = isNeg ? -1 : 1;
            pos[pBase]     = ps; pos[pBase + 1]  = pu0; pos[pBase + 2]  = pv0;
            pos[pBase + 3] = ps; pos[pBase + 4]  = pu1; pos[pBase + 5]  = pv0;
            pos[pBase + 6] = ps; pos[pBase + 7]  = pu1; pos[pBase + 8]  = pv1;
            pos[pBase + 9] = ps; pos[pBase + 10] = pu0; pos[pBase + 11] = pv1;
          } else if (d === 1) {
            // d=Y, u=Z, v=X
            ny = isNeg ? -1 : 1;
            pos[pBase]     = pv0; pos[pBase + 1]  = ps; pos[pBase + 2]  = pu0;
            pos[pBase + 3] = pv0; pos[pBase + 4]  = ps; pos[pBase + 5]  = pu1;
            pos[pBase + 6] = pv1; pos[pBase + 7]  = ps; pos[pBase + 8]  = pu1;
            pos[pBase + 9] = pv1; pos[pBase + 10] = ps; pos[pBase + 11] = pu0;
          } else {
            // d=Z, u=X, v=Y
            nz = isNeg ? -1 : 1;
            pos[pBase]     = pu0; pos[pBase + 1]  = pv0; pos[pBase + 2]  = ps;
            pos[pBase + 3] = pu1; pos[pBase + 4]  = pv0; pos[pBase + 5]  = ps;
            pos[pBase + 6] = pu1; pos[pBase + 7]  = pv1; pos[pBase + 8]  = ps;
            pos[pBase + 9] = pu0; pos[pBase + 10] = pv1; pos[pBase + 11] = ps;
          }

          nrm[pBase]     = nx; nrm[pBase + 1]  = ny; nrm[pBase + 2]  = nz;
          nrm[pBase + 3] = nx; nrm[pBase + 4]  = ny; nrm[pBase + 5]  = nz;
          nrm[pBase + 6] = nx; nrm[pBase + 7]  = ny; nrm[pBase + 8]  = nz;
          nrm[pBase + 9] = nx; nrm[pBase + 10] = ny; nrm[pBase + 11] = nz;

          const rgb = palette[mat < 16 ? mat : 4];
          const r = rgb[0];
          const g = rgb[1];
          const b = rgb[2];

          const a0 = aoCurve[ao0];
          const a1 = aoCurve[ao1];
          const a2 = aoCurve[ao2];
          const a3 = aoCurve[ao3];

          const col = scratchCol;
          col[pBase]     = r * a0; col[pBase + 1]  = g * a0; col[pBase + 2]  = b * a0;
          col[pBase + 3] = r * a1; col[pBase + 4]  = g * a1; col[pBase + 5]  = b * a1;
          col[pBase + 6] = r * a2; col[pBase + 7]  = g * a2; col[pBase + 8]  = b * a2;
          col[pBase + 9] = r * a3; col[pBase + 10] = g * a3; col[pBase + 11] = b * a3;

          const aoArr = scratchAo;
          aoArr[vBase]     = a0;
          aoArr[vBase + 1] = a1;
          aoArr[vBase + 2] = a2;
          aoArr[vBase + 3] = a3;

          const matArr = scratchMat;
          matArr[vBase]     = mat;
          matArr[vBase + 1] = mat;
          matArr[vBase + 2] = mat;
          matArr[vBase + 3] = mat;

          // Emit 2 triangles with anisotropy-free AO diagonal and CCW outward winding
          const idx = scratchIdx;
          if (ao0 + ao2 > ao1 + ao3) {
            // Diagonal 0 -- 2
            if (isNeg === 0) {
              idx[idxCount]     = vBase;
              idx[idxCount + 1] = vBase + 1;
              idx[idxCount + 2] = vBase + 2;
              idx[idxCount + 3] = vBase;
              idx[idxCount + 4] = vBase + 2;
              idx[idxCount + 5] = vBase + 3;
            } else {
              idx[idxCount]     = vBase;
              idx[idxCount + 1] = vBase + 2;
              idx[idxCount + 2] = vBase + 1;
              idx[idxCount + 3] = vBase;
              idx[idxCount + 4] = vBase + 3;
              idx[idxCount + 5] = vBase + 2;
            }
          } else {
            // Diagonal 1 -- 3
            if (isNeg === 0) {
              idx[idxCount]     = vBase;
              idx[idxCount + 1] = vBase + 1;
              idx[idxCount + 2] = vBase + 3;
              idx[idxCount + 3] = vBase + 1;
              idx[idxCount + 4] = vBase + 2;
              idx[idxCount + 5] = vBase + 3;
            } else {
              idx[idxCount]     = vBase;
              idx[idxCount + 1] = vBase + 3;
              idx[idxCount + 2] = vBase + 1;
              idx[idxCount + 3] = vBase + 1;
              idx[idxCount + 4] = vBase + 3;
              idx[idxCount + 5] = vBase + 2;
            }
          }

          vertCount += 4;
          idxCount += 6;
          quadCount += 1;

          lu += w;
        }
      }
    }
  }

  if (vertCount === 0) {
    return emptyResult(origin, t0);
  }

  let indices;
  if (vertCount <= 65535) {
    indices = new Uint16Array(idxCount);
    indices.set(scratchIdx.subarray(0, idxCount));
  } else {
    indices = scratchIdx.slice(0, idxCount);
  }

  return {
    positions: scratchPos.slice(0, vertCount * 3),
    normals: scratchNrm.slice(0, vertCount * 3),
    colors: scratchCol.slice(0, vertCount * 3),
    ao: scratchAo.slice(0, vertCount),
    materials: scratchMat.slice(0, vertCount),
    indices,
    vertexCount: vertCount,
    indexCount: idxCount,
    quadCount,
    origin,
    buildMs: performance.now() - t0,
    empty: false,
  };
}
