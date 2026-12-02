// An agent iterating over MCP with the SDK client: N saves, one every GAP
// seconds, a changed design each time. Every save must succeed, and every
// picture must arrive: with the save, or by design_preview a moment later.
//
//   B=http://127.0.0.1:4480 node tools/harden/agent-loop.mjs [saves=30] [gap_s=2]
//
// Makes its own account (name from the clock) and agent key on that server.
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const B = process.env.B ?? 'http://127.0.0.1:4480';
const saves = Number(process.argv[2] ?? 30), gap = Number(process.argv[3] ?? 2);
const ip = '198.51.100.' + (1 + Date.now() % 250);
const json = { 'content-type': 'application/json', 'x-forwarded-for': ip };
const rover = JSON.parse(readFileSync(new URL('../../content/season0/pathfinder-rover.json', import.meta.url), 'utf8'));
const account = await (await fetch(B + '/api/auth/signup', { method: 'POST', headers: json,
  body: JSON.stringify({ name: 'loop ' + (Date.now() % 1e9).toString(36), password: 'only for this loop' }) })).json();
const key = (await (await fetch(B + '/api/auth/keys', { method: 'POST', headers: { ...json, authorization: 'Bearer ' + account.token },
  body: JSON.stringify({ label: 'loop' }) })).json()).secret;
const client = new Client({ name: 'agent-loop', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', B), { requestInit: { headers: { Authorization: 'Bearer ' + key, 'x-forwarded-for': ip } } }));

const rows = [];
let failed = 0, missing = 0;
const started = Date.now();
for (let i = 0; i < saves; i++) {
  const at = Date.now();
  const design = { ...rover, name: 'Iterating rover', parts: rover.parts.map((part, k) => k ? part : { ...part, color: '#' + (0x202020 + i * 0x010203).toString(16).padStart(6, '0') }) };
  let row = { i, t_s: Math.round((at - started) / 1000) };
  try {
    const saved = await client.callTool({ name: 'design_save', arguments: { design } });
    const with_save = saved.content.filter(({ type }) => type === 'image').length;
    row = { ...row, ok: !saved.isError, ms: Date.now() - at, with_save, later: 0, note: saved.isError ? saved.content[0].text : '' };
    if (saved.isError) failed++;
    else {
      // Whatever did not come with the save is asked for until it does (the server says how long to wait).
      for (const [view, state] of Object.entries(saved.structuredContent.previews)) {
        if (state === 'included') continue;
        let got = false;
        for (let attempt = 0; attempt < 10 && !got; attempt++) {
          const picture = await client.callTool({ name: 'design_preview', arguments: { id: saved.structuredContent.id, view } });
          got = !picture.isError && picture.content[0].type === 'image';
          if (!got) await pause(1000 * (picture.structuredContent?.retry_after_s ?? 2));
        }
        if (got) row.later++;
      }
      if (row.with_save + row.later < 2) missing++;
    }
  } catch (error) {
    failed++;
    row = { ...row, ok: false, note: 'transport: ' + error.message.slice(0, 120) };
  }
  rows.push(row);
  await pause(Math.max(0, gap * 1000 - (Date.now() - at)));
}
await client.close();
for (const row of rows) console.log(`save ${String(row.i + 1).padStart(2)} at ${String(row.t_s).padStart(3)} s: ${row.ok ? 'ok' : 'FAILED'} in ${row.ms ?? '-'} ms, pictures with the save ${row.with_save ?? 0}, later ${row.later ?? 0} ${row.note ?? ''}`);
const pictures = rows.reduce((sum, row) => sum + (row.with_save ?? 0) + (row.later ?? 0), 0);
console.log(JSON.stringify({ saves, gap_s: gap, succeeded: saves - failed, pictures, of: saves * 2, saves_missing_a_picture: missing,
  slowest_save_ms: Math.max(...rows.map((row) => row.ms ?? 0)) }));
process.exit(failed || missing ? 1 : 0);
