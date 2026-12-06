// The economy on Mars (MARKET.md, "Screen"): one line for the balance, the
// plots drawn on the ground, a tap on a machine, a placement or a plot for
// what it holds and uses, and the site's ledger and market, opened from the
// line. Mounted by the Mars scene (scenes/mars/index.js) with a few lines.
//
// What it asks the server, and how often (api.js has the routes):
//   on Mars          the site's plots, once a minute; the balance line: a
//                    signed-in player's balances every 15 s and the public
//                    reactors' meter once a minute, a spectator's the
//                    site's total every 30 s
//   near a plot      what stands on it, once a minute at most, one plot at a
//                    time, only once the camera has come down to it
//   a tap            one read of what stands there; the card it opens then
//                    reads that thing every 10 s while it is open
//   the ledger or    their tables every 10-15 s while open, the market's
//   the market       routes every 15 s (5 minutes once found missing)
// Nothing is asked per frame and nothing at all while the tab is hidden.
import './econ.css';
import { makeApi, poll } from './api.js';
import { createEconWorld } from './world.js';
import { createSheet } from './sheet.js';
import { h, table, act, refusal } from './dom.js';
import { joules, until, clock, perJoule, KIND, kindRank, shortId, sol as solNow, m3, span, soldFor } from './format.js';
import { recommended, SOIL_KG_M3 } from './price.js';

const PUBLIC_REACTORS = 3;
const NEAR_PLOT_M = 450, NEAR_DIST_M = 900, PLOT_READ_MS = 60000;

export function mountEcon(ctx, { scene, camera, orbit, el, site: siteOf, terrain, unfollow, onDrive }) {
  const api = makeApi(ctx.session);
  const world = createEconWorld({ camera, el, terrain });
  const root = h('div.econ');
  const line = h('button.econ-line', { type: 'button' });
  const card = h('div.econ-card');
  root.append(line, card);
  ctx.ui.append(root);
  // A drag or a wheel inside the card scrolls the card, never the camera behind it.
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'touchstart', 'touchmove', 'touchend', 'click', 'dblclick'])
    card.addEventListener(type, (e) => e.stopPropagation(), { passive: true });

  // What the screens share: names, the site's plots and what is known to stand on them.
  const S = {
    api, session: ctx.session, site: null, on: false,
    names: new Map(), things: new Map(), plots: [], plotThings: new Map(), landing: null,
    get me() { return ctx.session.player?.id ?? null; },
    nameOf(id) { return id == null ? '—' : S.names.get(id) ?? (S.things.get(id)?.name?.toUpperCase()) ?? shortId(id); },
    learn(owner) { if (owner?.id && owner.name) S.names.set(owner.id, owner.name.toUpperCase()); },
    thingName(id) {
      const t = S.things.get(id), p = !t && S.plots.find((q) => q.id === id);
      if (t) return t.name.toUpperCase();
      if (p) return 'PLOT ' + S.nameOf(p.owner?.id);
      resolve(id);
      return shortId(id);
    },
    flyTo, select, refreshLine: () => polls.line?.kick(), readPlot: (p) => readPlot(p), designName: (id) => designName(id),
  };
  const sheet = createSheet(S, root);
  // (Owed energy is pulled from the ledger: the line opens it there when something is owed.)
  line.onclick = () => sheet.open('ledger', mineLine?.title_J > 0 ? { form: 'pull' } : {});

  // Designs by name, for buy offers (which name a design, not a thing).
  const designNames = new Map();
  function designName(id) {
    if (!id) return '—';
    for (const t of S.things.values()) if (t.design_id === id) return t.name.toUpperCase();
    if (designNames.has(id)) return designNames.get(id) ?? shortId(id);
    designNames.set(id, null);
    api.design(id).then((d) => { if (d?.design?.name) { designNames.set(id, d.design.name.toUpperCase()); sheet.redraw(); } });
    return shortId(id);
  }
  // A thing named in a row before anything here has read it: one read of it, once, then the row is drawn again.
  const asked = new Set();
  function resolve(id) {
    if (!id || asked.has(id) || String(id).startsWith('plot-') || asked.size > 200) return;
    asked.add(id);
    api.thing(id).then((r) => {
      const t = r.thing;
      S.things.set(t.id, { ...(S.things.get(t.id) ?? {}), id: t.id, name: t.name, design_id: t.design_id, kind: t.kind, owner: t.owner, pos: r.state?.pos ?? t.state.pos, battery_Wh: r.state?.battery_Wh });
      S.learn(t.owner);
      sheet.redraw();
      if (selected) drawCard();
    }).catch(() => {});
  }
  let postTimer = 0, landedSeen = -1;
  // What the landed things know (names, owners, where they stand), and a post for each one not drawn (too far, or its design not built yet).
  function syncLanded() {
    const l = S.landed;
    if (!l || !S.on || l.version === landedSeen) return;
    landedSeen = l.version;
    const posts = [];
    for (const r of l.rows()) {
      const t = r.thing;
      S.things.set(t.id, { ...(S.things.get(t.id) ?? {}), id: t.id, name: t.name, design_id: t.design_id, kind: t.kind, owner: t.owner, pos: r.pos, battery_Wh: r.battery_Wh, embodied_mJ: t.embodied_mJ, soil_mJ: t.soil_mJ });
      S.learn(t.owner);
      if (!r.drawn && r.pos) posts.push({ id: t.id, pos: r.pos });
    }
    world.setThings(posts);
  }
  let polls = {}, nearTimer = 0, unwatch = null, selected = null, cardPoll = null;

  function stopAll() {
    for (const p of Object.values(polls)) p?.stop();
    polls = {};
    clearInterval(nearTimer); nearTimer = 0;
    clearInterval(postTimer); postTimer = 0;
  }
  function start() {
    stopAll();
    polls.land = poll(readLand, 60000);
    polls.line = poll(readLine, S.me ? 15000 : 30000);
    if (S.me) polls.pub = poll(readPublic, 60000);
    nearTimer = setInterval(readNear, 5000);
    postTimer = setInterval(syncLanded, 1000);
  }

  // ---- the plots and what stands on them
  async function landing() {
    if (S.landing?.site === S.site) return S.landing;
    const site = S.site;
    const file = await fetch(`/content/landing/${site}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const spots = file?.spots ?? [];
    const mid = spots.length ? [spots.reduce((s, p) => s + p.pos[0], 0) / spots.length, spots.reduce((s, p) => s + p.pos[1], 0) / spots.length] : [0, 0];
    return (S.landing = { site, mid, reactors: (file?.public_reactors?.positions ?? []).length || PUBLIC_REACTORS });
  }
  async function readLand() {
    const site = S.site, { mid } = await landing();
    const data = await api.land(site, mid[0], mid[1]);
    if (site !== S.site) return;
    S.plots = (data.parcels ?? []).filter((p) => p.kind === 'plot');
    for (const p of data.parcels ?? []) S.learn(p.owner);
    world.setPlots(S.plots, S.me);
    S.landed?.setPlots(S.plots);
    sheet.redraw(); sheet.landed();
  }
  async function readPlot(plot) {
    const [x0, z0, x1, z1] = plot.rect, site = S.site;
    // (With the landed things drawn (scenes/mars/landed.js) the read is theirs: one read serves both.)
    const data = S.landed ? { things: await S.landed.readPlot(plot) } : await api.near(site, (x0 + x1) / 2, (z0 + z1) / 2, Math.min(128, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 2)));
    if (site !== S.site) return [];
    const rows = (data.things ?? []).map((r) => ({ ...r.thing, now: r.state }))
      .filter((t) => { const [x, z] = t.now?.pos ?? t.state.pos; return x >= x0 && x <= x1 && z >= z0 && z <= z1; });
    for (const t of rows) { S.things.set(t.id, { id: t.id, name: t.name, design_id: t.design_id, kind: t.kind, owner: t.owner, pos: t.now?.pos ?? t.state.pos, battery_Wh: t.now?.battery_Wh ?? t.state.battery_Wh }); S.learn(t.owner); }
    S.plotThings.set(plot.id, { at: Date.now(), ids: rows.map((t) => t.id) });
    if (!S.landed) world.setThings([...S.plotThings.values()].flatMap((p) => p.ids).map((id) => S.things.get(id)).filter(Boolean));
    return rows.map((t) => S.things.get(t.id));
  }
  // Once the camera has come down near a plot, what stands on it is read (one plot each time, once a minute at most).
  function readNear() {
    if (document.hidden || !S.on || orbit.dist > NEAR_DIST_M || S.landed) return;
    const due = S.plots.map((p) => [p, Math.hypot((p.rect[0] + p.rect[2]) / 2 - orbit.tx, (p.rect[1] + p.rect[3]) / 2 - orbit.tz)])
      .filter(([p, d]) => d < NEAR_PLOT_M && Date.now() - (S.plotThings.get(p.id)?.at ?? 0) > PLOT_READ_MS)
      .sort((a, b) => a[1] - b[1])[0];
    if (due) readPlot(due[0]).catch(() => {});
  }

  // ---- the balance line
  let mineLine = null, siteLine = null, publicJ = null;
  async function readLine() {
    const site = S.site;
    if (S.me) {
      const data = await api.mine();
      if (site !== S.site) return;
      S.learn(data.owner);
      mineLine = data.balances?.find((b) => b.site === site) ?? null;
    } else {
      const data = await api.balances(site);
      if (site !== S.site) return;
      for (const b of data.balances ?? []) S.learn(b.owner);
      siteLine = { total_J: data.total_J, count: data.count };
    }
    sheet.redraw();
    drawLine();
  }
  // What the site's public reactors have given this sol: the commons' share of the day.
  async function readPublic() {
    const site = S.site, { reactors } = await landing();
    const all = await Promise.all(Array.from({ length: reactors }, (_, i) => api.thingEnergy(`public-${site}-reactor-${i + 1}`).catch(() => null)));
    if (site !== S.site) return;
    const today = solNow();
    publicJ = all.reduce((s, d) => s + (d?.sols?.find((x) => x.sol === today)?.generated_J ?? 0), 0);
    drawLine();
  }
  function drawLine() {
    const parts = [];
    if (S.me) {
      const b = mineLine;
      const held = b?.held_J;
      // HAVE: what you can spend here; LOCKED: what is set aside for your promises; STORED: what your banks hold;
      // FREE: what the site's public reactors, everyone's to charge from, have made this sol.
      parts.push(h('i', 'HAVE'), h('b.num', joules(b?.balance_J ?? 0)),
        h('i', 'LOCKED'), h('span.num', held == null ? '—' : joules(held)),
        h('i', 'STORED'), h('span.num', joules(b?.bank_J ?? 0)),
        ...(b?.title_J > 0 ? [h('i.owed', 'OWED ME'), h('span.num.owed', joules(b.title_J))] : [h('i', 'FREE'), h('span.num', publicJ == null ? '—' : joules(publicJ))]));
    } else if (siteLine) {
      parts.push(h('i', 'EVERYONE HAS'), h('b.num', joules(siteLine.total_J)), h('i', 'PLAYERS'), h('span.num', String(siteLine.count ?? 0)));
    }
    parts.push(h('i.go', '›'));
    line.replaceChildren(...parts);
    line.hidden = !S.on;
    // Large figures on a narrow phone: the line closes up (less space between letters and words) rather than be cut.
    line.classList.remove('tight');
    if (!line.hidden && line.scrollWidth > line.clientWidth) line.classList.add('tight');
  }

  // ---- the card: what a tap landed on
  function select(kind, id, extra = {}) {
    cardPoll?.stop(); cardPoll = null;
    if (!kind) { selected = null; card.replaceChildren(); card.hidden = true; world.pick(null); return; }
    if (selected?.id !== id) metersOpen = false;
    selected = { kind, id, ...extra, data: null };
    world.pick(id);
    card.hidden = false;
    drawCard();
    const mine = selected;
    cardPoll = poll(async () => {
      if (selected !== mine) return;
      mine.data = kind === 'plot' ? await readPlotCard(id) : await readThingCard(id);
      if (selected === mine) drawCard();
    }, 10000);
  }
  async function readThingCard(id) {
    const [got, energy, recharges] = await Promise.all([api.thing(id), api.thingEnergy(id).catch(() => null), api.recharges(id).catch(() => null)]);
    const t = got.thing;
    S.learn(t.owner);
    S.things.set(t.id, { ...(S.things.get(t.id) ?? {}), id: t.id, name: t.name, design_id: t.design_id, kind: t.kind, owner: t.owner, pos: got.state?.pos ?? t.state.pos, battery_Wh: got.state?.battery_Wh });
    const design = await api.design(t.design_id);
    const market = await sheet.marketFor(id);
    const fabricator = t.fabricator_W > 0 || !!design?.design?.parts?.some((q) => q.type === 'fabricator');
    const seen = market.offer ?? market.rental ?? market.loan ?? sheet.held(id);
    const digs = !!design?.design?.parts?.some((q) => q.type === 'scoop');
    const hasWheels = !!design?.design?.parts?.some((p) => p.type === 'wheel');
    const canDrive = hasWheels && (design?.stats?.perf?.drive_W == null || design.stats.perf.drive_W > 0);
    const mobile = t.kind === 'machine' && (canDrive || design?.stats?.perf?.hover_power_W > 0);
    // Mirror server manualDrive rules: running, waiting, paused, linked, or actively charging/discharging machines cannot be hand-driven.
    const activeTransfer = got.current?.kind === 'charge' || got.current?.kind === 'discharge';
    const busy = mobile && (['running', 'waiting', 'paused'].includes(t.status) || !!t.link || !!t.resume || activeTransfer);
    const battery_Wh = got.state?.battery_Wh ?? t.state?.battery_Wh ?? 0;
    const held = t.status === 'stopped' && (t.reason === 'invalid_design' || t.reason === 'books_error');
    const drivable = t.kind === 'machine' && canDrive && !busy && !held && battery_Wh > 0;
    return { thing: t, now: got.state, current: got.current ?? got.thing?.current ?? null, energy, recharges, cost_J: recommended(t, design?.stats), market, fabricator,
      power_W: t.fabricator_W ?? design?.stats?.perf?.fabricator_W ?? null, sold: seen ? soldFor(seen) : null, digs,
      design: design?.design ?? null, stats: design?.stats ?? null, hasWheels, mobile, busy, held, drivable };
  }
  async function readPlotCard(id) {
    const plot = S.plots.find((p) => p.id === id);
    if (!plot) return null;
    const things = await readPlot(plot);
    // The owner's holdings, public to anyone (docs/API.md): the server's own recommended price for each, and what the
    // owner has away from the plot. Without that read, what stands on the plot and the price worked out here.
    const held = (await api.holdingsOf(S.site, plot.owner?.id))?.holdings ?? null;
    const designs = await Promise.all(things.map((t) => api.design(t.design_id)));
    const market = await sheet.marketFor(id);
    const priced = things.map((t, i) => ({ ...t, cost_J: held?.find((x) => x.id === t.id)?.recommended_J ?? recommended(t, designs[i]?.stats) }));
    if (held) for (const x of held) if (!priced.some((t) => t.id === x.id)) priced.push({ id: x.id, name: x.name, kind: x.kind, design_id: x.design_id, owner: plot.owner, battery_Wh: x.battery_Wh, cost_J: x.recommended_J, away: true });
    // (As the server sums a plot: the seller's things on it. Its groundwork is not a public read, so it is left out here.)
    return { plot, things: priced, cost_J: priced.filter((t) => t.owner?.id === plot.owner?.id && !t.away).reduce((s, t) => s + (t.cost_J ?? 0), 0), market };
  }
  function drawCard() {
    if (!selected) return;
    const close = h('button.btn.quiet.econ-x', { type: 'button', 'aria-label': 'CLOSE', onclick: () => select(null) }, '×');
    const d = selected.data, site = S.site;
    if (selected.kind === 'plot') {
      const p = d?.plot ?? S.plots.find((x) => x.id === selected.id);
      if (!p) { card.replaceChildren(close); return; }
      const fill = (...parts) => card.replaceChildren(...parts.flat().filter(Boolean));
      const w = p.rect[2] - p.rect[0], hgt = p.rect[3] - p.rect[1];
      const banks = (d?.things ?? []).filter((t) => t.kind === 'placement' && t.battery_Wh > 0).reduce((s, t) => s + t.battery_Wh * 3600, 0);
      fill(
        h('div.econ-head', h('b', 'PLOT'), h('span.econ-owner', S.nameOf(p.owner?.id)), close),
        h('div.econ-kv', h('i', 'SIZE'), h('span.num', `${Math.round(w)} × ${Math.round(hgt)} m`), h('i', 'SHIP'), h('span.num', String(p.ship_number ?? p.ship ?? '—')), h('i', p.open ? 'OPEN' : 'CLOSED')),
        offerLine(d?.market),
        table([{ label: 'ON IT' }, { label: 'TO MAKE', num: true }], (d?.things ?? []).map((t) => ({
          cells: [t.name.toUpperCase() + (t.owner?.id !== p.owner?.id ? ' · ' + S.nameOf(t.owner?.id) : '') + (t.away ? ' · AWAY' : ''), joules(t.cost_J)],
          onclick: () => select('thing', t.id),
        })), { empty: d ? 'NOTHING' : '—' }),
        h('div.econ-kv', h('i', 'TO MAKE'), h('b.num', d ? joules(d.cost_J) : '—'), h('i', 'STORED'), h('span.num', d ? joules(banks) : '—')),
        actions('plot', p.id, p.owner?.id, d?.market),
      );
      return;
    }
    const t = d?.thing ?? S.things.get(selected.id);
    const name = (t?.name ?? selected.name ?? shortId(selected.id)).toUpperCase();
    const today = d?.energy?.sols?.[0];
    const kinds = Object.entries(today?.kinds ?? {}).sort((a, b) => kindRank(a[0]) - kindRank(b[0]));
    const rent = d?.market?.rental;
    if (t?.kind === 'machine') { drawVehicle(d, t, name, close, today, kinds, rent); return; }
    card.replaceChildren(...[
      h('div.econ-head', h('b', name), h('span.econ-owner', S.nameOf(t?.owner?.id)), close),
      stateLine(d, t),
      rent?.renter ? h('div.econ-kv', h('i', 'LESSOR'), h('span', S.nameOf(rent.lessor.id)), h('i', 'RETURNS'), h('span.num', until(rent.ends_at))) : null,
      offerLine(d?.market),
      table([{ label: today ? `SOL ${today.sol}${today.open || today.sol >= (d.energy.sol ?? today.sol) ? '' : ' CLOSED'}` : 'THIS SOL' }, { label: 'ENERGY', num: true }, { label: 'TIME', num: true }],
        kinds.map(([k, v]) => [KIND[k] ?? k.replace(/_/g, ' ').toUpperCase(), joules(v.J), spanOf(v.ms)]), { empty: d ? 'NOTHING METERED' : '—' }),
      d?.recharges?.recharges?.length ? table([{ label: 'RECHARGES' }, { label: 'AT' }, { label: 'IN', num: true }, { label: 'LOST', num: true }],
        d.recharges.recharges.slice(0, 3).map((r) => [`${clock(r.t0, site)}–${clock(r.t1, site)}`, S.thingName(r.source_id), joules(r.charged_J), joules(r.lost_J)])) : null,
      h('div.econ-kv',
        d?.now?.battery_Wh != null && (t?.kind === 'machine' || d.now.battery_Wh > 0) ? [h('i', t?.kind === 'machine' ? 'BATTERY' : 'STORED'), h('span.num', joules(d.now.battery_Wh * 3600))] : null,
        h('i', 'TO MAKE'), h('b.num', d ? joules(d.cost_J) : '—')),
      d?.sold ? h('div.econ-kv', h('i', d.sold)) : null,
      soilLine(d),
      d?.market?.order ? h('div.econ-kv', h('i', 'WANTS'), h('span.num', m3(d.market.order.remaining_m3)), h('span', d.market.order.soil.toUpperCase()), h('i', 'AT'), h('span.num', joules(d.market.order.price_J_per_m3) + '/m³')) : null,
      ...(d?.fabricator ? buildLines(d, t) : []),
      actions('thing', selected.id, t?.owner?.id, d?.market, t),
    ].filter(Boolean));
  }
  // ---- a vehicle: what a person needs first (who, what it is doing, its energy, DRIVE), the market and meters folded below
  let metersOpen = false;
  function drawVehicle(d, t, name, close, today, kinds, rent) {
    const site = S.site;
    const now_Wh = d?.now?.battery_Wh ?? t.battery_Wh ?? null;
    const cap_Wh = d?.stats?.perf?.battery_Wh ?? null;
    const frac = now_Wh != null && cap_Wh > 0 ? Math.max(0, Math.min(1, now_Wh / cap_Wh)) : null;
    const energy = h('div.econ-energy',
      h('div.econ-kv', h('i', 'BATTERY'), h('b.num', now_Wh == null ? '—' : joules(now_Wh * 3600)),
        now_Wh != null ? h('span.num.dim', `${(now_Wh / 1000).toPrecision(3)} kWh`) : null,
        frac != null ? h('span.num.dim', `${Math.round(frac * 100)}%`) : null),
      frac != null ? h('div.econ-bar' + (frac < 0.15 ? '.low' : ''), h('div', { style: `width:${(frac * 100).toFixed(1)}%` })) : null);
    const drive = driveRow(d, t);
    const toggle = h('button.btn.quiet.econ-more', { type: 'button', 'aria-expanded': String(metersOpen), onclick: () => { metersOpen = !metersOpen; drawCard(); } },
      metersOpen ? 'MARKET & METERS ▴' : 'MARKET & METERS ▾');
    const details = metersOpen ? h('div.econ-details', [
      rent?.renter ? h('div.econ-kv', h('i', 'LESSOR'), h('span', S.nameOf(rent.lessor.id)), h('i', 'RETURNS'), h('span.num', until(rent.ends_at))) : null,
      offerLine(d?.market),
      table([{ label: today ? `SOL ${today.sol}${today.open || today.sol >= (d.energy.sol ?? today.sol) ? '' : ' CLOSED'}` : 'THIS SOL' }, { label: 'ENERGY', num: true }, { label: 'TIME', num: true }],
        kinds.map(([k, v]) => [KIND[k] ?? k.replace(/_/g, ' ').toUpperCase(), joules(v.J), spanOf(v.ms)]), { empty: d ? 'NOTHING METERED' : '—' }),
      d?.recharges?.recharges?.length ? table([{ label: 'RECHARGES' }, { label: 'AT' }, { label: 'IN', num: true }, { label: 'LOST', num: true }],
        d.recharges.recharges.slice(0, 3).map((r) => [`${clock(r.t0, site)}–${clock(r.t1, site)}`, S.thingName(r.source_id), joules(r.charged_J), joules(r.lost_J)])) : null,
      h('div.econ-kv', h('i', 'TO MAKE'), h('b.num', d ? joules(d.cost_J) : '—')),
      d?.sold ? h('div.econ-kv', h('i', d.sold)) : null,
      d?.market?.order ? h('div.econ-kv', h('i', 'WANTS'), h('span.num', m3(d.market.order.remaining_m3)), h('span', d.market.order.soil.toUpperCase()), h('i', 'AT'), h('span.num', joules(d.market.order.price_J_per_m3) + '/m³')) : null,
      actions('thing', selected.id, t?.owner?.id, d?.market, t),
    ].filter(Boolean)) : null;
    card.replaceChildren(...[
      h('div.econ-head', h('b', name), h('span.econ-owner', S.nameOf(t?.owner?.id)), close),
      stateLine(d, t),
      energy,
      soilLine(d),
      drive,
      ...(d?.fabricator ? buildLines(d, t) : []),
      toggle,
      details,
    ].filter(Boolean));
  }
  /** DRIVE for a vehicle standing still with energy in it; otherwise why not, in a word or two. */
  function driveRow(d, t) {
    if (!d || !d.mobile || !onDrive) return null;
    if (d.held) return null;
    if (d.busy) return h('div.econ-acts.econ-drive', h('button.btn', { type: 'button', disabled: true }, 'DRIVE'), h('span.dim', 'IN USE · ON A PROGRAM'));
    if (!d.drivable) return h('div.econ-acts.econ-drive', h('button.btn', { type: 'button', disabled: true }, 'DRIVE'), h('span.dim', 'BATTERY EMPTY'));
    const isOwner = !!S.me && t.owner?.id === S.me;
    const go = () => {
      onDrive({ id: t.id, thing: t, now: d.now, design: d.design, stats: d.stats, isOwner });
      select(null);
    };
    return h('div.econ-acts.econ-drive', h('button.btn.primary', { type: 'button', onclick: go }, 'DRIVE'),
      h('span.dim', isOwner ? 'USES VEHICLE ENERGY' : 'LOCAL DRIVE · VEHICLE BATTERY'));
  }
  const spanOf = (ms) => (!ms ? '—' : ms >= 3600e3 ? `${(ms / 3600e3).toPrecision(3)} H` : ms >= 60e3 ? `${Math.round(ms / 60e3)} MIN` : `${Math.round(ms / 1e3)} S`);
  // What a machine is doing, in a word: its work, ASLEEP when it has no orders (it draws nothing then: docs/WORLD.md),
  // or why it stopped. A thing the design rules now reject is held where it stands, and says so.
  const DOING = { drive: 'DRIVING', dig: 'DIGGING', dump: 'TIPPING', transfer: 'LOADING', load: 'BEING LOADED', grade: 'GRADING', sinter: 'PAVING',
    charge: 'CHARGING', discharge: 'GIVING POWER', build: 'BUILDING', wait: 'WAITING', waiting: 'WAITING', paused: 'PAUSED' };
  function stateLine(d, t) {
    if (!t || !d) return null;
    const words = [];
    if (t.status === 'stopped' && t.reason === 'invalid_design') words.push('HELD', 'DESIGN NO LONGER PASSES', t.frozen_bank ? 'ITS ENERGY FROZEN' : null);
    else if (t.kind !== 'machine') return null;
    else if (t.status === 'stopped') words.push('STOPPED', t.reason ? refusal({ data: { error: t.reason } }) : null);
    else if (t.status === 'idle' && !t.plan?.length && !t.idle) words.push('ASLEEP', 'NO ORDERS');
    else words.push(DOING[d.now?.activity] ?? (t.status === 'idle' ? 'STANDING BY' : 'AT WORK'), t.waiting?.reason ? refusal({ data: { error: t.waiting.reason } }) : null);
    const out = h('div.econ-kv', words.filter(Boolean).map((w, i) => (i ? h('span', w) : h('b', w))));
    // A digger boxed in by its own cut: its owner can send it out by the engine's escape, toward a point within 20 m.
    if (t.owner?.id === S.me && t.status === 'stopped' && ['no_path', 'no_exit', 'dig_blocked'].includes(t.reason) && d.digs) {
      out.append(h('button.btn' + (escapeFor === t.id ? '.primary' : ''), { type: 'button', onclick: () => { escapeFor = escapeFor === t.id ? null : t.id; drawCard(); } }, escapeFor === t.id ? 'TAP THE WAY OUT' : 'DIG OUT'));
    }
    return out;
  }
  let escapeFor = null;
  /** Soil aboard and what it cost (docs/ECONOMY.md, slice 4): its embodied energy, and a machine's draw not yet given to any soil. */
  function soilLine(d) {
    const t = d?.thing, load = d?.now?.load_m3;
    if (!t || (!(load > 0) && !t.soil_mJ && !t.pending_mJ)) return null;
    return h('div.econ-kv', load > 0 ? [h('i', 'SOIL'), h('span.num', m3(load))] : null,
      t.soil_mJ ? [h('i', 'SOIL COST'), h('span.num', joules(t.soil_mJ / 1000))] : null,
      t.pending_mJ ? [h('i', 'TRIP COST'), h('span.num', joules(t.pending_mJ / 1000))] : null);
  }
  // ---- a fabricator: its job, and for its owner what it can build (docs/ECONOMY.md, slice 5; the build command of docs/WORLD.md)
  let buildOpen = false, buildList = null, buildPick = null;
  function buildLines(d, t) {
    const job = t.build, out = [];
    if (job) {
      const f = job.total_mJ > 0 ? job.used_mJ / job.total_mJ : 0, left = d.power_W > 0 ? (job.total_mJ - job.used_mJ) / 1000 / d.power_W * 1000 : NaN;
      out.push(h('div.econ-kv', h('i', 'BUILDING'), h('span', S.designName(job.design_id)), h('span.num', f < 0.1 ? `${(f * 100).toFixed(1)}%` : `${Math.round(f * 100)}%`), h('i', 'LEFT'), h('span.num', span(left))));
      // Where this round's energy comes from: live generation first, the banks for the rest (docs/WORLD.md, build).
      const p = d.current?.kind === 'build' ? d.current.power : null, total = p ? (p.generation_Wh ?? 0) + (p.storage_Wh ?? 0) : 0;
      if (total > 0) out.push(h('div.econ-kv', h('i', 'POWER FROM'), h('span', `GENERATORS ${Math.round(100 * p.generation_Wh / total)}%`), h('span', `BANKS ${Math.round(100 * p.storage_Wh / total)}%`)));
    } else if (d.power_W) out.push(h('div.econ-kv', h('i', 'FABRICATOR'), h('span.num', `${(d.power_W / 1000).toPrecision(3)} kW`), h('i', 'IDLE')));
    if (t.owner?.id !== S.me) return out;
    if (job) out.push(h('div.econ-acts', act('STOP BUILD', () => api.stopBuild(t.id), { then: () => cardPoll?.kick() })));
    else out.push(h('div.econ-acts', h('button.btn' + (buildOpen ? '.primary' : ''), { type: 'button', onclick: () => { buildOpen = !buildOpen; if (buildOpen) loadBuilds(); drawCard(); } }, 'BUILD')));
    if (!job && buildOpen) {
      const rows = (buildList ?? []).map((x) => ({
        cells: [x.name.toUpperCase(), m3(x.mass_kg / SOIL_KG_M3), joules(x.cost_J), d.power_W ? span(x.cost_J / d.power_W * 1000) : '—'],
        mark: buildPick === x.id, onclick: () => { buildPick = buildPick === x.id ? null : x.id; drawCard(); },
      }));
      const i = rows.findIndex((r) => r.mark);
      if (i >= 0) rows.splice(i + 1, 0, { span: 4, cells: [h('div.econ-acts', act('BUILD ' + buildList[i].name.toUpperCase(), () => api.build(t.id, buildList[i].id), { primary: true, then: () => { buildOpen = false; cardPoll?.kick(); } }))] });
      out.push(h('div.econ-scroll', table([{ label: 'DESIGN' }, { label: 'SOIL', num: true }, { label: 'ENERGY', num: true }, { label: 'TIME', num: true }], rows, { empty: buildList ? 'NONE' : '—' })));
    }
    return out;
  }
  async function loadBuilds() {
    if (buildList) return;
    const [pub, own] = await Promise.all([api.designList('published=1&limit=100').catch(() => null), api.designList('owner=me&limit=100').catch(() => null)]);
    const seen = new Set();
    buildList = [...(own?.designs ?? []), ...(pub?.designs ?? [])].filter((x) => !seen.has(x.id) && seen.add(x.id) && x.cost_J > 0).sort((a, b) => a.cost_J - b.cost_J);
    drawCard();
  }
  /** What the market says of this thing or plot: on offer, a socket, pledged. */
  function offerLine(m) {
    const parts = [];
    if (m?.offer) parts.push(h('i', 'OFFERED'), h('b.num', joules(m.offer.price_J)), h('i', 'UNTIL'), h('span.num', until(m.offer.expires_at)));
    if (m?.socket) parts.push(h('i', 'SELLS POWER AT'), h('span.num', perJoule(m.socket.price)));
    if (m?.loan) parts.push(h('i', m.loan.lender ? 'SECURES A LOAN FROM' : 'OFFERED AS SECURITY FOR'), h('span', m.loan.lender ? S.nameOf(m.loan.lender.id) : joules(m.loan.J)));
    return parts.length ? h('div.econ-kv', parts) : null;
  }
  /** What the signed-in player can do with this thing or plot from here: each opens its form in the market. */
  function actions(kind, id, owner, market, thing) {
    const out = [];
    const go = (form) => () => sheet.open('market', { form, asset: { kind, id } });
    if (!S.me) return null;
    if (owner === S.me) {
      out.push(h('button.btn', { type: 'button', onclick: go('sell') }, 'SELL'));
      if (kind === 'thing') out.push(h('button.btn', { type: 'button', onclick: go('rent') }, 'RENT OUT'));
      out.push(h('button.btn', { type: 'button', onclick: go('give') }, 'GIVE'));
      if (kind === 'thing' && !market?.socket && thing?.kind === 'placement' && (thing.battery_Wh ?? selected?.data?.now?.battery_Wh) > 0) out.push(h('button.btn', { type: 'button', onclick: go('socket') }, 'SELL POWER'));
      out.push(h('button.btn', { type: 'button', onclick: go('borrow') }, 'BORROW'));
    } else if (owner && S.names.get(owner) !== 'FOUNDER' && S.names.get(owner) !== 'PUBLIC') {
      if (market?.offer) out.push(act('BUY ' + joules(market.offer.price_J), () => api.takeOffer(market.offer.id), { primary: true, then: () => { sheet.kick(); cardPoll?.kick(); S.refreshLine(); } }));
      if (market?.rental && !market.rental.renter) out.push(h('button.btn', { type: 'button', onclick: () => sheet.open('market', { row: 'rental:' + market.rental.id }) }, 'RENT'));
      out.push(h('button.btn', { type: 'button', onclick: () => sheet.open('ledger', { form: 'pay', to: owner }) }, 'PAY'));
    }
    return out.length ? h('div.econ-acts', out) : null;
  }

  // ---- the camera
  function flyTo(pos, dist = 160) {
    if (!pos) return;
    sheet.close();
    unfollow?.();
    const from = { tx: orbit.tx, tz: orbit.tz, yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, fov: camera.fov, up: orbit.up || 0 };
    orbit.place = null;
    orbit.goal = { from, to: { tx: pos[0], tz: pos[1], yaw: orbit.yaw, pitch: Math.max(orbit.pitch, 28), dist, fov: camera.fov, up: 0 }, t: 0, place: null };
  }

  return {
    /** The site is on show (not the test range). */
    enter(id, query = {}) {
      if (query.econ === '0') return;
      if (id !== S.site) { S.site = id; S.plots = []; S.plotThings.clear(); S.things.clear(); world.setPlots([], null); world.setThings([]); mineLine = siteLine = publicJ = null; select(null); }
      S.on = true;
      if (!world.object.parent) scene.add(world.object);
      world.rebuild();
      start();
      unwatch?.(); unwatch = ctx.session.onChange(() => { if (!S.on) return; start(); drawLine(); world.setPlots(S.plots, S.me); if (selected) drawCard(); sheet.signed(); });
      drawLine();
      root.hidden = false;
      if (query.pick) select(query.pick.startsWith('plot-') ? 'plot' : 'thing', query.pick);
      if (query.econ === 'ledger' || query.econ === 'market') sheet.open(query.econ);
    },
    exit() {
      S.on = false;
      stopAll(); unwatch?.(); unwatch = null;
      select(null); sheet.close();
      root.hidden = true;
    },
    /**
     * A tap on the site that hit no working machine. placeBound: the scene
     * would fly to one of its places for it. True: it was the economy's.
     */
    tap(x, y, placeBound) {
      if (!S.on) return false;
      if (escapeFor) {
        // The way out for a boxed-in digger: where the finger falls on the ground.
        const g = world.ground(x, y), id = escapeFor;
        escapeFor = null;
        if (g) api.command(id, { kind: 'dig', escape: [Math.round(g[0] * 100) / 100, Math.round(g[1] * 100) / 100] })
          .then(() => cardPoll?.kick(), (err) => { card.querySelector('.econ-head span')?.replaceChildren(refusal(err)); });
        drawCard();
        return true;
      }
      const drawn = S.landed?.pick(x, y, el, camera);
      if (drawn) { select('thing', drawn); return true; }
      const post = world.postAt(x, y);
      if (post) { select('thing', post.id); return true; }
      const g = world.ground(x, y);
      const plot = g && world.plotAt(g[0], g[1]);
      if (plot) { select('plot', plot.id); return true; }
      if (placeBound) return false;
      if (!g) { select(null); return true; }
      const site = S.site;
      api.near(site, g[0], g[1], 32).then((data) => {
        if (site !== S.site) return;
        const hit = (data.things ?? []).find((r) => r.distance_m < 12);
        if (hit) { S.learn(hit.thing.owner); select('thing', hit.thing.id); } else select(null);
      }).catch(() => select(null));
      return true;
    },
    /** A working machine was tapped (the scene follows it): its card. */
    thing(id) { if (S.on) select('thing', id); },
    /** The landed things drawn on the site (scenes/mars/landed.js), or null. */
    setLanded(l) { S.landed = l; landedSeen = -1; l?.setPlots(S.plots); if (!l) world.setThings([]); },
    get state() { return S; },
    get sheet() { return sheet; },
  };
}
