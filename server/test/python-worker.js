// A real MuJoCo physics worker of the test's own, on a port the system picks.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { root } from './fixture.js';

export const PYTHON = process.env.ADF_TEST_PYTHON || '/srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python';

/** Starts a worker and gives what it says of itself (port, arch). It is gone when the test ends. */
export async function pythonWorker(t, token) {
  const child = spawn(PYTHON, [path.join(root, 'physics-worker', 'server.py'), '--host', '127.0.0.1', '--port', '0', '--token', token],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const exited = once(child, 'exit').then(([code]) => code, (error) => error.message);
  const end = (signal) => { try { process.kill(-child.pid, signal); } catch { /* gone */ } };
  // Its own process group, ended whole: its pool processes would outlive it and hold the pipes open.
  t.after(async () => {
    end('SIGTERM');
    await Promise.race([exited, pause(3000, null, { ref: false })]);
    end('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  });
  let said = '';
  child.stderr.on('data', (chunk) => { said += chunk; });
  const hello = (async () => {
    let line = '';
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      line += chunk;
      if (line.includes('\n')) return JSON.parse(line.slice(0, line.indexOf('\n')));
    }
    return exited;
  })();
  // No limit on the start but the test's own: a busy host is slow to load MuJoCo, and a worker that dies says so.
  const info = await Promise.race([hello, exited]);
  if (typeof info?.port !== 'number') throw new Error(`the Python worker ended before it was ready (${info}): ${said}`);
  child.stdout.resume();
  return info;
}
