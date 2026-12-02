#!/usr/bin/env python3
"""Cut elevation windows around the Mars sites for the game.

Usage: python3 -I tools/mars/fetch_mola.py <cache_dir> <out_dir> [site ...]
Example: python3 -I tools/mars/fetch_mola.py /tmp/adf-mola client/public/mars

Reads only the rows it needs from the PDS Geosciences node with HTTP range
requests (cached in cache_dir), resamples them onto a local metric grid with
an azimuthal equidistant projection centred on the site origin (so distances
from the origin are exact), and writes <site>.bin (int16 LE, metres above
the MOLA areoid, row-major, row 0 = north) plus <site>.json metadata.
"""
import json, math, os, struct, sys, urllib.request
import numpy as np

# Jezero only: the USGS Mars 2020 TRN CTX DTM mosaic (20 m/px, 9.6 MB,
# uncompressed float32 GeoTIFF, equirectangular on the 3396.19 km sphere).
CTX_URL = ('https://planetarymaps.usgs.gov/mosaic/mars2020_trn/CTX/'
           'JEZ_ctx_B_soc_008_DTM_MOLAtopography_DeltaGeoid_20m_Eqc_latTs0_lon0.tif')

BASE = 'https://pds-geosciences.wustl.edu/mgs/mgs-m-mola-5-megdr-l3-v1/mgsl_300x/meg128/'
R = 3396000.0  # MEGDR projection radius, from the .lbl files
PPD = 128
ROW_BYTES = 11520 * 2

# Site origins (the base sits at local 0,0):
# Jezero: the Perseverance landing point (Octavia E. Butler Landing),
#   18.4447 N 77.4508 E. CTX relief within 300 m is about 10 m; the delta
#   front is 1.5 to 2 km to the north-west.
# Korolev: on the floor of the moat between the ice dome and the south-south-
#   east rim wall, 27.6 km from the crater centre at azimuth 150 deg,
#   72.3653 N 165.3487 E. The ice toe is about 150 m to the north-north-west,
#   the rim wall about 2 km to the south-south-east.
SITES = {
    'jezero': dict(tile='megt44n000hb', top=44.0, west=0.0, lat=18.4447, lon=77.4508, n=256, extent=96000.0,
                   crater=dict(lat=18.38, lon=77.58, diameter_m=45000), detail=dict(n=1024, spacing=26.0)),
    'korolev': dict(tile='megt88n090hb', top=88.0, west=90.0, lat=72.3653, lon=165.3487, n=384, extent=176000.0,
                    crater=dict(lat=72.77, lon=164.58, diameter_m=82000), ice=True),
}


def fetch_rows(cache, tile, r0, r1):
    """Rows r0..r1-1 of a tile as int16, cached."""
    path = os.path.join(cache, f'{tile}_{r0}_{r1}.raw')
    if not os.path.exists(path):
        req = urllib.request.Request(BASE + tile + '.img', headers={'Range': f'bytes={r0 * ROW_BYTES}-{r1 * ROW_BYTES - 1}'})
        with urllib.request.urlopen(req, timeout=300) as res:
            data = res.read()
        if len(data) != (r1 - r0) * ROW_BYTES:
            raise SystemExit(f'short read for {tile}: {len(data)}')
        with open(path + '.part', 'wb') as f:
            f.write(data)
        os.replace(path + '.part', path)
    return np.fromfile(path, dtype='>i2').reshape(r1 - r0, 11520).astype(np.float64)


def dest(lat0, lon0, x, z):
    """Lat/lon (deg) of local point x east, z south (m), azimuthal equidistant."""
    rho = np.hypot(x, z)
    c = rho / R
    az = np.arctan2(x, -z)
    p0, l0 = math.radians(lat0), math.radians(lon0)
    lat = np.arcsin(np.sin(p0) * np.cos(c) + np.cos(p0) * np.sin(c) * np.cos(az))
    lon = l0 + np.arctan2(np.sin(az) * np.sin(c) * np.cos(p0), np.cos(c) - np.sin(p0) * np.sin(lat))
    return np.degrees(lat), np.degrees(lon)


def cubic(p0, p1, p2, p3, t):
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)))


def bicubic(img, fy, fx):
    iy, ix = np.floor(fy).astype(int), np.floor(fx).astype(int)
    ty, tx = fy - iy, fx - ix
    H, W = img.shape
    rows = []
    for dy in (-1, 0, 1, 2):
        yy = np.clip(iy + dy, 0, H - 1)
        c = [img[yy, np.clip(ix + dx, 0, W - 1)] for dx in (-1, 0, 1, 2)]
        rows.append(cubic(*c, tx))
    return cubic(*rows, ty)


def local_xz(lat0, lon0, lat, lon):
    """Inverse of dest(): local x east, z south (m) of a lat/lon."""
    p0, p = math.radians(lat0), math.radians(lat)
    dl = math.radians(lon - lon0)
    c = math.acos(max(-1, min(1, math.sin(p0) * math.sin(p) + math.cos(p0) * math.cos(p) * math.cos(dl))))
    az = math.atan2(math.sin(dl) * math.cos(p), math.cos(p0) * math.sin(p) - math.sin(p0) * math.cos(p) * math.cos(dl))
    return R * c * math.sin(az), -R * c * math.cos(az)


def bilinear(h, fx, fz):
    n = h.shape[0]
    fx = np.clip(fx, 0, n - 1.001); fz = np.clip(fz, 0, n - 1.001)
    ix, iz = np.floor(fx).astype(int), np.floor(fz).astype(int)
    tx, tz = fx - ix, fz - iz
    return (h[iz, ix] * (1 - tx) + h[iz, ix + 1] * tx) * (1 - tz) + (h[iz + 1, ix] * (1 - tx) + h[iz + 1, ix + 1] * tx) * tz


def ice_edge(h, sp, cx, cz, steps=72):
    """Radius of the ice toe around the crater centre, per azimuth (clockwise
    from north). Walking out from the centre, the dome ends where the ground
    first gets within 60 m of the moat bottom."""
    n = h.shape[0]; c = (n - 1) / 2
    rs = np.arange(15000, 40000, 100.0)
    out = []
    for k in range(steps):
        a = 2 * math.pi * k / steps
        x = cx + rs * math.sin(a); z = cz - rs * math.cos(a)
        prof = bilinear(h, c + x / sp, c + z / sp)
        im = int(np.argmin(prof)); j = im
        while j > 0 and prof[j] < prof[im] + 60: j -= 1
        out.append(rs[j])
    r = np.array(out)
    r = (np.roll(r, 1) + 2 * r + np.roll(r, -1)) / 4
    return [round(float(v)) for v in r]


def ctx_detail(cfg, cache, mola, sp_mola):
    """CTX heights on a local grid around the origin, feathered into MOLA
    over the outer 2 km so the two agree at the edge."""
    path = os.path.join(cache, 'jez_ctx.tif')
    if not os.path.exists(path):
        urllib.request.urlretrieve(CTX_URL, path + '.part'); os.replace(path + '.part', path)
    f = open(path, 'rb').read()
    off = struct.unpack('<I', f[4:8])[0]; cnt = struct.unpack('<H', f[off:off + 2])[0]
    tags = {}
    for i in range(cnt):
        e = f[off + 2 + i * 12:off + 14 + i * 12]
        tag, typ, num = struct.unpack('<HHI', e[:8]); tags[tag] = (typ, num, e[8:12])
    W = struct.unpack('<H', tags[256][2][:2])[0]; H = struct.unpack('<H', tags[257][2][:2])[0]
    assert struct.unpack('<H', tags[259][2][:2])[0] == 1, 'expected an uncompressed tiff'
    so = np.frombuffer(f[struct.unpack('<I', tags[273][2])[0]:][:4 * H], dtype='<u4')
    assert np.all(np.diff(so.astype(np.int64)) == W * 4)
    img = np.frombuffer(f[so[0]:so[0] + W * H * 4], dtype='<f4').reshape(H, W).astype(np.float64)
    scale = struct.unpack('<3d', f[struct.unpack('<I', tags[33550][2])[0]:][:24])
    tie = struct.unpack('<6d', f[struct.unpack('<I', tags[33922][2])[0]:][:48])
    Rc = 3396190.0
    d = cfg['detail']; n, sp = d['n'], d['spacing']
    ax = (np.arange(n) - (n - 1) / 2) * sp
    X, Z = np.meshgrid(ax, ax)
    lat, lon = dest(cfg['lat'], cfg['lon'], X, Z)
    col = (np.radians(lon) * Rc - tie[3]) / scale[0] - 0.5
    row = (tie[4] - np.radians(lat) * Rc) / scale[1] - 0.5
    valid = (col > 1) & (col < W - 2) & (row > 1) & (row < H - 2) & (img.min() > -1e30)
    h = bicubic(img, row, col)
    nm = mola.shape[0]; cm = (nm - 1) / 2
    # Same Catmull-Rom kernel the client uses, so the seam at the window edge is exact.
    hm = bicubic(mola, cm + Z / sp_mola, cm + X / sp_mola)
    edge = np.minimum((n - 1) / 2 * sp - np.abs(X), (n - 1) / 2 * sp - np.abs(Z))
    w = np.clip(edge / 2000.0, 0, 1); w = w * w * (3 - 2 * w)
    w[~valid] = 0
    print('ctx vs mola at origin', round(float(h[n // 2, n // 2] - hm[n // 2, n // 2]), 1), 'm')
    return hm * (1 - w) + h * w, sp


def build(site, cfg, cache, out):
    n, ext = cfg['n'], cfg['extent']
    sp = ext / (n - 1)
    ax = (np.arange(n) - (n - 1) / 2) * sp
    X, Z = np.meshgrid(ax, ax)  # row = z (north first since z = -north... row 0 is z min = north)
    lat, lon = dest(cfg['lat'], cfg['lon'], X, Z)
    line = (cfg['top'] - lat) * PPD - 0.5   # pixel centres at half-integers
    samp = (lon - cfg['west']) * PPD - 0.5
    r0 = max(0, int(np.floor(line.min())) - 3)
    r1 = min(5632, int(np.ceil(line.max())) + 4)
    img = fetch_rows(cache, cfg['tile'], r0, r1)
    h = bicubic(img, line - r0, samp)
    hi = np.round(h).astype('<i2')
    hi.tofile(os.path.join(out, f'{site}.bin'))
    meta = dict(site=site, lat=cfg['lat'], lon=cfg['lon'], n=n, spacing_m=sp, extent_m=ext,
                projection='azimuthal equidistant about (lat, lon), R 3396 km; row 0 north, +x east, +z south',
                units='int16 little-endian metres above MOLA areoid',
                min=int(hi.min()), max=int(hi.max()), origin_elevation=float(bicubic(img, np.array([(cfg['top'] - cfg['lat']) * PPD - 0.5 - r0]), np.array([(cfg['lon'] - cfg['west']) * PPD - 0.5]))[0]),
                crater=cfg['crater'], source=f'MGS MOLA MEGDR {cfg["tile"]}.img (128 px/deg)')
    cx, cz = local_xz(cfg['lat'], cfg['lon'], cfg['crater']['lat'], cfg['crater']['lon'])
    meta['crater']['xz'] = [round(cx), round(cz)]
    if cfg.get('ice'):
        meta['ice'] = dict(centre=[round(cx), round(cz)], radii=ice_edge(h, sp, cx, cz),
                           note='toe of the ice dome, radius in m per 5 deg of azimuth clockwise from north')
    if cfg.get('detail'):
        hd, spd = ctx_detail(cfg, cache, hi.astype(np.float64), sp)
        dm = np.round(hd * 10).astype('<i2')
        dm.tofile(os.path.join(out, f'{site}-detail.bin'))
        meta['detail'] = dict(n=cfg['detail']['n'], spacing_m=spd, units='int16 little-endian decimetres above MOLA areoid',
                              source='USGS Mars 2020 TRN CTX DTM mosaic, 20 m/px, feathered into MOLA over the outer 2 km')
    with open(os.path.join(out, f'{site}.json'), 'w') as f:
        json.dump(meta, f, indent=1)
    print(site, meta.get('crater'), 'rows', r0, r1, 'min', hi.min(), 'max', hi.max(), 'origin', round(meta['origin_elevation']))


if __name__ == '__main__':
    cache, out = sys.argv[1], sys.argv[2]
    os.makedirs(cache, exist_ok=True)
    for s in (sys.argv[3:] or SITES):
        build(s, SITES[s], cache, out)
