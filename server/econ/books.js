import { SITES } from '../input.js';
import { marsTime, solStart } from '../../shared/marstime.js';
import { auditEconomy, markEconomy, markFromJson, markToJson, replayEntries, replayReceipts } from './audit.js';

const nextSol = (time) => solStart(marsTime(time).sol + 1);
const nextBoundary = (econ, site, book, time) => nextSol(book?.time ?? econ.meterStart(site) ?? time);
const BOOK_BATCH = 512;
const BOOK_PAGE = 32;
const BOOK_MS = 3;
const BOOK_STEP_MS = 100;

function checkPage(econ, journal, state, rows) {
  const report = (fault) => {
    if (state.faults.length < 200) state.faults.push(fault);
    else state.dropped++;
  };
  const replay = new Map(), deliveryLedger = new Map(), receipts = [];
  replayEntries({ econ, rows, replay, deliveryLedger, report });
  for (const row of rows) if (row.delivery !== null) receipts.push({ ...row, site: row.delivery_site });
  const { energyBilled, gridBilled, gridLoss } = replayReceipts({
    rows: receipts, deliveryLedger, delivered: journal.orders, wires: journal.wires, report,
  });
  journal.addTitles(replay);
  journal.addMeter('energy', energyBilled);
  journal.addMeter('grid', gridBilled);
  journal.addMeter('grid_loss', gridLoss);
  state.after = rows.at(-1)?.seq ?? state.after;
  state.scanned += rows.length;
}

// The books' marks: where each site's battery and bank spans start. The newest mark at or
// before a check's time is its `since`; a site with none is marked then and there (an empty
// span the first time, every span after). A clean check moves the mark up to its own time.
function saveMark(econ, site, mark) {
  econ.journal(site).saveMark(mark.time, mark.ledger.get(site) ?? 0, markToJson(mark));
  return mark;
}
function markFor(econ, world, site, time) {
  const row = econ.journal(site).mark(time);
  if (row) return markFromJson(row.mark);
  return saveMark(econ, site, markEconomy({ econ, world, time, sites: [site] }));
}
const siteOf = (site) => site === undefined ? SITES : [site];

export function makeBooks(econ, world) {
  const opened = world.time();
  /** Every check of the live books, on demand: the whole ledger replayed, every span from its mark. */
  function check({ site, time = world.time() } = {}) {
    if (time < world.time()) throw new RangeError('books.check cannot audit a past time against current meter totals');
    const result = { ok: true, time, skipped: [], violations: [], sites: {} };
    for (const id of siteOf(site)) {
      const since = markFor(econ, world, id, time);
      const violations = auditEconomy({ econ, world, time, sites: [id], since });
      const { report } = violations;
      const ok = violations.length === 0 && violations.skipped.length === 0;
      if (ok) saveMark(econ, id, violations.mark);
      const row = { ok, verdict: ok ? 'clean' : 'violations', violations: [...violations], skipped: violations.skipped, report };
      econ.journal(id).saveCheck(time, row);
      result.sites[id] = row;
      result.ok &&= ok;
      result.skipped.push(...violations.skipped.map((what) => id + ': ' + what));
      result.violations.push(...violations);
    }
    if (site !== undefined) result.report = result.sites[site].report;
    return result;
  }
  function mark({ site, time = world.time() } = {}) {
    const marks = {};
    for (const id of siteOf(site)) {
      const made = saveMark(econ, id, markEconomy({ econ, world, time, sites: [id] }));
      marks[id] = { time: made.time, ledger_seq: made.ledger.get(id) };
    }
    return site === undefined ? marks : marks[site];
  }
  return {
    check, mark, checkpoint: mark,
    status: (site) => site === undefined ? Object.fromEntries(SITES.map((id) => [id, readBooks(econ, world, id)])) : readBooks(econ, world, site),
    next(skip) {
      let next;
      for (const site of SITES) {
        const book = econ.book(site), progress = econ.journal(site).get();
        const due = [progress?.next == null
          ? ['books:' + site, nextBoundary(econ, site, book, opened)]
          : ['books:' + site, progress.next],
        ['recharges:' + site, book?.prune_at]];
        for (const [id, time] of due) if (time != null && (!next || time < next.time) && !skip?.(id, time)) next = { id, time };
      }
      return next;
    },
    fire(id, time, deadline = Infinity, due = time) {
      const [job, site] = id.split(':');
      if (job === 'recharges') {
        const before = solStart(marsTime(time).sol - 10);
        econ.pruneRecharges(site, before, time);
        const result = JSON.parse(econ.book(site).result);
        if (result.verdict !== 'clean') return { socketsChecked: true };
        const archive = econ.archivedDeliveries;
        const { rows, more } = archive.page(site, before, result.checked_through_seq ?? 0);
        const errors = [];
        replayReceipts({ rows, deliveryLedger: new Map(rows.map((row) => [row.seq, row])),
          delivered: archive.state(site, 'order'), wires: archive.state(site, 'wire'), report: (row) => errors.push(row) });
        if (errors.length) throw new Error('cannot archive invalid delivery: ' + errors[0].seq);
        archive.prune(site, rows);
        if (more) econ.postponePrune(site, time + 10);
        return { socketsChecked: true };
      }
      const began = performance.now(), journal = econ.journal(site);
      const state = journal.get() ?? { after: 0, faults: [], dropped: 0 };
      if (state.next == null) Object.assign(state, {
        boundary: due, through: econ.ledgerHead(site), scanned: 0, elapsed_ms: 0,
      });
      const stopAt = Math.min(deadline, began + BOOK_MS);
      const before = state.scanned;
      do {
        const rows = journal.page(state.after, state.through, BOOK_PAGE);
        checkPage(econ, journal, state, rows);
      } while (state.after < state.through && state.scanned - before < BOOK_BATCH && performance.now() < stopAt);

      // Catch writes that landed during the scan before comparing titles.
      // Keep the closed-sol checks out of a batch that used its time on replay.
      const head = econ.ledgerHead(site);
      if (state.after < head || state.scanned > before && performance.now() >= stopAt) {
        if (state.after === state.through) state.through = head;
        state.next = time + BOOK_STEP_MS;
        state.elapsed_ms += performance.now() - began;
        journal.save(state);
        return { socketsChecked: true };
      }
      const untilSol = marsTime(state.boundary).sol;
      // The sol's own rows are replayed from the journal; the battery and bank spans run from the mark.
      const since = markFor(econ, world, site, time);
      const violations = auditEconomy({ econ, world, time, sites: [site], journal, fromSol: untilSol - 1, untilSol, since });
      const faults = [...state.faults, ...violations];
      if (state.dropped) faults.push({ check: 'more_ledger_violations', count: state.dropped });
      const clean = !faults.length && !violations.skipped.length;
      if (clean) saveMark(econ, site, violations.mark);
      econ.saveBook(site, state.boundary, {
        verdict: faults.length ? 'violations' : 'clean', violations: faults, skipped: violations.skipped,
        report: { ...violations.report, clean: !faults.length, errors: faults.length },
        checked_through_seq: state.after, scanned: state.scanned, elapsed_ms: state.elapsed_ms + performance.now() - began,
      }, time);
      journal.save({ after: state.after, faults: state.faults, dropped: state.dropped });
      return { socketsChecked: true };
    },
  };
}

export function readBooks(econ, world, site) {
  const state = econ.book(site), progress = econ.journal(site).get();
  const result = state ? JSON.parse(state.result) : { verdict: 'pending', violations: [], checked_through_seq: 0 };
  const now = world.time();
  const overdue = nextBoundary(econ, site, state, now) <= now;
  return {
    site, last_audit: state?.time ?? null,
    ...result,
    ...(overdue && { verdict: 'pending', ...(state && { last_verdict: result.verdict }) }),
    ledger_progress: progress?.next == null ? null : { checked_through_seq: progress.after, through_seq: progress.through },
    mark: (({ time, ledger_seq } = {}) => time === undefined ? null : { time, ledger_seq })(econ.journal(site).mark()),
    last_check: econ.journal(site).check() ?? null,
    books_errors: world.booksErrors?.(site) ?? [],
    deadlines_deferred: (world.deadlineFailures?.() ?? []).filter(({ id }) => typeof id === 'string'
      ? id.split(':')[1] === site : econ.market.get(id)?.site === site),
    grid_links_stopped: econ.market.stoppedGridLinks(site),
    // Redemptions a rule closed without filling them, with why: no fault in the books, so kept apart.
    grid_links_closed: econ.market.closedGridLinks(site),
  };
}
