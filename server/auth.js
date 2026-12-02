// Credentials. Three kinds of bearer token, told apart by their prefix:
//   adfs_…  browser session   (sign-in; may manage the account)
//   adfk_…  agent key         (MCP and scripts; game actions only)
//   64 hex  legacy key        (the callsign key from before accounts; an agent key,
//                              and the browser token until the account is claimed)
// Only SHA-256 hashes of tokens are stored. They are 256-bit random values, so a
// fast hash is enough; passwords are the only low-entropy secret and use scrypt.
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { ApiError } from './input.js';

const scrypt = promisify(scryptCallback);
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export const PREFIX = { session: 'adfs_', agent: 'adfk_', ticket: 'adft_' };
export const AGENT_KEY = /^adfk_[A-Za-z0-9_-]{43}$/;
const tokenPattern = /^(adf[skt]_[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/;
const mcpLinkAuthorization = new WeakMap();

export function setMcpLinkAuthorization(req, key) {
  // Let bearer auth read the key without putting it in headers sent to the SDK.
  mcpLinkAuthorization.set(req, `Bearer ${key}`);
}

export function newSecret(prefix) {
  const token = prefix + randomBytes(32).toString('base64url');
  return { token, hash: sha256(token) };
}

export const publicId = () => randomBytes(8).toString('hex');

// The pre-account key format. Still used by tests that build legacy players.
export function makeKey() {
  const token = randomBytes(32).toString('hex');
  return { token, keyHash: sha256(token) };
}

/** The bearer token of a request: a string, null when malformed, undefined when absent. */
export function bearer(req) {
  const header = mcpLinkAuthorization.get(req) ?? req.get('Authorization');
  if (header === undefined) return undefined;
  const token = /^Bearer +(\S+)$/i.exec(header)?.[1];
  return token && tokenPattern.test(token) ? token : null;
}

export function authenticate(store, req, { optional = false } = {}) {
  const token = bearer(req);
  if (optional && token === undefined) return null;
  const auth = token ? store.credential(token, sha256(token), Date.now()) : null;
  if (!auth) throw new ApiError(401, 'auth_required');
  return auth;
}

// Passwords ------------------------------------------------------------------

export const PASSWORD = { min: 10, max: 256 };
// Parameters live beside each hash, so these can be raised later: old hashes keep
// verifying with their own numbers and are rewritten on the next sign-in.
export const SCRYPT = { N: 2 ** 15, r: 8, p: 1, len: 32 };
const maxmem = (params) => 256 * params.N * params.r + 4 * 1024 * 1024;

export function passwordInput(value) {
  if (typeof value !== 'string') return null;
  const normal = value.normalize('NFKC');
  const length = [...normal].length;
  return length > PASSWORD.max ? null : { text: normal, length };
}

// scrypt runs on libuv's small thread pool. Cap how much of it password work can
// hold: 4 at once and 64 waiting for the whole server, and of those no more than
// `per_group` for one address group, so one caller cannot fill the queue and
// leave everyone else `busy`.
export const PASSWORD_WORK = { running: 4, waiting: 64, per_group: 8 };
let running = 0;
const waiting = [];
const held = new Map();
async function slot(work, group) {
  if (group !== undefined) {
    const mine = held.get(group) ?? 0;
    if (mine >= PASSWORD_WORK.per_group) {
      const error = new ApiError(429, 'rate_limit');
      error.retryAfter = 1;
      throw error;
    }
    held.set(group, mine + 1);
  }
  try {
    if (running >= PASSWORD_WORK.running) {
      if (waiting.length >= PASSWORD_WORK.waiting) throw new ApiError(503, 'busy');
      await new Promise((resolve) => waiting.push(resolve));
    }
    running++;
    try { return await work(); }
    finally {
      running--;
      waiting.shift()?.();
    }
  } finally {
    if (group !== undefined) {
      const left = held.get(group) - 1;
      if (left) held.set(group, left);
      else held.delete(group);
    }
  }
}

/** `group` is the caller's address group (limits.js), when the work is done for a caller. */
export async function hashPassword(text, params = SCRYPT, group) {
  const salt = randomBytes(16);
  const hash = await slot(() => scrypt(text, salt, params.len, { N: params.N, r: params.r, p: params.p, maxmem: maxmem(params) }), group);
  return JSON.stringify({ alg: 'scrypt', N: params.N, r: params.r, p: params.p, len: params.len,
    salt: salt.toString('base64'), hash: hash.toString('base64') });
}

// Verifying against this costs the same as a real hash, so a name with no
// password (or no account) answers in the same time as a wrong password.
let dummy;
const dummyRecord = async () => (dummy ??= await hashPassword(randomBytes(16).toString('hex')));

/** -> { ok, rehash } ; `stored` may be null (no account, or no password). */
export async function verifyPassword(text, stored, group) {
  const record = JSON.parse(stored ?? await dummyRecord());
  const expected = Buffer.from(record.hash, 'base64');
  const actual = await slot(() => scrypt(text, Buffer.from(record.salt, 'base64'), expected.length,
    { N: record.N, r: record.r, p: record.p, maxmem: maxmem(record) }), group);
  const ok = timingSafeEqual(actual, expected) && stored !== null;
  return { ok, rehash: ok && (record.N < SCRYPT.N || record.r < SCRYPT.r || record.p < SCRYPT.p || record.len < SCRYPT.len) };
}

export function sameSecret(a, b) {
  const x = Buffer.from(sha256(String(a))), y = Buffer.from(sha256(String(b)));
  return timingSafeEqual(x, y);
}
