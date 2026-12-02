// Numbers people can read: joules with three significant figures and a
// prefix, times as sol and local solar time at the site, never raw integers.
import { marsTime, localSolarTime, formatClock, SOL_MS } from '@shared/marstime.js';
import { SITES } from '@shared/constants.js';

const PREFIX = [[1e15, 'PJ'], [1e12, 'TJ'], [1e9, 'GJ'], [1e6, 'MJ'], [1e3, 'kJ'], [1, 'J']];

/** Three significant figures, no exponent: 1.23, 12.3, 123 (for 0.001 <= |x| < 1000). */
export function sig3(x) {
  if (!Number.isFinite(x)) return '—';
  if (x === 0) return '0';
  const s = Math.abs(x).toPrecision(3);
  return (x < 0 ? '−' : '') + (s.includes('e') ? String(Number(s)) : s);
}

/** 1234567 -> "1.23 MJ"; 0 -> "0 J"; null -> "—". */
export function joules(J) {
  if (J == null || J === '' || !Number.isFinite(Number(J))) return '—';
  J = Number(J);
  const a = Math.abs(J);
  if (a === 0) return '0 J';
  if (a < 1) return (J < 0 ? '−' : '') + '<1 J';
  // The largest prefix that leaves at least 1 once rounded (999.96 kJ is 1.00 MJ, not 1000 kJ).
  for (const [k, unit] of PREFIX) if (Number((a / k).toPrecision(3)) >= 1) return `${sig3(J / k)} ${unit}`;
  return `${sig3(J)} J`;
}

/** A signed amount: "+1.23 MJ", "−5.00 GJ". */
export const signed = (J) => (J > 0 ? '+' : '') + joules(J);

/** A socket price, millijoules of title per joule given: 1000 is par. "1.20 J/J". */
export const perJoule = (mJ) => (mJ == null ? '—' : `${sig3(mJ / 1000)} J PER J`);

/** A volume of soil: "10.2 m³". */
export const m3 = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : `${Number(v) === 0 ? '0' : sig3(Number(v))} m³`);
/** A price or a cost per cubic metre. */
export const perM3 = (J) => (J == null ? '—' : `${joules(J)}/m³`);

/** Per sol. */
export const perSol = (J) => (J == null ? '—' : `${joules(J)}/SOL`);

const lonOf = (site) => SITES[site]?.lon ?? 0;

/** "54357 14:02": the sol and the local solar time at the site; the time alone within the present sol. */
export function when(t, site, now = Date.now()) {
  if (!Number.isFinite(t)) return '—';
  const s = marsTime(t).sol, hm = formatClock(localSolarTime(lonOf(site), t));
  return s === marsTime(now).sol ? hm : `${s} ${hm}`;
}

/** Local solar time only, for times within the present sol. */
export function clock(t, site) {
  if (!Number.isFinite(t)) return '—';
  return formatClock(localSolarTime(lonOf(site), t));
}

/** A time to come or gone, in sols or hours: "IN 2.4 SOL", "3.1 H AGO". */
export function until(t, now = Date.now()) {
  if (!Number.isFinite(t)) return '—';
  const d = t - now, a = Math.abs(d);
  const s = a >= SOL_MS * 0.95 ? `${sig3(a / SOL_MS)} SOL` : a >= 3600e3 ? `${sig3(a / 3600e3)} H` : `${Math.max(1, Math.round(a / 60e3))} MIN`;
  return d >= 0 ? `IN ${s}` : `${s} AGO`;
}

/** A span: "40 MIN", "2.10 H". */
export function span(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms >= SOL_MS * 0.95) return `${sig3(ms / SOL_MS)} SOL`;
  if (ms >= 3600e3) return `${sig3(ms / 3600e3)} H`;
  if (ms >= 60e3) return `${Math.round(ms / 60e3)} MIN`;
  return `${Math.round(ms / 1e3)} S`;
}

export const sol = (t = Date.now()) => marsTime(t).sol;

/** Joules typed by a person: "1.5 MJ", "200k", "3 GJ", "5000". Null when it is not one. */
export function parseJoules(text) {
  const m = String(text ?? '').trim().replace(/,/g, '').match(/^([0-9]*\.?[0-9]+)\s*([kmgtKMGT]?)j?$/i);
  if (!m) return null;
  const k = { '': 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12 }[m[2].toLowerCase()];
  const J = Math.round(Number(m[1]) * k);
  return Number.isSafeInteger(J) && J > 0 ? J : null;
}

/** Meter kinds in the words the screens use. */
export const KIND = {
  drive: 'DRIVING', dig: 'DIGGING', dump: 'TIPPING', grade: 'GRADING', sinter: 'PAVING', transfer: 'LOADING', idle: 'STANDBY',
  charge_in: 'CHARGED', charge_loss: 'LOST CHARGING', generated: 'MADE', stored: 'INTO BANKS', store_loss: 'LOST STORING',
  curtailed: 'WASTED', direct: 'TO MACHINES', discharged: 'OUT OF BANKS', discharge: 'GIVEN TO BANK', deposit: 'FROM MACHINES', deposit_loss: 'LOST GIVING',
  build: 'BUILDING', groundwork: 'GROUNDWORK',
  grid_sent: 'SENT ON THE GRID', grid_in: 'FROM THE GRID', grid_loss: 'LOST ON THE GRID', grid_surplus: 'SPARE, SOLD',
};
export const USE_KINDS = ['drive', 'dig', 'dump', 'grade', 'sinter', 'transfer', 'idle'];
// The order kinds are listed in: where energy comes from, where it goes in, what it is used for.
const ORDER = ['generated', 'grid_surplus', 'grid_in', 'stored', 'store_loss', 'curtailed', 'direct', 'discharged', 'grid_sent', 'grid_loss', 'deposit', 'deposit_loss', 'charge_in', 'charge_loss', 'discharge', ...USE_KINDS, 'build', 'groundwork'];
export const kindRank = (k) => { const i = ORDER.indexOf(k); return i >= 0 ? i : ORDER.length; };

/** An owner's name, or a short form of an ID nobody has named yet. */
export const shortId = (id) => (typeof id === 'string' ? id.replace(/^(plot|land|season0|public)-/, '').slice(0, 8).toUpperCase() : '—');

/** What a design has sold for, in one short line: "LAST 3.00 GJ · MEDIAN 2.75 GJ · 4 SALES / 10 SOLS". Null when it has not sold. */
export function soldFor(o) {
  if (!o || (o.last_J == null && !o.sales)) return null;
  const parts = [];
  if (o.last_J != null) parts.push('LAST ' + joules(o.last_J));
  if (o.median_J != null) parts.push('MEDIAN ' + joules(o.median_J));
  parts.push(`${o.sales ?? 0} SOLD IN 10 SOLS`);
  return parts.join(' · ');
}
