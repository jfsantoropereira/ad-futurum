// Pooled Node `worker_threads` manager for the OCCT 8.0 WASM CAD kernel.
// Enforces `ADF1_LIMITS.cad_timeout_ms` (5000 ms) per evaluation, counted from enqueue so
// a job cannot wait in the queue forever, caps the queue (`maxQueue`, refusing with a
// 503 `cad_busy` error beyond it), and recycles any worker whose own memory (what the worker
// reports as `rssBytes`, not the size of the whole process) exceeds 512 MB.

import { Worker } from 'node:worker_threads';
import os from 'node:os';
import { ADF1_LIMITS } from '../v3/contract.js';

export const DEFAULT_MAX_RSS_BYTES = 512 * 1024 * 1024; // 512 MB
export const DEFAULT_MAX_QUEUE = 32;
// Callers that only see the message (the staged pipeline turns throws into error strings)
// recognise a full queue by this prefix.
export const CAD_BUSY_MESSAGE = 'CAD worker pool is busy';

function cadBusyError(maxQueue) {
  const err = new Error(`${CAD_BUSY_MESSAGE} (${maxQueue} jobs queued)`);
  err.status = 503;
  err.code = 'cad_busy';
  return err;
}
const WORKER_URL = new URL('./worker.js', import.meta.url);

export class CadWorkerPool {
  constructor({
    maxWorkers = Math.max(1, Math.min(2, os.cpus().length)),
    maxRssBytes = DEFAULT_MAX_RSS_BYTES,
    defaultTimeoutMs = ADF1_LIMITS.cad_timeout_ms,
    maxQueue = DEFAULT_MAX_QUEUE,
  } = {}) {
    this.maxWorkers = Math.max(1, maxWorkers);
    this.maxQueue = Math.max(0, Number.isFinite(maxQueue) ? Math.floor(maxQueue) : DEFAULT_MAX_QUEUE);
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
      slot.currentJob = null;
      slot.busy = false;

      if (msg.ok) this._settle(job, null, msg.result);
      else this._settle(job, new Error(msg.error || 'CAD worker evaluation failed'));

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
      slot.currentJob = null;
      slot.busy = false;
      this._settle(job, err);
    }
    this._drain();
  }

  /** Resolve or reject a job exactly once and stop its timer. */
  _settle(job, err, result) {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    job.slot = null;
    if (err) job.reject(err);
    else job.resolve(result);
  }

  /** The job's deadline passed, whether it was still queued or already running. */
  _expire(job) {
    if (job.done) return;
    const qi = this.queue.indexOf(job);
    if (qi >= 0) this.queue.splice(qi, 1);
    const slot = job.slot;
    if (slot && slot.currentJob === job) {
      slot.currentJob = null;
      slot.busy = false;
      this._recycleSlot(slot);
    }
    this._settle(job, new Error(`CAD evaluation timed out after ${job.timeoutMs} ms`));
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
    job.slot = slot;
    slot.worker.ref();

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
    const slot = this._acquireIdleSlot();
    if (!slot && this.queue.length >= this.maxQueue) {
      return Promise.reject(cadBusyError(this.maxQueue));
    }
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
        slot: null,
        done: false,
      };
      // The deadline runs from enqueue: time spent waiting for a worker counts.
      job.timer = setTimeout(() => this._expire(job), timeoutMs);
      if (typeof job.timer.unref === 'function') job.timer.unref();
      if (slot) this._dispatch(slot, job);
      else this.queue.push(job);
    });
  }

  stats() {
    return {
      workers: this.workers.length,
      busy: this.workers.filter((w) => w.busy).length,
      queued: this.queue.length,
      maxQueue: this.maxQueue,
      recycled: this.recycledCount,
      maxRssBytes: this.maxRssBytes,
      rssBytes: this.workers.map((w) => w.rssBytes),
    };
  }

  async close() {
    this.closed = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      this._settle(job, new Error('CAD worker pool closed'));
    }
    const list = this.workers.splice(0);
    await Promise.all(list.map(async (slot) => {
      slot.dead = true;
      if (slot.currentJob) {
        this._settle(slot.currentJob, new Error('CAD worker pool closed'));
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
