import { REGION } from '../../client/src/scenes/starbase/region.js';
import { LAYOUT } from '../../client/src/scenes/starbase/layout.js';
const named = REGION.buildings.filter(b => b[1] || b[3] > 0 || b[4][2] > 60);
for (const [id, name, kind, h, box] of named) console.log(id, JSON.stringify(name), kind, h, box.map(v => +v.toFixed?.(1) || v).join(','));
console.log('total buildings', REGION.buildings.length, 'kinds', [...new Set(REGION.buildings.map(b=>b[2]))].join(' '));
console.log('tanks region', REGION.tanks.length, 'layout tanks', LAYOUT.tanks.length);
const kinds = {}; for (const t of LAYOUT.tanks) { const k = (t[2] > 12 ? 'lying ' : 'upright ') + t[5]; kinds[k] = (kinds[k]||0)+1; } console.log(kinds);
console.log('layout buildings', LAYOUT.buildings.filter(b=>b[6]).map(b=>b[6]+':'+b[5]).join(' | '));
console.log('stands', REGION.stands.map(s=>s[5]).join(','));
