import { newSecret, PREFIX, sha256 } from './auth.js';
import { wideGroup } from './limits.js';
import { ApiError } from './input.js';

// EventSource cannot send headers, so the browser trades its bearer token for a
// ticket and puts that in the URL instead. A ticket opens one stream, once, within
// a minute; a logged URL is useless afterwards. Tickets live in memory only.
const TICKET_TTL_MS = 60000, MAX_TICKETS = 20000, TICKETS_PER_PLAYER = 10;
// Account streams: for one account, for one address group (an IPv4 address or
// an IPv6 /48: a sixtieth of the whole, so a few dozen accounts on a handful of
// addresses cannot hold every one), and for the server.
export const EVENT_STREAMS = { per_account: 5, per_group: 16, total: 1024 };

export const eventCredential = ({ player, sessionId, keyId, keyHash }) => ({ playerId: player.id, sessionId, keyId, keyHash });

export function makeEvents({ sessionAlive, keyAlive }) {
  const listeners = new Map();
  const ipCounts = new Map();
  const tickets = new Map();
  let total = 0;

  function sweep() {
    const now = Date.now();
    for (const [hash, ticket] of tickets) if (ticket.exp <= now) tickets.delete(hash);
  }

  return {
    ticket(auth) {
      const credential = eventCredential(auth);
      const { playerId } = credential;
      if (tickets.size >= MAX_TICKETS / 2) sweep();
      if (tickets.size >= MAX_TICKETS) throw new ApiError(503, 'busy');
      let mine = 0;
      for (const ticket of tickets.values()) if (ticket.playerId === playerId && ticket.exp > Date.now()) mine++;
      if (mine >= TICKETS_PER_PLAYER) throw new ApiError(429, 'rate_limit');
      const { token, hash } = newSecret(PREFIX.ticket);
      const exp = Date.now() + TICKET_TTL_MS;
      tickets.set(hash, { ...credential, exp });
      return { ticket: token, expires_at: new Date(exp).toISOString() };
    },
    redeem(token) {
      if (typeof token !== 'string' || !token.startsWith(PREFIX.ticket) || token.length > 64) return null;
      const hash = sha256(token), ticket = tickets.get(hash);
      tickets.delete(hash);
      return ticket && ticket.exp > Date.now() && alive(ticket) ? ticket : null;
    },
    connect(req, res, credential) {
      const { playerId: id } = credential;
      const peers = listeners.get(id) ?? new Set();
      const group = wideGroup(req.ip);
      const count = ipCounts.get(group) ?? 0;
      if (peers.size >= EVENT_STREAMS.per_account || count >= EVENT_STREAMS.per_group) throw new ApiError(429, 'Too many event streams');
      if (total >= EVENT_STREAMS.total) throw new ApiError(503, 'streams_full');
      const send = (frame) => {
        if (res.writableEnded) return;
        if (!alive(peer)) return peer.close();
        if (!res.write(frame)) res.destroy();
      };
      const peer = { ...credential, send, close: () => res.end() };
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        'Referrer-Policy': 'no-referrer',
        Connection: 'keep-alive',
      });
      res.flushHeaders();
      peers.add(peer);
      listeners.set(id, peers);
      ipCounts.set(group, count + 1);
      total++;
      const timer = setInterval(() => send(': heartbeat\n\n'), 15000);
      res.once('close', () => {
        clearInterval(timer);
        peers.delete(peer);
        if (!peers.size) listeners.delete(id);
        total--;
        const next = ipCounts.get(group) - 1;
        if (next) ipCounts.set(group, next);
        else ipCounts.delete(group);
      });
      send(': connected\n\n');
    },
    prune(id, { all = false } = {}) {
      for (const peer of listeners.get(id) ?? []) if (all || !alive(peer)) peer.close();
      for (const [hash, ticket] of tickets) {
        if (ticket.playerId === id && (all || !alive(ticket))) tickets.delete(hash);
      }
    },
    emit(id, event, data) {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const peer of listeners.get(id) ?? []) peer.send(frame);
    },
  };

  function alive({ playerId, sessionId, keyId, keyHash }) {
    return sessionId ? sessionAlive(playerId, sessionId) : keyAlive(playerId, keyId, keyHash);
  }
}
