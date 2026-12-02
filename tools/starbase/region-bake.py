"""Bake the two-site survey from OSM API XML (ODbL, OpenStreetMap contributors).

Fetch /api/0.6/map?bbox=-97.208,25.965,-97.138,26.020 and /api/0.6/relation/ID/full
for 4857236 6810282 6818090 19249674 19249675 20693796. Pass those XMLs in order.
An optional --map writes an Overpass-shaped extract for osm-map.mjs.
"""
import argparse
import json
import math
import re
import xml.etree.ElementTree as ET
from collections import defaultdict

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('output')
parser.add_argument('xml', nargs='+')
parser.add_argument('--map')
args = parser.parse_args()
nodes, ways, relations = {}, {}, {}
for path in args.xml:
    for el in ET.parse(path).getroot():
        ident = int(el.get('id', 0))
        if el.tag == 'node':
            nodes[ident] = (float(el.get('lon')), float(el.get('lat')))
        elif el.tag in ('way', 'relation'):
            (ways if el.tag == 'way' else relations)[ident] = el


def tags(el):
    return {tag.get('k'): tag.get('v') for tag in el.findall('tag')}


def chain(parts):
    """Join only shared OSM node IDs and keep every completed ring."""
    parts = [part[:] for part in parts if len(part) > 1]
    out = []
    while parts:
        ring = parts.pop(0)
        while ring[0] != ring[-1]:
            for i, part in enumerate(parts):
                if ring[-1] == part[0]:
                    ring.extend(part[1:])
                elif ring[-1] == part[-1]:
                    ring.extend(part[-2::-1])
                elif ring[0] == part[-1]:
                    ring = part[:-1] + ring
                elif ring[0] == part[0]:
                    ring = part[:0:-1] + ring
                else:
                    continue
                parts.pop(i)
                break
            else:
                break
        out.append(ring)
    return out


def metres(point):
    lon, lat = point
    return (round((lon + 97.1553) * 111320 * math.cos(math.radians(25.9968)), 1),
            round((lat - 25.9968) * 110574, 1))


def to_points(ids):
    return [metres(nodes[i]) for i in ids]


def flatten(points):
    return [v for point in points for v in point]


def area(points):
    return abs(sum(x * b - y * a for (x, y), (a, b) in zip(points, points[1:] + points[:1]))) / 2


def close(ids):
    return len(ids) > 3 and ids[0] == ids[-1]


def extent(points):
    x, n = zip(*points)
    return min(x), min(n), max(x), max(n)


def in_region(points):
    x0, n0, x1, n1 = extent(points)
    return x0 < 850 and x1 > -4950 and n0 < 3600 and n1 > -5400


def rectangle(points):
    """Minimum-area oriented rectangle for cladding, doors and round fixtures."""
    best, result = math.inf, None
    for (x, y), (xx, yy) in zip(points, points[1:] + points[:1]):
        a = math.atan2(yy-y, xx-x) % (math.pi / 2)
        c, s = math.cos(a), math.sin(a)
        u0, v0, u1, v1 = extent([(p*c+q*s, -p*s+q*c) for p, q in points])
        w, d = u1-u0, v1-v0
        if w*d < best:
            best = w*d
            u, v = (u0+u1)/2, (v0+v1)/2
            result = [round(u*c-v*s, 1), round(u*s+v*c, 1),
                      round(max(w,d), 1), round(min(w,d), 1),
                      round(a + (math.pi/2 if d>w else 0), 4)]
    return result


def height(t):
    value = t.get('height', '').strip()
    match = re.fullmatch(r'(\d+(?:\.\d+)?)\s*(m|metres?|meters?|ft|feet)?', value, re.I)
    if match:
        amount, unit = match.groups()
        return float(amount) * (0.3048 if unit and unit.lower() in ('ft', 'feet') else 1)
    match = re.fullmatch(r"""(\d+)\s*'\s*(?:(\d+(?:\.\d+)?)\s*")?""", value)
    return (float(match[1]) + float(match[2] or 0) / 12) * 0.3048 if match else 0


def category(t):
    natural = t.get('natural')
    if natural in ('water', 'scrub', 'beach', 'sand'):
        return natural
    if natural == 'wetland':
        return t.get('wetland', 'marsh')
    if t.get('landuse') == 'grass':
        return 'grass'
    if t.get('landuse') == 'construction':
        return 'construction'
    if t.get('amenity') == 'parking' and not t.get('building'):
        return 'parking'
    if t.get('aeroway') == 'apron' or t.get('name', '').endswith(('Build Site', 'Sanchez Site', 'Staging Area', 'Assembly Area')):
        return 'yard'
    return None


survey = defaultdict(list)
raw = []
way_refs = {ident: [int(v.get('ref')) for v in el.findall('nd')] for ident, el in ways.items()}


def geometry(ids):
    return [{'lon': nodes[i][0], 'lat': nodes[i][1]} for i in ids]


def add_feature(ident, t, outer, inner):
    if not outer:
        return
    name = t.get('name', '')
    for ids in outer:
        p = to_points(ids[:-1])
        if not in_region(p):
            continue
        x0, n0, x1, n1 = extent(p)
        in_production = -4550 < (x0+x1)/2 < -2280 and -2400 < (n0+n1)/2 < -200
        kind = category(t)
        if kind and area(p) >= (10 if in_production else 12) and (kind not in ('parking', 'construction', 'yard', 'grass') or in_production):
            holes = [flatten(to_points(r[:-1])) for r in inner]
            survey[kind].append([flatten(p), *holes])
        if name == 'Starhopper':
            survey['hopper'].append([*rectangle(p), height(t), ident])
        if t.get('man_made') == 'tower' and t.get('tower:type') == 'launch_tower':
            survey['towers'].append([*rectangle(p), height(t), name, ident])
        if t.get('construction:aeroway') == 'flame_trench':
            survey['trenches'].append([*rectangle(p), ident])
        if t.get('ref') == 'OLM 2':
            survey['mountB'].append([*rectangle(p), ident])
        if not in_production:
            continue
        if name.endswith(('Workstand', 'Turntable')) and area(p) > 3:
            survey['stands'].append([*rectangle(p), name, ident])
        elif t.get('man_made') == 'storage_tank' and area(p) > 4:
            survey['tanks'].append([*rectangle(p), height(t), ident])
        elif t.get('building') and not t.get('building:part') and area(p) > 8:
            survey['buildings'].append([ident, name, t['building'], height(t), rectangle(p), flatten(p)])


for ident, el in ways.items():
    ids, t = way_refs[ident], tags(el)
    if not ids or not t:
        continue
    p = to_points(ids)
    if t.get('highway') and not t.get('ref') == 'TX 4' and not t.get('area') == 'yes':
        midx, midn = p[len(p)//2]
        if -4550 < midx < -2280 and -2350 < midn < -200:
            widths = {'residential': 6, 'unclassified': 7, 'service': 4.2, 'track': 3.5}
            if t['highway'] in widths:
                survey['roads'].append([flatten(p), widths[t['highway']], t.get('surface', '')])
    if close(ids):
        add_feature(ident, t, [ids], [])
    if args.map and in_region(p):
        raw.append(dict(type='way', id=ident, tags=t, geometry=geometry(ids)))

for ident, el in relations.items():
    t = tags(el)
    if t.get('type') != 'multipolygon' or not (category(t) or t.get('building')):
        continue
    rings = defaultdict(list)
    missing = set()
    for member in el.findall('member'):
        if member.get('type') != 'way':
            continue
        ref = int(member.get('ref'))
        role = member.get('role') or 'outer'
        if ref in way_refs:
            rings[role].append(way_refs[ref])
        else:
            missing.add(role)
    outer = [r for r in chain(rings['outer']) if close(r)]
    inner = [r for r in chain(rings['inner']) if close(r)]
    if 'outer' in missing:
        continue
    add_feature(ident, t, outer, inner)
    if args.map and outer:
        raw.append(dict(type='relation', id=ident, tags=t,
                        members=[dict(role=role, geometry=geometry(r)) for role, rr in [('outer', outer), ('inner', inner)] for r in rr]))

with open(args.output, 'w') as f:
    f.write('// Generated by tools/starbase/region-bake.py. Map data © OpenStreetMap contributors, ODbL.\n')
    f.write('// Metres east and north of SITES.starbase. Heights of 0 are untagged.\n')
    f.write('export const REGION = {\n')
    for key, values in survey.items():
        f.write(f'  {key}: {json.dumps(values, ensure_ascii=False, separators=(",", ":"))},\n')
    f.write('};\n')
if args.map:
    with open(args.map, 'w') as f:
        json.dump({'elements': raw}, f, ensure_ascii=False, separators=(',', ':'))
