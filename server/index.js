// One port serves the client, HTTP API and MCP.
// Env: PORT, DATA_DIR, PUBLIC_URL and WINDOW_DAYS; sign-in providers, storage bounds and the
// owner's counters read ADF_* variables (docs/API.md, Deploy).
import express from 'express';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountApi, sendError } from './api.js';
import { AGENT_KEY, setMcpLinkAuthorization } from './auth.js';
import { makePreviews } from './previews.js';
import { seedSeason0 } from './season0.js';
import { loadElevation } from './elevation.js';
import { makeWorld } from './world.js';
import { resolveRateScale, TRIAL_RATE_SCALE } from './world-rates.js';
import { openStore } from './storage.js';
import { makeMarketRuntime } from './econ/market.js';
import { makeLanding, reserveLanding } from './landing.js';
import { mountShare } from './share.js';
import { makeReadBudget } from './read-budget.js';
import { attachV3Server } from './v3/mount.js';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// `/mcp/` with nothing after it is the plain address, as it always was, and is left to Express.
const mcpLinkPath = /^(?:https?:\/\/[^/?#]+)?\/mcp\/([^?]+)/i;
// A key anywhere else in an address (a doubled slash, the OAuth discovery paths an MCP client
// derives from its link) is no route of ours: it is refused here, where nothing prints or echoes it.
const strayKey = /adfk_[A-Za-z0-9_-]{43}/;
const decoded = (text) => {
  try { return decodeURIComponent(text); } catch { return text; }
};

export async function startServer({
  root = project,
  dev = process.argv.includes('--dev'),
  port = Number(process.env.PORT || 4310),
  dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data')),
  publicUrl = process.env.PUBLIC_URL,
  windowDays = Number(process.env.WINDOW_DAYS ?? 7),
  elevationDir,
  worldProviders,
  env = process.env,
  rateScale,
  authProviders,
  providerFetch,
  readBudget,
  preview,
} = {}) {
  const resolvedRateScale = rateScale ?? resolveRateScale(env.ADF_RATE_SCALE, TRIAL_RATE_SCALE);
  if (!Number.isFinite(windowDays) || windowDays < 0 || Date.now() + windowDays * 86400000 > 8.64e15) {
    throw new Error('WINDOW_DAYS must be a valid non-negative duration');
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const store = openStore(dataDir, windowDays);
  const app = express();
  app.disable('x-powered-by');
  if (env.ADF_TRUST_PROXY === 'loopback') {
    app.set('trust proxy', 'loopback');
    const isLoopback = app.get('trust proxy fn');
    app.set('trust proxy', (ip, hop) => hop === 0 && isLoopback(ip));
  }
  let server;
  let vite;
  let stage, landing, closeV3;
  const listenPort = () => server.address().port;
  const previews = makePreviews(dataDir, () => `http://127.0.0.1:${listenPort()}`, preview);
  let closing;
  function close() {
    closing ??= (async () => {
      landing?.stop();
      await closeV3?.();
      stage?.close();
      await previews.close();
      if (server?.listening) {
        const stopped = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await stopped;
      }
      await vite?.close();
      store.close();
    })();
    return closing;
  }

  try {
    await previews.ready;
    const seeds = seedSeason0(store, path.join(root, 'content/season0'));
    // Ships land once the window has closed, and only with ADF_LANDING=on. The
    // landing time is fixed the first time it is asked, and the world holds
    // everything at or past it until the landing has been applied.
    const landingAt = reserveLanding(store, env);
    // The market's dated jobs, sockets and bank floors reach the world through its options.
    const market = makeMarketRuntime(store.econ);
    stage = await makeWorld(store, worldProviders ?? await loadElevation(root, elevationDir), {
      seeds, meter: market.meter, owed: market.bankFloor, timers: market.timers, socket: market.socket,
      lessor: market.lessor, delivery: market.delivery, energyDelivery: market.energyDelivery, ownerChanged: market.ownerChanged,
      rateScale: resolvedRateScale,
      ...(landingAt !== null && { landingAt }),
    });
    market.attach(stage);
    landing = makeLanding({ store, world: stage, env, clock: stage.time, ...(worldProviders && { terrain: worldProviders }) });
    if (landing.enabled && !stage.enabled) console.warn('landing: ADF_LANDING=on but the world is off; nothing lands');
    else landing.start();
    app.use('/content', express.static(path.join(root, 'content')));
    // One budget of the server's time for public reads: the API's and the share pages'.
    const reads = readBudget ?? makeReadBudget();
    await mountApi(app, {
      root, store, previews, stage, dataDir, env, authProviders, providerFetch, readBudget: reads,
      publicUrl: () => publicUrl?.replace(/\/+$/, '') || `http://localhost:${listenPort()}`,
    });
    mountShare(app, { store, reads, publicUrl: () => publicUrl?.replace(/\/+$/, '') || `http://localhost:${listenPort()}` });

    if (dev) {
      const { createServer } = await import('vite');
      vite = await createServer({
        configFile: path.join(root, 'vite.config.js'),
        cacheDir: path.join(dataDir, '.vite'),
        server: {
          middlewareMode: true, hmr: false, ws: false,
          // Vite serves workspace files in dev, including the default data directory.
          fs: { deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', 'adf.db*'] },
        },
        appType: 'mpa',
      });
      app.use(vite.middlewares);
    } else {
      app.use(express.static(path.join(root, 'dist'), {
        maxAge: '1h',
        setHeaders(res, file) {
          if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
        },
      }));
    }
    // Express's own 404 page repeats the address it was asked for; ours says nothing of it.
    app.use((req, res) => res.status(404).type('text/plain').send('Not found'));
    app.use(sendError);

    server = createServer((req, res) => {
      const link = mcpLinkPath.exec(req.url);
      // A key outside the link's own place, written plainly or percent-encoded, in the path or the query.
      const rest = link ? req.url.slice(link[0].length) : req.url;
      // (A link's own segment that is not exactly a key is refused below, whatever it holds.)
      const stray = strayKey.test(rest) || strayKey.test(decoded(rest));
      // The Express router can log URLs before any middleware runs.
      if (link || stray) req.url = req.originalUrl = '/mcp';
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', link || stray ? 'no-referrer' : 'strict-origin-when-cross-origin');
      if (link || stray) {
        res.setHeader('Cache-Control', 'no-store');
        const key = link?.[1];
        if (stray || !AGENT_KEY.test(key)) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          return res.end('{"error":"Endpoint not found"}');
        }
        if (req.method === 'POST') setMcpLinkAuthorization(req, key);
      }
      app(req, res);
    });
    closeV3 = attachV3Server(server, { store, stage, env });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        // An error after start is named and survived, as it was under app.listen.
        server.on('error', (error) => console.error('server:', error?.code ?? error?.message));
        resolve();
      });
    });
    // The store and the world are returned for tools that run the real server in-process (tools/landing/rehearse-world.mjs).
    return { port: listenPort(), dataDir, close, store, world: stage, rateScale: resolvedRateScale };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const server = await startServer();
    const rateNote = server.rateScale !== 1 ? `  rate_scale=${server.rateScale}x` : '';
    console.log(`ad-futurum ${process.argv.includes('--dev') ? 'dev' : 'prod'} on http://127.0.0.1:${server.port}  data=${server.dataDir}${rateNote}`);
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => server.close().catch((error) => {
        console.error('shutdown:', error);
        process.exitCode = 1;
      }));
    }
  } catch (error) {
    console.error('startup:', error);
    process.exitCode = 1;
  }
}
