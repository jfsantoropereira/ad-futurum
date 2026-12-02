// The read budget under attack, with honest visitors counted while it runs.
// The round 2 scripts show the round 2 attacks failing; these are the same
// attacks adapted to the new limits (batches of the size now allowed, every
// address group flat out), and one that does empty the server's budget.
//
//   B=http://127.0.0.1:4480 ADMIN=<admin key> node tools/harden/fair-reads.mjs
//
// The server must run with ADF_TRUST_PROXY=loopback (addresses come from X-Forwarded-For).
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';

const B = process.env.B ?? 'http://127.0.0.1:4480', ADMIN = process.env.ADMIN;
const rover = JSON.parse(readFileSync(new URL('../../content/season0/pathfinder-rover.json', import.meta.url), 'utf8'));
const tag = (Date.now() % 1e6).toString(36);
async function api(method, route, { token, ip, body } = {}) {
  const res = await fetch(B + route, { method, headers: { 'x-forwarded-for': ip, ...(token && { authorization: 'Bearer ' + token }),
    ...(body !== undefined && { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, bytes: text.length };
}
const tally = (codes, r) => { const key = r.status + (r.json?.error ? ' ' + r.json.error : ''); codes[key] = (codes[key] ?? 0) + 1; };
const published = (await api('GET', '/api/designs?published=1&limit=100', { ip: '192.0.2.250' })).json.designs;
const signup = async (name, ip) => (await api('POST', '/api/auth/signup', { ip, body: { name, password: 'only for this test' } })).json;

// Twenty honest players, each at an address of their own, and twenty more behind one carrier address.
const apart = [], carrier = [];
for (let i = 0; i < 20; i++) apart.push({ ...(await signup(`apart ${tag} ${i}`, `192.0.9.${i + 1}`)), ip: `192.0.9.${i + 1}` });
for (let i = 0; i < 20; i++) carrier.push({ ...(await signup(`nat ${tag} ${i}`, '100.64.33.7')), ip: '100.64.33.7' });
const made = [...apart, ...carrier].filter((who) => who.token).length;
// A cold, signed-in factory visit: the seven reads the client makes (council round 2, sol).
async function visit(who, codes) {
  const routes = ['/api/manifest?ship=1', '/api/designs?owner=me&limit=50', '/api/designs?published=1&limit=50', '/api/designs?published=1&limit=100',
    `/api/designs?owner=${published[0].owner.id}&published=1&limit=100`, '/api/designs/' + published[Math.floor(Math.random() * published.length)].id, '/api/manifest?ship=1'];
  const answers = await Promise.all(routes.map((route) => api('GET', route, { token: who.token, ip: who.ip })));
  for (const answer of answers) tally(codes, answer);
  return answers.every((answer) => answer.status === 200);
}
// Every honest player visits once a round, a round every two seconds, while `attack` runs.
async function during(label, attack, seconds = 14) {
  let stop = false;
  const flood = attack ? attack(() => stop) : null;
  await pause(1500);
  const codes = { apart: {}, carrier: {}, validate: {} };
  let served = { apart: 0, carrier: 0 }, rounds = 0;
  for (const until = Date.now() + seconds * 1000; Date.now() < until; rounds++) {
    const round = Date.now();
    const results = await Promise.all([...apart.map((who) => visit(who, codes.apart)), ...carrier.map((who) => visit(who, codes.carrier))]);
    served.apart += results.slice(0, 20).filter(Boolean).length;
    served.carrier += results.slice(20).filter(Boolean).length;
    // And one of them checks a design with the server, which is real work (about a millisecond).
    tally(codes.validate, await api('POST', '/api/designs/validate', { ip: apart[rounds % 20].ip, body: { design: rover } }));
    await pause(Math.max(0, 2000 - (Date.now() - round)));
  }
  stop = true;
  const report = flood ? await flood : null;
  console.log(label);
  console.log(`    20 honest players at 20 addresses: ${served.apart} of ${rounds * 20} visits fully served ${JSON.stringify(codes.apart)}`);
  console.log(`    20 honest players behind one carrier address: ${served.carrier} of ${rounds * 20} visits fully served ${JSON.stringify(codes.carrier)}`);
  console.log(`    one validation a round: ${JSON.stringify(codes.validate)}`);
  if (report) console.log('    the attack itself:', report);
  await pause(3000);
}

await during(`quiet server (${made} of 40 accounts made):`);

// (1) One account, one address, MCP batches of the largest size now allowed, as fast as they are answered.
const attacker = await signup(`flood ${tag}`, '203.0.113.77');
const key = (await api('POST', '/api/auth/keys', { token: attacker.token, ip: '203.0.113.77', body: { label: 'flood' } })).json.secret;
await during('(1) ONE account, ONE address: MCP batches of 8 (design_get x4, design_validate x4), flat out:', async (stopped) => {
  const posts = {}, calls = { ok: 0 }; let bytes = 0;
  const lane = async () => {
    while (!stopped()) {
      const body = Array.from({ length: 8 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call',
        params: i % 2 ? { name: 'design_get', arguments: { id: published[i].id } } : { name: 'design_validate', arguments: { design: rover } } }));
      const r = await api('POST', '/mcp', { token: key, ip: '203.0.113.77', body });
      posts[r.status] = (posts[r.status] ?? 0) + 1; bytes += r.bytes;
      for (const reply of Array.isArray(r.json) ? r.json : []) {
        const code = reply.result?.isError ? reply.result.structuredContent?.error : reply.error?.message ?? 'ok';
        calls[code] = (calls[code] ?? 0) + 1;
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, lane));
  return `POSTs ${JSON.stringify(posts)}, tool calls ${JSON.stringify(calls)}, ${bytes} B back`;
});

// (2) No account: one home IPv6 prefix, 110 of its /64s, design reads and validations flat out.
await during('(2) no account, 110 IPv6 /64s of one /56: design reads and validations, flat out:', async (stopped) => {
  const codes = {}; let n = 0;
  const lane = async (k) => {
    while (!stopped()) {
      const ip = `2001:db8:5:${(n++ % 110).toString(16)}::${k + 1}`;
      tally(codes, k % 4 ? await api('GET', '/api/designs/' + published[n % published.length].id, { ip })
        : await api('POST', '/api/designs/validate', { ip, body: { design: rover } }));
    }
  };
  await Promise.all(Array.from({ length: 48 }, (_, k) => lane(k)));
  return `${n} requests ${JSON.stringify(codes)}`;
});

// (3) Many callers together: 16 IPv4 addresses, each validating flat out. This one does empty the server's budget.
await during('(3) SIXTEEN addresses, validations flat out (enough between them to empty the server\'s budget):', async (stopped) => {
  const codes = {}; let n = 0;
  const lane = async (k) => {
    while (!stopped()) { n++; tally(codes, await api('POST', '/api/designs/validate', { ip: `203.0.114.${k % 16}`, body: { design: rover } })); }
  };
  await Promise.all(Array.from({ length: 64 }, (_, k) => lane(k)));
  return `${n} requests ${JSON.stringify(codes)}`;
});

if (ADMIN) {
  const stats = (await api('GET', '/api/admin/stats?hours=1', { token: ADMIN, ip: '127.0.0.9' })).json;
  console.log('server counters: reads', JSON.stringify(stats.reads), 'refused', JSON.stringify(stats.refused));
}
