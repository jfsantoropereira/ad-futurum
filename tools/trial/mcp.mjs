#!/usr/bin/env node
// Minimal MCP JSON-RPC client for Ad Futurum trial agents.
// Usage:
//   node tools/trial/mcp.mjs --creds /path/to/creds.json --list
//   node tools/trial/mcp.mjs --creds /path/to/creds.json <tool> ['<json-args>']
//   node tools/trial/mcp.mjs --creds /path/to/creds.json <tool> --file args.json
import { readFileSync } from 'node:fs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
}

const credsFile = arg('creds');
const url = arg('url') || process.env.ADF_URL || 'http://127.0.0.1:4310/mcp';
let key = process.env.ADF_AGENT_KEY || null;
if (credsFile) {
  const creds = JSON.parse(readFileSync(credsFile, 'utf8'));
  key = creds.agent_key || creds.key || key;
}

const listOnly = process.argv.includes('--list');
const schemaTool = arg('schema');
const argsFile = arg('file');

// Find positional args (skip flags and their values)
const flagValues = new Set(['--creds', '--url', '--file', '--schema']);
const pos = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (flagValues.has(a)) { i++; continue; }
  if (a.startsWith('--')) continue;
  pos.push(a);
}

async function rpc(method, params = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${text}`);
    process.exit(1);
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('text/event-stream')) {
    const lines = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
    const last = lines.at(-1);
    return last ? JSON.parse(last) : null;
  }
  return JSON.parse(text);
}

if (listOnly || schemaTool) {
  const r = await rpc('tools/list', {});
  const tools = r?.result?.tools ?? [];
  if (schemaTool) {
    const t = tools.find((x) => x.name === schemaTool);
    if (!t) { console.error(`unknown tool: ${schemaTool}`); process.exit(1); }
    console.log(JSON.stringify(t, null, 2));
    process.exit(0);
  }
  for (const t of tools) console.log(`${t.name}: ${(t.description || '').split('\n')[0]}`);
  process.exit(0);
}

const tool = pos[0];
if (!tool) {
  console.error('Usage: node tools/trial/mcp.mjs --creds <file> <tool> [json-args | --file path]');
  process.exit(2);
}

let toolArgs = {};
if (argsFile) toolArgs = JSON.parse(readFileSync(argsFile, 'utf8'));
else if (pos[1]) toolArgs = JSON.parse(pos[1]);

const r = await rpc('tools/call', { name: tool, arguments: toolArgs });
if (r?.error) {
  console.error(JSON.stringify(r.error, null, 2));
  process.exit(1);
}
const content = r?.result?.content ?? [];
for (const item of content) {
  if (item.type === 'text') console.log(item.text);
  else if (item.type === 'image') console.log(`[image ${item.mimeType}, ${item.data?.length ?? 0} b64 chars]`);
  else console.log(JSON.stringify(item));
}
if (r?.result?.isError) process.exit(1);
