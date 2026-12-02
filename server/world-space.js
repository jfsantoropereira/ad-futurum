export const GRID = 16;
const key = (x, z) => x + ':' + z;
const boxCells = ([x0, z0, x1, z1], grid = GRID) => [x0, z0, x1, z1].map((v) => Math.floor(v / grid));
export const overlaps = (a, b) => a[0] <= b[2] && a[1] <= b[3] && a[2] >= b[0] && a[3] >= b[1];
export const bounds = (a, b, r) => [
  Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r,
  Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r,
];

export class Space {
  entries = new Map();
  cells = new Map();
  large = new Set();

  /** `grid` is the cell size in metres. */
  constructor(grid = GRID) {
    this.grid = grid;
  }

  remove(id) {
    const old = this.entries.get(id);
    if (!old) return;
    this.entries.delete(id);
    this.large.delete(id);
    for (const k of old.keys) {
      const bucket = this.cells.get(k);
      bucket.delete(id);
      if (!bucket.size) this.cells.delete(k);
    }
  }

  // `parts` lists smaller boxes that together hold the entry (a long route as
  // its legs), so a long thin entry is filed under the cells it really crosses.
  add(id, box, data, parts) {
    this.remove(id);
    const keys = [];
    this.entries.set(id, { box, data, keys });
    const seen = parts?.length > 1 ? new Set() : null;
    for (const part of parts?.length ? parts : [box]) {
      const cells = boxCells(part, this.grid);
      const [x0, z0, x1, z1] = cells;
      if (!cells.every(Number.isSafeInteger) || (x1 - x0 + 1) * (z1 - z0 + 1) > 64 || keys.length > 256) {
        for (const k of keys) {
          const bucket = this.cells.get(k);
          bucket.delete(id);
          if (!bucket.size) this.cells.delete(k);
        }
        keys.length = 0;
        this.large.add(id);
        return;
      }
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        const k = key(x, z);
        if (seen) {
          if (seen.has(k)) continue;
          seen.add(k);
        }
        let bucket = this.cells.get(k);
        if (!bucket) this.cells.set(k, bucket = new Set());
        bucket.add(id);
        keys.push(k);
      }
    }
  }

  /** Ids filed under one grid cell. */
  cell(x, z) { return this.cells.get(key(x, z)); }

  query(box, except, visit) {
    const [x0, z0, x1, z1] = boxCells(box, this.grid);
    const cells = (x1 - x0 + 1) * (z1 - z0 + 1);
    const seen = new Set();
    const test = (id) => {
      if (id === except || seen.has(id)) return false;
      seen.add(id);
      const { box: other, data } = this.entries.get(id);
      return overlaps(box, other) && visit(data);
    };
    if (cells > Math.max(1024, 4 * this.cells.size)) {
      for (const id of this.entries.keys()) if (test(id)) return true;
    } else {
      for (const id of this.large) if (test(id)) return true;
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        for (const id of this.cells.get(key(x, z)) ?? []) if (test(id)) return true;
      }
    }
    return false;
  }

  find(box, except) {
    const matches = [];
    this.query(box, except, (data) => { matches.push(data); });
    return matches;
  }

}

export class Occupancy {
  levels = Array.from({ length: 9 }, () => new Map());
  machines = 0;
  placements = 0;

  change(previous, next) {
    this.machines += Number(next?.kind === 'machine') - Number(previous?.kind === 'machine');
    this.placements += Number(next?.kind === 'placement') - Number(previous?.kind === 'placement');
    const from = previous?.state.pos, to = next?.state.pos;
    if (from?.[0] === to?.[0] && from?.[1] === to?.[1]) return;
    let size = 128;
    for (const level of this.levels) {
      const cell = (p) => p && key(Math.floor(p[0] / size), Math.floor(p[1] / size));
      const a = cell(from), b = cell(to);
      if (a === b) break;
      if (a) {
        const left = level.get(a) - 1;
        if (left) level.set(a, left);
        else level.delete(a);
      }
      if (b) level.set(b, (level.get(b) ?? 0) + 1);
      size *= 2;
    }
  }

  summary() {
    const i = this.levels.findIndex((level) => level.size <= 256);
    const cells = [...this.levels[i]].map(([k, count]) => [...k.split(':').map(Number), count]);
    cells.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return { machines: this.machines, placements: this.placements, cell_m: 128 * 2 ** i, cells };
  }
}
