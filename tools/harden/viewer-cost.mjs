import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { get, ServerResponse } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { startServer } from '../../server/index.js';
import { makeReadBudget } from '../../server/read-budget.js';

const dir = await mkdtemp(fileURLToPath(new URL('./.viewers-', import.meta.url)));
const base = 'http://127.0.0.1:4482/api/sites/jezero';
const region = 'x=-768&z=-1408&radius_m=1024';
const samples = { snapshot: [], stream: [], streamCatchup: [], streamWrite: [] };
const cpuMs = (start) => {
  const { user, system } = process.threadCpuUsage(start);
  return (user + system) / 1000;
};
const readBudget = makeReadBudget();
const run = readBudget.run;
readBudget.run = (req, fn, kind, minimumMs) => run(req, () => {
  const from = process.threadCpuUsage();
  try { return fn(); }
  finally { samples[kind]?.push(cpuMs(from)); }
}, kind, minimumMs);
const write = ServerResponse.prototype.write;
ServerResponse.prototype.write = function (...args) {
  if (!this.getHeader('Content-Type')?.startsWith('text/event-stream')) return write.apply(this, args);
  const from = process.threadCpuUsage();
  try { return write.apply(this, args); }
  finally { samples.streamWrite.push(cpuMs(from)); }
};

function poll() {
  return new Promise((resolve, reject) => {
    get(base + '/snapshot?kind=machine&' + region, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject).on('end', () => {
        try {
          assert.equal(res.statusCode, 200);
          const png = Buffer.concat(chunks);
          resolve({ bytes: png.length, page: JSON.parse(gunzipSync(png)) });
        } catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}
function summarize(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return { n: sorted.length, median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.floor(sorted.length * 0.95)], max: sorted.at(-1) };
}
let server, controller;
try {
  server = await startServer({ port: 4482, dataDir: dir, dev: false, readBudget });
  await pause(4000);
  const first = await poll();
  assert.ok(first.page.things.length > 0);
  controller = new AbortController();
  const stream = await fetch(base + '/events?' + region + '&since=' + first.page.seq + '&epoch=' + first.page.epoch, { signal: controller.signal });
  assert.equal(stream.status, 200);
  let streamBytes = 0, chunks = 0;
  const drain = (async () => {
    try {
      for await (const chunk of stream.body) { streamBytes += chunk.length; chunks++; }
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  })();
  const cold = [], warm = [], sizes = [];
  for (let i = 0; i < 7; i++) {
    sizes.push((await poll()).bytes);
    cold.push(samples.snapshot.at(-1));
    await poll();
    warm.push(samples.snapshot.at(-1));
    if (i < 6) await pause(5000);
  }
  controller.abort();
  await drain;
  console.log(JSON.stringify({ seconds: 30, things: first.page.things.length, snapshotBytes: summarize(sizes),
    coldSnapshotMs: summarize(cold), warmSnapshotMs: summarize(warm), streamBytes, streamChunks: chunks,
    streamOpenMs: summarize(samples.stream), streamCatchupMs: summarize(samples.streamCatchup),
    streamWriteMs: summarize(samples.streamWrite) }, null, 2));
} finally {
  controller?.abort();
  ServerResponse.prototype.write = write;
  await server?.close();
  await rm(dir, { recursive: true });
}
