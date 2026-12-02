#!/usr/bin/env node
// A player with a mixed pallet load of founder designs; prints the token.
//   node tools/factory/loaded.mjs [Name]
import { player, setMode, addCargo, founderId } from './lib.mjs';

const t = await player(process.argv[2] || 'Loaded');
await setMode(t, 'pallets');
const load = [['Pup', 4, 0], ['Barrow', 2, 1], ['Sprout', 3, 2], ['Gnat', 2, 3], ['Pup', 2, 3]];
for (const [name, n, slot] of load) {
  const id = await founderId(name);
  if (id) await addCargo(t, id, n, slot);
}
console.log(t);
