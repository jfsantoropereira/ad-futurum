#!/usr/bin/env node
// Sign up the 10 trial agent accounts via the real HTTP API and write each
// agent's isolated creds.json into /srv/workspaces/personal/scratch/adf-trial/agents/<name>/.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const BASE_URL = process.env.ADF_BASE_URL || 'http://127.0.0.1:4310';
const OUT_DIR = process.env.ADF_TRIAL_DIR || '/srv/workspaces/personal/scratch/adf-trial/agents';

export const AGENTS = [
  'Vesper',
  'Tharsis',
  'Syrtis',
  'Arcadia',
  'Elysium',
  'Isidis',
  'Chryse',
  'Utopia',
  'Hellas',
  'Solis',
];

mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });

for (const name of AGENTS) {
  const dir = path.join(OUT_DIR, name.toLowerCase());
  const credsPath = path.join(dir, 'creds.json');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(credsPath)) {
    const existing = JSON.parse(readFileSync(credsPath, 'utf8'));
    console.log(`exists: ${name} (id=${existing.player_id})`);
    continue;
  }
  const password = `adf-trial-${randomBytes(16).toString('hex')}`;
  const suRes = await fetch(`${BASE_URL}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  const su = await suRes.json();
  if (!suRes.ok) {
    console.error(`signup failed for ${name}: HTTP ${suRes.status} ${JSON.stringify(su)}`);
    process.exit(1);
  }
  const keyRes = await fetch(`${BASE_URL}/api/auth/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${su.token}` },
    body: JSON.stringify({ label: 'trial-orchestrator' }),
  });
  const keyData = await keyRes.json();
  if (!keyRes.ok) {
    console.error(`key creation failed for ${name}: HTTP ${keyRes.status} ${JSON.stringify(keyData)}`);
    process.exit(1);
  }
  const creds = {
    name,
    player_id: su.player.id,
    password,
    session_token: su.token,
    agent_key: keyData.secret,
    key_id: keyData.key.id,
    mcp_url: `${BASE_URL}/mcp`,
    created_at: new Date().toISOString(),
  };
  writeFileSync(credsPath, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  console.log(`created: ${name} (id=${su.player.id}, hint=...${keyData.key.hint})`);
}
