// The site's ledger and its market: hairline tables over the dimmed world,
// opened from the balance line and shut by CLOSE (or by flying to something
// in them). The only thing here that covers the world, and only when asked.
//
// LEDGER  energy by sol (tap a sol for its uses by kind), balances, payments
//         and trades, open gifts; signed in: pay, give, accept, decline.
// MARKET  offers with their price beside the recommended one, rentals, loan
//         requests, sockets and the tape; tap a row for where it stands and
//         what can be done with it; delivery orders for soil and the
//         deliveries made. Signed in: everything an agent can do.
import { poll, isMissing } from './api.js';
import { h, table, label, field, select, act } from './dom.js';
import { joules, when, until, perJoule, parseJoules, KIND, kindRank, shortId, m3, perM3, soldFor } from './format.js';
import { SOL_MS, marsTime } from '@shared/marstime.js';
const solOf = (t) => marsTime(t).sol;

const MARKET_FRESH_MS = 30000;

export function createSheet(S, root) {
  const api = S.api;
  const el = h('div.econ-sheet', { hidden: true });
  const tabs = h('div.econ-tabs');
  const body = h('div.econ-body');
  el.append(tabs, body);
  root.append(el);
  // Fingers scroll the sheet, not the world under it.
  for (const type of ['pointerdown', 'wheel', 'touchstart']) el.addEventListener(type, (e) => e.stopPropagation(), { passive: true });

  let tab = null, polls = [], opts = {}, fresh = false;
  const data = { energy: null, olderSols: [], sol: null, balances: null, ledger: null, gifts: null, offers: null, rentals: null, loans: null, sockets: null, trades: null, orders: null, deliveries: null };
  const missing = new Set();
  let marketAt = 0, openRow = null, mineAssets = null;

  function stop() { for (const p of polls) p.stop(); polls = []; }
  function open(next, o = {}) {
    opts = o;
    if (o.row) openRow = o.row;
    el.hidden = false;
    document.body.classList.add('econ-open');
    fresh = !!o.form;
    if (tab !== next) { tab = next; stop(); start(); }
    render();
    if (o.form) requestAnimationFrame(() => body.querySelector(`[data-form="${o.form}"]`)?.scrollIntoView({ block: 'center' }));
  }
  function close() {
    if (el.hidden) return;
    stop(); tab = null; openRow = null;
    el.hidden = true;
    document.body.classList.remove('econ-open');
  }
  const guard = (key, fn) => async () => {
    try { await fn(); missing.delete(key); }
    catch (err) { if (isMissing(err)) missing.add(key); else throw err; }
    finally { if (!el.hidden) render(); }
  };
  function start() {
    const site = S.site;
    const same = (fn) => async () => { if (site === S.site) await fn(); };
    if (tab === 'ledger') {
      polls.push(poll(guard('energy', same(async () => { data.energy = await api.siteEnergy(site); })), 10000));
      polls.push(poll(guard('balances', same(async () => { data.balances = await api.balances(site); for (const b of data.balances.balances ?? []) S.learn(b.owner); })), 15000));
      polls.push(poll(guard('ledger', same(async () => { data.ledger = await api.ledger(site); })), 15000));
      polls.push(poll(guard('gifts', same(async () => { data.gifts = await api.gifts(site); })), 15000));
      polls.push(poll(guard('books', same(async () => { data.books = await api.books(site); })), 60000));
      polls.push(poll(guard('trades', same(async () => { data.trades = await api.trades(site); })), 15000));
    } else {
      polls.push(poll(guard('power', same(async () => { data.power = await api.powerOrders(site); })), 10000));
      if (S.me) polls.push(poll(guard('slots', same(() => readSlots(site))), 30000));
      polls.push(poll(guard('receipts', same(async () => { data.receipts = await api.powerReceipts(site); })), 20000));
      // (Nine books on this tab: the slow-moving ones every half minute, so the tab keeps well inside an address's 120 reads a minute.)
      for (const k of ['offers', 'rentals', 'loans', 'sockets', 'trades', 'orders', 'deliveries']) polls.push(poll(guard(k, same(async () => { data[k] = learn(await api[k](site)); marketAt = Date.now(); })), 30000));
    }
    if (S.me) assets();
  }
  /** Names that come with the market's rows. */
  function learn(d) {
    for (const rows of Object.values(d ?? {})) if (Array.isArray(rows)) for (const r of rows) for (const k of ['owner', 'lessor', 'renter', 'borrower', 'lender']) S.learn(r?.[k]);
    return d;
  }
  const kick = () => { for (const p of polls) p.kick(); };

  // ---- what the signed-in player has here, for the forms
  // (Two banks of one ship read the same: the number the landing gave each tells them apart.)
  const numbered = (t) => (t.name ?? shortId(t.id)).toUpperCase() + (/-\d+$/.test(t.id) ? ' ' + t.id.split('-').pop() : '');
  async function assets(force = false) {
    if (!S.me) { mineAssets = null; return; }
    if (mineAssets && !force && Date.now() - mineAssets.at < 60000) return;
    const site = S.site;
    // What the player holds here (docs/API.md, holdings: machines and placements, banks and bins included), and their plots.
    const [land, held] = await Promise.all([api.myLand().catch(() => null), api.holdings(site).catch((err) => ({ refused: err?.status === 429 || err?.status === 503 }))]);
    // (A refused read is asked again shortly: the forms' choices come from it.)
    if (held?.refused) { setTimeout(() => { if (!el.hidden) assets(true); }, 6000); return; }
    // (/api/land lists plots at both sites: these are the ones of this site's land.)
    const plots = (land?.parcels ?? []).filter((p) => p.kind === 'plot' && S.plots.some((q) => q.id === p.id));
    const list = plots.map((p) => ({ kind: 'plot', id: p.id, name: `PLOT ${p.ship ?? ''}`.trim() }));
    if (held?.holdings) {
      for (const t of held.holdings) {
        const fab = t.kind === 'placement' && t.hopper_m3 > 0 && !!(await api.design(t.design_id))?.design?.parts?.some((q) => q.type === 'fabricator');
        list.push({ kind: 'thing', id: t.id, name: numbered(t), design_id: t.design_id, bank: !!t.bank, fab, bin: t.kind === 'placement' && t.hopper_m3 > 0, hopper_m3: t.hopper_m3 ?? 0, load_m3: t.load_m3 ?? 0, machine: t.kind === 'machine', recommended_J: t.recommended_J });
        S.things.set(t.id, { ...(S.things.get(t.id) ?? {}), id: t.id, name: t.name, design_id: t.design_id, kind: t.kind, owner: S.things.get(t.id)?.owner ?? { id: S.me }, pos: t.pos, battery_Wh: t.battery_Wh });
      }
      if (site === S.site) { mineAssets = { at: S.plots.length ? Date.now() : 0, list }; if (!el.hidden) render(); }
      return;
    }
    // (Without the holdings route: what stands on the player's plots, and their machines.)
    const machines = await api.myMachines().catch(() => null);
    await Promise.all(plots.map((p) => S.readPlot(S.plots.find((q) => q.id === p.id)).catch(() => [])));
    const seen = new Set();
    for (const t of S.things.values()) if (t.owner?.id === S.me) { seen.add(t.id); list.push({ kind: 'thing', id: t.id, name: numbered(t), design_id: t.design_id, bank: t.kind === 'placement' && t.battery_Wh > 0 }); }
    for (const m of machines?.machines ?? []) {
      const t = m.thing ?? m;
      if (t.site && t.site !== site || seen.has(t.id)) continue;
      list.push({ kind: 'thing', id: t.id, name: numbered(t), design_id: t.design_id });
    }
    // (Read before the site's plots are known it is kept only until they are: landed() reads it again.)
    if (site === S.site) { mineAssets = { at: S.plots.length ? Date.now() : 0, list }; if (!el.hidden) render(); }
  }

  // ---- the market, for a card: what is on offer, rented, pledged or a socket here
  async function marketFor(id) {
    if (Date.now() - marketAt > MARKET_FRESH_MS) {
      marketAt = Date.now();
      const site = S.site;
      await Promise.all(['offers', 'rentals', 'loans', 'sockets', 'orders'].map((k) => api[k](site).then((d) => { if (site === S.site) data[k] = learn(d); }).catch(() => {})));
    }
    return {
      offer: data.offers?.offers?.find((o) => o.side === 'sell' && o.asset?.id === id) ?? null,
      rental: data.rentals?.rentals?.find((r) => r.asset?.id === id) ?? null,
      loan: data.loans?.loans?.find((l) => l.pledge?.id === id) ?? null,
      socket: data.sockets?.sockets?.find((s) => s.bank === id) ?? null,
      order: data.orders?.orders?.find((o) => o.bin === id) ?? null,
    };
  }

  // ---- drawing
  const name = (id) => S.nameOf(id);
  const what = (asset, fallback) => (asset ? (asset.kind === 'plot' ? 'PLOT ' + name(S.plots.find((p) => p.id === asset.id)?.owner?.id) : (fallback ?? S.thingName(asset.id)).toUpperCase()) : (fallback ?? '—').toUpperCase());
  const where = (asset, pos) => {
    if (pos) return pos;
    if (asset?.kind === 'plot') { const p = S.plots.find((q) => q.id === asset.id); return p ? [(p.rect[0] + p.rect[2]) / 2, (p.rect[1] + p.rect[3]) / 2] : null; }
    return S.things.get(asset?.id)?.pos ?? null;
  };
  /** Fly to where an asset stands: from what is known, else one read of the thing. */
  async function fly(asset, pos) {
    let at = where(asset, pos);
    if (!at && asset?.kind === 'thing') at = await api.thing(asset.id).then((r) => r.state?.pos ?? r.thing?.state?.pos).catch(() => null);
    if (at) { S.flyTo(at, asset?.kind === 'plot' ? 260 : 120); S.select(asset.kind, asset.id); }
  }
  const after = (fn) => (out) => { kick(); assets(true); S.refreshLine(); fn?.(out); };

  function render() {
    tabs.replaceChildren(
      h('button.btn.quiet' + (tab === 'ledger' ? '.on' : ''), { type: 'button', onclick: () => open('ledger') }, 'LEDGER'),
      h('button.btn.quiet' + (tab === 'market' ? '.on' : ''), { type: 'button', onclick: () => open('market') }, 'MARKET'),
      h('span.econ-site', S.site?.toUpperCase()),
      h('button.btn.quiet', { type: 'button', onclick: close }, 'CLOSE'),
    );
    // Fields being typed in are kept: only the tables are drawn again.
    const keep = new Map([...body.querySelectorAll('[data-form]')].map((f) => [f.dataset.form, f]));
    const parts = tab === 'ledger' ? ledger() : market();
    const top = body.scrollTop;
    body.replaceChildren(...parts.flat().filter(Boolean).map((p) => (p.dataset?.form && keep.has(p.dataset.form) && !fresh ? refresh(keep.get(p.dataset.form), p) : p)));
    body.scrollTop = top;
    fresh = false;
  }

  /** A form kept while typing in it takes the choices of the one drawn now (owners and assets learnt since). */
  function refresh(kept, drawn) {
    const now = drawn.querySelectorAll('select');
    kept.querySelectorAll('select').forEach((sel, i) => {
      if (!now[i]) return;
      const v = sel.value;
      sel.replaceChildren(...[...now[i].options].map((o) => o.cloneNode(true)));
      sel.value = [...sel.options].some((o) => o.value === v) ? v : now[i].value;
    });
    return kept;
  }

  // The site's books, checked by the server at each sol's end (docs/API.md, Books): one line, in plain words.
  function booksLine() {
    const b = data.books;
    if (!b) return null;
    const when = b.last_audit ? `SOL ${b.last_audit_sol ?? solOf(b.last_audit)}` : 'NOT YET';
    const wrong = [b.violations?.length ? `${b.violations.length} SUMS DO NOT ADD UP` : null, b.books_errors?.length ? `${b.books_errors.length} THINGS HELD FOR AN ERROR` : null,
      b.grid_links_stopped?.length ? `${b.grid_links_stopped.length} GRID LINKS STOPPED` : null, b.deadlines_deferred?.length ? `${b.deadlines_deferred.length} DEADLINES WAITING` : null].filter(Boolean);
    const verdict = b.verdict === 'clean' && !wrong.length ? 'OK' : b.verdict === 'pending' ? 'NOT CHECKED YET' : b.verdict === 'incomplete' ? 'CHECK NOT FINISHED' : wrong.join(' · ') || b.verdict.toUpperCase();
    if (!b.last_audit || b.verdict === 'pending') return h('div.econ-note-line.dim', 'BOOKS NOT CHECKED YET · AT THE END OF EACH SOL');
    return h('div.econ-note-line' + (verdict === 'OK' ? '' : '.mark'), `BOOKS CHECKED ${when} · ${verdict}`);
  }

  // ---- LEDGER
  function ledger() {
    const out = [booksLine()];
    const sols = [...(data.energy?.sols ?? []), ...data.olderSols];
    const pick = sols.find((s) => s.sol === data.sol) ?? sols[0];
    out.push(label('ENERGY BY SOL'), table(
      [{ label: 'SOL' }, { label: 'MADE', num: true }, { label: 'STORED', num: true }, { label: 'LOST', num: true }, { label: 'WASTED', num: true }, { label: 'USED', num: true }],
      sols.map((s) => ({ cells: [s.sol + (s.open ? '·' : ''), joules(s.generated_J), joules(s.stored_J), joules(s.lost_J), joules(s.curtailed_J), joules(s.used_J)], mark: s === pick, onclick: () => { data.sol = s.sol; render(); } })),
      { empty: missing.has('energy') ? '—' : data.energy ? 'NOTHING METERED' : '—' }));
    const more = data.olderSols.length ? data.olderAfter : data.energy?.after;
    if (more != null) out.push(h('div.econ-acts', act('OLDER', async () => {
      const page = await api.siteEnergy(S.site, more);
      data.olderSols.push(...(page.sols ?? [])); data.olderAfter = page.after; render();
    })));
    if (pick) {
      const kinds = Object.entries(pick.kinds ?? {}).sort((a, b) => kindRank(a[0]) - kindRank(b[0]));
      // (No time column here: at a site every kind is a sum over many machines and generators, and their hours added
      // together can come to more than the sol. A thing's own card, where the time is that thing's, keeps it.)
      out.push(label(`SOL ${pick.sol} IN DETAIL`, pick.open ? h('span.dim', 'SO FAR') : null), table([{ label: 'WHAT' }, { label: 'ENERGY', num: true }],
        kinds.map(([k, v]) => [KIND[k] ?? k.replace(/_/g, ' ').toUpperCase(), joules(v.J)])));
    }
    const b = data.balances;
    out.push(label('BALANCES', b ? h('span.num', `ALL ${joules(b.total_J)}`) : null), table(
      [{ label: 'PLAYER' }, { label: 'BALANCE', num: true }, { label: 'STORED', num: true }, { label: 'CREDIT', num: true }],
      (b?.balances ?? []).map((r) => ({ cells: [name(r.owner.id), joules(r.balance_J), joules(r.bank_J), r.title_J ? joules(r.title_J) : '0'], mark: r.owner.id === S.me,
        onclick: S.me && r.owner.id !== S.me ? () => { opts = { form: 'pay', to: r.owner.id }; fresh = true; render(); body.querySelector('[data-form="pay"]')?.scrollIntoView({ block: 'center' }); } : null }))));
    const rows = [
      ...(data.ledger?.entries ?? []).map((e) => ({ t: e.time, cells: [when(e.time, S.site), e.kind === 'give' ? 'GIVE ' + S.thingName(e.ref) : e.kind.toUpperCase(), name(e.from_id), name(e.to_id), e.kind === 'give' ? '—' : joules(e.J)] })),
      ...(data.trades?.trades ?? []).filter((t) => !(data.ledger?.entries ?? []).some((e) => e.seq === t.seq)).map((t) => ({ t: t.time, cells: [when(t.time, S.site), (t.kind + ' ' + (t.name ?? S.thingName(t.ref))).toUpperCase(), name(t.from_id), name(t.to_id), joules(t.J)] })),
    ].sort((a, b) => b.t - a.t).slice(0, 30);
    out.push(label('PAYMENTS AND TRADES'), table([{ label: 'WHEN' }, { label: 'WHAT' }, { label: 'FROM' }, { label: 'TO' }, { label: 'AMOUNT', num: true }], rows));
    const gifts = data.gifts?.gifts ?? [];
    out.push(label('GIFTS WAITING'), table([{ label: 'WHAT' }, { label: 'FROM' }, { label: 'TO' }, { label: 'ENDS', num: true }],
      gifts.map((g) => ({ cells: [g.kind === 'plot' ? 'PLOT' : S.thingName(g.asset_id), name(g.from_id), name(g.to_id), until(g.expires_at)], mark: openRow === 'gift:' + g.id, onclick: () => toggle('gift:' + g.id) }))
        .flatMap((r, i) => [r, openRow === 'gift:' + gifts[i].id ? detail(4, giftActs(gifts[i])) : null].filter(Boolean))));
    if (S.me) out.push(pullForm(), payForm(), giveForm());
    return out;
  }
  function giftActs(g) {
    const acts = [h('button.btn.quiet', { type: 'button', onclick: () => fly({ kind: g.kind === 'plot' ? 'plot' : 'thing', id: g.asset_id }) }, 'WHERE')];
    if (g.to_id === S.me) acts.push(act('ACCEPT', () => api.accept(g.id), { primary: true, then: after() }), act('DECLINE', () => api.decline(g.id), { then: after() }));
    return acts;
  }
  const toggle = (key) => { openRow = openRow === key ? null : key; render(); };
  const detail = (cols, nodes) => ({ cells: [h('div.econ-acts', nodes)], span: cols });

  const owners = () => {
    const ids = new Set([...(data.balances?.balances ?? []).map((b) => b.owner.id), ...S.plots.map((p) => p.owner?.id)]);
    ids.delete(S.me); ids.delete(undefined);
    return [...ids].map((id) => [id, name(id)]).sort((a, b) => a[1].localeCompare(b[1]));
  };
  const assetOptions = (filter = () => true) => (mineAssets?.list ?? []).filter(filter).map((a) => [a.kind + ':' + a.id, a.name]);
  const assetOf = (v) => { const [kind, ...id] = String(v).split(':'); return kind && id.length ? { kind, id: id.join(':') } : null; };
  const pre = (o) => (o.asset ? o.asset.kind + ':' + o.asset.id : undefined);
  // (a minute short of the whole: the server's clock may be ahead of this one, and an offer may run 7 sols at most.)
  const sols = (n) => Math.floor(Date.now() + Math.max(0, Number(n) || 0) * SOL_MS - 60000);
  // (A field left empty is said beside the button, as a refusal is: "SET PRICE".)
  const need = (v, what) => { if (v == null || v === '' || Number.isNaN(v)) throw Object.assign(new Error('set ' + what), { data: { error: 'set ' + what } }); return v; };

  function form(key, title, fields, button) {
    return h('div.econ-form', { dataset: { form: key } }, label(title), h('div.econ-fields', fields), h('div.econ-acts', button));
  }
  function payForm() {
    const to = select([['', 'TO'], ...owners()], opts.to), amount = field('AMOUNT  1.5 GJ');
    return form('pay', 'PAY SOMEONE', [to, amount], act('PAY', () => api.pay(need(to.value, 'to'), S.site, need(parseJoules(amount.value), 'amount')), { primary: true, then: after(() => { amount.value = ''; }) }));
  }
  function giveForm() {
    const what = select([['', 'WHAT'], ...assetOptions()], pre(opts)), to = select([['', 'TO'], ...owners()]);
    return form('give', 'GIVE', [what, to], act('OFFER', () => api.give({ [assetOf(need(what.value, 'what')).kind]: assetOf(what.value).id }, need(to.value, 'to')), { primary: true, then: after() }));
  }

  // A price typed as a number of joules per joule; zero is a price (the server accepts it), empty or not a number is none.
  const price0 = (text) => { const v = String(text ?? '').trim(); const x = v === '' ? NaN : Number(v); return Number.isFinite(x) && x >= 0 ? x : null; };
  // A power offer is at most 100 GJ (docs/API.md): said before it is sent, as the server's refusal would not say why.
  const POWER_CAP_J = 100e9;
  const capped = (J) => { if (J > POWER_CAP_J) throw Object.assign(new Error('over_cap'), { data: { error: 'over_cap' } }); return J; };
  // Links and pulls share eight slots for each ship landed here: the server says `offer_limit` when they are all in use.
  const SLOTS = { offer_limit: 'ALL LINK SLOTS IN USE' };
  // The counters the server enforces, as its holdings read gives them: links (taken and pulls) and postings.
  const slotText = (x, word) => (x ? `${x.used} OF ${x.limit} ${word}` : null);
  async function readSlots(site) { data.slots = api.slots(await api.holdingsOf(site, S.me)); }
  const postingsLine = () => (data.slots?.postings ? h('div.econ-note-line.dim', slotText(data.slots.postings, 'POSTINGS')) : null);
  // ---- THE SITE GRID: live power, priced per joule sent; stored energy is a joule a joule.
  const perJ = (mJ) => (mJ == null ? '—' : `${(mJ / 1000).toFixed(2)} J`);
  const endName = (id) => (id === 'surplus' ? 'SPARE POWER' : id ? S.thingName(id) : '—');
  /** The day's last grid prices, sell side and buy side: the sol's latest receipts that were not a pull at par. */
  function lastToday() {
    const today = (data.receipts?.deliveries ?? []).filter((r) => !r.par && r.sol === (data.receipts?.deliveries?.[0]?.sol));
    const last = (side) => today.find((r) => r.side === side)?.price_mJ_per_J;
    const s = last('sell'), b = last('buy');
    return s == null && b == null ? 'NO GRID SALES TODAY' : `LAST TODAY ${s != null ? 'SOLD AT ' + perJ(s) : ''}${s != null && b != null ? ' · ' : ''}${b != null ? 'BOUGHT AT ' + perJ(b) : ''}`;
  }
  const paidOn = (L) => (data.receipts?.deliveries ?? []).filter((r) => (r.link_id ?? r.order_id) === L.id).reduce((sum, r) => sum + r.price_J, 0);
  function power() {
    const out = [], orders = data.power?.orders ?? [];
    out.push(label('POWER ON THE SITE GRID', h('span.dim', 'PER JOULE SENT')),
      h('div.econ-note-line.dim', 'A STORED JOULE IS ALWAYS WORTH A JOULE · WHAT IS PRICED HERE IS LIVE POWER'),
      h('div.econ-note-line', lastToday()));
    // (An offer stays up while it has something left: several may link to it.)
    const open = (side) => orders.filter((o) => o.side === side && !(o.remaining_J <= 0));
    out.push(label('POWER OFFERED'), table([{ label: 'FROM' }, { label: 'PRICE', num: true }, { label: 'UP TO', num: true }, { label: 'BY' }],
      rows(open('sell'), 'psell', (o) => [endName(o.source), perJ(o.price_mJ_per_J), o.J ? joules(o.J) : 'ANY', name(o.owner.id)], 4, powerActs), { empty: empty('power') }));
    out.push(label('POWER WANTED'), table([{ label: 'INTO' }, { label: 'PRICE', num: true }, { label: 'STILL', num: true }, { label: 'BY' }],
      rows(open('buy'), 'pbuy', (o) => [endName(o.into), perJ(o.price_mJ_per_J), joules(o.remaining_J ?? o.J), name(o.owner.id)], 4, powerActs), { empty: empty('power') }));
    if (S.me) {
      const mine = orders.flatMap((o) => o.links.filter((L) => L.seller === S.me || L.buyer === S.me).map((L) => ({ ...L, order: o })));
      out.push(label('MY POWER LINKS', data.slots?.links ? h('span.num', slotText(data.slots.links, 'LINK SLOTS')) : null), table([{ label: 'WHAT' }, { label: 'SENT', num: true }, { label: 'ARRIVED', num: true }, { label: 'PAID', num: true }],
        rows(mine, 'plink', (L) => {
          const selling = L.seller === S.me, other = selling ? L.buyer : L.seller;
          const word = L.order.side === 'pull' ? (selling ? 'PULLED BY ' : 'PULLING FROM ') : selling ? 'SELLING TO ' : 'BUYING FROM ';
          return [word + name(other), joules(L.sent_J), joules(L.received_J), L.order.side === 'pull' ? 'AT PAR' : joules(paidOn(L))];
        }, 4, linkActs), { empty: empty('power') }));
      // What has flowed to or from me, link by link, once the grid settled it (a link that has finished is gone from above).
      const done = new Map();
      for (const r of data.receipts?.deliveries ?? []) {
        if (r.from_id !== S.me && r.to_id !== S.me) continue;
        const k = r.link_id ?? r.order_id, d = done.get(k) ?? { ...r, given_J: 0, delivered_J: 0, price_J: 0 };
        d.given_J += r.given_J; d.delivered_J += r.delivered_J; d.price_J += r.price_J; d.time = Math.max(d.time, r.time);
        done.set(k, d);
      }
      out.push(label('MY POWER, WHAT HAS FLOWED'), table([{ label: 'WHEN' }, { label: 'WITH' }, { label: 'SENT', num: true }, { label: 'ARRIVED', num: true }, { label: 'PAID', num: true }],
        [...done.values()].slice(0, 12).map((r) => [when(r.time, S.site), (r.from_id === S.me ? 'TO ' + name(r.to_id) : 'FROM ' + name(r.from_id)), joules(r.given_J), joules(r.delivered_J), r.par ? 'AT PAR' : joules(r.price_J)]),
        { empty: empty('receipts') }));
      out.push(postingsLine(), sellPowerForm(), buyPowerForm());
    }
    return out;
  }
  function powerActs(o) {
    const acts = [h('span.dim', `${o.side === 'sell' ? 'FROM ' + endName(o.source) : 'INTO ' + endName(o.into)} · ENDS ${until(o.expires_at)}`)];
    if (!S.me) return acts;
    if (o.owner.id === S.me) { acts.push(act('WITHDRAW', () => api.stopPower(o.id), { then: after() })); return acts; }
    // My end of the link: into one of my banks or fabricators for a sell; out of my bank or my spare power for a buy.
    const ends = o.side === 'sell' ? (mineAssets?.list ?? []).filter((a) => a.bank || a.fab).map((a) => [a.id, a.name])
      : [['surplus', 'MY SPARE POWER'], ...(mineAssets?.list ?? []).filter((a) => a.bank).map((a) => [a.id, a.name])];
    const end = select([['', o.side === 'sell' ? 'INTO' : 'FROM'], ...ends]), J = field('HOW MUCH  50 MJ');
    acts.push(end, J, act('LINK', () => api.linkPower(o, need(end.value, o.side === 'sell' ? 'into' : 'from'), parseJoules(J.value) ?? (o.side === 'sell' && !o.J ? need(null, 'how much') : null)), { primary: true, then: after(), words: SLOTS }));
    return acts;
  }
  function linkActs(L) {
    const acts = [h('span.dim', `${endName(L.source)} → ${endName(L.into)}${L.limit_J ? ' · UP TO ' + joules(L.limit_J) : ''} · ${perJ(L.order.price_mJ_per_J)} PER J SENT`)];
    acts.push(act('STOP', () => api.stopPower(L.id), { then: after() }));
    return acts;
  }
  function sellPowerForm() {
    const from = select([['surplus', 'MY SPARE POWER'], ...(mineAssets?.list ?? []).filter((a) => a.bank).map((a) => [a.id, a.name])], 'surplus');
    const price = field('J PER J SENT  1.2', '', { mode: 'decimal' }), J = field('UP TO  ANY'), n = field('FOR SOLS  7', '', { mode: 'numeric' });
    return form('psell', 'SELL POWER', [from, price, J, n], act('POST', () => api.sellPower(S.site, from.value, Math.round(need(price0(price.value), 'price') * 1000), capped(parseJoules(J.value)), sols(Math.min(7, Number(n.value) || 7))), { primary: true, then: after() }));
  }
  function buyPowerForm() {
    const into = select([['', 'INTO'], ...(mineAssets?.list ?? []).filter((a) => a.bank || a.fab).map((a) => [a.id, a.name])]);
    const price = field('J PER J SENT  0.9', '', { mode: 'decimal' }), J = field('HOW MUCH  100 MJ'), n = field('FOR SOLS  7', '', { mode: 'numeric' });
    // (Into a bank at up to 0.90 J a joule nothing is locked first: 0.9 J arrives for each, and the seller is paid in title to it.)
    const f = form('pbuy', 'BUY POWER', [into, price, J, n], act('POST', () => api.buyPower(S.site, need(into.value, 'into'), Math.round(need(price0(price.value), 'price') * 1000), capped(need(parseJoules(J.value), 'how much')), sols(Math.min(7, Number(n.value) || 7))), { primary: true, then: after() }));
    f.append(h('div.econ-note-line.dim', 'INTO A BANK AT UP TO 0.90 J NOTHING IS LOCKED FIRST'));
    return f;
  }
  /** Energy others owe me (my credit), pulled from one of their banks into mine, a joule for a joule. */
  function pullForm() {
    const me = (data.balances?.balances ?? []).find((b) => b.owner.id === S.me);
    if (!(me?.title_J > 0)) return null;
    const debtors = (data.balances?.balances ?? []).filter((b) => b.title_J < 0).map((b) => b.owner.id);
    // Their banks, from each debtor's public holdings (read once a minute at most while this form is shown).
    if (Date.now() - (data.debtorsAt ?? 0) > 60000) {
      data.debtorsAt = Date.now();
      Promise.all(debtors.map((id) => api.holdingsOf(S.site, id))).then((all) => {
        data.debtorBanks = all.flatMap((r, i) => (r?.holdings ?? []).filter((x) => x.bank).map((x) => ({ id: x.id, name: x.name, owner: { id: debtors[i] } })));
        render();
      });
    }
    const banks = data.debtorBanks ?? [];
    const from = select([['', 'FROM'], ...banks.map((t) => [t.id, `${S.nameOf(t.owner.id)} ${t.name.toUpperCase()}`])]);
    const into = select([['', 'INTO'], ...(mineAssets?.list ?? []).filter((a) => a.bank || a.fab).map((a) => [a.id, a.name])]);
    const J = field('HOW MUCH', joules(me.title_J).replace(' ', ' '));
    return form('pull', `PULL WHAT I'M OWED · ${joules(me.title_J)}`, [from, into, J], act('PULL', () => api.redeem(S.site, need(from.value, 'from'), need(into.value, 'into'), need(parseJoules(J.value), 'how much')), { primary: true, then: after(), words: SLOTS }));
  }

  // ---- MARKET
  function market() {
    const out = [...power()];
    const offers = data.offers?.offers ?? [];
    out.push(label('FOR SALE AND WANTED'), table([{ label: 'WHAT' }, { label: 'PRICE', num: true }, { label: 'TO MAKE', num: true }, { label: 'BY' }],
      rows(offers, 'offer', (o) => [o.side === 'buy' ? 'BUY ' + S.designName(o.design_id) : what(o.asset, o.name), joules(o.price_J), joules(o.recommended_J), name(o.owner.id)], 4, offerActs), { empty: empty('offers') }));
    const rentals = data.rentals?.rentals ?? [];
    out.push(label('FOR RENT'), table([{ label: 'WHAT' }, { label: 'PER SOL', num: true }, { label: 'UP TO', num: true }, { label: 'DEPOSIT', num: true }, { label: 'RENTER' }],
      rows(rentals, 'rental', (r) => [what(r.asset, r.name), joules(r.price_J_per_sol), `${r.max_sols ?? '—'} SOL`, joules(r.deposit_J), r.renter ? name(r.renter.id) : 'FREE'], 5, rentalActs), { empty: empty('rentals') }));
    const loans = data.loans?.loans ?? [];
    out.push(label('LOANS ASKED'), table([{ label: 'PLEDGE' }, { label: 'LEND', num: true }, { label: 'REPAY', num: true }, { label: 'DUE', num: true }, { label: 'BY' }],
      rows(loans, 'loan', (l) => [what(l.pledge, l.name), joules(l.J), joules(l.repay_J), until(l.due), name(l.borrower.id) + (l.lender ? ' ← ' + name(l.lender.id) : '')], 5, loanActs), { empty: empty('loans') }));
    const sockets = data.sockets?.sockets ?? [];
    out.push(label('CHARGE POINTS FOR MACHINES'), table([{ label: 'BANK' }, { label: 'OWNER' }, { label: 'PER JOULE', num: true }],
      rows(sockets, 'socket', (s) => [what({ kind: 'thing', id: s.bank }, s.name), name(s.owner.id), perJoule(s.price)], 3, socketActs, (s) => s.bank), { empty: empty('sockets') }));
    const tape = (data.trades?.trades ?? []).slice(0, 30);
    // (A round trip, a thing sold back to an owner within ten sols, is said on its row: its price says nothing of what the thing is worth.)
    out.push(label('SALES'), table([{ label: 'WHEN' }, { label: 'WHAT' }, { label: 'PRICE', num: true }, { label: 'FROM' }, { label: 'TO' }],
      tape.map((t) => ({ cells: [when(t.time, S.site), (t.name ?? S.thingName(t.ref)).toUpperCase() + (t.round_trip ? ' · BACK' : ''), joules(t.J), name(t.from_id), name(t.to_id)],
        onclick: () => toggle('trade:' + t.seq), mark: openRow === 'trade:' + t.seq }))
        .flatMap((r, i) => [r, openRow === 'trade:' + tape[i].seq ? detail(5, [h('span.dim', 'TO MAKE ' + joules(tape[i].recommended_J)), tape[i].round_trip ? h('span.dim', `SOLD BACK · ${tape[i].pair_trades ?? '—'} SALES BETWEEN THEM IN 10 SOLS`) : null, whereBtn(tape[i].ref?.startsWith('plot-') ? { kind: 'plot', id: tape[i].ref } : { kind: 'thing', id: tape[i].ref })]) : null].filter(Boolean)), { empty: empty('trades') }));
    const orders = data.orders?.orders ?? [];
    out.push(label('SOIL WANTED'), table([{ label: 'BIN' }, { label: 'SOIL' }, { label: 'LEFT', num: true }, { label: 'PRICE', num: true }, { label: 'AVG COST', num: true }],
      rows(orders, 'order', (o) => [(o.name ?? S.thingName(o.bin)).toUpperCase() + ' · ' + name(o.owner.id), o.soil.toUpperCase(), m3(o.remaining_m3), perM3(o.price_J_per_m3), perM3(o.recommended_J_per_m3)], 5, orderActs), { empty: empty('orders') }));
    const deliveries = (data.deliveries?.deliveries ?? []).slice(0, 20);
    out.push(label('SOIL DELIVERED'), table([{ label: 'WHEN' }, { label: 'SOIL', num: true }, { label: 'PAID', num: true }, { label: 'ITS COST', num: true }, { label: 'FROM' }, { label: 'TO' }],
      deliveries.map((d) => [when(d.time, S.site), m3(d.m3), joules(d.price_J), perM3(d.cost_J_per_m3), name(d.giver_owner), name(d.bin_owner)]), { empty: empty('deliveries') }));
    if (S.me) out.push(postingsLine(), sellForm(), buyForm(), rentForm(), borrowForm(), socketForm(), orderForm());
    return out;
  }
  const empty = (k) => (missing.has(k) ? '—' : data[k] ? 'NONE' : '—');
  /** Rows that open a line of actions under them when tapped. */
  function rows(list, kind, cells, cols, acts, key = (x) => x.id) {
    return list.flatMap((x) => {
      const k = kind + ':' + key(x), row = { cells: cells(x), mark: openRow === k, onclick: () => toggle(k) };
      return openRow === k ? [row, detail(cols, acts(x))] : [row];
    });
  }
  const whereBtn = (asset, pos) => h('button.btn.quiet', { type: 'button', onclick: () => fly(asset, pos) }, 'WHERE');
  /** What the design has sold for here, under any row that says what it is worth. */
  const sold = (o) => { const t = soldFor(o); return t ? h('span.dim', t) : h('span.dim', 'NOT SOLD HERE YET'); };
  function offerActs(o) {
    const acts = [whereBtn(o.asset, o.pos), sold(o)];
    if (o.side === 'buy') acts.unshift(h('span.dim', 'HELD ' + joules(o.price_J)));
    if (!S.me) return acts;
    if (o.owner.id === S.me) acts.push(act('WITHDRAW', () => api.cancelOffer(o.id), { then: after() }));
    else if (o.side === 'sell') acts.push(act('BUY ' + joules(o.price_J), () => api.takeOffer(o.id), { primary: true, then: after() }));
    else {
      const mine = select([['', 'WHICH'], ...assetOptions((a) => a.kind === 'thing' && a.design_id === o.design_id)]);
      acts.push(mine, act('SELL ' + joules(o.price_J), () => api.takeOffer(o.id, need(assetOf(mine.value)?.id, 'which')), { primary: true, then: after() }));
    }
    return acts;
  }
  function rentalActs(r) {
    const acts = [whereBtn(r.asset, r.pos), sold(r)];
    if (r.renter) acts.push(h('span.dim', 'RETURNS ' + until(r.ends_at)));
    if (!S.me) return acts;
    if (r.renter?.id === S.me) acts.push(act('RETURN', () => api.giveBack(r.id), { then: after() }));
    else if (!r.renter && r.lessor.id === S.me) acts.push(act('WITHDRAW', () => api.cancelRental(r.id), { then: after() }));
    else if (!r.renter && r.lessor.id !== S.me) {
      const n = field('SOLS  1', '', { mode: 'numeric' });
      acts.push(n, act('RENT', () => api.rent(r.id, Math.floor(Number(n.value)) || 1), { primary: true, then: after() }));
    }
    return acts;
  }
  function loanActs(l) {
    const acts = [whereBtn(l.pledge, l.pos), sold(l)];
    if (!S.me) return acts;
    if (!l.lender && l.borrower.id === S.me) acts.push(act('WITHDRAW', () => api.cancelLoan(l.id), { then: after() }));
    if (!l.lender && l.borrower.id !== S.me) acts.push(act('LEND ' + joules(l.J), () => api.lend(l.id), { primary: true, then: after() }));
    if (l.lender && l.borrower.id === S.me) acts.push(act('REPAY ' + joules(l.repay_J), () => api.repay(l.id), { primary: true, then: after() }));
    return acts;
  }
  function socketActs(s) {
    const acts = [whereBtn({ kind: 'thing', id: s.bank }, s.pos)];
    if (S.me && s.owner.id === S.me) acts.push(act('CLOSE SOCKET', () => api.closeSocket(s.bank), { then: after() }));
    return acts;
  }
  function orderActs(o) {
    const acts = [whereBtn({ kind: 'thing', id: o.bin }, o.pos), h('span.dim', `${m3(o.remaining_m3)} OF ${m3(o.m3)} · HELD ${joules(o.held_J)} · ENDS ${until(o.expires_at)}`)];
    if (!S.me) return acts;
    if (o.owner.id === S.me) acts.push(act('WITHDRAW', () => api.cancelOrder(o.id), { then: after() }));
    else {
      // A machine of the player's with soil aboard: taking the order sends it to the bin, and it is paid on arrival.
      const loaded = select([['', 'WHICH'], ...(mineAssets?.list ?? []).filter((a) => a.machine && a.hopper_m3 > 0).map((a) => [a.id, `${a.name} ${m3(a.load_m3)}`])]);
      acts.push(loaded, act('DELIVER', () => api.deliver(o.id, need(loaded.value, 'which')), { primary: true, then: after() }));
    }
    return acts;
  }
  function orderForm() {
    const bin = select([['', 'BIN'], ...(mineAssets?.list ?? []).filter((a) => a.bin).map((a) => ['thing:' + a.id, `${a.name} ${m3(a.hopper_m3)}`])], pre(opts));
    const soil = select([['regolith', 'REGOLITH'], ['dust', 'DUST'], ['any', 'ANY SOIL']], 'regolith');
    const vol = field('M³  10', '', { mode: 'decimal' }), price = field('PER M³  20 MJ'), n = field('FOR SOLS  7', '', { mode: 'numeric' });
    return form('order', 'ORDER SOIL', [bin, soil, vol, price, n], act('POST', () => api.postOrder(S.site, assetOf(need(bin.value, 'bin')).id, soil.value,
      need(parseFloat(vol.value) > 0 ? parseFloat(vol.value) : null, 'volume'), need(parseJoules(price.value), 'price'), sols(Math.min(7, Number(n.value) || 7))), { primary: true, then: after() }));
  }
  function sellForm() {
    const what = select([['', 'WHAT'], ...assetOptions()], pre(opts)), price = field('PRICE  2 GJ'), n = field('FOR SOLS  7', '', { mode: 'numeric' });
    return form('sell', 'SELL SOMETHING', [what, price, n], act('POST', () => { const a = assetOf(need(what.value, 'what')); return api.sell(S.site, { [a.kind]: a.id }, need(parseJoules(price.value), 'price'), sols(Math.min(7, Number(n.value) || 7))); }, { primary: true, then: after() }));
  }
  function buyForm() {
    const designs = new Map();
    for (const t of S.things.values()) if (t.design_id && !designs.has(t.design_id)) designs.set(t.design_id, t.name.toUpperCase());
    const d = select([['', 'DESIGN'], ...designs]), price = field('PRICE  2 GJ'), n = field('FOR SOLS  7', '', { mode: 'numeric' });
    return form('buy', 'ASK TO BUY', [d, price, n], act('POST', () => api.buy(S.site, need(d.value, 'design'), need(parseJoules(price.value), 'price'), sols(Math.min(7, Number(n.value) || 7))), { primary: true, then: after() }));
  }
  function rentForm() {
    const what = select([['', 'WHAT'], ...assetOptions((a) => a.kind === 'thing')], pre(opts)), price = field('PER SOL  50 MJ'), max = field('MAX SOLS  7', '', { mode: 'numeric' }), dep = field('DEPOSIT  1 GJ');
    return form('rent', 'RENT OUT', [what, price, max, dep], act('POST', () => api.rentOut(S.site, assetOf(need(what.value, 'what')).id, need(parseJoules(price.value), 'price'), Math.floor(Number(max.value)) || 7, parseJoules(dep.value) ?? 0), { primary: true, then: after() }));
  }
  function borrowForm() {
    const what = select([['', 'PLEDGE'], ...assetOptions()], pre(opts)), J = field('BORROW  1 GJ'), repay = field('REPAY  1.1 GJ'), due = field('DUE IN SOLS  7', '', { mode: 'numeric' });
    return form('borrow', 'BORROW AGAINST', [what, J, repay, due], act('POST', () => { const a = assetOf(need(what.value, 'pledge')); return api.borrow(S.site, { [a.kind]: a.id }, need(parseJoules(J.value), 'amount'), need(parseJoules(repay.value), 'repay'), sols(Number(due.value) || 7)); }, { primary: true, then: after() }));
  }
  function socketForm() {
    const bank = select([['', 'BANK'], ...assetOptions((a) => a.bank)], pre(opts)), price = field('J PER J  1.2', '', { mode: 'decimal' });
    return form('socket', 'LET MACHINES CHARGE AT A BANK', [bank, price], act('OPEN', () => api.openSocket(assetOf(need(bank.value, 'bank')).id, Math.round(need(price0(price.value), 'price') * 1000)), { primary: true, then: after() }));
  }

  return {
    open, close, kick, marketFor,
    redraw() { if (!el.hidden) render(); },
    /** What the signed-in player holds here (holdings), once read: for the card's recommended price. */
    held: (id) => mineAssets?.list.find((a) => a.id === id) ?? null,
    /** The site's plots have been read. */
    landed() { if (!el.hidden && S.me && !mineAssets?.at) assets(true); },
    /** The player signed in or out: the forms and what they offer change. */
    signed() { mineAssets = null; if (!el.hidden) { stop(); start(); render(); } },
    get open_() { return tab; },
  };
}
