// Keeps a camera out of the stones. The ground alone is not enough of a floor:
// a boulder is a mesh standing on it, and a camera inside one shows its inside.

/**
 * The lowest a camera may sit at (x, z) and stay clear of the stones there: the
 * top of the nearest stone's shell where the camera is over one, -Infinity where
 * it is over none. The shell is the stone a little larger than drawn, plus
 * `near` (the camera's near plane), so nothing of it is cut open.
 */
export function stoneFloor(terrain, x, z, near = 0.5) {
  if (typeof terrain?.rocksNear !== 'function') return -Infinity;
  let top = -Infinity;
  for (const rock of terrain.rocksNear(x, z, near + 3)) {
    // Stones are drawn up to a quarter wider than the sphere physics gives them, and tilted.
    const shell = rock.radius * 1.3 + near + 0.25, dx = rock.x - x, dz = rock.z - z, d2 = dx * dx + dz * dz;
    if (d2 >= shell * shell) continue;
    const y = rock.y + Math.sqrt(shell * shell - d2);
    if (y > top) top = y;
  }
  return top;
}
