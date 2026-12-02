/** The MCP endpoint a saved key belongs to (older saves kept only the command). */
function mcpUrl(saved) {
  if (saved?.url) return saved.url;
  const m = /--transport http \S+ '?([^\s']+)'?/.exec(saved?.command || '');
  return m ? m[1] : location.origin + '/mcp';
}

/** The one link an agent needs: the MCP address with the key as its last segment. */
export function mcpLink(saved) {
  // saves from before the server sent a link hold the address and the key apart
  return saved.link || mcpUrl(saved).replace(/\/+$/, '') + '/' + saved.secret;
}

/** Enough of a link to recognise it, too little to use it: a screenshot must not leak the key. */
export function maskLink(link) {
  const cut = link.lastIndexOf('/') + 1, secret = link.slice(cut);
  return link.slice(0, cut).replace(/^https?:\/\//, '') + (secret.startsWith('adfk_') ? 'adfk_' : '') + '…' + secret.slice(-4);
}

export function createAgentKeys(session) {
  return {
    /** `check` only confirms that the saved key is still the account's: it never makes one. */
    async load(create, check = false) {
      const playerId = session.player.id;
      const token = session.token;
      const stale = () => token !== session.token || session.signingOut;
      const post = (path, body) => session.request(path, { method: 'POST', body, signal: AbortSignal.timeout(5000) });
      // Simultaneous first visits in two tabs should share the same device key.
      return session.withAgentKey(playerId, async (device) => {
        if (stale()) return {};
        const before = device.read();
        let keys;
        try {
          ({ keys } = await session.request('/api/auth/keys', { signal: AbortSignal.timeout(5000) }));
          // an answer that is not a list says as little as no answer
          if (!Array.isArray(keys)) throw new Error('Invalid keys response');
        }
        catch (error) {
          if (!check) throw error;
          // no answer says nothing about the key: only what this device holds now
          return { saved: device.read(), error };
        }
        if (stale()) return {};
        const saved = device.read();
        // a save that changed while the list was on its way (another tab, no lock) is newer than the list
        if (saved && (saved.secret !== before?.secret || keys.some((k) => k.id === saved.id && k.hint && saved.secret?.endsWith(k.hint)))) return { keys, saved };
        // revoked or rotated somewhere else: this device's copy opens nothing now
        if (saved) device.remove();
        if (check) return { keys };
        // A create that got no answer may have made a key all the same. Every
        // attempt sends a label of its own, kept on the device until a key is
        // saved or the server refuses outright. A key that carries it was made
        // by this device and its secret reached nobody, so it is taken over;
        // with no such key the create never happened, and is sent again. No
        // other key is ever rotated here: any of them may be a working
        // agent's, on another device.
        const begun = device.attempt();
        const mine = begun ? keys.find((k) => k.label === begun && !k.used_at) : null;
        // A key made earlier (another device, or before a sign-out) may be in
        // an agent's config: offer a new one rather than piling up keys. An
        // attempt whose key exists goes on by itself (its secret reached nobody);
        // a label with no key behind it is only a name for the next create the
        // player asks for, however old it is.
        if (create || !keys.length || mine) {
          if (!navigator.locks) {
            // no lock across tabs here: wait a moment of its own length, then use
            // the link another tab saved if it got there first
            await new Promise((done) => setTimeout(done, Math.random() * 400));
            if (stale()) return {};
            const other = device.read();
            if (other) { device.end(); return { keys, saved: other }; }
          }
          try {
            // the key a lost create made is taken over (same slot, new secret); with none, the create never happened
            const issued = mine ? await post('/api/auth/keys/' + encodeURIComponent(mine.id) + '/rotate')
              : await post('/api/auth/keys', { label: device.begin() });
            const value = { id: issued.key.id, secret: issued.secret, command: issued.mcp.command, url: issued.mcp.url, link: issued.mcp.link };
            const other = device.read();
            if (!mine && other) {
              // With no lock another tab saved a key meanwhile: the device keeps
              // that one. The key made here goes, unless it is that very key
              // (the other tab took it over, and holds its newer secret).
              if (other.id !== value.id) await session.request('/api/auth/keys/' + encodeURIComponent(value.id), { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => {});
              // this tab's attempt is over too: its label must not outlive the save
              device.end();
              return { keys, saved: other };
            }
            device.set(value);
            return { keys: [...keys.filter((k) => k.id !== issued.key.id), issued.key], saved: value };
          } catch (error) {
            // A plain no (the key limit, a 429; for a takeover, the key gone)
            // ends the attempt: nothing of it is left to find. After anything
            // else the label stays, and the next try looks for its key first.
            if (mine ? error.status === 404 : error.status >= 400 && error.status < 500) device.end();
            // `tried`: the player's wish for a link is known, so RETRY may make one
            return { keys, error, tried: true };
          }
        }
        return { keys };
      });
    },
  };
}
