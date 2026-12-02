// /api/auth/*: sign-up, sign-in, sessions, agent keys, providers, and the owner's counters.
// Every refusal is a short code. Responses here are never cached.
import { hashPassword, PASSWORD, passwordInput, sameSecret, verifyPassword } from './auth.js';
import { mcpInfo } from './game.js';
import { ApiError, callsign, designId, requireValue } from './input.js';
import { wideGroup } from './limits.js';
import { cookieNonce, COOKIE, COOKIE_PATH, returnPath, withHashParam } from './providers.js';

const nameKey = (value) => typeof value === 'string' ? value.trim().replace(/ +/g, ' ').toLowerCase().slice(0, 64) : '';
const label = (value) => {
  if (value === undefined) return 'agent';
  requireValue(typeof value === 'string' && /^[\x20-\x7e]{1,40}$/.test(value), 'bad_input');
  return value.trim() || 'agent';
};

export function mountAuthApi(app, { store, rate, lockout, providers, events, publicUrl, parse, identify, adminKey, capacity, counters = () => ({}) }) {
  const auth = identify();
  const optional = identify({ optional: true });
  const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  };
  const limited = (kind) => (req, res, next) => {
    rate(kind, req, res.locals.auth?.player);
    next();
  };
  // Account management needs a browser credential: a session, or an old key whose
  // account has no password or provider yet. Agent keys stop here.
  const account = [auth, (req, res, next) => {
    if (res.locals.auth.scope !== 'account') throw new ApiError(403, 'agent_key');
    next();
  }, limited('account')];
  const me = (res) => res.locals.auth.player;
  const agentOf = (req) => req.get('User-Agent');
  const signedIn = (player, session) => ({ token: session.token, expires_at: session.expires_at, player });
  const keyResult = ({ token, key }) => ({ key, secret: token, mcp: mcpInfo(publicUrl, token) });

  app.use('/api/auth', noStore);
  app.use('/api/admin', noStore);
  app.use('/api/events/ticket', noStore);

  // Passwords ----------------------------------------------------------------
  app.post('/api/auth/signup', limited('signup'), parse, async (req, res) => {
    const name = callsign(req.body?.name);
    rate('signupName', req, { name: name.toLowerCase() });
    const password = passwordInput(req.body?.password);
    requireValue(password, 'bad_input');
    if (password.length < PASSWORD.min) throw new ApiError(400, 'short_password');
    // Everything that can refuse comes before the password work, and the hour's
    // place is counted only when the account exists: an attempt that is refused
    // (name in use, no room, queue full) costs the next visitor nothing.
    if (store.nameTaken(name)) throw new ApiError(409, 'name_taken');
    capacity?.requireDisk();
    const place = rate.signupPlace(req);
    let result;
    try {
      const record = await hashPassword(password.text, undefined, wideGroup(req.ip));
      const now = Date.now();
      result = store.transaction(() => {
        const player = store.createAccount({ name, password: record, via: 'password', now });
        return signedIn(player, store.createSession(player.id, agentOf(req), now));
      });
      place.commit();
    } finally { place.release(); }
    res.status(201).json(result);
  });

  app.post('/api/auth/signin', limited('signin'), parse, async (req, res) => {
    const key = nameKey(req.body?.name), password = passwordInput(req.body?.password);
    requireValue(key && password, 'bad_input');
    lockout.check(key, req.ip);
    const row = store.accountByName(key);
    // One scrypt run whether or not the name exists or has a password.
    const { ok, rehash } = await verifyPassword(password.text, row?.password ?? null, wideGroup(req.ip));
    if (!ok) {
      lockout.fail(key, req.ip);
      throw new ApiError(401, 'bad_credentials');
    }
    lockout.success(key, req.ip);
    const record = rehash ? await hashPassword(password.text, undefined, wideGroup(req.ip)) : null;
    const now = Date.now();
    const result = store.transaction(() => {
      if (store.passwordRecord(row.id) !== row.password) throw new ApiError(401, 'bad_credentials');
      if (record) store.setPassword(row.id, record);
      return signedIn({ id: row.id, name: row.name }, store.createSession(row.id, agentOf(req), now));
    });
    events.prune(row.id);
    res.json(result);
  });

  app.post('/api/auth/signout', ...account, (req, res) => {
    const { kind, sessionId } = res.locals.auth;
    if (kind === 'session') {
      store.revokeSession(me(res).id, sessionId);
      events.prune(me(res).id);
    }
    res.status(204).end();
  });

  // Set a first password (claims an old callsign account) or change it. Every
  // session ends, including this one, and a fresh session comes back.
  app.post('/api/auth/password', ...account, parse, auth, async (req, res) => {
    const player = me(res);
    const next = passwordInput(req.body?.new_password);
    requireValue(next, 'bad_input');
    if (next.length < PASSWORD.min) throw new ApiError(400, 'short_password');
    const current = store.passwordRecord(player.id);
    if (current) {
      const key = player.name.toLowerCase();
      lockout.check(key, req.ip);
      const given = passwordInput(req.body?.password);
      const { ok } = await verifyPassword(given?.text ?? '', current, wideGroup(req.ip));
      if (!ok || !given) {
        lockout.fail(key, req.ip);
        throw new ApiError(401, 'bad_credentials');
      }
      lockout.success(key, req.ip);
    }
    const record = await hashPassword(next.text, undefined, wideGroup(req.ip));
    const now = Date.now();
    const result = store.transaction(() => {
      // Two claims at once: the first one wins.
      if (store.passwordRecord(player.id) !== current) throw new ApiError(409, 'conflict');
      if (!store.accountCredentialAlive(res.locals.auth)) throw new ApiError(401, 'auth_required');
      store.setPassword(player.id, record);
      store.revokeSessions(player.id);
      return signedIn(player, store.createSession(player.id, agentOf(req), now));
    });
    events.prune(player.id, { all: true });
    res.json(result);
  });

  // Sessions -----------------------------------------------------------------
  app.get('/api/auth/sessions', ...account, (req, res) => {
    const current = res.locals.auth.sessionId;
    res.json({ sessions: store.sessions(me(res).id, Date.now()).map((s) => ({ ...s, current: s.id === current })) });
  });
  app.delete('/api/auth/sessions', ...account, (req, res) => {
    store.revokeSessions(me(res).id, res.locals.auth.sessionId ?? '');
    events.prune(me(res).id);
    res.status(204).end();
  });
  app.delete('/api/auth/sessions/:id', ...account, (req, res) => {
    if (!store.revokeSession(me(res).id, req.params.id)) throw new ApiError(404, 'no_session');
    events.prune(me(res).id);
    res.status(204).end();
  });

  // Agent keys ---------------------------------------------------------------
  app.get('/api/auth/keys', ...account, (req, res) => res.json({ keys: store.keys(me(res).id) }));
  app.post('/api/auth/keys', ...account, parse, auth, (req, res) => {
    const name = label(req.body?.label);
    res.status(201).json(keyResult(store.transaction(() => store.createKey(me(res).id, name, Date.now()))));
  });
  app.post('/api/auth/keys/:id/rotate', ...account, (req, res) => {
    const result = store.transaction(() => store.rotateKey(me(res).id, req.params.id, Date.now()));
    events.prune(me(res).id);
    res.json(keyResult(result));
  });
  app.delete('/api/auth/keys/:id', ...account, (req, res) => {
    store.transaction(() => store.revokeKey(me(res).id, req.params.id));
    events.prune(me(res).id);
    res.status(204).end();
  });

  // Providers ----------------------------------------------------------------
  const secure = () => publicUrl().startsWith('https:');
  const setCookie = (res, nonce, maxAge = 600) => res.append('Set-Cookie',
    `${COOKIE}=${nonce}; Path=${COOKIE_PATH}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure() ? '; Secure' : ''}`);
  const start = (req, res, link) => {
    const { url, nonce } = providers.start(req.params.id, {
      returnTo: returnPath(req.body?.return_to ?? req.query.return_to), link, nonce: cookieNonce(req) ?? undefined, ip: req.ip,
    });
    setCookie(res, nonce);
    return url;
  };

  app.get('/api/auth/providers', (req, res) => res.json({ providers: providers.list() }));
  // A plain link can start a sign-in. Linking needs the bearer token, so it uses POST.
  app.get('/api/auth/providers/:id/start', limited('account'), (req, res) => {
    res.set('Referrer-Policy', 'no-referrer').redirect(302, start(req, res, null));
  });
  app.post('/api/auth/providers/:id/start', optional, limited('account'), parse, (req, res) => {
    let link = null;
    if (req.body?.link === true) {
      if (!res.locals.auth) throw new ApiError(401, 'auth_required');
      if (res.locals.auth.scope !== 'account') throw new ApiError(403, 'agent_key');
      const { player, sessionId, keyId } = res.locals.auth;
      link = { player, sessionId, keyId };
    } else requireValue(req.body?.link === undefined || req.body.link === false, 'bad_input');
    res.json({ url: start(req, res, link) });
  });

  app.get('/api/auth/providers/:id/callback', limited('account'), async (req, res) => {
    res.set('Referrer-Policy', 'no-referrer');
    const back = (path, key, value) => res.redirect(302, publicUrl() + withHashParam(path, key, value));
    const nonce = cookieNonce(req);
    let result;
    try {
      result = await providers.callback(req.params.id, req.query, nonce);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return back(error.returnTo ?? '/', 'auth_error', error.message);
    }
    const { provider, subject, suggest, returnTo, link, groups } = result;
    if (link) {
      try {
        store.transaction(() => {
          if (!store.accountCredentialAlive(link)) throw new ApiError(400, 'bad_state');
          store.link(link.player.id, provider, subject, Date.now());
        });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return back(returnTo, 'auth_error', error.message);
      }
      return back(returnTo, 'linked', provider);
    }
    const known = store.identity(provider, subject);
    const code = providers.handoff(known
      ? { kind: 'signin', provider, subject, accountId: known.account_id }
      : { kind: 'signup', provider, subject, suggest }, nonce, groups);
    return back(returnTo, 'auth', code);
  });

  // The browser trades the code from the callback (plus its cookie) for a session.
  // A new identity also needs a callsign: the first call says so, the second sets it.
  app.post('/api/auth/providers/finish', limited('account'), parse, (req, res) => {
    const code = req.body?.code;
    const record = providers.peek(code, cookieNonce(req));
    const now = Date.now();
    const known = store.identity(record.provider, record.subject);
    if (known) {
      if (record.kind === 'signin' && known.account_id !== record.accountId) throw new ApiError(400, 'bad_code');
      providers.consume(code);
      setCookie(res, '', 0);
      const result = store.transaction(() => signedIn(store.player(known.account_id),
        store.createSession(known.account_id, agentOf(req), now)));
      events.prune(known.account_id);
      return res.json(result);
    }
    if (record.kind !== 'signup') throw new ApiError(400, 'bad_code');
    if (req.body?.name === undefined) {
      let suggest = null;
      try { suggest = callsign(record.suggest); } catch {}
      return res.json({ signup: true, provider: record.provider, suggest });
    }
    rate('signup', req);
    const name = callsign(req.body.name);
    rate('signupName', req, { name: name.toLowerCase() });
    if (store.nameTaken(name)) throw new ApiError(409, 'name_taken');
    capacity?.requireDisk();
    const place = rate.signupPlace(req);
    let result;
    try {
      result = store.transaction(() => {
        const player = store.createAccount({ name, via: record.provider, now });
        store.link(player.id, record.provider, record.subject, now);
        return signedIn(player, store.createSession(player.id, agentOf(req), now));
      });
      place.commit();
    } finally { place.release(); }
    providers.consume(code);
    setCookie(res, '', 0);
    res.status(201).json(result);
  });

  app.delete('/api/auth/identities/:provider', ...account, (req, res) => {
    store.transaction(() => store.unlink(me(res).id, req.params.provider));
    res.json({ providers: store.account(me(res).id).providers, ships: store.ships(me(res).id) });
  });

  // Live updates --------------------------------------------------------------
  app.post('/api/events/ticket', auth, limited('ticket'), (req, res) => res.json(events.ticket(res.locals.auth)));

  // Owner's counters ----------------------------------------------------------
  // Off unless ADF_ADMIN_KEY is set. Accounts and ships created per hour, by kind,
  // plus refusals since the process started.
  function admin(req, res, next) {
    const given = /^Bearer +(\S+)$/i.exec(req.get('Authorization') ?? '')?.[1];
    if (!adminKey) throw new ApiError(404, 'Endpoint not found');
    if (!given || !sameSecret(given, adminKey)) throw new ApiError(401, 'auth_required');
    next();
  }
  for (const [action, hidden] of [['hide', true], ['unhide', false]]) {
    app.post('/api/admin/designs/:id/' + action, limited('account'), admin, (req, res) => {
      store.hideDesign(designId(req.params.id), hidden);
      res.status(204).end();
    });
  }
  for (const [action, suspended] of [['suspend', true], ['restore', false]]) {
    app.post('/api/admin/accounts/:id/' + action, limited('account'), admin, (req, res) => {
      const { id } = req.params;
      store.transaction(() => store.suspendAccount(id, suspended));
      if (suspended) events.prune(id, { all: true });
      res.status(204).end();
    });
  }
  app.get('/api/admin/stats', limited('account'), admin, (req, res) => {
    const raw = req.query.hours ?? '48';
    requireValue(typeof raw === 'string' && /^\d{1,4}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 2000, 'bad_input');
    const now = Date.now();
    // `caller` is the address this request came from as the server sees it, and the group every
    // shared limit counts it in: asked through the public address, it shows whether visitors'
    // own addresses reach the server (docs/API.md, Deploy).
    res.json({ ...store.signupStats(now - Number(raw) * 3600000, now), refused: rate.refused(), lockout: lockout.stats(),
      storage: capacity?.status() ?? null, ...counters(), caller: { address: req.ip ?? null, group: wideGroup(req.ip) } });
  });
}
