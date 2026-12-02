// Who is here right now. Shown in the game as satellites in orbit: one
// Starlink per person watching, one Starmind per connected agent.
// In memory only; a restart forgets everyone until their next heartbeat.

const VIEWER_TTL_MS = 75_000;      // clients beat every 30 s
const AGENT_TTL_MS = 15 * 60_000;  // MCP is stateless, so "connected" means "called recently"
const MAX_TRACKED = 50_000;

export function makePresence(now = () => Date.now()) {
  const viewers = new Map();
  const agents = new Map();
  const touch = (map, id) => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) return;
    if (!map.has(id) && map.size >= MAX_TRACKED) return;
    map.set(id, now());
  };
  const live = (map, ttl) => {
    const cutoff = now() - ttl;
    for (const [id, seen] of map) if (seen < cutoff) map.delete(id);
    return map.size;
  };
  return {
    viewer: (id) => touch(viewers, id),
    agent: (id) => touch(agents, id),
    count: () => ({ viewers: live(viewers, VIEWER_TTL_MS), agents: live(agents, AGENT_TTL_MS) }),
  };
}
