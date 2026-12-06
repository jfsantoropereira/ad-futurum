// Pooled Node `worker_threads` manager for the OCCT 8.0 WASM CAD kernel.
// Enforces `ADF1_LIMITS.cad_timeout_ms` (5000 ms) per evaluation and automatically
// recycles any worker whose RSS exceeds 512 MB.

import { Worker } from 'node:worker_threads';
import os from 'node:os';
import { ADF1_LIMITS } from '../v3/contract.js';

export const DEFAULT_MAX_RSS_BYTES = 512 * 1024 * 1024; // 512 MB
const WORKER_URL = new URL('./worker.js', import.meta.url);

export class CadWorkerPool {
  constructor({
    maxWorkers = Math.max(1, Math.min(2, os.cpus().length)),
    maxRssBytes = DEFAULT_MAX_RSS_BYTES,
    defaultTimeoutMs = ADF1_LIMITS.cad_timeout_ms,
  } = {}) {
    this.maxWorkers = Math.max(1, maxWorkers);
    this.maxRssBytes = maxRssBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.workers = [];
    this.queue = [];
    this.nextJobId = 1;
    this.closed = false;
    this.recycledCount = 0;
  }

  _spawnWorker() {
    const worker = new Worker(WORKER_URL, { type: 'module' });
    const slot = {
      worker,
      busy: false,
      currentJob: null,
      rssBytes: 0,
      dead: false,
    };

    worker.on('message', (msg) => {
      if (typeof msg.rssBytes === 'number') slot.rssBytes = msg.rssBytes;
      const job = slot.currentJob;
      if (!job || job.id !== msg.id) return;
      clearTimeout(job.timer);
      slot.currentJob = null;
      slot.busy = false;

      if (msg.ok) job.resolve(msg.result);
      else job.reject(new Error(msg.error || 'CAD worker evaluation failed'));

      if (slot.rssBytes > this.maxRssBytes) {
        this._recycleSlot(slot);
      } else {
        worker.unref();
      }
      this._drain();
    });

    worker.on('error', (err) => {
      this._handleWorkerFailure(slot, err);
    });

    worker.on('exit', (code) => {
      if (!slot.dead) {
        this._handleWorkerFailure(slot, new Error(`CAD worker exited unexpectedly with code ${code}`));
      }
    });

    worker.unref();
    this.workers.push(slot);
    return slot;
  }

  _handleWorkerFailure(slot, err) {
    slot.dead = true;
    const idx = this.workers.indexOf(slot);
    if (idx >= 0) this.workers.splice(idx, 1);
    const job = slot.currentJob;
    if (job) {
      clearTimeout(job.timer);
      slot.currentJob = null;
      slot.busy = false;
      job.reject(err);
    }
    this._drain();
  }

  _recycleSlot(slot) {
    if (slot.dead) return;
    slot.dead = true;
    this.recycledCount += 1;
    const idx = this.workers.indexOf(slot);
    if (idx >= 0) this.workers.splice(idx, 1);
    slot.worker.terminate().catch(() => {});
  }

  _acquireIdleSlot() {
    for (const slot of this.workers) {
      if (!slot.busy && !slot.dead) return slot;
    }
    if (this.workers.length < this.maxWorkers) {
      return this._spawnWorker();
    }
    return null;
  }

  _drain() {
    if (this.closed) return;
    while (this.queue.length > 0) {
      const slot = this._acquireIdleSlot();
      if (!slot) break;
      const job = this.queue.shift();
      this._dispatch(slot, job);
    }
  }

  _dispatch(slot, job) {
    slot.busy = true;
    slot.currentJob = job;
    slot.worker.ref();

    const timeoutMs = job.timeoutMs ?? this.defaultTimeoutMs;
    job.timer = setTimeout(() => {
      if (slot.currentJob !== job) return;
      slot.currentJob = null;
      slot.busy = false;
      this._recycleSlot(slot);
      job.reject(new Error(`CAD evaluation timed out after ${timeoutMs} ms`));
      this._drain();
    }, timeoutMs);
    if (typeof job.timer.unref === 'function') job.timer.unref();

    slot.worker.postMessage({
      id: job.id,
      type: job.type,
      design: job.design,
      options: job.options,
    });
  }

  evaluate(design, options = {}) {
    if (this.closed) return Promise.reject(new Error('CAD worker pool is closed'));
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const job = {
        id: this.nextJobId++,
        type: 'evaluate',
        design,
        options,
        timeoutMs,
        resolve,
        reject,
        timer: null,
      };
      const slot = this._acquireIdleSlot();
      if (slot) this._dispatch(slot, job);
      else this.queue.push(job);
    });
  }

  stats() {
    return {
      workers: this.workers.length,
      busy: this.workers.filter((w) => w.busy).length,
      queued: this.queue.length,
      recycled: this.recycledCount,
      maxRssBytes: this.maxRssBytes,
      rssBytes: this.workers.map((w) => w.rssBytes),
    };
  }

  async close() {
    this.closed = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job.reject(new Error('CAD worker pool closed'));
    }
    const list = this.workers.splice(0);
    await Promise.all(list.map(async (slot) => {
      slot.dead = true;
      if (slot.currentJob) {
        clearTimeout(slot.currentJob.timer);
        slot.currentJob.reject(new Error('CAD worker pool closed'));
        slot.currentJob = null;
      }
      try {
        await slot.worker.terminate();
      } catch {
        // Ignore termination errors
      }
    }));
  }
}

let sharedPool = null;

export function getCadPool(opts) {
  if (!sharedPool || sharedPool.closed) {
    sharedPool = new CadWorkerPool(opts);
  }
  return sharedPool;
}

export async function closeCadPool() {
  if (sharedPool) {
    const p = sharedPool;
    sharedPool = null;
    await p.close();
  }
}
