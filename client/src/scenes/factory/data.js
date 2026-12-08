// Everything the factory reads or writes. Server first (docs/API.md); when a
// call fails the scene keeps working from the Season 0 files in /content.
import { computeDesign } from '@shared/design.js';
import '@shared/v3/compat.js';

const SEASON0 = '/content/season0/';
const FILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
// the proved adf/1 vehicles a new player is shown first;
// the names stand in when the files cannot be read
const STARTERS = ['starter-buggy.json', 'starter-truck.json', 'starter-digger.json', 'grader.json', 'ice-rig.json', 'starter-flyer.json'];
const STARTER_NAMES = [
  'Pathfinder Rocker-Bogie',
  'Mule 6x6 Hauler',
  'Badger Articulated Excavator',
  'Ares Regolith Grader',
  'Korolev Ice-Wall Miner',
  'Valkyrie Methalox Hopper',
];

async function json(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(r.statusText);
  return r.json();
}

const RECORDS_MAX = 64;          // designs kept in memory; the list and the ship ask for few at a time

export function createData(session) {
  const records = new Map();     // id -> { id, design, stats, owner, published, file }, oldest first
  let season0 = null;            // list entries built from files, loaded once
  let starterNames = null;
  let founderId = null;
  // the last list the server gave: a refused read (429, 503) keeps what is drawn instead of emptying it
  const last = { mine: null, mineFor: null, all: null };

  /** Keeps a record, dropping the least recently used beyond the cap (files stay: they are the offline list). */
  function remember(id, rec) {
    records.delete(id); records.set(id, rec);
    for (const [k, r] of records) { if (records.size <= RECORDS_MAX) break; if (!r.file) records.delete(k); }
    return rec;
  }

  const quiet = (p) => p.catch(() => null);

  async function season0Entries() {
    if (season0) return season0;
    const files = new Set(STARTERS);
    for (const site of ['jezero', 'korolev']) {
      const s = await quiet(json(`${SEASON0}site-${site}.json`));
      for (const p of s?.placements || []) if (p.file) files.add(p.file);
    }
    const out = [];
    await Promise.all([...files].map(async (file) => {
      const id = file.replace(/\.json$/, '');
      if (!FILE_ID.test(id)) return;
      const design = await quiet(json(SEASON0 + file));
      if (!design?.parts && !design?.links) return;
      const stats = computeDesign(design);
      const rec = { id, design, stats, owner: { id: 'founder', name: 'FOUNDER' }, published: true, file: SEASON0 + file };
      records.set(id, rec);
      out.push(entryOf(rec));
    }));
    out.sort((a, b) => a.name.localeCompare(b.name));
    season0 = out;
    return out;
  }

  function entryOf(rec) {
    return {
      id: rec.id, name: rec.design.name, kind: rec.design.kind, owner: rec.owner,
      mass_kg: rec.stats.mass_kg, cost_J: rec.stats.cost_J, size: rec.stats.bbox?.size,
      published: rec.published, file: rec.file,
    };
  }

  /** The founder's player id: from the published list, else from a site layout (the founder owns Season 0). */
  async function founder(published) {
    if (founderId) return founderId;
    founderId = published.find((d) => d.owner?.name === 'FOUNDER')?.owner?.id || null;
    if (!founderId) {
      const site = await quiet(session.get('/api/sites/jezero/placements'));
      founderId = site?.placements?.find((p) => p.owner?.name === 'FOUNDER')?.owner?.id || null;
    }
    return founderId;
  }

  return {
    /** The three sources of designs a ship can carry. Each resolves to a list, never throws. */
    async mine() {
      if (session.spectator) return [];
      const who = session.token;
      // an account holds up to 200 designs: two pages of 100, so DELETE reaches every one of them
      const r = await quiet(session.get('/api/designs?owner=me&limit=100'));
      if (r?.designs?.length === 100) {
        const more = await quiet(session.get('/api/designs?owner=me&limit=100&offset=100'));
        if (more?.designs) r.designs = r.designs.concat(more.designs.filter((d) => !r.designs.some((x) => x.id === d.id)));
      }
      if (r?.designs) { last.mine = sortNewest(r.designs); last.mineFor = who; return last.mine; }
      return last.mineFor === who && last.mine ? last.mine : [];
    },
    /** Published by anyone, newest first. */
    async all() {
      const r = await quiet(session.get('/api/designs?published=1&limit=50'));
      if (r?.designs) last.all = sortNewest(r.designs);
      const list = r?.designs ? last.all : last.all || [];
      // the Season 0 files are only needed when the server has nothing to say
      return list.length ? list : season0Entries();
    },
    /** The founder's premade modules: starters first, then by name. */
    async founder() {
      const pub = await quiet(session.get('/api/designs?published=1&limit=100'));
      const fid = pub ? await founder(pub.designs || []) : null;
      const r = fid ? await quiet(session.get('/api/designs?owner=' + encodeURIComponent(fid) + '&published=1&limit=100')) : null;
      const list = r?.designs?.length ? r.designs.slice() : await season0Entries();
      const names = await this.starters();
      const rank = (d) => { const i = names.indexOf(d.name); return i < 0 ? names.length : i; };
      return list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    },
    /** Full record: design JSON and stats. null when nothing can be found. */
    async get(id) {
      if (records.has(id)) return remember(id, records.get(id));
      const r = await quiet(session.get('/api/designs/' + encodeURIComponent(id)));
      if (r?.design) {
        const rec = { id: r.id || id, design: r.design, stats: r.stats?.mass_kg != null ? r.stats : computeDesign(r.design), owner: r.owner, published: r.published };
        return remember(id, rec);
      }
      if (FILE_ID.test(id)) {
        await season0Entries();
        if (records.has(id)) return records.get(id);
      }
      return null;
    },
    forget(id) { if (!records.get(id)?.file) records.delete(id); },
    clearPrivate() {
      for (const [id, rec] of records) if (!rec.published) records.delete(id);
      last.mine = null; last.mineFor = null;
    },
    /** Names of the starter vehicles, in the order a new player should meet them. */
    async starters() {
      if (!starterNames) {
        starterNames = (await Promise.all(STARTERS.map((f) => quiet(json(SEASON0 + f))))).map((d) => d?.name).filter(Boolean);
        if (!starterNames.length) starterNames = STARTER_NAMES;
      }
      return starterNames;
    },
    ships: () => session.get('/api/ships'),
    launch: () => session.post('/api/ships/launch', {}),
    setSite: (ship, site) => session.patch(`/api/ships/${ship}`, { site }),
    ship(ship) {
      return {
        manifest: () => session.get(`/api/manifest?ship=${ship}`),
        add: (design_id, add, slot) => session.post('/api/manifest/items', { design_id, add, slot, ship }),
        setMode: (mode) => session.patch('/api/manifest', { mode, ship }),
      };
    },
    save: (design) => session.post('/api/designs', { design }),
    async publish(id) {
      const r = await session.post('/api/designs/' + encodeURIComponent(id) + '/publish');
      const rec = records.get(id);
      if (rec) rec.published = r?.published ?? true;
      return r;
    },
    async unpublish(id) {
      const r = await session.post('/api/designs/' + encodeURIComponent(id) + '/unpublish');
      const rec = records.get(id);
      if (rec) rec.published = r?.published ?? false;
      return r;
    },
    /** Deletes one of your own designs (cargo already on a ship stays there). */
    async remove(id) {
      await session.del('/api/designs/' + encodeURIComponent(id));
      if (!records.get(id)?.file) records.delete(id);
    },
  };
}

function sortNewest(list) {
  return list.slice().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}
