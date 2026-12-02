import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createSession } from '../../client/src/session.js';
import { createCargo } from '../../client/src/scenes/factory/cargo.js';

const player = { id: 'pilot', name: 'Test Pilot' };
const legacy = 'a'.repeat(64), modern = 'adfs_' + 'a'.repeat(43);
const KEY = 'adf.session', DEVICE = 'adf.agent.' + player.id;
const account = (auth, claimed) => Response.json({ player, auth, ships: [], account: { claimed, providers: [] } });

function browser(t, token) {
  const store = new Map([[KEY, JSON.stringify({ token, player })]]);
  const original = globalThis.fetch;
  globalThis.window = new EventTarget();
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };
  t.after(() => {
    globalThis.fetch = original;
    delete globalThis.window;
    delete globalThis.localStorage;
  });
  return { store, session: createSession(), saved: () => JSON.parse(store.get(KEY) ?? 'null') };
}

test('unreadable success throws, and only a definite 401 clears a browser session', async (t) => {
  const { session, saved } = browser(t, modern);
  for (const response of [
    () => new Response('{"account":'),
    () => new Response(null, { status: 500 }),
    () => { throw new TypeError('Failed to fetch'); },
  ]) {
    globalThis.fetch = async () => response();
    await assert.rejects(session.get('/api/me'));
    assert.equal(await session.refresh(), null);
    assert.equal(saved().token, modern);
  }
  globalThis.fetch = async () => new Response(null, { status: 401 });
  assert.equal(await session.refresh(), null);
  assert.equal(saved(), null);
});

test('legacy key is retained when a replacement session is refused and until one is verified', async (t) => {
  const { session, saved } = browser(t, legacy);
  let passwordSet = false, good = false;
  globalThis.fetch = async (path, { headers }) => {
    if (path === '/api/auth/password') {
      passwordSet = true;
      return Response.json({ token: modern, player });
    }
    if (headers.Authorization === 'Bearer ' + modern) {
      return good ? account('session', true) : new Response(null, { status: 401 });
    }
    return account('legacy', passwordSet);
  };
  assert.equal(session.legacy, true);
  await session.logout();
  assert.equal(saved().token, legacy);
  await assert.rejects(session.setPassword('a long password'));
  assert.equal(saved().token, legacy);
  assert.equal(saved().pending, undefined);
  await session.refresh();
  assert.equal(session.spectator, true);
  assert.equal(saved().token, legacy);
  good = true;
  const previous = globalThis.fetch;
  globalThis.fetch = async (path, options) => path === '/api/auth/signin'
    ? Response.json({ token: modern, player }) : previous(path, options);
  await session.login(player.name, 'a long password');
  assert.equal(saved().token, modern);
});

test('an older tab keeps the legacy key while another tab verifies its replacement', async (t) => {
  const { store, session, saved } = browser(t, legacy);
  store.set(KEY, JSON.stringify({ token: legacy, player, claiming: true }));
  globalThis.fetch = async () => account('legacy', true);
  await session.refresh();
  assert.equal(session.spectator, true);
  assert.equal(saved().token, legacy);
});

test('sign-out removes the device key even when the server is unreachable', async (t) => {
  const { store, session } = browser(t, modern);
  store.set(DEVICE, JSON.stringify({ id: 'device', secret: 'sample', command: 'sample command' }));
  const calls = [];
  globalThis.fetch = async (path, { method }) => {
    assert.equal(store.has(DEVICE), false);
    calls.push([method, path]);
    throw new TypeError('Failed to fetch');
  };
  await session.logout();
  assert.deepEqual(calls, [['DELETE', '/api/auth/keys/device'], ['POST', '/api/auth/signout']]);
  assert.equal(store.has(KEY), false);
  assert.equal(session.spectator, true);
});

test('LOAD reports 401 even when the session change resets cargo in the same turn', async () => {
  const denied = Object.assign(new Error('auth_required'), { status: 401 });
  for (const duringRead of [false, true]) {
    let sent = false;
    const cargo = createCargo(() => ({
      manifest() {
        if (duringRead) { cargo.reset(); throw denied; }
        return { items: [], version: 0 };
      },
    }), { onChange() {} });
    const result = await cargo.write(() => {
      sent = true;
      cargo.reset();
      throw denied;
    });
    assert.equal(result.login, true);
    assert.equal(sent, !duringRead);
  }
});

test('Deploy documents the mandatory backup, exact header and restore-only rollback', async () => {
  const text = await readFile(new URL('../../docs/API.md', import.meta.url), 'utf8');
  const deploy = text.split('## Deploy')[1];
  assert.match(deploy, /pre-deploy database backup is mandatory/);
  assert.match(deploy, /rightmost address in `X-Forwarded-For`/);
  assert.match(deploy, /There is no rollback without that restore/);
  assert.match(deploy, /table players has 11 columns but 6 values were supplied/);
});
