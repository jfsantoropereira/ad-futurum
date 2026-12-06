// Exact 3x3 inertia extraction from OCCT B-Rep solids via 6-axis MomentOfInertia,
// Steiner parallel-axis composition, and Jacobi 3x3 eigendecomposition.
//
// Why 6-axis MomentOfInertia: GProp_GProps.MatrixOfInertia() is unbound or
// unreliable across OCCT WASM builds, whereas MomentOfInertia(gp_Ax1) is exact
// to machine precision (~1e-15). For any unit vector u through the CoM:
//   I(u) = u^T I u = Ixx ux^2 + Iyy uy^2 + Izz uz^2 + 2 Ixy ux uy + 2 Ixz ux uz + 2 Iyz uy uz
// Querying along e1, e2, e3, (e1+e2)/sqrt(2), (e1+e3)/sqrt(2), (e2+e3)/sqrt(2)
// recovers the full symmetric 3x3 inertia tensor identically.

const S2 = Math.SQRT1_2;
const SIX_AXES = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [S2, S2, 0],
  [S2, 0, S2],
  [0, S2, S2],
];

const cleanZero = (x) => (Math.abs(x) < 1e-18 ? 0 : x);

/**
 * Convert a 3x3 row-major rotation matrix `R` (columns = local frame axes in parent)
 * to a canonical unit quaternion `[w, x, y, z]` with `w >= 0`.
 */
export function mat3ToQuatWxyz(R) {
  const m00 = R[0][0], m01 = R[0][1], m02 = R[0][2];
  const m10 = R[1][0], m11 = R[1][1], m12 = R[1][2];
  const m20 = R[2][0], m21 = R[2][1], m22 = R[2][2];
  const trace = m00 + m11 + m22;
  let w, x, y, z;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s;
    x = (m21 - m12) * s;
    y = (m02 - m20) * s;
    z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  const n = Math.hypot(w, x, y, z) || 1;
  w /= n; x /= n; y /= n; z /= n;
  if (w < 0) { w = -w; x = -x; y = -y; z = -z; }
  return [cleanZero(w), cleanZero(x), cleanZero(y), cleanZero(z)];
}

/**
 * Convert unit quaternion `[w, x, y, z]` to a 3x3 rotation matrix `R` (array of 3 rows).
 */
export function quatWxyzToMat3(q) {
  const [w, x, y, z] = q;
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    [1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy)],
    [2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx)],
    [2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy)],
  ];
}

/**
 * Cyclic Jacobi eigendecomposition of a real symmetric 3x3 matrix `A`.
 * Returns `{ eigenvalues: [l0, l1, l2], eigenvectors: V, quat_wxyz: [w, x, y, z] }`
 * such that `A = V * diag(eigenvalues) * V^T` and `det(V) = +1`.
 */
export function jacobiEigen3x3(A, maxSweeps = 50) {
  const M = [
    [A[0][0], A[0][1], A[0][2]],
    [A[1][0], A[1][1], A[1][2]],
    [A[2][0], A[2][1], A[2][2]],
  ];
  // Enforce exact symmetry
  M[1][0] = M[0][1] = 0.5 * (M[0][1] + M[1][0]);
  M[2][0] = M[0][2] = 0.5 * (M[0][2] + M[2][0]);
  M[2][1] = M[1][2] = 0.5 * (M[1][2] + M[2][1]);

  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  const pairs = [[0, 1], [0, 2], [1, 2]];
  const scale = Math.max(Math.abs(M[0][0]), Math.abs(M[1][1]), Math.abs(M[2][2]), 1e-12);
  const tol = 1e-15 * scale;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOff = 0;
    for (const [p, q] of pairs) {
      maxOff = Math.max(maxOff, Math.abs(M[p][q]));
    }
    if (maxOff <= tol) break;

    for (const [p, q] of pairs) {
      const mpq = M[p][q];
      if (Math.abs(mpq) <= tol) continue;
      const diff = M[q][q] - M[p][p];
      let t;
      if (Math.abs(mpq) < 1e-30 * Math.abs(diff)) {
        t = mpq / diff;
      } else {
        const tau = diff / (2 * mpq);
        t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
      }
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;
      const tauRot = s / (1 + c);

      const mpp = M[p][p];
      const mqq = M[q][q];
      M[p][p] = mpp - t * mpq;
      M[q][q] = mqq + t * mpq;
      M[p][q] = 0;
      M[q][p] = 0;

      const r = 3 - p - q;
      const mpr = M[p][r];
      const mqr = M[q][r];
      M[p][r] = M[r][p] = mpr - s * (mqr + tauRot * mpr);
      M[q][r] = M[r][q] = mqr + s * (mpr - tauRot * mqr);

      for (let i = 0; i < 3; i++) {
        const vip = V[i][p];
        const viq = V[i][q];
        V[i][p] = vip - s * (viq + tauRot * vip);
        V[i][q] = viq + s * (vip - tauRot * viq);
      }
    }
  }

  // Ensure right-handed basis (det(V) = +1)
  const det =
    V[0][0] * (V[1][1] * V[2][2] - V[1][2] * V[2][1]) -
    V[0][1] * (V[1][0] * V[2][2] - V[1][2] * V[2][0]) +
    V[0][2] * (V[1][0] * V[2][1] - V[1][1] * V[2][0]);
  if (det < 0) {
    V[0][2] = -V[0][2];
    V[1][2] = -V[1][2];
    V[2][2] = -V[2][2];
  }

  const eigenvalues = [
    Math.max(1e-12, M[0][0]),
    Math.max(1e-12, M[1][1]),
    Math.max(1e-12, M[2][2]),
  ];
  const quat_wxyz = mat3ToQuatWxyz(V);
  return { eigenvalues, eigenvectors: V, quat_wxyz };
}

/**
 * Rotate a 3x3 inertia tensor `I` by rotation matrix `R` (3x3 row-major): `R * I * R^T`.
 */
export function rotateInertia3x3(I, R) {
  const tmp = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      tmp[i][j] = R[i][0] * I[0][j] + R[i][1] * I[1][j] + R[i][2] * I[2][j];
    }
  }
  const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      out[i][j] = cleanZero(tmp[i][0] * R[j][0] + tmp[i][1] * R[j][1] + tmp[i][2] * R[j][2]);
    }
  }
  return out;
}

/**
 * Analytical inertia tensor of a uniform solid box about its CoM.
 */
export function boxInertia3x3(mass, sx, sy, sz) {
  const k = mass / 12;
  return [
    [k * (sy * sy + sz * sz), 0, 0],
    [0, k * (sx * sx + sz * sz), 0],
    [0, 0, k * (sx * sx + sy * sy)],
  ];
}

/**
 * Analytical inertia tensor of a uniform solid sphere about its CoM.
 */
export function sphereInertia3x3(mass, r) {
  const v = 0.4 * mass * r * r;
  return [[v, 0, 0], [0, v, 0], [0, 0, v]];
}

/**
 * Extract exact volume, mass, CoM, and full symmetric 3x3 inertia tensor from
 * a replicad B-Rep shape using 6-axis `GProp_GProps.MomentOfInertia(gp_Ax1)`.
 */
export function extractShapeInertia(oc, shape, density = 1) {
  const props = new oc.GProp_GProps();
  let comPnt = null;
  try {
    oc.BRepGProp.VolumeProperties(shape.wrapped, props, true, false, false);
    const rawVol = props.Mass();
    const volume_m3 = Math.abs(rawVol);
    const sign = rawVol < 0 ? -1 : 1;
    comPnt = props.CentreOfMass();
    const com = [cleanZero(comPnt.X()), cleanZero(comPnt.Y()), cleanZero(comPnt.Z())];

    const moments = new Array(6);
    for (let i = 0; i < 6; i++) {
      const [ux, uy, uz] = SIX_AXES[i];
      const dir = new oc.gp_Dir(ux, uy, uz);
      const ax = new oc.gp_Ax1(comPnt, dir);
      try {
        moments[i] = props.MomentOfInertia(ax) * sign * density;
      } finally {
        ax.delete();
        dir.delete();
      }
    }

    const Ixx = moments[0];
    const Iyy = moments[1];
    const Izz = moments[2];
    const Ixy = cleanZero(moments[3] - 0.5 * (Ixx + Iyy));
    const Ixz = cleanZero(moments[4] - 0.5 * (Ixx + Izz));
    const Iyz = cleanZero(moments[5] - 0.5 * (Iyy + Izz));

    const inertia_3x3 = [
      [cleanZero(Ixx), Ixy, Ixz],
      [Ixy, cleanZero(Iyy), Iyz],
      [Ixz, Iyz, cleanZero(Izz)],
    ];
    const { eigenvalues, quat_wxyz } = jacobiEigen3x3(inertia_3x3);

    return {
      volume_m3,
      mass_kg: volume_m3 * density,
      com,
      inertia_3x3,
      principal_inertia: eigenvalues,
      principal_quat: quat_wxyz,
    };
  } finally {
    comPnt?.delete();
    props.delete();
  }
}

/**
 * Combine multiple rigid mass contributions `{ mass_kg, com, inertia_3x3 }`
 * expressed in a common coordinate frame using the parallel-axis theorem.
 */
export function combineInertias(items) {
  let mass_kg = 0;
  let cx = 0, cy = 0, cz = 0;
  for (const it of items) {
    if (!it || !(it.mass_kg > 0)) continue;
    mass_kg += it.mass_kg;
    cx += it.mass_kg * it.com[0];
    cy += it.mass_kg * it.com[1];
    cz += it.mass_kg * it.com[2];
  }
  if (mass_kg <= 0) {
    return {
      mass_kg: 0,
      com: [0, 0, 0],
      inertia_3x3: [[1e-9, 0, 0], [0, 1e-9, 0], [0, 0, 1e-9]],
      principal_inertia: [1e-9, 1e-9, 1e-9],
      principal_quat: [1, 0, 0, 0],
    };
  }
  const com = [cleanZero(cx / mass_kg), cleanZero(cy / mass_kg), cleanZero(cz / mass_kg)];
  const I = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];

  for (const it of items) {
    if (!it || !(it.mass_kg > 0)) continue;
    const dx = it.com[0] - com[0];
    const dy = it.com[1] - com[1];
    const dz = it.com[2] - com[2];
    const r2 = dx * dx + dy * dy + dz * dz;
    const m = it.mass_kg;
    const src = it.inertia_3x3;

    I[0][0] += src[0][0] + m * (r2 - dx * dx);
    I[1][1] += src[1][1] + m * (r2 - dy * dy);
    I[2][2] += src[2][2] + m * (r2 - dz * dz);
    I[0][1] += src[0][1] - m * dx * dy;
    I[0][2] += src[0][2] - m * dx * dz;
    I[1][2] += src[1][2] - m * dy * dz;
  }
  I[1][0] = I[0][1] = cleanZero(I[0][1]);
  I[2][0] = I[0][2] = cleanZero(I[0][2]);
  I[2][1] = I[1][2] = cleanZero(I[1][2]);
  I[0][0] = cleanZero(I[0][0]);
  I[1][1] = cleanZero(I[1][1]);
  I[2][2] = cleanZero(I[2][2]);

  const { eigenvalues, quat_wxyz } = jacobiEigen3x3(I);
  return {
    mass_kg,
    com,
    inertia_3x3: I,
    principal_inertia: eigenvalues,
    principal_quat: quat_wxyz,
  };
}
