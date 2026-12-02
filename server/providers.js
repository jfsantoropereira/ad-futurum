// Sign-in with X, GitHub and Google: OAuth 2 authorization code with PKCE (S256).
// Each provider is data. A provider is on only when its client id and secret are
// in the environment; otherwise its routes answer `provider_off`.
import { createHash, randomBytes } from 'node:crypto';
import { ApiError } from './input.js';
import { sameSecret } from './auth.js';
import { addressGroups } from './limits.js';

export const PROVIDERS = {
  x: {
    name: 'X',
    env: 'ADF_X',
    authorize_url: 'https://x.com/i/oauth2/authorize',
    token_url: 'https://api.x.com/2/oauth2/token',
    user_url: 'https://api.x.com/2/users/me',
    scope: 'users.read tweet.read',
    token_auth: 'basic',          // X wants the client secret as HTTP Basic auth
    subject: 'data.id',           // stable numeric user id; the @handle can change
    suggest: 'data.username',
  },
  github: {
    name: 'GitHub',
    env: 'ADF_GITHUB',
    authorize_url: 'https://github.com/login/oauth/authorize',
    token_url: 'https://github.com/login/oauth/access_token',
    user_url: 'https://api.github.com/user',
    scope: 'read:user',
    token_auth: 'post',
    subject: 'id',                // numeric user id; the login can change
    suggest: 'login',
  },
  google: {
    name: 'Google',
    env: 'ADF_GOOGLE',
    authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_url: 'https://oauth2.googleapis.com/token',
    user_url: 'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid',              // only the subject; no e-mail, no name
    token_auth: 'post',
    subject: 'sub',
    suggest: null,
    extra: { prompt: 'select_account' },
  },
};

export const COOKIE = 'adf_oauth';
export const COOKIE_PATH = '/api/auth/providers';
const PENDING_TTL_MS = 10 * 60000, MAX_PENDING = 10000, PENDING_PER_GROUP = 20;
const resultParams = ['auth', 'linked', 'auth_error'];
const random = () => randomBytes(32).toString('base64url');
const pick = (value, path) => path?.split('.').reduce((at, key) => at?.[key], value);
const nonceShape = /^[A-Za-z0-9_-]{43}$/;

export function cookieNonce(req) {
  for (const part of (req.get('Cookie') ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && nonceShape.test(value ?? '')) return value;
  }
  return null;
}

/**
 * Only paths on this site. Anything with a scheme, a host, `//`, a backslash or
 * control characters is refused, so the callback can never redirect elsewhere.
 */
export function returnPath(value) {
  if (value === undefined || value === null || value === '') return '/';
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('/') || value.startsWith('//') ||
      /[\\\x00-\x1f\x7f]/.test(value)) throw new ApiError(400, 'bad_return');
  const base = 'http://adf.invalid';
  const url = new URL(value, base);
  // `/..//host` normalises to `//host`; refuse it even though it is prefixed with our origin.
  if (url.origin !== base || url.pathname.startsWith('//')) throw new ApiError(400, 'bad_return');
  const [route, query] = url.hash.split(/\?(.*)/s);
  const hashParams = new URLSearchParams(query);
  for (const key of resultParams) {
    url.searchParams.delete(key);
    hashParams.delete(key);
  }
  const clean = hashParams.toString();
  return url.pathname + url.search + route + (clean ? '?' + clean : '');
}

/** Puts `key=value` in the hash route's query, where the client router reads it. */
export function withHashParam(path, key, value) {
  const [before, hash = '/'] = path.split(/#(.*)/s);
  const route = hash || '/';
  return `${before}#${route}${route.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`;
}

function pending() {
  const records = new Map(), byGroup = new Map();
  function remove(key) {
    const record = records.get(key);
    if (!record) return;
    records.delete(key);
    for (const group of record.groups) {
      const keys = byGroup.get(group);
      keys.delete(key);
      if (!keys.size) byGroup.delete(group);
    }
  }
  return {
    get: (key) => records.get(key),
    delete: remove,
    set(key, value, groups) {
      const now = Date.now();
      for (const [oldest, record] of records) {
        if (record.exp > now) break;
        remove(oldest);
      }
      for (const group of groups) {
        const keys = byGroup.get(group);
        if (keys?.size >= PENDING_PER_GROUP) remove(keys.values().next().value);
      }
      if (records.size >= MAX_PENDING) remove(records.keys().next().value);
      records.set(key, { ...value, groups, exp: now + PENDING_TTL_MS });
      for (const group of groups) {
        if (!byGroup.has(group)) byGroup.set(group, new Set());
        byGroup.get(group).add(key);
      }
    },
  };
}

export function makeProviders({ env = process.env, extra = {}, fetch = globalThis.fetch, publicUrl }) {
  const defs = { ...PROVIDERS, ...extra };
  const credentials = (id) => {
    const def = defs[id];
    const clientId = env[`${def.env}_CLIENT_ID`], secret = env[`${def.env}_CLIENT_SECRET`];
    return clientId && secret ? { clientId, secret } : null;
  };
  const states = pending(), codes = pending();
  const redirectUri = (id) => `${publicUrl()}${COOKIE_PATH}/${id}/callback`;

  function provider(id) {
    if (typeof id !== 'string' || !Object.hasOwn(defs, id)) throw new ApiError(404, 'no_provider');
    const creds = credentials(id);
    if (!creds) throw new ApiError(404, 'provider_off');
    return { id, def: defs[id], creds };
  }

  async function exchange({ id, def, creds }, code, verifier) {
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(id), code_verifier: verifier });
    const headers = { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'ad-futurum' };
    if (def.token_auth === 'basic') {
      headers.Authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(creds.clientId)}:${encodeURIComponent(creds.secret)}`).toString('base64');
      body.set('client_id', creds.clientId);
    } else {
      body.set('client_id', creds.clientId);
      body.set('client_secret', creds.secret);
    }
    const signal = AbortSignal.timeout(10000);
    const tokenResponse = await fetch(def.token_url, { method: 'POST', headers, body, signal, redirect: 'error' });
    const token = tokenResponse.ok ? await tokenResponse.json().catch(() => null) : null;
    if (typeof token?.access_token !== 'string') throw new ApiError(502, 'provider_failed');
    const userResponse = await fetch(def.user_url, { signal, redirect: 'error', headers: {
      Authorization: `Bearer ${token.access_token}`, Accept: 'application/json', 'User-Agent': 'ad-futurum',
    } });
    const user = userResponse.ok ? await userResponse.json().catch(() => null) : null;
    let subject = pick(user, def.subject);
    if (typeof subject === 'number' && Number.isSafeInteger(subject)) subject = String(subject);
    if (typeof subject !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(subject)) throw new ApiError(502, 'provider_failed');
    const suggest = pick(user, def.suggest);
    return { subject, suggest: typeof suggest === 'string' ? suggest : null };
  }

  return {
    list: () => Object.entries(defs).map(([id, def]) => ({ id, name: def.name, on: Boolean(credentials(id)) })),
    redirectUri,

    /** -> { url, nonce } ; `nonce` goes in the HttpOnly cookie that binds the flow to this browser. */
    start(id, { returnTo, link = null, nonce, ip }) {
      const p = provider(id);
      const state = random(), verifier = random();
      nonce ??= random();
      states.set(state, { provider: id, verifier, nonce, returnTo, link }, addressGroups(ip));
      const url = new URL(p.def.authorize_url);
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      for (const [key, value] of Object.entries({
        response_type: 'code', client_id: p.creds.clientId, redirect_uri: redirectUri(id), scope: p.def.scope,
        state, code_challenge: challenge, code_challenge_method: 'S256', ...p.def.extra,
      })) url.searchParams.set(key, value);
      return { url: url.href, nonce };
    },

    /** Checks state and the browser binding, then trades the code. State is single use. */
    async callback(id, { state, code, error }, nonce) {
      const record = typeof state === 'string' ? states.get(state) : undefined;
      if (record) states.delete(state);
      if (!record || record.exp <= Date.now() || record.provider !== id || !nonce || !sameSecret(nonce, record.nonce)) {
        throw Object.assign(new ApiError(400, 'bad_state'), { returnTo: record?.returnTo ?? '/' });
      }
      const fail = (code) => Object.assign(new ApiError(400, code), { returnTo: record.returnTo });
      if (error !== undefined) throw fail('denied');
      if (typeof code !== 'string' || !code || code.length > 2048) throw fail('bad_code');
      let p;
      try { p = provider(id); } catch (failure) { throw fail(failure.message); }
      try {
        return { ...record, ...await exchange(p, code, record.verifier) };
      } catch (failure) {
        throw fail(failure instanceof ApiError ? failure.message : 'provider_failed');
      }
    },

    /** A short-lived, single-use code the browser trades (with its cookie) for a session. */
    handoff(value, nonce, groups) {
      const code = random();
      codes.set(code, { ...value, nonce }, groups);
      return code;
    },
    peek(code, nonce) {
      const record = typeof code === 'string' ? codes.get(code) : undefined;
      if (!record || record.exp <= Date.now() || !nonce || !sameSecret(nonce, record.nonce)) throw new ApiError(400, 'bad_code');
      return record;
    },
    consume(code) {
      codes.delete(code);
    },
  };
}
