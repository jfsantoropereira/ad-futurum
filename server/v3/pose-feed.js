// Pose frames for one viewer, sent no faster than its page takes them in.
//
// `ws.bufferedAmount` counts only what Node still holds. The kernel and any proxy take megabytes
// more, so on a link slower than the stream every pose would arrive, in order, but later and later.
// So a numbered mark goes out between the poses and the page sends the number back
// (client/src/poseSocket.js): what was sent before an unanswered mark may still be on the way. That
// is held to what the link carries in its own delay plus QUEUE_MS. Past it frames wait here, and
// newer ones take the place of older ones.
//
// This relies on one thing only: messages on one socket arrive in the order they were sent. It is
// not a WebSocket ping, because a proxy may answer pings itself or pass them ahead of the data.

const WINDOW_START = 65_536; // bytes on the way before the link has been measured
const WINDOW_MIN = 16_384;
const QUEUE_MS = 250; // how long a frame may queue on the link, or an answer behind a page busy with a long picture
const REMEASURE_MS = 10_000;
const NODE_HOLDS_BYTES = 65_536; // more than this still in Node: the socket takes nothing, whatever the page answers
// Edits may not be dropped, so a viewer they pile up for in Node is let go: past the first limit when its
// page has not answered for SILENT_MS either, past the second in any case. (The proving page does not
// reconnect, so one that is slow but still answers is kept as long as that is safe.)
const SILENT_BYTES = 1_048_576;
const SILENT_MS = 15_000;
const STUCK_BYTES = 4_194_304;

/** `push(frame)` takes every frame for this viewer, `answer(n)` what its page sends back. */
export function createPoseFeed(ws, now = () => performance.now()) {
  let waiting = []; // pose frames not sent yet, in the order they will go
  const newest = new Map(); // machine id -> the newest waiting frame it is in
  const marks = []; // sent and not answered: { at, sent, answered }, the byte counts as of sending it
  let lastMark = 0;
  let sentBytes = 0;
  let markedBytes = 0;
  let answeredBytes = 0;
  let window = WINDOW_START;
  let held = false; // a frame had to wait since the last answer
  let delayMs = Infinity; // the link's own: the shortest time a mark took to come back
  let measuredAt = 0;
  let heardAt = now();
  let ignoreTo = 0; // marks up to this one waited behind an old backlog
  let before = null; // { window, delayMs } to go back to once the delay has been measured again

  function mark() {
    lastMark += 1;
    ws.send(String(lastMark));
    markedBytes = sentBytes;
    marks.push({ at: now(), sent: sentBytes, answered: answeredBytes });
  }

  function send(frame) {
    const text = JSON.stringify(frame);
    ws.send(text);
    sentBytes += text.length;
    if (sentBytes - markedBytes >= window / 4) mark();
  }

  function hasRoom() {
    return sentBytes - answeredBytes < window && ws.bufferedAmount <= NODE_HOLDS_BYTES;
  }

  function flush() {
    if (ws.readyState !== ws.OPEN) return;
    while (waiting.length && hasRoom()) {
      const frame = waiting.shift();
      for (const m of frame.machines) if (newest.get(m.id) === frame) newest.delete(m.id);
      send(frame);
    }
    if (!waiting.length) return;
    held = true;
    // The answer to the last mark is what lets the rest go, even if no frame ever comes again.
    if (sentBytes > markedBytes) mark();
  }

  // An older frame goes only once every machine in it has a newer one waiting: a machine that left the
  // bubble may never be sent again. The new frame takes its place, so no bubble is starved, but stays
  // behind any frame it shares a machine with, so no machine jumps back.
  function wait(frame) {
    for (const m of frame.machines) newest.set(m.id, frame);
    const kept = [];
    let place = -1;
    for (const old of waiting) {
      if (old.machines.some((m) => newest.get(m.id) === old)) {
        kept.push(old);
        if (place >= 0 && old.machines.some((m) => newest.get(m.id) === frame)) place = kept.length;
      } else if (place < 0) place = kept.length;
    }
    kept.splice(place < 0 ? kept.length : place, 0, frame);
    waiting = kept;
  }

  function push(frame) {
    if (frame.type === 'pose_frame' && Array.isArray(frame.machines)) {
      if (!waiting.length && hasRoom()) send(frame);
      else {
        wait(frame);
        flush();
      }
      return;
    }
    // Terrain edits and the closing message are never dropped, nor overtaken by an older pose.
    for (const pose of waiting) send(pose);
    clear();
    send(frame);
    const holds = ws.bufferedAmount;
    if (holds > STUCK_BYTES || (holds > SILENT_BYTES && now() - heardAt > SILENT_MS)) ws.terminate();
  }

  function answer(n) {
    const index = n - (lastMark - marks.length) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= marks.length) return;
    const { at, sent, answered } = marks[index];
    marks.splice(0, index + 1);
    answeredBytes = sent;
    heardAt = now();
    if (n > ignoreTo) measure(now() - at, sent - answered);
    flush();
  }

  /** A mark took `tookMs` to come back, and `arrived` bytes got through in that time. */
  function measure(tookMs, arrived) {
    const t = now();
    if (tookMs <= delayMs) {
      delayMs = Math.max(1, tookMs);
      measuredAt = t;
    }
    if (before) {
      // Only the delay was in question: carry on at the same bytes per ms. (A slower link shows in the next answers.)
      // Never more than before: a stall or a busy page just now looks like a longer delay, and a window that is
      // too large shrinks only once it is full.
      window = Math.max(WINDOW_MIN, Math.min(before.window, (before.window * (delayMs + QUEUE_MS)) / (before.delayMs + QUEUE_MS)));
      before = null;
      held = false;
      return;
    }
    const targetMs = delayMs + QUEUE_MS;
    const late = tookMs > targetMs;
    const fits = arrived * Math.min(2, targetMs / Math.max(1, tookMs));
    if (tookMs <= delayMs + QUEUE_MS / 2) window = Math.max(window, fits);
    // (With nothing waiting, the stream and not the link sets the pace, and `arrived` says little.)
    else if (held) window = Math.max(WINDOW_MIN, fits);
    const lost = late && window === WINDOW_MIN;
    if (held && (lost || t - measuredAt > REMEASURE_MS)) {
      // The link's own delay may have grown, or was never seen without a queue: let the link run empty and look again.
      if (!lost) before = { window, delayMs };
      delayMs = Infinity;
      measuredAt = t;
      window = WINDOW_MIN;
      ignoreTo = lastMark;
    }
    held = false;
  }

  function clear() {
    waiting = [];
    newest.clear();
  }

  mark(); // with nothing sent before it, this one shows the link's own delay
  return { push, answer, clear };
}
