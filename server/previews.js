import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ApiError, PREVIEW_SIZES } from './input.js';

const FLAGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'];
const TIMEOUT = 15000;
// Renders run two at a time, off the server's thread, and that is the only
// bound on them: nothing is counted a minute and nothing is charged to a
// request. What is asked for waits in a queue that is fair between callers.
// Each signed-in account has its own line, and visitors without an account
// have one line for each address group. Turns go by address group first: the
// renderer takes one picture from each group in turn, and inside a group from
// each of its accounts in turn, so accounts made by the hundred at one address
// have one turn between them. All the visitors' lines together count as one
// group, so addresses cannot crowd accounts out. A caller's line holds its
// newest `each` pictures; an older one falls out. Accounts and visitors each
// have their own number of lines. When they are all taken, a newcomer takes
// the place of a line of the address group that holds the most of them (the
// one asked for least recently); if no group holds more than one, of a line
// nobody has asked for in `idle_s`. A picture that falls out, or whose line is
// taken, or that finds no line, is not drawn: whoever asks or waits for it is
// told so, and asking again queues it.
export const RENDER = { parallel: 2, each: 8, accounts: 1024, visitors: 256, retry_s: 2, idle_s: 10 };
// How long a request waits for a picture that is still to be drawn before it
// answers "not yet": the HTTP route, design_save (for both of its pictures) and design_preview.
export const PICTURE_WAIT_MS = { http: 8000, save: 6000, tool: 12000 };
const VISITORS = Symbol('visitors');

export const PREVIEW_CACHE = { count: 256, bytes: 16 * 1024 * 1024 };
const presets = new Set(PREVIEW_SIZES.map(([w, h]) => `${w}x${h}`));
const fileName = /^[a-f0-9]{12}-(?:iso|front|side|top|back)-(\d+x\d+)\.png$/;

export function makePreviewCache(dir, limits = PREVIEW_CACHE) {
  const held = new Map();
  let bytes = 0;
  async function remove(name) {
    await unlink(path.join(dir, name)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    bytes -= held.get(name) ?? 0;
    held.delete(name);
  }
  async function fit(size, count) {
    while (held.size + count > limits.count || bytes + size > limits.bytes) {
      await remove(held.keys().next().value);
    }
  }
  const ready = (async () => {
    await mkdir(dir, { recursive: true });
    const entries = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const match = fileName.exec(entry.name);
      if (match && presets.has(match[1])) {
        const info = await stat(path.join(dir, entry.name));
        entries.push({ name: entry.name, size: info.size, time: info.mtimeMs });
      } else if (match || /^[a-f0-9]{12}-.*\.png\.[a-f0-9-]{36}\.tmp$/.test(entry.name)) await remove(entry.name);
    }
    for (const { name, size } of entries.sort((a, b) => a.time - b.time)) {
      held.set(name, size);
      bytes += size;
    }
    await fit(0, 0);
  })();
  let pending = ready;
  const serial = (fn) => {
    const task = pending.then(fn);
    pending = task.catch(() => {});
    return task;
  };
  return {
    ready,
    get: (name) => serial(async () => {
      const size = held.get(name);
      if (size === undefined) return null;
      let png;
      try { png = await readFile(path.join(dir, name)); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        bytes -= size;
        held.delete(name);
        return null;
      }
      held.delete(name);
      held.set(name, size);
      return png;
    }),
    put: (name, png) => serial(async () => {
      if (png.length > limits.bytes || limits.count < 1) return;
      if (held.has(name)) await remove(name);
      await fit(png.length, 1);
      const file = path.join(dir, name), temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, png, { flag: 'wx' });
        await rename(temporary, file);
        held.set(name, png.length);
        bytes += png.length;
      } finally {
        await unlink(temporary).catch(() => {});
      }
    }),
    close: () => pending,
  };
}

/** `draw(id, options, designJson)` stands in for the browser in tests. */
export function makePreviews(dataDir, origin, { limits = RENDER, draw } = {}) {
  const dir = path.join(dataDir, 'previews');
  const cache = makePreviewCache(dir);
  const jobs = new Map();       // file name -> job, queued or rendering
  const rendering = new Set();
  // Whose turn it is: address groups in the order they joined (VISITORS is one of them), and in
  // each its callers' lines in the order they joined. A line is there while it has pictures waiting.
  const ring = new Map(), lines = new Map();
  const stats = { rendered: 0, failed: 0, dropped: 0, evicted: 0, refused: 0, longest_wait_ms: 0 };
  let active = 0;
  let browserPromise;
  let retryAfter = 0;
  let closed = false;

  function browser() {
    if (closed || Date.now() < retryAfter) throw new ApiError(503, 'Preview browser unavailable');
    browserPromise ??= import('playwright').then(({ chromium }) =>
      chromium.launch({ args: FLAGS, timeout: 10000 }),
    ).then((instance) => {
      instance.once('disconnected', () => { browserPromise = undefined; });
      return instance;
    }).catch(() => {
      browserPromise = undefined;
      retryAfter = Date.now() + 30000;
      console.warn('previews: Chromium unavailable');
      throw new ApiError(503, 'Preview browser unavailable');
    });
    return browserPromise;
  }

  async function render(id, { view, w, h }, name, designJson) {
    if (draw) {
      const png = await draw(id, { view, w, h }, designJson);
      await cache.put(name, png);
      return png;
    }
    const instance = await browser();
    const url = new URL('/render.html', origin());
    url.search = new URLSearchParams({ id, view }).toString();
    const deadline = Date.now() + TIMEOUT;
    const remaining = () => Math.max(1, deadline - Date.now());
    let page;
    let timer;
    let timedOut = false;
    try {
      // Context creation has no Playwright timeout of its own.
      const opening = instance.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          void page?.close().catch(() => {});
          reject(new ApiError(504, 'Preview timed out'));
        }, remaining());
      });
      opening.then((latePage) => {
        if (timedOut) return latePage.close();
      }).catch(() => {});
      page = await Promise.race([opening, timeout]);
      // The HTTP caller has already been authorised. Supply only this design to
      // this isolated browser page, without sending any credentials to it.
      await page.route(new URL('/api/designs/' + id, origin()).href,
        (route) => route.fulfill({ contentType: 'application/json', body: '{"design":' + designJson + '}' }));
      const response = await page.goto(url.href, { waitUntil: 'load', timeout: remaining() });
      if (!response?.ok()) throw new ApiError(503, 'Render page unavailable');
      await page.waitForFunction(() => window.__ready === true, null, { timeout: remaining() });
      if (await page.evaluate(() => Boolean(window.__error))) throw new ApiError(503, 'Preview render failed');
      const png = await page.screenshot({ type: 'png', timeout: remaining() });
      await cache.put(name, png);
      return png;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (timedOut || error.name === 'TimeoutError') throw new ApiError(504, 'Preview timed out');
      console.warn('previews: render failed');
      throw new ApiError(503, 'Preview render unavailable');
    } finally {
      clearTimeout(timer);
      await page?.close().catch(() => {});
    }
  }

  /** The picture leaves this caller's line. If no other line holds it, it is not drawn, and its waiters are told. */
  function leave(job, who) {
    job.callers.delete(who);
    if (!job.queued || job.callers.size) return;
    job.queued = false;
    jobs.delete(job.name);
    stats.dropped++;
    job.resolve(false);
  }
  function close(line) {
    const peers = ring.get(line.group);
    peers.delete(line.who);
    if (!peers.size) ring.delete(line.group);
    lines.delete(line.who);
  }
  // Whose lines count together when room is made: an account's address group, a visitor's own address group.
  const holder = (line) => line.anonymous ? line.who : line.group;
  /**
   * Make room for a newcomer, if that is fair: take the line asked for least recently from the
   * address group that holds the most. A group with one line holds no more than the newcomer
   * asks for: its line is taken only when nobody has asked for it in a while.
   */
  function evict(anonymous) {
    const counts = new Map();
    let most = 0, idle;
    for (const line of lines.values()) {
      if (line.anonymous !== anonymous) continue;
      const count = (counts.get(holder(line)) ?? 0) + 1;
      counts.set(holder(line), count);
      most = Math.max(most, count);
    }
    for (const line of lines.values()) {
      if (line.anonymous === anonymous && counts.get(holder(line)) === most && !(idle?.asked <= line.asked)) idle = line;
    }
    if (!idle || (most < 2 && Date.now() - idle.asked < (limits.idle_s ?? 0) * 1000)) return false;
    for (const job of idle.jobs) leave(job, idle.who);
    close(idle);
    stats.evicted++;
    return true;
  }
  function lineOf(who, anonymous, group) {
    let line = lines.get(who);
    if (!line) {
      let held = 0;
      for (const other of lines.values()) if (other.anonymous === anonymous) held++;
      if (held >= (anonymous ? limits.visitors : limits.accounts) && !evict(anonymous)) return null;
      line = { who, anonymous, group: anonymous ? VISITORS : group, jobs: [], asked: 0 };
      lines.set(who, line);
      if (!ring.has(line.group)) ring.set(line.group, new Map());
      ring.get(line.group).set(who, line);
    }
    return line;
  }
  // The next picture: the head of the first line of the first group; line and group then go to the back.
  function turn() {
    const [group, peers] = ring.entries().next().value;
    const [who, line] = peers.entries().next().value;
    const job = line.jobs.shift();
    peers.delete(who);
    if (line.jobs.length) peers.set(who, line);
    else lines.delete(who);
    ring.delete(group);
    if (peers.size) ring.set(group, peers);
    return job;
  }

  function work() {
    while (!closed && active < limits.parallel && ring.size) {
      const job = turn();
      // One picture may stand in two callers' lines: it is drawn for whoever's turn comes first.
      if (!job.queued) continue;
      active++;
      job.queued = false;
      stats.longest_wait_ms = Math.max(stats.longest_wait_ms, Date.now() - job.at);
      const running = render(job.id, job.options, job.name, job.designJson).then((png) => {
        stats.rendered++;
        job.resolve(png);
      }, (error) => {
        stats.failed++;
        job.reject(error);
      }).finally(() => {
        active--;
        rendering.delete(running);
        jobs.delete(job.name);
        work();
      });
      rendering.add(running);
    }
  }

  /**
   * Put the picture in the caller's line (making the job if nobody has asked yet). Null: there was no line
   * to be had and nobody else has the picture queued, so it is not in the queue.
   */
  function enqueue(id, options, name, designJson, who, anonymous, group) {
    let job = jobs.get(name);
    if (job && (!job.queued || job.callers.has(who))) {
      if (lines.has(who)) lines.get(who).asked = Date.now();
      return job;
    }
    const line = lineOf(who, anonymous, group);
    // (Making room may have let this very picture go, if the line that was taken was the only one that held it.)
    job = jobs.get(name);
    if (!line) {
      stats.refused++;
      return job ?? null;
    }
    line.asked = Date.now();
    if (!job) {
      job = { id, options, name, designJson, queued: true, at: Date.now(), callers: new Set() };
      job.done = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
      // Whoever asked may have stopped waiting by the time it fails.
      job.done.catch(() => {});
      jobs.set(name, job);
    }
    if (line.jobs.length >= limits.each) leave(line.jobs.shift(), who);
    job.callers.add(who);
    line.jobs.push(job);
    work();
    return job;
  }

  return {
    ready: cache.ready,
    /**
     * The picture; or `{ pending, retry_after_s }` when it has not been drawn
     * within `wait_ms`: it is in the queue or being drawn, and asking again
     * finds it; or `{ dropped, retry_after_s }` when it is not in the queue
     * (the caller asked for more than a line holds, the line was taken, or
     * every line was taken by callers who are asking now): asking again
     * queues it. Never a refusal for having asked too often.
     * `who` names the caller's line and `group` the address group it takes
     * turns in (its own, if none is given).
     */
    async get(id, options, designJson, { who = 'anyone', anonymous = true, group = who, wait_ms = 0 } = {}) {
      const { view, w, h } = options;
      const name = `${id}-${view}-${w}x${h}.png`;
      const cached = await cache.get(name);
      if (cached) return { png: cached };
      if (closed) throw new ApiError(503, 'Preview queue closed');
      const job = enqueue(id, options, name, designJson, who, anonymous, group);
      const pending = { pending: true, retry_after_s: limits.retry_s };
      if (!job) return { dropped: true, retry_after_s: limits.retry_s * 5 };
      if (wait_ms <= 0) return pending;
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(resolve, wait_ms, null); });
      try {
        const png = await Promise.race([job.done, late]);
        return png ? { png } : png === false ? { dropped: true, retry_after_s: limits.retry_s } : pending;
      } finally { clearTimeout(timer); }
    },
    stats: () => ({ ...stats, queued: [...jobs.values()].filter((job) => job.queued).length, rendering: active, lines: lines.size, groups: ring.size }),
    async close() {
      closed = true;
      for (const job of jobs.values()) if (job.queued) job.resolve(false);
      ring.clear();
      lines.clear();
      await browserPromise?.then((instance) => instance.close()).catch(() => {});
      await Promise.all(rendering);
      await cache.close();
    },
  };
}
