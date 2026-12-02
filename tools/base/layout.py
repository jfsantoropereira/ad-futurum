#!/usr/bin/env python3
# SUPERSEDED for Season 0 v2 (gate-2 plan only): see layout2.mjs, works2.mjs, render2.mjs and tools/content/fleet.mjs.
"""Season 0 v2 master plan geometry, in each site's frame (origin at the site
centre, +X east, +Z south, metres). Reads /tmp/adf-r2/maps/budget-<site>.json
for counts and sizes, the real height model (terrain.py) for slopes, cut and
fill, ice and line of sight. Writes /tmp/adf-r2/maps/plan-<site>.json.

    python3 -I tools/base/layout.py
"""
import json, math, os, sys
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from terrain import Site  # noqa: E402

OUT = '/tmp/adf-r2/maps'
BERM_H = 3.0                                  # m, blast berm height (EST)
REPOSE = math.radians(35)                     # game regolith friction angle
BERM_AREA = BERM_H * BERM_H / math.tan(REPOSE)  # triangle, both faces at repose
SHIP_PITCH = 200.0                            # m between landing spots (EST)
KV = 3.0                                      # trunk voltage (EST, as config.mjs)
AL_OHM_M = 2.8e-8


def bearing_vec(b):
    r = math.radians(b)
    return np.array([math.sin(r), -math.cos(r)])   # x east, z south


class Frame:
    """Plan frame: s along the avenue (bearing), t to its right."""
    def __init__(self, origin, bearing):
        self.o = np.array(origin, float)
        self.s = bearing_vec(bearing)
        self.t = bearing_vec(bearing + 90)
        self.bearing = bearing

    def p(self, s, t):
        q = self.o + s * self.s + t * self.t
        return [round(float(q[0]), 2), round(float(q[1]), 2)]

    def rect(self, s0, s1, t0, t1):
        return [self.p(s0, t0), self.p(s1, t0), self.p(s1, t1), self.p(s0, t1)]

    def rot_y(self, heading_bearing):
        # rot_y is counter-clockwise from east seen from above: bearing = 90 - rot_y
        r = 90 - heading_bearing
        return round(((r + 180) % 360) - 180, 1)


def poly_len(pts):
    return float(sum(math.dist(a, b) for a, b in zip(pts, pts[1:])))


def in_poly(x, z, poly):
    poly = np.asarray(poly)
    inside = np.zeros_like(x, dtype=bool)
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, zi = poly[i]; xj, zj = poly[j]
        cond = ((zi > z) != (zj > z)) & (x < (xj - xi) * (z - zi) / (zj - zi + 1e-12) + xi)
        inside ^= cond
        j = i
    return inside


def blur(a, r):
    if r <= 0:
        return a
    k = np.exp(-0.5 * (np.arange(-3 * r, 3 * r + 1) / r) ** 2); k /= k.sum()
    a = np.apply_along_axis(lambda v: np.convolve(np.pad(v, 3 * r, mode='edge'), k, 'valid'), 0, a)
    return np.apply_along_axis(lambda v: np.convolve(np.pad(v, 3 * r, mode='edge'), k, 'valid'), 1, a)


class Ground:
    """Smoothed height model for grading sums. Korolev's MOLA grid carries
    track stripes, so it is smoothed harder."""
    def __init__(self, site, cx, cz, half, step, smooth):
        self.site = Site(site)
        xs = np.arange(cx - half, cx + half + step / 2, step)
        zs = np.arange(cz - half, cz + half + step / 2, step)
        self.xs, self.zs = xs, zs
        X, Z = np.meshgrid(xs, zs)
        self.X, self.Z = X, Z
        self.H = blur(self.site.h(X, Z), smooth)
        self.step = step
        gz, gx = np.gradient(self.H, step)
        self.S = np.degrees(np.arctan(np.hypot(gx, gz)))

    def at(self, x, z, A=None):
        A = self.H if A is None else A
        fx = (np.asarray(x) - self.xs[0]) / self.step; fz = (np.asarray(z) - self.zs[0]) / self.step
        i = np.clip(np.round(fx).astype(int), 0, len(self.xs) - 1); j = np.clip(np.round(fz).astype(int), 0, len(self.zs) - 1)
        return A[j, i]

    def slope(self, x, z):
        return self.at(x, z, self.S)

    def level(self, poly, max_grade=0.05, tol=0.25):
        """Cut and fill (m3) to bring a polygon within tol of a plane of at
        most max_grade (machines and plant tolerate 5%; ground within 25 cm is left)."""
        m = in_poly(self.X, self.Z, poly)
        if not m.any():
            return dict(cut=0.0, fill=0.0, area=0.0, grade=0.0, mean_slope=0.0)
        x, z, h = self.X[m], self.Z[m], self.H[m]
        A = np.c_[x - x.mean(), z - z.mean(), np.ones_like(x)]
        (gx, gz, c), *_ = np.linalg.lstsq(A, h, rcond=None)
        g = math.hypot(gx, gz)
        if g > max_grade:
            gx, gz = gx * max_grade / g, gz * max_grade / g
        plane = gx * (x - x.mean()) + gz * (z - z.mean())
        c = np.median(h - plane)          # balance cut and fill roughly
        d = h - (plane + c)
        cell = self.step ** 2
        cut, fill = np.clip(d - tol, 0, None), np.clip(-d - tol, 0, None)
        return dict(cut=float(cut.sum() * cell), fill=float(fill.sum() * cell), area=float(m.sum() * cell), tol=tol,
                    grade=float(min(g, max_grade)), mean_slope=float(self.S[m].mean()))

    def road(self, pts, width):
        """Earthwork for a road: cross-fall removed by cut-to-fill, ~ w^2 * s / 8 per metre."""
        vol, L, worst = 0.0, 0.0, 0.0
        for a, b in zip(pts, pts[1:]):
            a, b = np.array(a, float), np.array(b, float)
            n = max(2, int(math.dist(a, b) / 10))
            d = (b - a) / np.linalg.norm(b - a); nrm = np.array([-d[1], d[0]])
            for k in range(n):
                q = a + (b - a) * (k + 0.5) / n
                hl = float(self.at(*(q + nrm * width / 2))); hr = float(self.at(*(q - nrm * width / 2)))
                cross = abs(hl - hr) / width
                seg = math.dist(a, b) / n
                vol += width * width * cross / 8 * seg
                worst = max(worst, float(self.slope(*q)))
            L += math.dist(a, b)
        return dict(volume=vol, length=L, area=L * width, worst_slope=worst)

    def los_blocked(self, a, b, ha=3.0, hb=3.0, n=200):
        """True if terrain hides b from a (eye ha m and target hb m above ground)."""
        a, b = np.array(a, float), np.array(b, float)
        ya = float(self.site.h(*a)) + ha; yb = float(self.site.h(*b)) + hb
        for k in range(1, n):
            f = k / n; q = a + (b - a) * f
            if float(self.site.h(*q)) > ya + (yb - ya) * f + 0.5:
                return True
        return False


def cable(cid, pts, power_W, kV=KV, max_loss=0.03, note=''):
    """Two-conductor aluminium DC cable sized for at most max_loss at power_W."""
    L = poly_len([p for p in pts if isinstance(p, list)])
    I = power_W / (kV * 1000)
    # loss = I^2 * rho * 2L / A  ->  A per conductor
    A = I * I * AL_OHM_M * 2 * L / (max_loss * power_W) if power_W > 0 else 25e-6
    A_mm2 = max(25.0, math.ceil(A * 1e6 / 5) * 5)
    total = 2 * A_mm2
    width = max(0.02, 2 * math.sqrt(total / 1e6 / math.pi) + 0.004)
    loss = I * I * AL_OHM_M * 2 * L / (A_mm2 / 1e6) if power_W > 0 else 0
    return {
        'id': cid, 'type': 'cable', 'width_m': round(width, 3), 'points': pts,
        'conductor': {'material': 'aluminum', 'area_mm2': total},
        'rated_W': round(power_W), 'kV': kV, 'loss_W': round(loss), 'length_m': round(L, 1),
        'mass_kg': round(L * total / 1e6 * 2700, 1), 'note': note,
    }


def road(rid, pts, width, note=''):
    return {'id': rid, 'type': 'road', 'width_m': width, 'points': pts, 'length_m': round(poly_len(pts), 1), 'note': note}


class Plan:
    def __init__(self, site, budget):
        self.site = site
        self.b = budget
        self.cat = budget['catalog']
        self.man = budget['manifest']
        self.placements = []
        self.links = []
        self.districts = []
        self.keys = {}

    def place(self, key, design, pos, rot_y, name=None, district=None, **extra):
        k = key
        n = self.keys.get(key, 0) + 1
        self.keys[key] = n
        if n > 1 or key in ('ship', 'pad', 'array', 'reactor', 'lamp', 'beacon', 'battery', 'dc', 'vehicle'):
            k = f'{key}-{n}'
        item = {'key': k, 'file': self.cat[design]['file'], 'pos': pos, 'rot_y': rot_y}
        if name:
            item['name'] = name
        if district:
            item['district'] = district
        item.update(extra)
        self.placements.append(item)
        return k

    def district(self, did, label, poly, purpose, **extra):
        d = {'id': did, 'label': label, 'polygon': poly, 'purpose': purpose}
        d.update(extra)
        self.districts.append(d)
        return d

    def grid(self, F, design, n, s0, s1, t0, t1, gap_s, gap_t, heading, district, key, name=None, size=None, along=True):
        """Lay n copies in rows inside the (s, t) box. Footprint from the design
        size, turned so its +X points along `heading` (bearing)."""
        sx, _, sz = size or self.cat[design]['size']
        rel = (heading - F.bearing) % 180
        fs, ft = (sx, sz) if rel < 45 or rel > 135 else (sz, sx)
        ps, pt = fs + gap_s, ft + gap_t
        ncols = max(1, int((s1 - s0 + gap_s) // ps))
        out = []
        for i in range(n):
            c, r = i % ncols, i // ncols
            s = s0 + fs / 2 + c * ps
            t = t0 + ft / 2 + r * pt
            if t + ft / 2 > t1 + 1e-6:
                raise RuntimeError(f'{design} x{n} does not fit {district} ({ncols} per row)')
            nm = f'{name} {i + 1}' if name else None
            out.append(self.place(key, design, F.p(s, t), F.rot_y(heading), nm, district))
        return out


# ----------------------------------------------------------------------------- shared district builder

def build_core(P, F, G, spec):
    """Avenue, six blocks, plaza and gate. spec gives block order and depth."""
    half_len, av_w, depth, street = spec['half_len'], 30.0, spec['depth'], 30.0
    bw = (2 * half_len - 2 * street - 2 * 20) / 3     # three blocks per side
    s_edges = []
    s = -half_len + 20
    for i in range(3):
        s_edges.append((s, s + bw)); s += bw + street
    t_in, t_out = av_w / 2 + 20, av_w / 2 + 20 + depth
    blocks = {}
    for side, sign in (('left', -1), ('right', 1)):
        for i, (a, b) in enumerate(s_edges):
            did = spec[side][i]
            t0, t1 = (sign * t_in, sign * t_out) if sign > 0 else (sign * t_out, sign * t_in)
            blocks[did] = dict(s0=a, s1=b, t0=t0, t1=t1, side=side)
    P.road_core = road('avenue', [F.p(-half_len - 40, 0), F.p(half_len, 0)], av_w,
                       'central avenue: two 12 m lanes and a 6 m median that carries the cable trench and lamps')
    P.links.append(P.road_core)
    # cross streets
    for i, (a, b) in enumerate(s_edges[:-1]):
        sm = b + street / 2
        P.links.append(road(f'street-{i + 1}', [F.p(sm, -t_out), F.p(sm, t_out)], 20, 'cross street; 30 m between blocks (fire and blast separation, EST)'))
    # service lanes along the back of each side
    P.links.append(road('lane-left', [F.p(-half_len + 20, -t_out - 10), F.p(half_len - 20, -t_out - 10)], 10, 'rear service lane'))
    P.links.append(road('lane-right', [F.p(-half_len + 20, t_out + 10), F.p(half_len - 20, t_out + 10)], 10, 'rear service lane'))
    P.blocks = blocks
    P.core = dict(half_len=half_len, t_out=t_out + 20, av_w=av_w)
    return blocks


def fill_blocks(P, F, G, labels, purposes):
    """Place the core equipment. Block ids are the district ids."""
    B = P.blocks
    m = P.man
    head_along = F.bearing
    face_av = {'left': (F.bearing + 90) % 360, 'right': (F.bearing - 90) % 360}

    def box(did, inset=10):
        b = B[did]
        return b['s0'] + inset, b['s1'] - inset, b['t0'] + inset, b['t1'] - inset

    for did, b in B.items():
        poly = F.rect(b['s0'], b['s1'], b['t0'], b['t1'])
        P.district(did, labels[did], poly, purposes[did], grading=G.level(poly))

    # INDUSTRY: plants in a row facing the avenue, feed bins behind them, hub at the corner
    s0, s1, t0, t1 = box('industry')
    side = B['industry']['side']
    sgn = -1 if side == 'left' else 1
    tA = t1 - 12 if sgn < 0 else t0 + 12        # row nearest the avenue
    near = (lambda t: t)
    plants = [('regolith-plant', m.get('regolith-plant', 0), 'Regolith plant'), ('propellant-plant', m.get('propellant-plant', 0), 'Propellant plant')]
    s = s0 + 12
    for design, n, nm in plants:
        for i in range(n):
            sx = P.cat[design]['size'][0]
            P.place('plant', design, F.p(s + sx / 2, tA - sgn * 0), F.rot_y(head_along), f'{nm} {i + 1}', 'industry')
            if design == 'regolith-plant':
                P.place('bin', 'feed-bin', F.p(s + sx / 2, tA - sgn * 40), F.rot_y(head_along), f'Feed bin {i + 1}', 'industry')
            s += sx + 25
    P.place('hub-industry', 'power-hub', F.p(s1 - 8, tA), F.rot_y(head_along), 'Hub industry', 'industry')

    # STORAGE: oxygen and methane tanks 40 m apart (EST separation), stockpile pads behind
    s0, s1, t0, t1 = box('storage')
    tA = (t1 - 25) if B['storage']['side'] == 'left' else (t0 + 25)
    k = 0
    for design, nm in (('tank-oxygen', 'Oxygen tank'), ('tank-methane', 'Methane tanks')):
        for i in range(m.get(design, 0)):
            P.place('tank', design, F.p(s0 + 20 + k * 45, tA), F.rot_y(head_along), f'{nm} {i + 1}', 'storage')
            k += 1
    # stockpile pads (graded, walled with sintered blocks later): drawn, not cargo
    tS = (t0 + 45) if B['storage']['side'] == 'left' else (t1 - 45)
    P.stockpiles = [dict(id=f'stockpile-{i + 1}', polygon=F.rect(s0 + 10 + i * 70, s0 + 70 + i * 70, tS - 25, tS + 25),
                         purpose=['screened regolith', 'sinter feed', 'spoil for berms'][i]) for i in range(3)]

    # COMPUTE: data centres in two rows, 12 m apart, hub at the end
    s0, s1, t0, t1 = box('compute')
    P.grid(F, 'data-centre', m.get('data-centre', 0), s0 + 10, s1, t0 + 15, t1, 14, 20, face_av[B['compute']['side']], 'compute', 'dc', 'Data centre')
    P.place('hub-compute', 'power-hub', F.p(s1 - 8, (t0 + t1) / 2), F.rot_y(head_along), 'Hub compute', 'compute')

    # POWER: battery banks in rows, main hub
    s0, s1, t0, t1 = box('power')
    P.place('hub-main', 'power-hub', F.p(s0 + 10, (t0 + t1) / 2), F.rot_y(head_along), 'Main hub', 'power')
    P.place('hub-solar', 'power-hub', F.p(s1 - 8, (t0 + t1) / 2), F.rot_y(head_along), 'Hub solar', 'power')
    P.grid(F, 'battery-bank', m.get('battery-bank', 0), s0 + 30, s1 - 20, t0 + 10, t1, 6, 10, head_along, 'power', 'battery', 'Battery bank')

    # VEHICLES: two depots on the avenue side, parking rows behind
    s0, s1, t0, t1 = box('vehicles')
    side = B['vehicles']['side']
    tD = (t1 - 10) if side == 'left' else (t0 + 10)
    for i in range(m.get('depot', 0)):
        P.place('depot', 'depot', F.p(s0 + 20 + i * 40 + 15, tD), F.rot_y(head_along), f'Depot {i + 1}', 'vehicles')
    P.place('hub-vehicles', 'power-hub', F.p(s1 - 8, tD), F.rot_y(head_along), 'Hub vehicles', 'vehicles')
    vt0, vt1 = ((t0, tD - 25) if side == 'left' else (tD + 25, t1))
    fleet = [('carrier', 'Carrier'), ('handler', 'Handler'), ('grader', 'Grader'), ('paver', 'Paver'), ('excavator', 'Badger'), ('hauler', 'Mule'),
             ('cable-layer', 'Cable layer'), ('pathfinder-rover', 'Mole'), ('scout', 'Swift')]
    slots = []
    for design, nm in fleet:
        slots += [(design, nm, i) for i in range(m.get(design, 0))]
    ncols = int((s1 - s0 - 10) // 11)
    for i, (design, nm, j) in enumerate(slots):
        c, r = i % ncols, i // ncols
        t = (vt1 - 6 - r * 12) if side == 'left' else (vt0 + 6 + r * 12)
        P.place('vehicle', design, F.p(s0 + 10 + c * 11, t), F.rot_y((F.bearing + 90) % 360 if side == 'right' else (F.bearing - 90) % 360),
                f'{nm} {j + 1}', 'vehicles', home=True)

    # CARGO YARD: pallet laydown grid (drawn), cable reels
    s0, s1, t0, t1 = box('cargo')
    P.pallet_yard = dict(id='pallet-yard', polygon=F.rect(s0, s1, t0, t1), slots=int(((s1 - s0) // 12) * ((t1 - t0) // 12)),
                         purpose='laydown for unloaded pallets: 10 m discs on a 12 m grid')
    P.grid(F, 'cable-reel', m.get('cable-reel', 0), s0 + 5, s1, t0 + 5, t1, 6, 6, head_along, 'cargo', 'reel', 'Cable reel')

    # lamps along the avenue median
    n = m.get('lamp-post', 0)
    L = 2 * P.core['half_len']
    for i in range(n):
        s = -P.core['half_len'] + (i // 2 + 0.5) * L / math.ceil(n / 2)
        t = -3 if i % 2 == 0 else 3
        P.place('lamp', 'lamp-post', F.p(s, t), F.rot_y(F.bearing), None, 'avenue')


def solar_field(P, Fs, G, n, s0, t0, cols, label='SOLAR'):
    """Fold arrays face south (rot_y 0) on a 6 m x 35 m pitch, in blocks of 10
    columns with 10 m lanes. Fs is a frame aligned east-west."""
    pitch_x, pitch_z, lane = 6.0, 35.0, 10.0
    sx, _, sz = P.cat['fold-array']['size']
    pts = []
    for i in range(n):
        c, r = i % cols, i // cols
        x = s0 + c * pitch_x + (c // 10) * lane + sx / 2
        z = t0 + r * pitch_z + sz / 2
        pts.append(Fs.p(x, z))
    for i, p in enumerate(pts):
        P.place('array', 'fold-array', p, 0, None, 'solar')
    xs = [p[0] for p in pts]; zs = [p[1] for p in pts]
    x0, x1, z0, z1 = min(xs) - sx / 2 - 5, max(xs) + sx / 2 + 5, min(zs) - sz / 2 - 5, max(zs) + sz / 2 + 5
    poly = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]
    rated = n * P.cat['fold-array']['perf']['solar_W']
    P.district('solar', label, poly, f'{n} Fold arrays, {rated / 1e6:.1f} MW at clear noon; rows face the equator, 6 m x 35 m pitch',
               grading=G.level(poly, 0.10, 0.5))
    return poly


def reactor_field(P, G, n, candidates, avoid, min_sep=210.0, base_pt=None):
    """Pick n reactor sites from candidates (ordered by preference), at least
    min_sep apart, clear of `avoid` circles, preferring terrain-shielded spots."""
    chosen = []
    for c in candidates:
        if len(chosen) == n:
            break
        if any(math.dist(c, q) < min_sep for q in chosen):
            continue
        if any(math.dist(c, q) < r for q, r in avoid):
            continue
        chosen.append(c)
    if len(chosen) < n:
        raise RuntimeError(f'only {len(chosen)} reactor sites')
    ko = P.cat['reactor-unit']['perf']['reactor_keep_out_radius_m']
    out = []
    for i, c in enumerate(chosen):
        shielded = G.los_blocked(base_pt, c) if base_pt is not None else None
        k = P.place('reactor', 'reactor-unit', [round(c[0], 1), round(c[1], 1)], 0, f'Reactor {i + 1}', 'reactors',
                    keep_out_m=ko, shielded_from_core=shielded)
        out.append(dict(key=k, pos=[round(c[0], 1), round(c[1], 1)], keep_out_m=ko, shielded_from_core=shielded,
                        pit=dict(diameter_m=8, depth_m=3, volume_m3=round(math.pi * 16 * 3, 1))))
    return out


def reactor_grid(P, G, n, cols, pitch, bearing, centres, ok, base_pt, gate):
    """Reactors on a regular grid (cols along `bearing`, rows across), pitch
    apart. Picks the centre where every unit passes `ok`, most are hidden from
    the core by terrain, and the trunk to the gate is shortest."""
    rows = math.ceil(n / cols)
    best = None
    for c in centres:
        F = Frame(c, bearing)
        pts = [F.p((i - (cols - 1) / 2) * pitch, (j - (rows - 1) / 2) * pitch) for j in range(rows) for i in range(cols)][:n]
        if not all(ok(q) for q in pts):
            continue
        hidden = sum(1 for q in pts if G.los_blocked(base_pt, q))
        score = (hidden, -math.dist(c, gate))
        if best is None or score > best[0]:
            best = (score, pts, c)
    if best is None:
        raise RuntimeError('no reactor grid fits')
    ko = P.cat['reactor-unit']['perf']['reactor_keep_out_radius_m']
    out = []
    for i, q in enumerate(best[1]):
        sh = G.los_blocked(base_pt, q)
        k = P.place('reactor', 'reactor-unit', q, 0, f'Reactor {i + 1}', 'reactors', keep_out_m=ko, shielded_from_core=sh)
        out.append(dict(key=k, pos=q, keep_out_m=ko, shielded_from_core=sh, pit=dict(diameter_m=8, depth_m=3, volume_m3=round(math.pi * 16 * 3, 1))))
    return out, best[2]


def landing_zone(P, G, origin, bearing, across, rows, s0_ships, fleet_total, ok, near_berm=True):
    """Spots on a SHIP_PITCH grid starting at `origin` (near edge centre),
    `across` per row, rows along `bearing`. Season 0 ships take the first
    s0_ships valid spots; the next spots are the fleet field."""
    F = Frame(origin, bearing)
    spots = []
    for r in range(rows):
        for c in range(across):
            t = (c - (across - 1) / 2) * SHIP_PITCH
            s = 100 + r * SHIP_PITCH
            q = F.p(s, t)
            spots.append(dict(s=s, t=t, pos=q, valid=bool(ok(q))))
    valid = [sp for sp in spots if sp['valid']]
    if len(valid) < s0_ships + fleet_total:
        raise RuntimeError(f'landing zone has {len(valid)} valid spots')
    ships, fleet = valid[:s0_ships], valid[s0_ships:s0_ships + fleet_total]
    names = ['Aurora', 'Borealis', 'Calypso', 'Dido', 'Erebus', 'Fram', 'Gjoa', 'Maud', 'Nimrod', 'Terra Nova',
             'Endurance', 'Discovery', 'Quest', 'Belgica', 'Pourquoi-Pas', 'Vega', 'Polarstern', 'Kainan Maru', 'Astrolabe', 'Zelee']
    for i, sp in enumerate(ships):
        P.place('ship', 'starship', sp['pos'], F.rot_y((bearing + 180) % 360), names[i], 'landing',
                note='landed on bare ground, unloaded through the door; stays as a depot')
    s_last = max(sp['s'] for sp in ships)
    s_end = max(sp['s'] for sp in fleet)
    half = (across - 1) / 2 * SHIP_PITCH + 100
    zone = F.rect(0, s_last + 100, -half, half)
    field = F.rect(s_last + 100, s_end + 100, -half, half)
    # Blast berms on the sides facing the base and the reactors: the near edge
    # (with a staggered gap for the road) and both flanks of the Season 0 zone.
    berms = []
    g = 40
    berms.append(dict(id='berm-near-l', points=[F.p(-20, -half - 20), F.p(-20, -g)]))
    berms.append(dict(id='berm-near-r', points=[F.p(-20, g), F.p(-20, half + 20)]))
    berms.append(dict(id='berm-gate', points=[F.p(-60, -g - 30), F.p(-60, g + 30)]))
    berms.append(dict(id='berm-flank-l', points=[F.p(-20, -half - 20), F.p(s_last + 100, -half - 20)]))
    berms.append(dict(id='berm-flank-r', points=[F.p(-20, half + 20), F.p(s_last + 100, half + 20)]))
    for b in berms:
        b['height_m'] = BERM_H
        b['base_m'] = round(2 * BERM_H / math.tan(REPOSE), 2)
        b['length_m'] = round(poly_len(b['points']), 1)
        b['volume_m3'] = round(b['length_m'] * BERM_AREA, 0)
    # beacons: four zone corners, four along the approach, one per Season 0 spot is the ship itself
    corners = F.rect(0, s_last + 100, -half, half)
    k = 0
    for q in corners:
        P.place('beacon', 'beacon', q, 0, f'Beacon {k + 1}', 'landing'); k += 1
    return F, dict(ships=[sp['pos'] for sp in ships], fleet_spots=[sp['pos'] for sp in fleet], zone=zone, fleet_field=field,
                   berms=berms, pitch_m=SHIP_PITCH, bearing=bearing, beacons_used=k, near_edge=F.p(-20, 0))


def pad_row(P, F_lz, lz, n_pads, beacons_left):
    """Sintered pads on the first fleet spots (built by the pavers)."""
    pads = []
    for i, q in enumerate(lz['fleet_spots'][:n_pads]):
        k = P.place('pad', 'landing-pad', q, 0, f'Pad {i + 1}', 'landing', built_by='pavers', sintered=True)
        pads.append(dict(key=k, pos=q))
    for i, q in enumerate(lz['fleet_spots'][:min(beacons_left, len(lz['fleet_spots']))]):
        P.place('beacon', 'beacon', [round(q[0] + 25, 1), round(q[1] + 25, 1)], 0, None, 'landing')
    return pads


def finish(P, extra, G=None):
    if G is not None:
        for l in P.links:
            if l['type'] == 'road':
                pts = [q for q in l['points'] if isinstance(q, list)]
                l['earthwork'] = {k: round(v, 1) for k, v in G.road(pts, l['width_m']).items()}
    plan = dict(
        format='adf-site-plan/1', site=P.site,
        frame='site frame: origin at site centre, +X east, +Z south, metres; rot_y CCW from east seen from above',
        placements=P.placements, links=P.links, districts=P.districts, **extra)
    with open(os.path.join(OUT, f'plan-{P.site}.json'), 'w') as f:
        json.dump(plan, f, indent=1)
    return plan


# ----------------------------------------------------------------------------- Jezero

def jezero():
    b = json.load(open(os.path.join(OUT, 'budget-jezero.json')))
    P = Plan('jezero', b)
    G = Ground('jezero', 600, -2600, 4200, 10, 1)
    # Avenue due east from the foot of the delta front, the delta lobe to the north.
    F = Frame((-650, -1300), 90)
    spec = dict(half_len=460, depth=160, left=['industry', 'storage', 'compute'], right=['cargo', 'vehicles', 'power'])
    build_core(P, F, G, spec)
    labels = dict(industry='INDUSTRY', storage='STORAGE', compute='COMPUTE', cargo='CARGO YARD', vehicles='VEHICLES', power='POWER')
    purposes = dict(
        industry='regolith plants (water from delta clays), propellant plants, feed bins; downwind of the core, next to the quarry',
        storage='oxygen and methane tanks 45 m apart, stockpiles of screened regolith and sinter feed',
        compute='data centres; clean side of the core, upwind of the quarry',
        cargo='pallet laydown and cable reels; first stop for the carriers from the ships',
        vehicles='two depots with charging bays; parking for the founder fleet',
        power='battery banks and the main hub; the reactor trunk and the solar field land here')
    fill_blocks(P, F, G, labels, purposes)
    gate = F.p(460, 0)
    west_end = F.p(-560, 0)
    # Plaza at the west end, facing the delta front.
    P.district('plaza', 'PLAZA', F.rect(-540, -480, -40, 40), 'turning circle at the foot of the delta front; the avenue looks at the scarp')

    # Solar field south-east, upwind of the quarry and the landing zone (day winds from the SE, MEDA).
    Fs = Frame((0, 0), 90)     # east-aligned, t = south
    pb = P.blocks['power']
    sx0 = F.p(pb['s0'], 0)[0] - 40
    sz0 = F.p(0, pb['t1'])[1] + 40
    solar_poly = solar_field(P, Fs, G, P.man['fold-array'], sx0, sz0, 50)

    # Quarry in the toe of the delta lobe, north of INDUSTRY.
    ib = P.blocks['industry']
    qc = F.p((ib['s0'] + ib['s1']) / 2, ib['t0'] - 330)
    quarry = dict(id='quarry', label='QUARRY', polygon=[[qc[0] - 60, qc[1] - 40], [qc[0] + 60, qc[1] - 40], [qc[0] + 60, qc[1] + 40], [qc[0] - 60, qc[1] + 40]],
                  purpose='cut into the toe of the delta: clay-bearing delta sediments for the water plants')
    P.links.append(road('quarry-road', [F.p((ib['s0'] + ib['s1']) / 2, ib['t0'] - 10), [qc[0], qc[1] + 45]], 10, 'haul road, quarry to the feed bins'))

    # Landing zone: north-east, crosswind to both day (SE) and night (W-NW) winds.
    G30 = Ground('jezero', 600, -2600, 4200, 10, 3)      # landing spots are judged at ~30 m scale
    def lz_ok(q):
        return float(G30.slope(*q)) < 3.0
    lz_bearing = 40.0
    core_pts = [p for d in P.districts for p in d['polygon']]
    for D in range(800, 3000, 20):
        o = (np.array(gate) + D * bearing_vec(lz_bearing)).tolist()
        Ftest = Frame(o, lz_bearing)
        near = [Ftest.p(100, (c - 3.5) * SHIP_PITCH) for c in range(8)]
        dmin = min(math.dist(a, q) for a in near for q in core_pts)
        if dmin >= 1500:
            break
    P_lz_origin = o
    F_lz, lz = landing_zone(P, G, P_lz_origin, lz_bearing, 8, 20, 20, 100, lz_ok)
    lz['min_distance_to_core_m'] = round(min(math.dist(a, q) for a in lz['ships'] for q in core_pts), 0)
    P.links.append(road('lz-road', [gate, F.p(500, 0), lz['near_edge']], 14,
                        'landing zone road: carriers with pallets both ways, 14 m'))

    # Reactors north of the delta lobe: the lobe hides them from the core.
    base_pt = F.p(0, 0)
    def rx_ok(q):
        return (float(G30.slope(*q)) < 4 and min(math.dist(q, c) for c in core_pts) >= 1500
                and min(math.dist(q, s_) for s_ in lz['ships']) >= 1500 and min(math.dist(q, s_) for s_ in lz['fleet_spots']) >= 1000)
    centres = [(float(x), float(z)) for x in np.arange(-1800, 1000, 50) for z in np.arange(-5200, -2800, 50)]
    reactors, _ = reactor_grid(P, G, P.man['reactor-unit'], 5, 250, 0, centres, rx_ok, base_pt, gate)
    rx = np.array([r['pos'] for r in reactors]); rc = rx.mean(axis=0).tolist()
    rhub = [round(rc[0], 1), round(rc[1] + 0, 1)]
    P.place('hub-reactors', 'power-hub', [round(rhub[0], 1), round(rhub[1], 1)], 0, 'Hub reactors', 'reactors')
    P.district('reactors', 'REACTORS', [[min(rx[:, 0]) - 230, min(rx[:, 1]) - 230], [max(rx[:, 0]) + 230, min(rx[:, 1]) - 230],
                                        [max(rx[:, 0]) + 230, max(rx[:, 1]) + 230], [min(rx[:, 0]) - 230, max(rx[:, 1]) + 230]],
               f"{len(reactors)} x 40 kWe in pits with regolith berms; 200 m keep-out each; north of the delta lobe, which hides them from the core")
    # Service road and trunk: from the gate north, east of the lobe tip.
    via = [round(gate[0] + 60, 1), round(rhub[1] + 700, 1)]
    rroute = [gate, [gate[0] + 60, gate[1] - 100], via, rhub]
    P.links.append(road('reactor-road', rroute, 6, 'service road to the reactor field'))
    # in-field: star of short feeders from the hub
    for r in reactors:
        P.links.append(cable(f"feed-{r['key']}", [{'placement': r['key']}, {'placement': 'hub-reactors'}], 40000, KV, 0.01, 'reactor to field hub'))
    nrx = P.man['reactor-unit'] * 40000
    P.links.append(cable('trunk-reactors', [{'placement': 'hub-reactors'}, rhub, via, [gate[0] + 60, gate[1] - 100], gate, F.p(P.blocks['power']['s0'] + 10, 0), {'placement': 'hub-main'}], nrx, KV, 0.03,
                         'reactor trunk in its own trench along the service road'))
    # solar to power
    solar_W = P.man['fold-array'] * P.cat['fold-array']['perf']['solar_W']
    P.links.append(cable('trunk-solar', [{'placement': 'hub-solar'}, [solar_poly[0][0] + 150, solar_poly[0][1]]], solar_W * 0.92, KV, 0.01, 'solar field collector to the solar hub'))
    district_cables(P, F)
    # landing zone power for the pavers
    paver_W = P.man['paver'] * 250000
    P.links.append(cable('trunk-lz', [{'placement': 'hub-main'}, F.p(P.blocks['power']['s0'] + 10, 0), gate, F.p(500, 0), lz['near_edge']], paver_W, KV, 0.05,
                         'paver supply to the landing zone switch; buried beside the road'))
    P.place('hub-lz', 'power-hub', [round(lz['near_edge'][0] - 30, 1), round(lz['near_edge'][1] + 30, 1)], 0, 'Hub landing zone', 'landing')

    lz_extra(P, G, F_lz, lz)
    fleet_poly = lz['fleet_field']
    P.district('landing', 'LANDING ZONE', lz['zone'], '20 Season 0 cargo ships on a 200 m grid, blast berms on the sides facing the base and reactors')
    P.district('fleet', 'FLEET FIELD', fleet_poly, '100 spots reserved for the first player fleet; sintered pads grow here from the near edge')
    return finish(P, dict(
        concept=['Avenue runs due east from the foot of the delta front; the delta lobe closes the north side and hides the reactors.',
                 'Industry and quarry sit downwind (west) by the delta; compute, power and the solar field sit upwind (east and south-east).',
                 'Ships and the fleet field lie 1.5 km north-east, crosswind to both the day and the night winds, behind blast berms.'],
        axis=dict(origin=F.p(0, 0), bearing_deg=90, length_m=2 * P.core['half_len']),
        wind=dict(day_from_deg=135, night_from_deg=290, source='Perseverance MEDA: daytime upslope winds from the SE, night winds from the W-NW (EST)'),
        landing_zone=lz, reactors=reactors, quarry=quarry, stockpiles=P.stockpiles, pallet_yard=P.pallet_yard,
        gate=gate, old_base=[0, 0], view=dict(core_centre=F.p(0, 60), core_half=760)), G)


def district_cables(P, F):
    """Feeders from the main hub to each district hub, along the median."""
    B = P.blocks
    loads = {
        'industry': ('hub-industry', P.man.get('regolith-plant', 0) * 65581 + P.man.get('propellant-plant', 0) * 95581),
        'compute': ('hub-compute', P.man.get('data-centre', 0) * 56246),
        'vehicles': ('hub-vehicles', P.man.get('depot', 0) * 4 * 100000),
    }
    main_s = B['power']['s0'] + 10
    for did, (hub, W) in loads.items():
        b = B[did]
        sm = (b['s0'] + b['s1']) / 2
        P.links.append(cable(f'feed-{did}', [{'placement': 'hub-main'}, F.p(main_s, 0), F.p(b['s1'] - 8, 0), {'placement': hub}], W * 1.1, KV, 0.02, f'district feeder, {did}'))


def lz_extra(P, G, F_lz, lz):
    core_pts = [p for d in P.districts if d['id'] not in ('landing', 'fleet', 'reactors') for p in d['polygon']]
    pair = min(((a, q) for a in lz['ships'] for q in core_pts), key=lambda aq: math.dist(*aq))
    lz['closest_pair'] = [pair[1], pair[0]]
    lz['min_distance_to_core_m'] = round(math.dist(*pair))
    m = P.man
    n_beacons = m.get('beacon', 0) - lz['beacons_used']
    # pads: placement for the plan's planned count (works.mjs decides what is done by launch)
    lz['pads_planned'] = 12
    lz['pads'] = pad_row(P, F_lz, lz, lz['pads_planned'], n_beacons)
    lz['berm_volume_m3'] = round(sum(bm['volume_m3'] for bm in lz['berms']), 0)
    lz['ship_grading'] = dict(area_m2_each=60 * 60, note='each landed ship: a 60 m apron graded round its legs for the unloading crane and carriers')


# ----------------------------------------------------------------------------- Korolev

def korolev():
    b = json.load(open(os.path.join(OUT, 'budget-korolev.json')))
    P = Plan('korolev', b)
    G = Ground('korolev', -1000, 1000, 9000, 25, 8)
    site = G.site
    # Avenue along the moat floor (bearing 62), the ice scarp to the north-west.
    u = bearing_vec(62); v = bearing_vec(152)
    C = (1600 * u + 450 * v).tolist()
    F = Frame(C, 62)
    spec = dict(half_len=460, depth=160, left=['industry', 'storage', 'compute'], right=['cargo', 'vehicles', 'power'])
    build_core(P, F, G, spec)
    labels = dict(industry='INDUSTRY', storage='STORAGE', compute='COMPUTE', cargo='CARGO YARD', vehicles='VEHICLES', power='POWER')
    purposes = dict(
        industry='water plant (ice-cemented ground), propellant plants, feed bin; next to the quarry at the foot of the ice',
        storage='oxygen and methane tanks 45 m apart, stockpiles',
        compute='data centres; the cold makes cooling free',
        cargo='pallet laydown and cable reels',
        vehicles='two heated depots with charging bays',
        power='battery banks and the main hub; reactor and solar trunks land here')
    fill_blocks(P, F, G, labels, purposes)
    gate_ne = F.p(460, 0)
    gate_sw = F.p(-500, 0)

    def ice_dist(q):
        ins, d = site.ice(np.array([q[0]]), np.array([q[1]]))
        return float(-d[0])     # metres outside the ice (negative: on the ice)

    # Solar field beyond the north-east end, on the moat floor (upwind of everything).
    Fs = Frame((0, 0), 90)
    ne = F.p(640, -230)
    solar_poly = solar_field(P, Fs, G, P.man['fold-array'], ne[0], ne[1] - 120, 40)

    # Quarry: ice-cemented ground 150+ m from the toe, north-west of INDUSTRY.
    ib = P.blocks['industry']
    for tq in range(-300, -1200, -20):
        qc = F.p((ib['s0'] + ib['s1']) / 2, tq)
        if ice_dist(qc) < 220:
            qc = F.p((ib['s0'] + ib['s1']) / 2, tq + 20)
            break
    quarry = dict(id='quarry', label='QUARRY', polygon=[[qc[0] - 50, qc[1] - 35], [qc[0] + 50, qc[1] - 35], [qc[0] + 50, qc[1] + 35], [qc[0] - 50, qc[1] + 35]],
                  ice_distance_m=round(ice_dist(qc)), purpose='ice-cemented ground of the moat floor, 150 m or more from the ice toe; feeds the water plant')
    P.links.append(road('quarry-road', [F.p((ib['s0'] + ib['s1']) / 2, ib['t0'] - 10), qc], 10, 'haul road, quarry to the feed bin'))

    # Landing zone down the moat to the south-west (downwind of the katabatic flow).
    def lz_ok(q):
        return ice_dist(q) > 350 and float(G.slope(*q)) < 5.0
    core_pts = [p for d in P.districts for p in d['polygon']]
    # Down the moat, parallel to the ice toe (which bends to ~250 deg here), kept to the rim side.
    lz_bearing = 250.0
    side = -380.0
    for D in range(600, 3000, 20):
        o = (np.array(gate_sw) + D * bearing_vec(lz_bearing) + side * bearing_vec(lz_bearing + 90)).tolist()
        Ft = Frame(o, lz_bearing)
        near = [Ft.p(100, (c - 2) * SHIP_PITCH) for c in range(5)]
        if min(math.dist(a, q) for a in near for q in core_pts) >= 1500:
            break
    F_lz, lz = landing_zone(P, G, o, lz_bearing, 5, 40, 20, 100, lz_ok)
    lz['zone_ice_clearance_m'] = round(min(ice_dist(q) for q in lz['zone']))
    lz['fleet_ice_clearance_m'] = round(min(ice_dist(q) for q in lz['fleet_field']))
    lz['min_distance_to_core_m'] = round(min(math.dist(a, q) for a in lz['ships'] for q in core_pts), 0)
    P.links.append(road('lz-road', [gate_sw, F_lz.p(-120, 0), lz['near_edge']], 14, 'landing zone road down the moat, 14 m'))

    # Reactors further north-east along the moat, beyond the solar field.
    def rx_ok(q):
        return ice_dist(q) >= 250 and float(G.slope(*q)) < 5.5 and min(math.dist(q, c) for c in core_pts) >= 1500 \
            and min(math.dist(q, c) for c in solar_poly) >= 250
    centres = [tuple(F.p(float(s_), float(t))) for s_ in np.arange(1500, 5000, 50) for t in np.arange(-500, 700, 25)]
    reactors, _ = reactor_grid(P, G, P.man['reactor-unit'], 5, 220, 62, centres, rx_ok, F.p(0, 0), gate_ne)
    rx = np.array([r['pos'] for r in reactors]); rc = rx.mean(axis=0).tolist()
    rhub = [round(rc[0], 1), round(rc[1], 1)]
    P.place('hub-reactors', 'power-hub', rhub, F.rot_y(62), 'Hub reactors', 'reactors')
    P.district('reactors', 'REACTORS', hull_box(rx, 230),
               f"{len(reactors)} x 40 kWe in pits with regolith berms; 200 m keep-out each; carry the base through the polar night")
    near_rx = min(reactors, key=lambda r: math.dist(r['pos'], gate_ne))['pos']
    rroute = [F.p(420, 245), F.p(560, 300), F.p(1300, 300), rhub]
    P.links.append(road('reactor-road', rroute, 6, 'service road to the reactor field, along the rim side of the solar field'))
    for r in reactors:
        P.links.append(cable(f"feed-{r['key']}", [{'placement': r['key']}, {'placement': 'hub-reactors'}], 40000, KV, 0.01, 'reactor to field hub'))
    nrx = P.man['reactor-unit'] * 40000
    pb = P.blocks['power']
    P.links.append(cable('trunk-reactors', [{'placement': 'hub-reactors'}] + [F.p(s, 300) for s in (1300, 600)] + [F.p(pb['s1'] - 8, 300), {'placement': 'hub-main'}],
                         nrx, KV, 0.03, 'reactor trunk in its own trench along the service road'))
    solar_W = P.man['fold-array'] * P.cat['fold-array']['perf']['solar_W']
    P.links.append(cable('trunk-solar', [{'placement': 'hub-solar'}, F.p(pb['s1'] + 40, 60), [solar_poly[0][0], solar_poly[0][1] + 60]], solar_W * 0.92, KV, 0.01, 'solar field collector to the solar hub'))
    district_cables(P, F)
    paver_W = P.man['paver'] * 250000
    P.links.append(cable('trunk-lz', [{'placement': 'hub-main'}, F.p(pb['s0'] + 10, 0), gate_sw, F_lz.p(-120, 0), lz['near_edge']], paver_W, KV, 0.05,
                         'paver supply to the landing zone switch; buried beside the road'))
    P.place('hub-lz', 'power-hub', [round(lz['near_edge'][0] + 30, 1), round(lz['near_edge'][1] - 30, 1)], 0, 'Hub landing zone', 'landing')
    lz_extra(P, G, F_lz, lz)
    P.district('landing', 'LANDING ZONE', lz['zone'], '20 Season 0 cargo ships on a 200 m grid down the moat, blast berms on the sides facing the base')
    P.district('fleet', 'FLEET FIELD', lz['fleet_field'], '100 spots reserved for the first player fleet; sintered pads grow from the near edge')
    P.district('plaza', 'PLAZA', F.rect(-540, -480, -40, 40), 'turning circle at the south-west gate')
    # ice toe setback line for the map
    toe = []
    for a in np.linspace(-1, 1, 400):
        q = (F.o + a * 9000 * F.s)
        for tt in np.arange(-2500, 1500, 10):
            qq = q + tt * F.t
            if ice_dist(qq) > 0:
                toe.append([round(float(qq[0]), 1), round(float(qq[1]), 1)]); break
    return finish(P, dict(
        concept=['A linear town along the moat floor, the ice scarp as its north-west wall; nothing stands within 150 m of the ice.',
                 'Upwind to the north-east: solar field, then 20 reactors that carry the base through five months of polar night.',
                 'Downwind to the south-west, down the moat: quarry, then the landing zone and fleet field 1.5 km out behind berms.'],
        axis=dict(origin=F.p(0, 0), bearing_deg=62, length_m=2 * P.core['half_len']),
        wind=dict(day_from_deg=62, night_from_deg=62, source='katabatic flow off the dome turned right by Coriolis and channelled down the moat toward the SW (EST; the polar spiral troughs record such winds)'),
        landing_zone=lz, reactors=reactors, quarry=quarry, stockpiles=P.stockpiles, pallet_yard=P.pallet_yard,
        gate=gate_sw, gate_ne=gate_ne, old_base=[0, 0], ice_toe=toe, ice_setback_m=150,
        view=dict(core_centre=F.p(0, 0), core_half=760)), G)


def hull_box(rx, m):
    return [[float(min(rx[:, 0]) - m), float(min(rx[:, 1]) - m)], [float(max(rx[:, 0]) + m), float(min(rx[:, 1]) - m)],
            [float(max(rx[:, 0]) + m), float(max(rx[:, 1]) + m)], [float(min(rx[:, 0]) - m), float(max(rx[:, 1]) + m)]]


if __name__ == '__main__':
    for fn in (jezero, korolev):
        plan = fn()
        print(plan['site'], len(plan['placements']), 'placements', len(plan['links']), 'links',
              'lz min dist', plan['landing_zone']['min_distance_to_core_m'],
              'reactors shielded', sum(1 for r in plan['reactors'] if r['shielded_from_core']), '/', len(plan['reactors']))
