// Standalone picture of one design. No interface at all.
//   /render.html?id=<designId>            from the API (a draft: for its signed-in owner only)
//   /render.html?file=/content/x.json     from a file
//   &view=iso|front|side|top|back   &bg=e9e2d6   &ground=0
// Sets window.__ready = true when the frame is drawn. On failure sets
// window.__error to a message.
import * as THREE from 'three';
import { buildDesignObject } from './design/buildMesh.js';
import { toon, sunRig } from './gfx/toon.js';

const q = new URLSearchParams(location.search);
const canvas = document.getElementById('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;

// The browser's own session, as the game keeps it (session.js): a design that
// is not published is its owner's to see, here as in the factory. Nothing is
// written back: a session that has ended is the game's to clear.
function sessionToken() {
  try { const token = JSON.parse(localStorage.getItem('adf.session') || 'null')?.token; return typeof token === 'string' && token ? token : null; }
  catch { return null; }
}
async function readDesign(id) {
  const url = `/api/designs/${encodeURIComponent(id)}`;
  // An answer to a session that ended (or changed) while it was on its way is
  // not drawn: it is asked again as whoever the browser is now.
  for (let tries = 0; tries < 3; tries++) {
    const token = sessionToken();
    let r = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
    // (A session that has ended is refused outright: what a spectator may see is still shown.)
    if (r.status === 401 && token) r = await fetch(url);
    const body = r.ok ? await r.json() : null;
    if (token && sessionToken() !== token) continue;
    if (!body?.design) throw new Error('design not found');
    return body.design;
  }
  throw new Error('design not found');
}

// Only the game's own design files: a same-origin path under /content/ (and
// /__site.json, which tools/content/sitemap.mjs answers itself). Anything else
// is ignored, as if no file were given.
function contentFile(value) {
  try {
    const url = new URL(value, location.origin);
    const path = decodeURIComponent(url.pathname);
    if (url.origin !== location.origin || !value.startsWith('/') || value.startsWith('//')) return null;
    if (path.includes('\\') || path.split('/').some((part) => part === '..' || part === '.')) return null;
    return path.startsWith('/content/') || path === '/__site.json' ? url : null;
  } catch { return null; }
}

async function load() {
  if (q.get('id')) return readDesign(q.get('id'));
  const file = q.get('file') && contentFile(q.get('file'));
  if (file) {
    const r = await fetch(file, { mode: 'same-origin', redirect: 'error', credentials: 'omit' });
    if (!r.ok) throw new Error('file not found');
    return r.json();
  }
  if (q.get('json')) return JSON.parse(decodeURIComponent(escape(atob(q.get('json')))));
  throw new Error('no design given');
}

try {
  const design = await load();
  const scene = new THREE.Scene();
  const bg = '#' + (q.get('bg') || 'e9e2d6');
  scene.background = new THREE.Color(bg);
  const rig = sunRig({ intensity: 2.6, fill: 1.25, sky: '#ffffff', ground: '#c9b9a3' });
  rig.setDirection(new THREE.Vector3(0.45, 0.8, 0.35));
  scene.add(rig.group);
  const built = buildDesignObject(design);
  scene.add(built.group);
  const box = built.box, size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(0.2, size.length() / 2);
  if (q.get('ground') !== '0') {
    const ground = new THREE.Mesh(new THREE.CircleGeometry(radius * 2.2, 64), toon('#d9cfbf'));
    ground.rotation.x = -Math.PI / 2; ground.position.set(center.x, Math.min(0, box.min.y) - 0.002, center.z);
    scene.add(ground);
  }
  const views = { iso: [1, 0.62, 1], front: [1, 0.12, 0], back: [-1, 0.12, 0], side: [0, 0.12, 1], top: [0.001, 1, 0] };
  const dir = new THREE.Vector3(...(views[q.get('view')] || views.iso)).normalize();
  const camera = new THREE.PerspectiveCamera(28, 1, radius / 50, radius * 40);
  function frame() {
    const w = window.innerWidth, h = window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    const fit = radius / Math.sin((camera.fov * Math.PI) / 360) / Math.min(1, camera.aspect) * 1.08;
    camera.position.copy(center).addScaledVector(dir, fit);
    camera.lookAt(center); camera.updateProjectionMatrix();
    renderer.render(scene, camera);
  }
  window.addEventListener('resize', frame);
  frame();
  requestAnimationFrame(() => { frame(); window.__ready = true; });
} catch (e) {
  window.__error = String(e.message || e); window.__ready = true;
  document.body.style.background = '#e9e2d6';
}
