// Room to grow. Per-account quotas bound one account; these bound the whole:
//
// - a ceiling on the bytes of all stored designs (the database is copied whole
//   by every backup, so its size is paid many times over), the last part of
//   which only accounts older than a week may fill;
// - a floor of free space on the data disk, which this server shares with
//   everything else on the host: under it, nothing that grows the database for
//   a player is accepted (design saves, new accounts);
// - a day's allowance of new design bytes for one address group, so that many
//   accounts made from one place cannot fill the ceiling between them.
//
// The ceiling and the day's allowance bound growth, and only a save that grows
// the store can meet them: they are asked inside the save's transaction, when
// what it adds is known. A save that replaces by the same size or less, and a
// delete, always pass. The day counts net bytes: what is freed is given back
// to the group that was counted for it.
//
// A refusal is 507 `storage_full` (the site's to fix) or 429 `storage_rate`
// (the caller's to wait out). The owner is told in the log when either bound
// is near, and can read the figures at /api/admin/stats.
import { statfsSync } from 'node:fs';
import { ApiError } from './input.js';
import { wideGroup } from './limits.js';

const MiB = 1024 * 1024, GiB = 1024 * MiB, DAY_MS = 86400000;
export const STORAGE = {
  design_bytes: GiB,              // ADF_DESIGN_STORE_MB
  // An account younger than a week may grow the store to three quarters of the ceiling
  // only: the last quarter is for the accounts that were here before a flood of new ones.
  new_account: { age_ms: 7 * DAY_MS, part: 0.75 },
  disk_floor_bytes: 50 * GiB,     // ADF_DISK_FLOOR_MB; never more than `disk_floor_part` of the disk
  disk_floor_part: 0.05,
  group_day_bytes: 32 * MiB,      // net of what is freed; 3% of the ceiling; restarting the server forgets the day so far
  near: 0.8,                      // of the ceiling used, or free space under twice the floor: a log line
  log_every_ms: 3600000,
  disk_check_ms: 5000,
};
const MAX_GROUPS = 100000;

export function makeCapacity({ dataDir, store, env = process.env, now = () => Date.now(), log = console.warn, statfs = statfsSync, note = () => {} }) {
  const megabytes = (name) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value * MiB;
    log(`storage: ${name}=${JSON.stringify(String(raw).slice(0, 40))} is not a number of megabytes; the default stands`);
    return undefined;
  };
  const designMax = megabytes('ADF_DESIGN_STORE_MB') ?? STORAGE.design_bytes;
  const floorSet = megabytes('ADF_DISK_FLOOR_MB');
  store.setDesignCeiling(designMax, STORAGE.new_account);
  // What was stored before this moment (the founder's designs at start) is nobody's growth.
  store.designChanges();
  const newMax = designMax * STORAGE.new_account.part;

  let disk = { at: -Infinity, free: Infinity, size: Infinity }, warned = false;
  function space() {
    if (now() - disk.at < STORAGE.disk_check_ms) return disk;
    try {
      const { bavail, blocks, bsize } = statfs(dataDir);
      disk = { at: now(), free: bavail * bsize, size: blocks * bsize };
    } catch (error) {
      // A filesystem that cannot be asked is not a reason to refuse players.
      if (!warned) log(`storage: free space unknown (${error.code ?? error.message}); the disk floor is off`);
      warned = true;
      disk = { at: now(), free: Infinity, size: Infinity };
    }
    return disk;
  }
  const floor = () => floorSet ?? Math.min(STORAGE.disk_floor_bytes, space().size * STORAGE.disk_floor_part);

  let day = { number: -1, groups: new Map() };
  function today() {
    const number = Math.floor(now() / DAY_MS);
    if (day.number !== number) day = { number, groups: new Map() };
    return day;
  }
  // Where each design's bytes were counted when they came in, so that whoever frees them
  // (a delete, a replacement, the last copy unloaded, from whatever address) gives them back
  // to that group and to no other. Kept for the newest designs; older ones give back to the
  // group that frees them.
  const countedFor = new Map();

  const logged = new Map();
  function tell(key, message) {
    if (now() - (logged.get(key) ?? -Infinity) < STORAGE.log_every_ms) return;
    logged.set(key, now());
    log(message);
  }
  const mib = (bytes) => Math.round(bytes / MiB);
  function status() {
    const { free } = space();
    return { design_bytes: store.designBytes(), design_bytes_max: designMax, design_bytes_max_new_accounts: newMax,
      disk_free_bytes: Number.isFinite(free) ? free : null, disk_floor_bytes: Number.isFinite(floor()) ? floor() : null,
      group_day_bytes_max: STORAGE.group_day_bytes };
  }
  /** One line an hour while a bound is near, so that it is seen before it is reached. */
  function watch() {
    const { design_bytes, disk_free_bytes, disk_floor_bytes } = status();
    if (design_bytes >= newMax * STORAGE.near) {
      tell('designs', `storage: designs hold ${mib(design_bytes)} MiB of ${mib(designMax)} MiB allowed (ADF_DESIGN_STORE_MB); accounts under a week old stop at ${mib(newMax)} MiB`);
    }
    if (disk_free_bytes !== null && disk_free_bytes < disk_floor_bytes * 2) {
      tell('disk', `storage: ${mib(disk_free_bytes)} MiB free on the data disk; saves and sign-up stop under ${mib(disk_floor_bytes)} MiB (ADF_DISK_FLOOR_MB)`);
    }
  }
  function refuse(status, code, retryAfter) {
    note(code);
    const error = new ApiError(status, code);
    if (retryAfter) error.retryAfter = retryAfter;
    return error;
  }
  /** Throws 507 `storage_full` when the data disk is under its floor. For anything that adds rows for a player. */
  function requireDisk() {
    watch();
    if (space().free < floor()) throw refuse(507, 'storage_full');
  }
  // Past the table's size new groups share one count: stricter for them, never looser for the site.
  const slot = (req) => {
    const { groups } = today(), key = wideGroup(req?.ip);
    return groups.has(key) || groups.size < MAX_GROUPS ? key : 'overflow';
  };
  const net = (changes) => changes.reduce((sum, { bytes }) => sum + bytes, 0);
  /**
   * Inside a save's transaction, with what it has changed so far (store.designChanges()):
   * throws 429 `storage_rate` if it grows the store and this address group has added its share
   * for today. A save that adds nothing is never refused here.
   */
  function allow(req, changes) {
    if (net(changes) <= 0 || (today().groups.get(slot(req)) ?? 0) < STORAGE.group_day_bytes) return;
    throw refuse(429, 'storage_rate', Math.max(1, Math.ceil(((day.number + 1) * DAY_MS - now()) / 1000)));
  }
  /** After a change is committed: count what it added for this address group, and give back what it freed. */
  function changed(req, changes) {
    const { groups } = today();
    for (const { id, bytes } of changes) {
      // Bytes freed go back to the group they were counted for, below zero if they came in on
      // an earlier day: the day counts what a group adds to the store net of what it takes out.
      const key = (bytes < 0 && countedFor.get(id)) || slot(req);
      groups.set(key, (groups.get(key) ?? 0) + bytes);
      if (bytes < 0) countedFor.delete(id);
      else if (!countedFor.has(id)) {
        if (countedFor.size >= MAX_GROUPS) countedFor.delete(countedFor.keys().next().value);
        countedFor.set(id, key);
      }
    }
    if (net(changes) > 0) watch();
  }
  watch();
  return { requireDisk, allow, changed, status, watch, note };
}
