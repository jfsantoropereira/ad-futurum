// What bounds the design store as a whole. Run against a server of your own, on a data directory
// you will delete (this writes up to about 40 MB).
//
//   B=http://127.0.0.1:4484 ADMIN=<key> node tools/harden/storage-fill.mjs ceiling   (server started with ADF_DESIGN_STORE_MB=3)
//   B=http://127.0.0.1:4485 ADMIN=<key> node tools/harden/storage-fill.mjs group     (server with the default ceiling)
//
// The server must run with ADF_TRUST_PROXY=loopback.
import { setTimeout as pause } from 'node:timers/promises';

const B = process.env.B, ADMIN = process.env.ADMIN, mode = process.argv[2] ?? 'ceiling';
const tag = (Date.now() % 1e6).toString(36);
async function api(method, route, { token, ip, body } = {}) {
  for (;;) {
    const res = await fetch(B + route, { method, headers: { 'x-forwarded-for': ip, ...(token && { authorization: 'Bearer ' + token }),
      ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    // The counts a minute are not what is being measured: wait them out.
    if (res.status === 429 && ['rate_limit', 'Rate limit reached'].includes(json?.error)) { await pause(1000 * Math.min(61, Number(res.headers.get('retry-after')) || 5)); continue; }
    return { status: res.status, json, retry: res.headers.get('retry-after') };
  }
}
// About 31 KiB of JSON: as large as one design may be.
const big = (name, seed) => ({ format: 'adf/0', name, kind: 'structure', parts: Array.from({ length: 232 }, (_, i) => ({
  type: 'box', pos: [Number((i % 20 * 1.1234567 + seed * 1e-7).toFixed(7)), Number((Math.floor(i / 20) * 1.1234567).toFixed(7)), 0.5123456],
  size: [1.0000001, 1.0000001, 1.0000001], material: 'aluminum', color: '#a0a0a0' })) });
const stats = async () => (await api('GET', '/api/admin/stats?hours=1', { token: ADMIN, ip: '127.0.0.9' })).json;
const mib = (bytes) => (bytes / 1048576).toFixed(2) + ' MiB';
/** One new account at `ip` saves large designs until refused. -> { saved, code } */
async function fill(name, ip, most = 1000) {
  const account = (await api('POST', '/api/auth/signup', { ip, body: { name, password: 'only for this test' } }));
  if (account.status !== 201) return { saved: 0, code: account.status + ' ' + account.json?.error + ' (sign-up)' };
  for (let i = 0; i < most; i++) {
    const r = await api('POST', '/api/designs', { token: account.json.token, ip, body: { design: big(`${name} ${i}`, i) } });
    if (r.status !== 200) return { saved: i, code: r.status + ' ' + r.json?.error, retry: r.retry, token: account.json.token, ip };
  }
  return { saved: most, code: 'not refused', token: account.json.token, ip };
}

if (mode === 'ceiling') {
  const before = (await stats()).storage;
  console.log('store at start:', mib(before.design_bytes), 'of', mib(before.design_bytes_max), 'allowed');
  const results = [];
  for (let k = 0; k < 12; k++) results.push(await fill(`fill ${tag} ${k}`, `198.18.${k}.9`));
  console.log('twelve new accounts at twelve addresses, each saving 31 KiB designs until refused:');
  console.log('   ', results.map((r) => `${r.saved} then ${r.code}`).join(' | '));
  const after = await stats();
  console.log('store now:', mib(after.storage.design_bytes), 'of', mib(after.storage.design_bytes_max), '; refused', JSON.stringify(after.refused));
  // What still works with the store full.
  const one = results.find((r) => r.token && r.saved > 0);
  const replace = await api('POST', '/api/designs', { token: one.token, ip: one.ip, body: { design: big(`fill ${tag} ${results.indexOf(one)} 0`, 99999) } });
  const list = await api('GET', '/api/designs?owner=me&limit=5', { token: one.token, ip: one.ip });
  const read = await api('GET', '/api/designs?published=1&limit=50', { ip: '192.0.2.77' });
  const signup = await api('POST', '/api/auth/signup', { ip: '192.0.2.78', body: { name: `late ${tag}`, password: 'only for this test' } });
  const small = await api('POST', '/api/designs', { token: signup.json.token, ip: '192.0.2.78', body: { design: { name: 'Small box', parts: [{ type: 'box', material: 'aluminum', size: [1, 1, 1] }] } } });
  console.log('with the store full: replace a design by one of the same size', replace.status, replace.json?.error ?? '', '| own list', list.status, JSON.stringify(list.json?.quota),
    '| public list', read.status, '| sign-up', signup.status, '| a new player\'s first small design (it fits in what is left)', small.status, small.json?.error ?? '');
  const del = await api('DELETE', '/api/designs/' + list.json.designs[0].id, { token: one.token, ip: one.ip });
  const again = await api('POST', '/api/designs', { token: signup.json.token, ip: '192.0.2.78', body: { design: { name: 'Small box', parts: [{ type: 'box', material: 'aluminum', size: [1, 1, 1] }] } } });
  console.log('after someone deletes one design', del.status, ': that small design', again.status, again.json?.error ?? 'saved');
} else {
  // One IPv6 /48, an account from a different /64 of it each time: the day's share of new design bytes is the group's.
  const results = [];
  let total = 0;
  for (let k = 0; k < 90; k++) {
    const r = await fill(`grp ${tag} ${k}`, `2001:db8:44:${(k + 1).toString(16)}::1`, 12);
    results.push(r); total += r.saved;
    if (r.code.startsWith('429 storage_rate')) { console.log(`account ${k + 1} of the /48 is refused: ${r.code}, Retry-After ${r.retry} s, after ${total} designs by the group`); break; }
  }
  console.log('each account before that:', [...new Set(results.slice(0, -1).map((r) => `${r.saved} then ${r.code}`))].join(' | '));
  const after = await stats();
  console.log('store now:', mib(after.storage.design_bytes), 'of', mib(after.storage.design_bytes_max), '; one group\'s day', mib(after.storage.group_day_bytes_max), '; refused', JSON.stringify(after.refused));
  const other = await fill(`other ${tag}`, '192.0.2.90', 3);
  const neighbour = await fill(`same48 ${tag}`, '2001:db8:44:ffff::1', 3);
  console.log('another address at the same time:', `${other.saved} then ${other.code}`, '| one more /64 of that /48:', `${neighbour.saved} then ${neighbour.code}`);
}
