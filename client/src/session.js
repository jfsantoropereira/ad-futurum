// A spectator has no token and can use the public routes.
const KEY = 'adf.session';
const legacyKey = (token) => /^[a-f0-9]{64}$/i.test(token ?? '');
const isPlayer = (player) => typeof player?.id === 'string' && typeof player.name === 'string';

function storedSession() {
  try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; }
}

export function createSession() {
  let state = storedSession();
  let me = null;
  let checking = null;
  let claiming = null;
  let signingOut = null;
  const agentCache = new Map(), agentLocks = new Map();
  const listeners = new Set();
  const emit = () => listeners.forEach((f) => f(api));

  function save(value, expected) {
    try {
      const current = storedSession()?.token;
      if (!expected || !current || current === expected) localStorage.setItem(KEY, JSON.stringify(value));
    } catch { /* private mode */ }
  }

  function clear(token, retain = false) {
    if (!token || token !== state?.token) return;
    state = me = null;
    try { if (!retain && storedSession()?.token === token) localStorage.removeItem(KEY); } catch { /* private mode */ }
    emit();
  }

  window.addEventListener('storage', (ev) => {
    if (ev.key !== KEY || !state?.token) return;
    const shared = storedSession();
    if (legacyKey(state.token)) {
      if (shared?.token === state.token && shared.pending && shared.pending.token !== state.pending?.token) {
        state = shared;
        void refresh();
      } else if (shared?.token?.startsWith('adfs_') && shared.player?.id === state.player?.id) {
        state = shared;
        me = null;
        emit();
        void refresh();
      }
    } else if (shared?.token !== state.token) clear(state.token);
  });

  async function fetchApi(path, { method = 'GET', body, signal, token } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
    if (res.ok) return res.status === 204 ? null : res.json();
    const data = await res.json().catch(() => null);
    const retryAfter = Number(res.headers.get('Retry-After')) || 0;
    throw Object.assign(new Error(data?.error || res.statusText), { status: res.status, data, retryAfter });
  }

  // An answer to a token that is no longer this session's (signed out, or
  // another player signed in while it was on its way) may hold the old
  // player's private data: it is thrown away, never handed on.
  const staleError = () => Object.assign(new Error('stale_session'), { status: 0, stale: true });
  const sameSession = (token) => !token || state?.token === token;

  async function request(path, { publicOnly = false, ...options } = {}) {
    const token = publicOnly ? null : state?.token;
    let data;
    try { data = await fetchApi(path, { ...options, token }); }
    catch (err) {
      if (!sameSession(token)) throw staleError();
      if (err.status === 401 && err.data?.error !== 'bad_credentials' && token) {
        if (!legacyKey(token)) clear(token);
        // A deep link may still be readable as a spectator.
        if ((!options.method || options.method === 'GET') && /^\/api\/designs(?:[/?]|$)/.test(path) && !path.includes('owner=me')) {
          return fetchApi(path, { signal: options.signal });
        }
      }
      throw err;
    }
    if (!sameSession(token)) throw staleError();
    return data;
  }

  async function readMe(token) {
    const data = await fetchApi('/api/me', { token, signal: AbortSignal.timeout(5000) });
    if (!isPlayer(data?.player) || typeof data.account?.claimed !== 'boolean' ||
        !Array.isArray(data.account.providers) || !Array.isArray(data.ships) ||
        !['session', 'legacy', 'agent'].includes(data.auth)) throw new Error('Invalid account response');
    return data;
  }

  function refresh() {
    const current = state;
    if (!current?.token) return Promise.resolve(null);
    const candidate = current.pending;
    const token = candidate?.token ?? current.token;
    if (checking?.token === token) return checking.promise;
    const promise = readMe(token).then((data) => {
      if (state?.token !== current.token || state.pending?.token !== candidate?.token) return null;
      if (candidate) {
        if (data.auth !== 'session' || !data.account.claimed || data.player.id !== candidate.player.id) {
          throw new Error('Invalid replacement session');
        }
        state = { token, player: data.player };
        me = data;
        save(state, current.token);
        emit();
      } else if (legacyKey(token) && data.auth === 'legacy' && data.account.claimed) {
        if (claiming !== token) {
          const shared = storedSession();
          clear(token, current.claiming || (shared?.token === token && shared.claiming));
        }
        return null;
      } else if (data.auth === 'agent' && token.startsWith('adfk_')) {
        clear(token);
        return null;
      } else {
        state.player = data.player;
        me = data;
      }
      return data;
    }).catch((err) => {
      if (err.status === 401 && err.data?.error !== 'bad_credentials' && state?.token === current.token) {
        if (candidate && state.pending?.token === token) {
          delete state.pending;
          save(state, current.token);
        } else if (!legacyKey(token)) clear(token);
      }
      return null;
    }).finally(() => {
      if (checking?.promise === promise) checking = null;
    });
    checking = { token, promise };
    return promise;
  }

  async function adopt(data) {
    if (typeof data?.token !== 'string' || !data.token.startsWith('adfs_') || !isPlayer(data.player)) {
      throw new Error('Invalid session');
    }
    const previous = state ?? storedSession();
    if (legacyKey(previous?.token)) {
      if (previous.player?.id && previous.player.id !== data.player.id) throw new Error('Session belongs to another account');
      state = { ...previous, claiming: true, pending: { token: data.token, player: data.player } };
      save(state, previous.token);
      if (!await refresh()) throw new Error('Session could not be confirmed');
      return data;
    }
    state = { token: data.token, player: data.player };
    me = null;
    save(state);
    await refresh();
    if (state?.token === data.token) emit();
    return data;
  }

  // Password work can queue on a busy server, but not for ever: past this the
  // form gets its buttons back (ui/account.js), and the player may try again.
  const SIGN_WAIT_MS = 20000;

  async function exchange(path, body, publicOnly = true, wait = 0) {
    const data = await request(path, { method: 'POST', body, publicOnly, ...(wait && { signal: AbortSignal.timeout(wait) }) });
    if (path === '/api/auth/providers/finish' && data?.signup === true) return data;
    return adopt(data);
  }

  function withAgentKey(playerId, work) {
    const storage = 'adf.agent.' + playerId;
    // The label of a create this device has begun and not yet seen saved. It
    // stands beside the key entry, so another tab or a reload goes on with the
    // same attempt (ui/agent.js). Memory only stands in where storage is refused.
    const attempt = storage + '.try';
    const attemptLabel = () => {
      let label;
      try { label = localStorage.getItem(attempt) ?? agentCache.get(attempt); } catch { label = agentCache.get(attempt); }
      return /^agent [0-9a-f]{8}$/.test(label ?? '') ? label : null;
    };
    const endAttempt = () => {
      agentCache.delete(attempt);
      try { localStorage.removeItem(attempt); } catch { /* private mode */ }
    };
    const run = () => work({
      attempt: attemptLabel,
      /** The attempt is over without a key: the server refused it outright. */
      end: endAttempt,
      /** The attempt's label: the one already begun, or a new one, kept until a key is saved. */
      begin() {
        let label = attemptLabel();
        if (label) return label;
        label = 'agent ' + Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        try {
          localStorage.setItem(attempt, label);
          agentCache.delete(attempt);
        }
        catch { agentCache.set(attempt, label); }
        return label;
      },
      read() {
        try { return JSON.parse(localStorage.getItem(storage)) ?? agentCache.get(storage); }
        catch { return agentCache.get(storage); }
      },
      set(value) {
        // The attempt ends before the key is saved, never after: a label left
        // beside a saved key would name a key in use as one nobody holds.
        endAttempt();
        try {
          localStorage.setItem(storage, JSON.stringify(value));
          agentCache.delete(storage);
        }
        catch { agentCache.set(storage, value); }
      },
      remove() {
        agentCache.delete(storage);
        try { localStorage.removeItem(storage); } catch { /* private mode */ }
      },
    });
    if (navigator.locks) return navigator.locks.request(storage, run);
    const pending = (agentLocks.get(storage) ?? Promise.resolve()).catch(() => {}).then(run);
    agentLocks.set(storage, pending);
    return pending.finally(() => { if (agentLocks.get(storage) === pending) agentLocks.delete(storage); });
  }

  const api = {
    get player() { return state?.player || null; },
    get token() { return state?.token || null; },
    get spectator() { return !state?.token; },
    get account() { return me?.account || null; },
    get keys() { return me?.mcp?.keys || []; },
    get legacy() { return legacyKey(state?.token); },
    get ships() { return me?.ships || []; },
    request,
    get: (path) => request(path),
    post: (path, body = {}) => request(path, { method: 'POST', body }),
    patch: (path, body) => request(path, { method: 'PATCH', body }),
    del: (path) => request(path, { method: 'DELETE' }),
    refresh,
    login: (name, password) => exchange('/api/auth/signin', { name, password }, true, SIGN_WAIT_MS),
    signup: (name, password) => exchange('/api/auth/signup', { name, password }, true, SIGN_WAIT_MS),
    async setPassword(new_password, password) {
      if (!api.legacy) return exchange('/api/auth/password', { password, new_password }, false);
      if (state.pending) {
        if (!await refresh()) throw new Error('Session could not be confirmed');
        return;
      }
      const token = claiming = state.token;
      state.claiming = true;
      save(state, token);
      try { return await exchange('/api/auth/password', { new_password }, false); }
      finally { if (claiming === token) claiming = null; }
    },
    // the other CREATE that holds its form (ui/account.js): the same bound
    finishProvider: (code, name) => exchange('/api/auth/providers/finish', { code, name }, true, SIGN_WAIT_MS),
    providers: () => request('/api/auth/providers', { publicOnly: true }),
    startProvider: (provider, return_to, link) => request(`/api/auth/providers/${provider}/start`, {
      method: 'POST', body: { return_to, link }, publicOnly: !link,
    }),
    withAgentKey,
    async revokeKey(id) {
      const player = api.player;
      await api.del('/api/auth/keys/' + encodeURIComponent(id));
      if (player) await withAgentKey(player.id, (device) => { if (device.read()?.id === id) device.remove(); });
    },
    async logout() {
      const token = state?.token;
      if (!token || api.legacy || signingOut === token) return;
      signingOut = token;
      const player = state.player;
      const signout = () => fetchApi('/api/auth/signout', {
        method: 'POST', token, signal: AbortSignal.timeout(5000),
      }).catch(() => {});
      try {
        if (player) {
          // The agent key may be pasted into an MCP client by now: signing out
          // of the browser must not cut the agent off. Only this device's copy
          // of the secret goes; the key lives until the player revokes it.
          await withAgentKey(player.id, async (device) => {
            device.remove();
            await signout();
            clear(token);
          });
        } else await signout();
      } finally {
        clear(token);
        if (signingOut === token) signingOut = null;
      }
    },
    get signingOut() { return signingOut === state?.token; },
    /** True for an error that only says the session changed while the request was out. */
    isStale: (err) => err?.stale === true,
    onChange(f) { listeners.add(f); return () => listeners.delete(f); },
    events(handlers, { onOpen, onClose } = {}) {
      const token = state?.token;
      if (!token || typeof EventSource === 'undefined') return () => {};
      const abort = new AbortController();
      let source, timer, delay = 1000;
      const current = () => !abort.signal.aborted && token === state?.token;

      function retry(seconds = 0) {
        if (!current()) return;
        timer = setTimeout(connect, Math.max(delay, seconds * 1000));
        delay = Math.min(delay * 2, 30000);
      }
      async function connect() {
        try {
          const { ticket } = await request('/api/events/ticket', { method: 'POST', signal: abort.signal });
          if (!current()) return;
          const stream = source = new EventSource('/api/events?ticket=' + encodeURIComponent(ticket));
          for (const [type, handler] of Object.entries(handlers)) {
            stream.addEventListener(type, (ev) => {
              if (current() && source === stream) handler(ev);
            });
          }
          stream.onopen = () => {
            if (!current() || source !== stream) return;
            delay = 1000;
            onOpen?.();
          };
          stream.onerror = () => {
            // EventSource would otherwise reuse the spent ticket.
            stream.close();
            if (!current() || source !== stream) return;
            source = null;
            onClose?.();
            retry();
          };
        } catch (err) {
          retry(err.retryAfter);
        }
      }
      connect();
      return () => {
        abort.abort();
        clearTimeout(timer);
        source?.close();
      };
    },
  };
  return api;
}
