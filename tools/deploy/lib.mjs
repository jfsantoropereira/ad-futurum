// Helpers for the deploy rehearsal (tools/deploy/rehearse.mjs). Nothing here
// touches the live folder, its data or any service: every database is a copy
// under adf-market/data/, every server a child process on its own port.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

export const HOURLY = '/home/admin/adf-backups/hourly';
export const LIVE_FOLDER = '/srv/workspaces/personal/scratch/2026-11-25-new-project-idea-let-s-5d41ed0a';
export const PUBLIC_URL = 'https://adfuturum.space';

/** The newest hourly backup. */
export const newestBackup = () => path.join(HOURLY, readdirSync(HOURLY).filter((f) => /^adf-.*\.db$/.test(f)).sort().at(-1));

/** A run's folder with a fresh copy of the backup as data/adf.db; refuses anything under the live folder. */
export function copyBackup(backup, run) {
  for (const p of [backup, run]) if (path.resolve(p).startsWith(LIVE_FOLDER)) throw new Error('refusing a path in the live folder: ' + p);
  const data = path.join(run, 'data');
  rmSync(run, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  copyFileSync(backup, path.join(data, 'adf.db'));
  return path.join(data, 'adf.db');
}

export function readOnly(file, fn) {
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  try { return fn((query, ...args) => db.prepare(query).all(...args).map((row) => ({ ...row }))); } finally { db.close(); }
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);

/** integrity_check, foreign_key_check, the row count of every table, and every table's rows by key (for diffs). */
export function snapshot(file, keep = []) {
  return readOnly(file, (all) => {
    const tables = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(({ name }) => name);
    const counts = Object.fromEntries(tables.map((t) => [t, all(`SELECT count(*) AS n FROM "${t}"`)[0].n]));
    const rows = {};
    for (const t of keep.filter((t) => tables.includes(t))) rows[t] = all(`SELECT * FROM "${t}"`);
    return {
      integrity: all('PRAGMA integrity_check').map((r) => r.integrity_check).join(' '),
      foreign_keys: all('PRAGMA foreign_key_check').length,
      counts, rows, bytes: statSync(file).size,
    };
  });
}

/** Row-by-row difference of one table between two snapshots, keyed by `key(row)`. */
export function tableDiff(before = [], after = [], key, ignore = []) {
  const strip = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => !ignore.includes(k)));
  const a = new Map(before.map((r) => [key(r), r])), b = new Map(after.map((r) => [key(r), r]));
  const out = { same: 0, changed: [], added: [], removed: [] };
  for (const [k, r] of a) {
    if (!b.has(k)) out.removed.push(k);
    else if (digest(strip(r)) === digest(strip(b.get(k)))) out.same++;
    else out.changed.push(k);
  }
  for (const k of b.keys()) if (!a.has(k)) out.added.push(k);
  return out;
}

/** The environment production will have, with this run's port and data. */
export function productionEnv(port, dataDir, extra = {}) {
  const keep = ['PATH', 'HOME', 'LANG', 'TZ'];
  return { ...Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
    NODE_ENV: 'production', PORT: String(port), DATA_DIR: dataDir, PUBLIC_URL,
    ADF_WORLD: 'open', ADF_LANDING: 'on', ADF_TRUST_PROXY: 'loopback', ...extra };
}

/**
 * Start `node server/index.js` of a tree as the unit does; resolves when /api/world
 * answers (or the child exits), with the time it took. The log goes to `log`.
 */
export async function startServer({ tree, port, env, log, timeoutMs = 600000 }) {
  const started = performance.now();
  const child = spawn(process.execPath, ['server/index.js'], { cwd: tree, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  const take = (chunk) => {
    const text = String(chunk);
    lines.push(...text.split('\n').filter(Boolean));
    if (log) appendFileSync(log, text);
  };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  for (;;) {
    if (exited) return { child, ms: performance.now() - started, exited, lines };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/world`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return { child, ms: performance.now() - started, lines, world: await res.json() };
    } catch {}
    if (performance.now() - started > timeoutMs) { child.kill('SIGKILL'); throw new Error('server did not answer in time'); }
    await sleep(50);
  }
}

/** SIGTERM (as `systemctl stop` sends) and wait; resolves with how long the stop took. */
export async function stopServer(child, signal = 'SIGTERM') {
  const started = performance.now();
  if (child.exitCode !== null || child.signalCode !== null) return { ms: 0, code: child.exitCode, signal: child.signalCode };
  const done = new Promise((resolve) => child.once('exit', (code, sig) => resolve({ code, signal: sig })));
  child.kill(signal);
  const out = await done;
  return { ms: performance.now() - started, ...out };
}

export async function http(port, route, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method, headers: { ...headers, ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

/** A JSON-RPC call to an MCP endpoint (Streamable HTTP, JSON or one SSE event back). */
export async function mcp(port, route, method, params = {}, id = 1) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  const data = text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))?.slice(6);
  try { return { status: res.status, ...JSON.parse(data) }; } catch { return { status: res.status, text }; }
}

/** A line to a run's report and to the console. */
export function reporter(file) {
  writeFileSync(file, '');
  return (...parts) => {
    const line = parts.map((p) => typeof p === 'string' ? p : JSON.stringify(p)).join(' ');
    console.log(line);
    appendFileSync(file, line + '\n');
  };
}

export const seconds = (ms) => (ms / 1000).toFixed(2) + ' s';
export const git = (tree, ...args) => execFileSync('git', ['-C', tree, ...args], { encoding: 'utf8' }).trim();
export { existsSync, sleep };
