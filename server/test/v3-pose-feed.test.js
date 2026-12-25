// The pose feed on a virtual clock (link, page and stream are modelled, so host load does not matter),
// then the real upgrade handler with and without `?marks=1`.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import WebSocket from 'ws';

import { openPoseSocket } from '../../client/src/poseSocket.js';
import { createPhysicsBridge } from '../physics-bridge.js';
import { attachPhysicsBridge, attachUpgrade } from '../v3/orch2-physics.js';
import { createPoseFeed } from '../v3/pose-feed.js';

const pose = (bubble, ids, t_ms = 0, pad = '') => ({ type: 'pose_frame', bubble_id: bubble, site: 'jezero', t_ms, machines: ids.map((id) => ({ id, links: [], pad })) });
const isMark = (text) => text[0] !== '{';

/** A socket that records what was sent; `takes` false: nothing leaves Node any more. */
function fakeSocket() {
  const ws = {
    OPEN: 1, readyState: 1, bufferedAmount: 0, takes: true, terminated: false, sent: [],
    send(text) { ws.sent.push(text); if (!ws.takes) ws.bufferedAmount += text.length; },
    terminate() { ws.terminated = true; ws.readyState = 3; },
  };
  return ws;
}
const frames = (ws) => ws.sent.filter((s) => !isMark(s)).map((s) => JSON.parse(s));
const answerAll = (ws, feed) => { for (const s of ws.sent.filter(isMark)) feed.answer(Number(s)); };

/** 40 machines at 25 Hz (1.25 MB/s) into a link of `rate(t)` bytes/ms with `rtt` ms, everything buffered on the way. */
function run({ ms, rate, rtt = 150, stopAt = Infinity, busy = () => false }) {
  let t = 0;
  const wire = [], air = [], back = [], inbox = [], ages = [];
  const latest = new Map(), last = new Map();
  const ws = { ...fakeSocket(), send: (text) => wire.push({ text, left: text.length }) };
  const feed = createPoseFeed(ws, () => t);
  let budget = 0;
  for (; t < ms; t++) {
    if (t < stopAt) {
      const id = `m${t % 40}`;
      feed.push(pose(`b${t % 40}`, [id], t, 'x'.repeat(1150)));
      last.set(id, t);
    }
    budget = wire.length ? budget + rate(t) : 0;
    while (wire.length && budget > 0) {
      const took = Math.min(budget, wire[0].left);
      budget -= took;
      wire[0].left -= took;
      if (wire[0].left === 0) air.push({ at: t + rtt / 2, text: wire.shift().text });
    }
    if (!wire.length) budget = 0; // an idle moment is not saved up for later
    while (rate(t) > 0 && air.length && air[0].at <= t) inbox.push(air.shift().text);
    while (rate(t) > 0 && back.length && back[0].at <= t) feed.answer(back.shift().n);
    while (!busy(t) && inbox.length) {
      const text = inbox.shift();
      if (isMark(text)) { back.push({ at: t + rtt / 2, n: Number(text) }); continue; }
      const f = JSON.parse(text);
      assert.ok((latest.get(f.machines[0].id) ?? -1) < f.t_ms, 'a machine never jumps back');
      latest.set(f.machines[0].id, f.t_ms);
      ages.push([t, t - f.t_ms]);
    }
  }
  const from = (a, b) => ages.filter(([at]) => at >= a && at < b).map(([, age]) => age).sort((x, y) => x - y);
  return { from, latest, last };
}
const p95 = (list) => list[Math.floor(list.length * 0.95)];

test('behind a link six times slower than the stream, poses stay fresh and the link stays full', () => {
  const { from, latest, last } = run({ ms: 16_000, rate: () => 200, stopAt: 15_000 });
  assert.ok(p95(from(0, 1000)) < 800, `first second: ${p95(from(0, 1000))} ms`);
  assert.ok(p95(from(4000, 15_000)) < 650, `later: ${p95(from(4000, 15_000))} ms`);
  assert.ok(from(5000, 9000).length > 0.9 * (4000 * 200) / 1240, 'the link is used');
  assert.deepEqual(latest, last, 'the last pose of every machine arrives after the stream stops');
});

test('poses are fresh again soon after a stall, a slow-down and a page that was busy', () => {
  const stall = run({ ms: 16_000, rate: (t) => (t > 3000 && t < 13_000 ? 0 : 200) });
  assert.ok(p95(stall.from(14_000, 16_000)) < 650);
  const slower = run({ ms: 9000, rate: (t) => (t < 3000 ? 12_500 : 200) });
  assert.ok(slower.from(1000, 3000).length > 1950, 'all of it on a fast link');
  assert.ok(p95(slower.from(6000, 9000)) < 650);
  const busy = run({ ms: 25_000, rate: () => 200, busy: (t) => t < 1500 });
  assert.ok(p95(busy.from(16_000, 25_000)) < 650, 'a late first answer is not taken for the delay of the link for good');
});

test('a stall while the delay is measured again is not taken for a longer delay', () => {
  // About every 10 s on a full link, for one round trip: the starts are close enough together to hit it.
  for (let start = 10_300; start <= 10_800; start += 50) {
    const { from } = run({ ms: start + 9000, rate: (t) => (t >= start && t < start + 3000 ? 0 : 200) });
    assert.ok(p95(from(start + 6000, start + 9000)) < 650, `stall at ${start} ms: ${p95(from(start + 6000, start + 9000))} ms`);
  }
});

test('a waiting frame goes only when every machine in it has a newer one', () => {
  const ws = fakeSocket();
  const feed = createPoseFeed(ws, () => 0);
  feed.push(pose('fill', ['fill'], 0, 'x'.repeat(70_000))); // the window is full: the rest waits
  feed.push(pose('a', ['x', 'y'], 1));
  feed.push(pose('b', ['z'], 1));
  feed.push(pose('a', ['y'], 2)); // x left the bubble and parked: its only pose is in the frame before
  feed.push(pose('b', ['z'], 2));
  feed.push(pose('a', ['y'], 3));
  assert.equal(frames(ws).length, 1);
  answerAll(ws, feed);
  assert.deepEqual(frames(ws).slice(1).map((f) => [f.bubble_id, f.t_ms]), [['a', 1], ['b', 2], ['a', 3]]);
});

test('terrain edits and the closing message are never dropped, held back or overtaken', () => {
  const ws = fakeSocket();
  const feed = createPoseFeed(ws, () => 0);
  feed.push(pose('p', ['p'], 0, 'x'.repeat(70_000)));
  feed.push(pose('p', ['p'], 1));
  feed.push({ type: 'proving_sdf_edit', n: 1 });
  feed.push(pose('p', ['p'], 2));
  feed.push(pose('p', ['p'], 3));
  feed.push({ type: 'proving_sdf_edit', n: 2 });
  feed.push({ type: 'proving_closed' });
  assert.deepEqual(frames(ws).map((f) => f.n ?? f.t_ms ?? f.type), [0, 1, 1, 3, 2, 'proving_closed']);
});

test('wrong, repeated and missing answers neither crash nor pile up memory', () => {
  const ws = fakeSocket();
  const feed = createPoseFeed(ws, () => 0);
  for (const n of [NaN, -1, 0, 1.5, 99, Infinity, 1, 1, 1]) feed.answer(n);
  for (let i = 0; i < 5000; i++) feed.push(pose(`b${i % 40}`, [`m${i % 40}`], i, 'x'.repeat(1000)));
  assert.ok(ws.sent.join('').length < 80_000, 'a page that never answers gets one window');

  // A page that takes nothing in but answers for everything: only what Node holds counts then.
  const liar = fakeSocket();
  const lied = createPoseFeed(liar, () => 0);
  liar.takes = false;
  for (let i = 0; i < 5000; i++) {
    lied.push(pose(`b${i % 40}`, [`m${i % 40}`], i, 'x'.repeat(1000)));
    for (let n = 1; n < 200; n++) lied.answer(n);
  }
  assert.ok(liar.bufferedAmount < 80_000, `${liar.bufferedAmount} bytes held`);
  for (let i = 0; i < 2000 && !liar.terminated; i++) lied.push({ type: 'proving_sdf_edit', chunks: 'x'.repeat(10_000) });
  assert.ok(liar.terminated && liar.bufferedAmount < 4_300_000, 'edits are not dropped, so the viewer is');
});

test('a silent viewer of terrain edits is let go at about 1 MB, a slow one that still answers is kept', () => {
  /** One 10 kB edit a second that the socket does not get rid of; the page answers one mark every `answerEvery` seconds. */
  const watch = (seconds, answerEvery) => {
    let t = 0;
    const ws = fakeSocket();
    ws.takes = false;
    const feed = createPoseFeed(ws, () => t);
    let answered = 0;
    for (let s = 1; s <= seconds && !ws.terminated; s++) {
      t = s * 1000;
      feed.push({ type: 'proving_sdf_edit', chunks: 'x'.repeat(10_000) });
      if (s % answerEvery === 0) feed.answer(answered += 1);
    }
    return ws;
  };
  const silent = watch(600, Infinity);
  assert.ok(silent.terminated && silent.bufferedAmount < 1_100_000, `${silent.bufferedAmount} bytes held`);
  const slow = watch(300, 10);
  assert.ok(!slow.terminated && slow.bufferedAmount > 2_900_000);
});

test('a link that is always full is measured again without a long gap in the poses', () => {
  const { from } = run({ ms: 40_000, rate: () => 900, rtt: 170 }); // the stream is 1.2 MB/s
  for (let t = 5000; t < 40_000; t += 1000) assert.ok(from(t, t + 1000).length > 400, `${from(t, t + 1000).length} poses in second ${t / 1000}`);
  assert.ok(from(5000, 40_000).length > 0.95 * (35_000 * 900) / 1240);
});

test('a page that draws only four times a second gets all that the link can carry', () => {
  const { from } = run({ ms: 20_000, rate: () => 12_500, busy: (t) => t % 250 !== 0 });
  assert.ok(from(5000, 20_000).length > 14_800, `${from(5000, 20_000).length} of 15000`);
});

test('only a stream opened with ?marks=1 gets marks; the poses are the same', async (t) => {
  const stage = {};
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  attachPhysicsBridge(stage, bridge);
  let emit;
  bridge.registerWorker({ worker_id: 'w', arch: 'x86_64', capacity: 1, adapter: { onPose(cb) { emit = cb; }, rpc: () => ({ ok: true }) } });
  const server = http.createServer();
  const detach = attachUpgrade(server, { store: {}, stage, env: {}, bridge });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await detach(); await bridge.close(); await new Promise((resolve) => server.close(resolve)); });

  const url = `ws://127.0.0.1:${server.address().port}/ws/v3/poses/jezero`;
  const page = openPoseSocket(url, (u) => new WebSocket(u));
  const script = new WebSocket(url);
  const got = { page: [], script: [] };
  page.on('message', (d) => got.page.push(d.toString()));
  script.on('message', (d) => got.script.push(d.toString()));
  await Promise.all([page, script].map((ws) => new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); })));

  // Four windows' worth: it all arrives only because the page sends the marks back.
  const poses = () => got.page.filter((s) => !isMark(s));
  const until = async (ok) => { for (const end = Date.now() + 20_000; !ok() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 2)); };
  const sent = [];
  for (let i = 0; i < 256; i++) {
    const f = pose('b', ['m'], i, 'x'.repeat(1000));
    sent.push(JSON.stringify(f));
    emit(f);
    if (i % 16 === 15) await until(() => poses().length === sent.length);
  }
  await until(() => got.script.length === sent.length);
  assert.deepEqual(got.script, sent, 'as ever without the parameter');
  assert.deepEqual(poses(), sent);
  assert.ok(got.page.filter(isMark).length > 4);
  page.close();
  script.close();
});
