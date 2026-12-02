// The Mars Factory: the one invented building at Starbase and the only
// thing you can tap. A long sawtooth-roofed hall with a high bay at its
// west end, on the dry ground north of Highway 4.
import * as THREE from 'three';
import { PALETTE, glow, edges } from '../../gfx/toon.js';
import { Batch, lit, place } from './kit.js';

// Map frame. The hall runs parallel to the highway.
export const FACTORY = { x: -2150, n: -370, heading: 0.24, plot: [423, 234] };
const HALL = { len: 290, depth: 118, eaves: 34, teeth: 8, rise: 10 };
const BAY = { len: 74, depth: 118, h: 80 };
const WALL = '#ece5d6', ROOF = '#d5cdbb', PLINTH = '#57534d', DOOR = '#34343a', GLASS = '#9fb6c4';
const STEELISH = '#b9bcc0';

export function createFactory() {
  const group = new THREE.Group();
  group.applyMatrix4(place(FACTORY.x, FACTORY.n, FACTORY.heading));
  // Own frame: +X along the hall (east end is +X), +Z towards the highway. The high bay is the west end.
  const hallX = BAY.len / 2, bayX = -HALL.len / 2;       // centres, so the pair is centred on the plot
  const front = HALL.depth / 2;
  const walls = new Batch(), panes = new Batch(), trim = new Batch(), doors = new Batch();

  // Main hall with a sawtooth roof: glass faces east, panels fall to the west.
  walls.box(HALL.len, HALL.eaves, HALL.depth, hallX, 0, 0, WALL);
  walls.box(HALL.len + 0.6, 4.5, HALL.depth + 0.6, hallX, 0, 0, PLINTH);
  const tw = HALL.len / HALL.teeth;
  const tri = new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(tw, 0), new THREE.Vector2(tw, HALL.rise)]);
  const tooth = new THREE.ExtrudeGeometry(tri, { depth: HALL.depth, bevelEnabled: false });
  for (let i = 0; i < HALL.teeth; i++) {
    const x0 = hallX - HALL.len / 2 + i * tw;
    walls.add(tooth, ROOF, new THREE.Matrix4().makeTranslation(x0, HALL.eaves, -front));
    panes.box(0.5, HALL.rise - 2.4, HALL.depth - 10, x0 + tw + 0.1, HALL.eaves + 1.2, 0, GLASS);
  }
  // High bay: tall enough to stand a ship inside.
  walls.box(BAY.len, BAY.h, BAY.depth, bayX, 0, 0, WALL);
  walls.box(BAY.len + 0.6, 4.5, BAY.depth + 0.6, bayX, 0, 0, PLINTH);
  walls.box(BAY.len - 14, 3, BAY.depth - 14, bayX, BAY.h, 0, ROOF);
  for (const s of [-1, 1]) panes.box(BAY.len - 16, 5, 0.5, bayX, BAY.h - 12, s * (front + 0.1), GLASS);
  panes.box(0.5, 5, BAY.depth - 16, bayX - BAY.len / 2 - 0.1, BAY.h - 12, 0, GLASS);
  const eastWall = hallX + HALL.len / 2;
  panes.box(0.6, 5.4, HALL.depth - 15, eastWall + 0.27, HALL.eaves - 12, 0, GLASS);
  for (const z of [-36, 0, 36]) {
    doors.box(0.75, 9.5, 23, eastWall + 0.34, 0.65, z, DOOR);
    trim.box(0.8, 0.56, 24, eastWall + 0.41, 10.2, z, PALETTE.accent);
  }
  // Doors on the front: one ship door in the high bay, a row of truck doors in the hall.
  doors.box(30, 56, 0.6, bayX, 0, front + 0.25, DOOR);
  for (const s of [-1, 1]) trim.box(1.2, 57.2, 1, bayX + s * 15.6, 0, front + 0.5, PALETTE.accent);
  trim.box(32.4, 1.2, 1, bayX, 56, front + 0.5, PALETTE.accent);
  const nd = 7, dw = HALL.len / (nd + 1);
  for (let i = 0; i < nd; i++) {
    const x = hallX - HALL.len / 2 + dw * (i + 1);
    doors.box(17, 13, 0.6, x, 0, front + 0.25, DOOR);
    trim.box(18.6, 0.8, 1, x, 13, front + 0.5, PALETTE.accent);
  }
  // One thin line of the accent colour along the eaves, front and back.
  for (const s of [-1, 1]) { trim.box(HALL.len, 0.9, 0.8, hallX, HALL.eaves - 0.9, s * (front + 0.3), PALETTE.accent); trim.box(BAY.len, 0.9, 0.8, bayX, BAY.h - 0.9, s * (front + 0.3), PALETTE.accent); }
  // Roof plant, so the roof line is not bare.
  for (let i = 0; i < 4; i++) walls.cyl(2.6, 2.6, 15, hallX + HALL.len / 2 - 22 - i * 13, HALL.eaves - 2, -front - 6, STEELISH, 10);
  walls.box(60, 9, 14, hallX + 60, 0, -front - 9, PLINTH);

  const wallMesh = walls.mesh(lit('#ffffff', { vertexColors: true, flood: 0.62 }));
  const doorMesh = doors.mesh(lit('#ffffff', { vertexColors: true }));
  // Glass is lit like a wall by day and is its own light at night.
  const glassMat = lit('#ffffff', { vertexColors: true });
  glassMat.emissive = new THREE.Color('#ffd9a0'); glassMat.emissiveIntensity = 0;
  const paneMesh = panes.mesh(glassMat);
  const trimMat = glow(PALETTE.accent, { vertexColors: false });
  const trimMesh = trim.mesh(trimMat);
  group.add(wallMesh, doorMesh, paneMesh, trimMesh);
  const hallEdges = edges(new THREE.BoxGeometry(HALL.len, HALL.eaves, HALL.depth)); hallEdges.position.set(hallX, HALL.eaves / 2, 0);
  const bayEdges = edges(new THREE.BoxGeometry(BAY.len, BAY.h, BAY.depth)); bayEdges.position.set(bayX, BAY.h / 2, 0);
  group.add(hallEdges, bayEdges);

  // The glow that says "tap here": an accent rim round each block, drawn as
  // a slightly larger shell seen from inside, breathing slowly.
  const rimMat = new THREE.MeshBasicMaterial({ color: PALETTE.accent, side: THREE.BackSide, transparent: true, opacity: 0.5, depthWrite: false, toneMapped: false, fog: false });
  const rims = [
    { mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), rimMat), size: [HALL.len, HALL.eaves, HALL.depth], at: [hallX, HALL.eaves / 2, 0] },
    { mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), rimMat), size: [BAY.len, BAY.h + 3, BAY.depth], at: [bayX, (BAY.h + 3) / 2, 0] },
  ];
  for (const r of rims) { r.mesh.position.set(...r.at); r.mesh.raycast = () => {}; group.add(r.mesh); }

  const hit = new THREE.Group();
  hit.position.y = 23;
  const invisible = new THREE.MeshBasicMaterial({ visible: false });
  for (const [x, w, h] of [[hallX, HALL.len, HALL.eaves + HALL.rise], [bayX, BAY.len, BAY.h]]) {
    const box = new THREE.Mesh(new THREE.BoxGeometry(w, h, HALL.depth), invisible);
    box.position.set(x, h / 2 - hit.position.y, 0);
    hit.add(box);
  }
  group.add(hit);
  group.updateMatrixWorld(true);

  // Ground that belongs to the factory, in the map frame.
  const c0 = Math.cos(FACTORY.heading), s0 = Math.sin(FACTORY.heading);
  const toMap = (u, w) => [FACTORY.x + u * c0 - w * s0, FACTORY.n + u * s0 + w * c0]; // w positive = north side
  const rect = (u0, w0, u1, w1) => [...toMap(u0, w0), ...toMap(u1, w0), ...toMap(u1, w1), ...toMap(u0, w1)];
  const [pw, pd] = FACTORY.plot;
  const back = 82;
  const yard = rect(-pw / 2, -pd / 2, pw / 2, back);
  const outline = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints([0, 2, 4, 6].map((i) => new THREE.Vector3(yard[i], 0.3, -yard[i + 1]))),
    new THREE.LineBasicMaterial({ color: PALETTE.accent, transparent: true, opacity: 0.8, fog: false }),
  );
  outline.raycast = () => {};
  // One connection to Highway 4 and a service lane behind the factory.
  const roads = [
    { line: [...toMap(-120, -112), -2240, -521.5], width: 10 },
    { line: [-2260, -310, -2260, -226, -2313, -226], width: 7 },
  ];
  const lamps = [], poles = new Batch();
  for (const u of [-167, -99, -24, 52, 127, 185]) {
    lamps.push([...toMap(u, -front - 28), 13, '#ffdcb7', 1.15, 72, 0.82]);
  }

  const local = (x, n) => { const dx = x - FACTORY.x, dn = n - FACTORY.n; return [dx * c0 + dn * s0, -dx * s0 + dn * c0]; };
  for (const [x, n, h] of lamps) {
    const [u, w] = local(x, n);
    poles.box(0.35, h, 0.35, u, 0, -w, PLINTH);
    poles.box(1.8, 0.5, 0.7, u, h - 0.18, -w, STEELISH);
  }
  group.add(poles.mesh(lit('#ffffff', { vertexColors: true })));

  // Map point to the factory's own axes: u along the hall, w across it.
  const inside = (x, n) => { const [u, w] = local(x, n); return Math.abs(u) < pw / 2 + 25 && w > -pd / 2 - 25 && w < back + 25; };
  const centre = new THREE.Vector3(FACTORY.x, 30, -FACTORY.n);
  return {
    group, hit, outline, yard, roads, lamps, inside, local,
    /** night 0..1, camera for rim thickness, t seconds. */
    update(t, night, camera) {
      const breath = 0.5 + 0.5 * Math.sin(t * 1.6);
      rims[0].mesh.material.opacity = 0.57 + 0.22 * breath;
      trimMesh.material.color.set(PALETTE.accent).multiplyScalar(0.82 + 0.18 * breath);
      outline.material.opacity = 0.45 + 0.4 * breath;
      paneMesh.material.emissiveIntensity = night * 0.12;
      // Keep the rim about three pixels wide however far away the camera is.
      const px = Math.min(2.2, camera.position.distanceTo(centre) * 0.0019);
      for (const r of rims) r.mesh.scale.set(r.size[0] + 2 * px, r.size[1] + 2 * px, r.size[2] + 2 * px);
    },
  };
}

/** Pick the hall from the current camera and keep small projections tappable. */
export function factoryPicker(hit, roots, brush) {
  const ray = new THREE.Raycaster(), pointer = new THREE.Vector2();
  const projected = new THREE.Vector3(), cameraSpace = new THREE.Vector3();
  const occluders = roots.flatMap((root) => root.children.filter((m) => m.isMesh));
  for (const mesh of occluders) mesh.geometry.computeBoundingBox();
  hit.children.forEach((m) => m.geometry.computeBoundingBox());

  function cast(x, y, camera, rect) {
    pointer.set(x / rect.width * 2 - 1, 1 - y / rect.height * 2);
    ray.setFromCamera(pointer, camera);
  }

  function blocked(distance) {
    ray.far = distance - 0.4;
    const intersections = [];
    for (const mesh of [...occluders, brush()]) {
      if (!mesh?.visible || mesh.count === 0) continue;
      // The scene's decorative meshes disable general raycasts. Only run
      // their geometry tests after a pointer comes near the factory.
      const prototype = mesh.isInstancedMesh ? THREE.InstancedMesh.prototype : THREE.Mesh.prototype;
      prototype.raycast.call(mesh, ray, intersections);
      if (intersections.length) break;
    }
    ray.far = Infinity;
    return intersections.length > 0;
  }

  return (event, camera, rect) => {
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    cast(x, y, camera, rect);
    const direct = ray.intersectObject(hit, true)[0];
    if (direct) return !blocked(direct.distance);

    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const mesh of hit.children) {
      const { min, max } = mesh.geometry.boundingBox;
      for (const bx of [min.x, max.x]) for (const by of [min.y, max.y]) for (const bz of [min.z, max.z]) {
        projected.set(bx, by, bz).applyMatrix4(mesh.matrixWorld);
        if (cameraSpace.copy(projected).applyMatrix4(camera.matrixWorldInverse).z >= -camera.near) return false;
        projected.project(camera);
        const sx = (1 + projected.x) * rect.width / 2, sy = (1 - projected.y) * rect.height / 2;
        left = Math.min(left, sx); right = Math.max(right, sx);
        top = Math.min(top, sy); bottom = Math.max(bottom, sy);
      }
    }
    const padX = Math.max(0, (40 - (right - left)) / 2);
    const padY = Math.max(0, (40 - (bottom - top)) / 2);
    if ((!padX && !padY) || x < left - padX || x > right + padX || y < top - padY || y > bottom + padY) return false;

    const sx = THREE.MathUtils.clamp(x, left, right), sy = THREE.MathUtils.clamp(y, top, bottom);
    // Move inwards from the projected perimeter until the ray hits a wall
    // or roof. The enclosing rectangle also includes corners of empty sky.
    for (const t of [0.16, 0.5, 1]) {
      cast(THREE.MathUtils.lerp(sx, (left + right) / 2, t), THREE.MathUtils.lerp(sy, (top + bottom) / 2, t), camera, rect);
      const nearby = ray.intersectObject(hit, true)[0];
      if (!nearby || blocked(nearby.distance)) continue;
      cast(x, y, camera, rect);
      return !blocked(nearby.distance);
    }
    return false;
  };
}
