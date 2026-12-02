// Fix 2 and 4. The Agent view copies the key as the Claude Code command or as
// plain MCP JSON. Signing out of the browser ends the browser session only:
// the agent key keeps working over MCP and HTTP until the player revokes it,
// and signing in again does not mint another key behind the player's back.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BASE, account, api, browser, page, goto, shot, hud, action, tap, check, overlaps } from './lib.mjs';

async function mcp(key) {
  const client = new Client({ name: 'clientfix', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(BASE + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + key } } });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const ships = await client.callTool({ name: 'ships_list', arguments: {} });
    return { ok: !ships.isError, tools: tools.tools.length, text: JSON.stringify(ships.content?.[0]?.text || '').slice(0, 80) };
  } catch (e) { return { ok: false, error: e.message.slice(0, 120) }; }
  finally { await client.close().catch(() => {}); }
}

const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    const acct = await account('agt');
    const p = await page(b, view, acct);
    await goto(p, '#/factory');
    await tap(p, '.fx-col button', /^Agent$/);
    await p.waitForTimeout(3000);
    let h = await hud(p);
    console.log(view, 'agent', JSON.stringify(h));
    check(h.actions.includes('Claude') && h.actions.includes('JSON'), `${view}: agent view offers CLAUDE and JSON`);
    check(!overlaps(h), `${view}: agent view stats and actions do not overlap`);
    await shot(p, `4-agent-${view}`);
    await action(p, /^Claude$/); await p.waitForTimeout(400);
    const command = await p.evaluate(() => navigator.clipboard.readText());
    h = await hud(p);
    check(/^claude mcp add --transport http adfuturum \S+\/mcp --header "Authorization: Bearer adfk_/.test(command), `${view}: CLAUDE copies the command`);
    check(h.actions.includes('Copied') && h.actions.includes('JSON'), `${view}: CLAUDE reads COPIED`);
    await shot(p, `4-agent-${view}-copied`);
    await action(p, /^JSON$/); await p.waitForTimeout(400);
    const text = await p.evaluate(() => navigator.clipboard.readText());
    let cfg = null; try { cfg = JSON.parse(text); } catch { /* checked below */ }
    const server = cfg?.mcpServers?.adfuturum;
    console.log(view, 'json', text.replace(/adfk_\w+/, 'adfk_…'));
    check(server?.type === 'http' && /\/mcp$/.test(server.url) && /^Bearer adfk_/.test(server.headers?.Authorization), `${view}: JSON copies an mcpServers config`);
    const key = server.headers.Authorization.slice(7);
    check(command.includes(key), `${view}: both forms carry the same key`);
    const before = await mcp(key);
    check(before.ok, `${view}: MCP with the key before sign-out ${JSON.stringify(before)}`);

    // sign out in the browser
    await p.locator('button[aria-label=Back]').first().click().catch(() => {});
    await p.waitForTimeout(800);
    await tap(p, '.hud .tr button');
    await p.waitForTimeout(1500);
    await tap(p, '.login button', /^Sign out$/);
    await p.waitForTimeout(3000);
    const left = await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('adf.')));
    check(!left.some((k) => k.startsWith('adf.agent.') || k === 'adf.session'), `${view}: nothing of the account left in local storage ${JSON.stringify(left)}`);
    check((await api('/api/me', { token: acct.token })).status === 401, `${view}: the browser session ended`);
    await shot(p, `2-signed-out-${view}`);
    const after = await mcp(key);
    check(after.ok, `${view}: MCP with the key after sign-out ${JSON.stringify(after)}`);
    const me = await api('/api/me', { token: key });
    check(me.status === 200 && me.data.auth === 'agent', `${view}: HTTP /api/me with the key after sign-out ${me.status}`);

    // sign in again: the old key is listed, no new one is made unasked
    await tap(p, '.hud .tr button').catch(() => {});
    await p.waitForTimeout(1200);
    if (!await p.locator('.login input[type=password]').count()) { await tap(p, '.hud .tr button'); await p.waitForTimeout(1200); }
    await p.fill('.login input[name=username]', acct.name);
    await p.fill('.login input[type=password]', acct.pass);
    await tap(p, '.login button', /^Enter$/);
    await p.waitForTimeout(3500);
    await tap(p, '.fx-col button', /^Agent$/);
    await p.waitForTimeout(3000);
    h = await hud(p);
    console.log(view, 'agent after sign-in', JSON.stringify(h));
    const keys = await api('/api/auth/keys', { token: (await p.evaluate(() => JSON.parse(localStorage.getItem('adf.session')))).token });
    check(keys.data.keys.length === 1, `${view}: still one key after signing in again (${keys.data.keys.length})`);
    check(h.actions.includes('New key') && h.actions.includes('Keys'), `${view}: agent view offers NEW KEY and KEYS`);
    await shot(p, `2-agent-after-signin-${view}`);
    check((await mcp(key)).ok, `${view}: MCP with the old key after signing in again`);
    if (p.errs.filter((e) => !/WebSocket/.test(e)).length) console.log(view, 'errors', p.errs);
    await p.context().close();
  }
} finally { await b.close(); }
