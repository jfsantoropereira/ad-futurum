#!/usr/bin/env python3
"""Shaded relief with contour lines for the base maps, from the game's height
model (terrain.py). North up. Flat banded shading in the game's manner.

    python3 -I tools/base/relief.py <views.json>
views.json: [{ "site", "box": [x0, z0, x1, z1], "w", "h", "interval", "out", "ice": bool }]
"""
import json, os, sys
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from terrain import Site  # noqa: E402
from png import write_png  # noqa: E402

SITES = {}


def site(name):
    if name not in SITES:
        SITES[name] = Site(name)
    return SITES[name]


def render(v):
    s = site(v['site'])
    x0, z0, x1, z1 = v['box']
    W, H = v['w'], v['h']
    mpp = (x1 - x0) / W
    xs = x0 + (np.arange(W) + 0.5) * mpp
    zs = z0 + (np.arange(H) + 0.5) * mpp
    rows = []
    for j in range(0, H, 256):           # strips keep memory modest
        X, Z = np.meshgrid(xs, zs[j:j + 256])
        rows.append(s.h(X, Z))
    h = np.vstack(rows)
    if v.get('smooth'):
        r = int(v['smooth'])
        k = np.exp(-0.5 * (np.arange(-3 * r, 3 * r + 1) / r) ** 2); k /= k.sum()
        h = np.apply_along_axis(lambda a: np.convolve(np.pad(a, 3 * r, mode='edge'), k, 'valid'), 0, h)
        h = np.apply_along_axis(lambda a: np.convolve(np.pad(a, 3 * r, mode='edge'), k, 'valid'), 1, h)
    gz, gx = np.gradient(h, mpp)
    # light from the north-west, 40 deg up; vertical exaggeration for low relief
    ex = v.get('exaggerate', 2.0)
    n = np.dstack([-gx * ex, gz * ex, np.ones_like(h)])     # z grows south, so north is -z
    n /= np.linalg.norm(n, axis=2, keepdims=True)
    L = np.array([-0.55, 0.55, 0.63]); L /= np.linalg.norm(L)
    shade = np.clip(n @ L, 0, 1)
    flat = L[2]
    rel = shade - flat                        # 0 on flat ground
    band = np.round(rel * 10) / 10            # cel bands
    # palette: dusk ground so light labels read on a phone
    lo, mid, hi = np.array([44, 31, 27]), np.array([92, 62, 48]), np.array([150, 104, 76])
    t = np.clip(0.5 + band * 1.4, 0, 1)[..., None]
    rgb = np.where(t < 0.5, lo + (mid - lo) * (t / 0.5), mid + (hi - mid) * ((t - 0.5) / 0.5))
    # gentle tint by height so the delta reads as high ground
    hn = (h - np.percentile(h, 2)) / max(1e-6, np.percentile(h, 98) - np.percentile(h, 2))
    rgb = rgb * (0.9 + 0.18 * np.clip(hn, 0, 1)[..., None])
    if v.get('ice'):
        ins, d = s.ice(*np.meshgrid(xs, zs))
        ice = np.array([196, 214, 226]) * (0.78 + 0.35 * np.clip(rel, -0.4, 0.4)[..., None])
        a = np.clip(d / (3 * mpp) + 0.5, 0, 1)[..., None]
        rgb = rgb * (1 - a) + ice * a
    # contour lines: distance to the nearest level in pixels
    iv = v['interval']
    g = np.hypot(gx, gz) + 1e-9
    frac = np.abs(((h / iv) + 0.5) % 1 - 0.5) * iv          # metres to nearest level
    dpx = frac / g / mpp
    idx = (np.abs(((h / (iv * 5)) + 0.5) % 1 - 0.5) * iv * 5) / g / mpp
    line = np.clip(1.0 - dpx / 0.7, 0, 1) * 0.32
    line = np.maximum(line, np.clip(1.4 - idx / 0.9, 0, 1) * 0.55)
    ink = np.array([236, 214, 190])
    rgb = rgb * (1 - line[..., None]) + ink * line[..., None]
    write_png(v['out'], rgb)
    return dict(out=v['out'], hmin=float(h.min()), hmax=float(h.max()), mpp=mpp)


if __name__ == '__main__':
    views = json.load(open(sys.argv[1]))
    for v in views:
        r = render(v)
        print(json.dumps(r))
