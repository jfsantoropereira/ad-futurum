"""Height model the game draws at large scale: terrain.js makeField().macro.
Detail grid (Jezero CTX) inside dLim, MOLA elsewhere, Catmull-Rom, minus the
origin height and the planet's curvature. Small-scale noise is ignored on
purpose (the terrain agent is reworking it)."""
import json, os
import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..')
MARS = os.path.join(ROOT, 'client', 'public', 'mars')
R_CURV = 3389500.0


def _cubic(p0, p1, p2, p3, t):
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)))


def grid_cr(g, n, sp, x, z):
    half = (n - 1) / 2
    fx = np.clip(x / sp + half, 0, n - 1); fz = np.clip(z / sp + half, 0, n - 1)
    ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int)
    tx = fx - ix; tz = fz - iz; m = n - 1
    cols = [np.clip(ix - 1, 0, m), np.clip(ix, 0, m), np.clip(ix + 1, 0, m), np.clip(ix + 2, 0, m)]
    rows = []
    for k in range(4):
        r = np.clip(iz - 1 + k, 0, m)
        rows.append(_cubic(*(g[r, c] for c in cols), tx))
    return _cubic(*rows, tz)


class Site:
    def __init__(self, site):
        self.meta = json.load(open(os.path.join(MARS, site + '.json')))
        n = self.meta['n']
        self.mola = np.fromfile(os.path.join(MARS, site + '.bin'), dtype='<i2').astype(np.float64).reshape(n, n)
        self.detail = None
        d = self.meta.get('detail')
        if d:
            p = os.path.join(MARS, site + '-detail.bin')
            self.detail = np.fromfile(p, dtype='<i2').astype(np.float64).reshape(d['n'], d['n']) / 10
            self.dn, self.dsp = d['n'], d['spacing_m']
            self.dlim = (self.dn - 1) / 2 * self.dsp - 2 * self.dsp
        self.E0 = float(self.raw(np.array([0.0]), np.array([0.0]))[0])
        self.site = site

    def raw(self, x, z):
        x = np.asarray(x, float); z = np.asarray(z, float)
        out = grid_cr(self.mola, self.meta['n'], self.meta['spacing_m'], x, z)
        if self.detail is not None:
            inside = (np.abs(x) < self.dlim) & (np.abs(z) < self.dlim)
            if inside.any():
                out = np.where(inside, grid_cr(self.detail, self.dn, self.dsp, x, z), out)
        return out

    def h(self, x, z):
        x = np.asarray(x, float); z = np.asarray(z, float)
        return self.raw(x, z) - self.E0 - (x * x + z * z) / (2 * R_CURV)

    def ice(self, x, z):
        """1 on the ice dome (outline only, no noise), else 0."""
        ice = self.meta.get('ice')
        if not ice:
            return np.zeros_like(np.asarray(x, float))
        cx, cz = ice['centre']; radii = np.array(ice['radii'], float); nr = len(radii)
        dx = np.asarray(x) - cx; dz = np.asarray(z) - cz; r = np.hypot(dx, dz)
        k = ((np.arctan2(dx, -dz) / (2 * np.pi)) * nr + nr) % nr
        i0 = np.floor(k).astype(int); t = k - i0
        edge = radii[i0] * (1 - t) + radii[(i0 + 1) % nr] * t
        return (r < edge).astype(float), edge - r   # inside flag, distance inside (+) / outside (-)

    def window(self, cx, cz, half, step):
        xs = np.arange(cx - half, cx + half + step / 2, step)
        zs = np.arange(cz - half, cz + half + step / 2, step)
        X, Z = np.meshgrid(xs, zs)
        return xs, zs, X, Z, self.h(X, Z)


def slope_deg(H, step):
    gz, gx = np.gradient(H, step)
    return np.degrees(np.arctan(np.hypot(gx, gz)))
