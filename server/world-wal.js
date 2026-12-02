// Checkpointing off the commit path.
//
// With SQLite's own autocheckpoint, the commit that takes the write-ahead log
// past its threshold copies the log into the database file and waits for the
// disk, on the thread that committed. On a busy disk that held the event loop
// for up to 1.2 s, and the whole game shares that loop. So the server's
// connection never checkpoints by itself (`wal_autocheckpoint = 0`), and this
// module does it instead: once the log has grown past `threshold` bytes, a
// worker thread with its own connection runs passive checkpoints. A passive
// checkpoint never waits for a writer or a reader and nobody waits for it.
//
// The worker is started the first time it is needed, so a short-lived store
// (a test, a tool) never starts one. SQLite still checkpoints when the last
// connection closes.
import { stat } from 'node:fs';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

export const WAL = { threshold: 4 << 20, check_ms: 1000, rounds: 8 };

export function startCheckpointer(file, { threshold = WAL.threshold, check_ms = WAL.check_ms } = {}) {
  let worker = null, busy = false, closed = false, last = null, runs = 0;
  // Set by the worker once its connection is closed, so close() can wait for it.
  const released = new Int32Array(new SharedArrayBuffer(4));
  const log = file + '-wal';
  const timer = setInterval(() => {
    if (busy || closed) return;
    stat(log, (error, info) => {
      if (error || closed || busy || info.size < threshold) return;
      if (!worker) {
        worker = new Worker(new URL(import.meta.url), { workerData: { file, released } });
        worker.unref();
        worker.on('message', (result) => {
          busy = false;
          last = result;
          runs++;
          if (result.error) console.error('world wal: checkpoint failed: %s', result.error);
        });
        worker.on('error', (failure) => {
          busy = false;
          worker = null;
          console.error('world wal:', failure.message);
        });
        worker.on('exit', () => { worker = null; busy = false; });
      }
      busy = true;
      worker.postMessage('checkpoint');
    });
  }, check_ms);
  timer.unref();
  return {
    /** What the last checkpoint did, for the owner's status route. */
    status: () => ({ runs, last, busy }),
    close() {
      closed = true;
      clearInterval(timer);
      if (!worker) return;
      // The worker's connection must be gone before the caller closes its own,
      // or the file is left with a reader attached. It finishes a checkpoint in
      // hand first; a stop is the one place where waiting for the disk is right.
      worker.postMessage('close');
      Atomics.wait(released, 0, 0, 10000);
      worker = null;
    },
  };
}

if (!isMainThread && workerData?.file) {
  const { DatabaseSync } = await import('node:sqlite');
  let db = null;
  parentPort.on('message', (message) => {
    if (message === 'close') {
      try { db?.close(); } catch { /* the file may already be gone */ }
      Atomics.store(workerData.released, 0, 1);
      Atomics.notify(workerData.released, 0);
      parentPort.close();
      return;
    }
    try {
      db ??= new DatabaseSync(workerData.file, { timeout: 0 });
      // The writer keeps writing while this runs. Go round again for what it
      // added, so the log is fully copied at some moment and the writer's next
      // commit starts it from the top instead of growing it for ever.
      let result;
      for (let round = 0; round < WAL.rounds; round++) {
        result = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
        if (result.busy || result.log === result.checkpointed) break;
      }
      parentPort.postMessage({ busy: result.busy, log: result.log, checkpointed: result.checkpointed });
    } catch (error) {
      parentPort.postMessage({ error: error.message });
    }
  });
}
