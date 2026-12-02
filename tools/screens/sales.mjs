// Two honest sales of one design between two different pairs of players (no
// round trip), then a third thing of that design put up for sale: the market
// then has a last sale, a ten-sol median and a count to show beside its price.
// Done over HTTP as the players' agents would, on a server started by
// serve.mjs --fresh.
//
//   node tools/screens/sales.mjs [--url http://127.0.0.1:4347] [--design Pup]
//
// Prints the id of the thing left on offer (for a picture of its card).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const url = option('url', 'http://127.0.0.1:4347'), design = option('design', 'Pup');
const tokens = JSON.parse(readFileSync(path.resolve(root, '../adf-market-data/screens/data/tokens.json'), 'utf8'));
const who = Object.fromEntries(Object.entries(tokens).map(([id, v]) => [v.name, { id, token: v.token }]));
const SOL = 88775244;
async function call(as, method, route, body) {
  const res = await fetch(url + route, { method, headers: { Authorization: 'Bearer ' + who[as].token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  console.log(`${as} ${method} ${route} ${res.status}${res.ok ? '' : ' ' + JSON.stringify(json)}`);
  if (!res.ok) throw new Error(json?.error ?? res.status);
  return json;
}
// Every player's things of the design, from their plots.
const land = (await (await fetch(`${url}/api/sites/jezero/land?x=1500&z=-3200&radius_m=2048`)).json()).parcels.filter((p) => p.kind === 'plot');
const mine = {};
for (const p of land) {
  const [x0, z0, x1, z1] = p.rect;
  const rows = (await (await fetch(`${url}/api/sites/jezero/things?x=${(x0 + x1) / 2}&z=${(z0 + z1) / 2}&radius_m=85`)).json()).things.map((r) => r.thing);
  for (const t of rows) if (t.name === design && t.owner.id === p.owner.id) (mine[p.owner.name] ??= []).push(t);
}
const sellers = Object.keys(mine).filter((n) => n in who);
if (sellers.length < 2) throw new Error(`two players with a ${design} are needed: ${JSON.stringify(Object.keys(mine))}`);
const buyers = Object.keys(who).filter((n) => !sellers.slice(0, 2).includes(n));
const expires = Math.floor(Date.now() + 2 * SOL);
// Two sales, two different pairs, two prices.
const deals = [[sellers[0], buyers[0], 2e9], [sellers[1], buyers[1], 3e9]];
for (const [seller, buyer, price_J] of deals) {
  const offer = await call(seller, 'POST', '/api/offers', { side: 'sell', thing: mine[seller].shift().id, price_J, expires });
  await call(buyer, 'POST', `/api/offers/${offer.id}/take`, {});
}
// A third of the design, put up for sale by a player who still has one.
const left = sellers.find((n) => mine[n].length);
const thing = mine[left].shift();
await call(left, 'POST', '/api/offers', { side: 'sell', thing: thing.id, price_J: 2.6e9, expires });
const offers = (await (await fetch(`${url}/api/sites/jezero/offers`)).json()).offers;
console.log(JSON.stringify(offers.map((o) => ({ price_J: o.price_J, last_trade_J: o.last_trade_J, median: o.median_trade_J_10_sols, count: o.trades_10_sols }))));
console.log('on offer: ' + thing.id);
