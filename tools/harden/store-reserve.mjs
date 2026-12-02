// The part of the design store kept for accounts older than a week.
//
//   TREE=<tree> node tools/harden/store-reserve.mjs seed <data dir>     before the server starts on <data dir>
//   B=http://127.0.0.1:4481 node tools/harden/store-reserve.mjs check  once new accounts have filled the store
//
// `seed` puts an account made eight days ago in a fresh database (an account's
// age cannot be set through the API). `check` signs in as that account and saves
// new designs, then has a newcomer try the same. The server must run with
// ADF_TRUST_PROXY=loopback and a small ADF_DESIGN_STORE_MB.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = 'Old Hand', PASSWORD = 'an old password';
const tree = process.env.TREE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [mode, dataDir] = process.argv.slice(2);

if (mode === 'seed') {
  const { openStore } = await import(path.join(tree, 'server/storage.js'));
  const { hashPassword } = await import(path.join(tree, 'server/auth.js'));
  const store = openStore(dataDir, 7), record = await hashPassword(PASSWORD);
  store.transaction(() => store.createAccount({ name: NAME, password: record, via: 'password', now: Date.now() - 8 * 86400000 }));
  store.close();
  console.log(`seeded: the account "${NAME}", made eight days ago`);
} else {
  const B = process.env.B, rover = JSON.parse(readFileSync(path.join(tree, 'content/season0/pathfinder-rover.json'), 'utf8'));
  const api = async (method, route, { token, ip, body } = {}) => {
    const res = await fetch(B + route, { method, headers: { 'x-forwarded-for': ip, ...(token && { authorization: 'Bearer ' + token }),
      ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    return res.status + (json?.error ? ' ' + json.error : '');
  };
  const token = async (route, name, password, ip) => (await (await fetch(B + route, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ name, password }) })).json()).token;
  const old = await token('/api/auth/signin', NAME, PASSWORD, '198.51.100.95');
  const young = await token('/api/auth/signup', 'Newcomer ' + (Date.now() % 1e5).toString(36), 'a new password', '198.51.100.96');
  const saves = async (who, ip, label) => {
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await api('POST', '/api/designs', { token: who, ip, body: { design: { ...rover, name: `${label} rover ${i}` } } }));
    return out.join(', ');
  };
  console.log('the account made eight days ago saves four new designs:', await saves(old, '198.51.100.95', 'Old'));
  console.log('an account made just now saves four new designs:', await saves(young, '198.51.100.96', 'New'));
  console.log('the newcomer saves again what the founder already stores (no growth):', await api('POST', '/api/designs', { token: young, ip: '198.51.100.96', body: { design: rover } }));
}
