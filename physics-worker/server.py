"""Multi-worker headless MuJoCo 4.1 physics server for Ad Futurum V3.

Exposes three separate WebSocket endpoints (so 50 Hz ML control traffic never
shares a socket with 20 Hz WebGL pose fan-out):
  - `/worker` : Server <-> Worker JSON RPC lifecycle & 1 Hz checkpoints
  - `/ctrl`   : 50 Hz 88 B binary control uplink + 380 B binary observation downlink
  - `/pose`   : 20 Hz WebGL pose stream (`design.links[]` order in ADF Y-up)

`proving_run` (on `/worker`) runs a headless proving course (proving.py) in its own small pool,
at most `proving_concurrency` at a time, and answers `proving_result` when done; the socket
keeps serving other requests meanwhile. The pool is processes by default (ADF_PROVING_MODE=
process): proving threads would share the GIL with the bubble step threads, and two of them
push a live bubble's 50 Hz tick from ~1 ms to ~17 ms at p99. ADF_PROVING_MODE=thread keeps
them in-process.

Supports both x86_64 Linux and arm64 Apple Silicon with
platform-aware pacing (`pace_deadline`) and optional multi-process bubble shards.
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import json
import multiprocessing
import os
import queue
import secrets
import signal
import sys
import threading
import time
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

import mujoco

from bubble import PhysicsBubble, pace_deadline
from protocol import (
    CTRL_FRAME_BYTES,
    PHYSICS_DEFAULTS,
    WORKER_PROTOCOL_VERSION,
    decode_control_frame,
    detect_arch,
)

try:
    from websockets.asyncio.server import ServerConnection, serve as ws_serve
except ImportError:  # pragma: no cover - optional when running core physics tests without websockets
    ServerConnection = Any  # type: ignore[misc, assignment]
    ws_serve = None  # type: ignore[assignment]


@dataclass
class BubbleRecord:
    bubble_id: str
    site: str
    arch: str
    bubble: PhysicsBubble
    stop_event: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)
    thread: threading.Thread | None = None
    last_envelope: dict[str, Any] | None = None
    hibernated: bool = False
    pace_realtime: bool = True


MACHINE_CONTROL_TYPES = ("machine_telemetry_req", "machine_actuate", "machine_set_damping", "machine_control_program")


def _verify_replay_in_process(envelope: dict[str, Any]) -> dict[str, Any]:
    """ProcessPoolExecutor target for offloading deterministic replay verification."""
    from replay import verify_replay_envelope

    res = verify_replay_envelope(envelope, require_same_arch=True)
    return res.__dict__


class PhysicsWorkerServer:
    """Headless MuJoCo 4.1 multi-bubble worker server."""

    def __init__(
        self,
        *,
        host: str = "127.0.0.1",
        port: int = 4410,
        worker_id: str | None = None,
        token: str | None = None,
        capacity: int = 32,
        pool_size: int = 0,
        pace_realtime: bool = True,
        proving_concurrency: int | None = None,
        proving_mode: str | None = None,
    ) -> None:
        self.host = host
        self.port = int(port)
        self.arch = detect_arch()
        # Opaque id: it is shown on the unauthenticated /api/v3/bubbles, so it must not
        # carry the host name or pid.
        self.worker_id = worker_id or f"worker-{self.arch}-{secrets.token_hex(4)}"
        self.token = token if token is not None else os.environ.get("ADF_PHYSICS_TOKEN", "")
        self.capacity = max(1, int(capacity))
        self.pool_size = max(0, int(pool_size))
        self.pace_realtime = bool(pace_realtime)
        if proving_concurrency is None:
            proving_concurrency = int(os.environ.get("ADF_PROVING_CONCURRENCY", "2") or 2)
        self.proving_concurrency = max(1, int(proving_concurrency))
        mode = (proving_mode or os.environ.get("ADF_PROVING_MODE") or "process").strip().lower()
        self.proving_mode = "thread" if mode == "thread" else "process"

        self._loop: asyncio.AbstractEventLoop | None = None
        self._ws_server: Any = None
        self._executor: ProcessPoolExecutor | None = None
        self._bubbles: dict[str, BubbleRecord] = {}
        self._machine_to_bubble: dict[str, str] = {}

        # Separate client sets per socket role (never mixed!)
        self._worker_clients: set[ServerConnection] = set()
        self._ctrl_clients: dict[str, set[ServerConnection]] = {}  # machine_id -> set[ws]
        self._ctrl_all_clients: set[ServerConnection] = set()
        self._pose_clients: dict[str, set[ServerConnection]] = {}  # site or '*' -> set[ws]

        self._heartbeat_task: asyncio.Task[None] | None = None
        # Proving runs: their own pool (never the bubble step threads or the event loop),
        # capped by a semaphore so live bubbles keep their CPU.
        self._proving_pool: ThreadPoolExecutor | ProcessPoolExecutor | None = None
        self._proving_sem: asyncio.Semaphore | None = None
        self._proving_tasks: set[asyncio.Task[None]] = set()
        self._proving_lock = threading.Lock()
        self._proving_active = 0
        self.proving_peak = 0
        self.proving_runs = 0
        self._started_at_ms = int(time.time() * 1000)
        self._running = False

    def _auth_ok(self, ws: ServerConnection) -> bool:
        if not self.token:
            return True
        req = getattr(ws, "request", None)
        if req is None:
            return False
        expected = self.token.encode("utf-8")
        auth_header = req.headers.get("Authorization", "") or ""
        if auth_header.startswith("Bearer ") and hmac.compare_digest(
            auth_header[len("Bearer ") :].encode("utf-8"), expected
        ):
            return True
        parsed = urlparse(req.path)
        qs = parse_qs(parsed.query)
        if hmac.compare_digest(qs.get("token", [""])[0].encode("utf-8"), expected):
            return True
        return False

    def hello_payload(self) -> dict[str, Any]:
        return {
            "type": "worker_hello",
            "version": WORKER_PROTOCOL_VERSION,
            "worker_id": self.worker_id,
            "arch": self.arch,
            "platform": sys.platform,
            "mujoco_version": mujoco.__version__,
            "integrator": PHYSICS_DEFAULTS["integrator"],
            "capacity": self.capacity,
            "active_bubbles": len(self._bubbles),
            "endpoints": {
                "worker": "/worker",
                "ctrl": "/ctrl",
                "pose": "/pose",
            },
            "started_at_ms": self._started_at_ms,
        }

    def heartbeat_payload(self) -> dict[str, Any]:
        return {
            "type": "worker_heartbeat",
            "worker_id": self.worker_id,
            "arch": self.arch,
            "capacity": self.capacity,
            "active_bubbles": len(self._bubbles),
            "machines": len(self._machine_to_bubble),
            "ts_ms": int(time.time() * 1000),
        }

    # ------------------------------------------------------------------
    # Bubble lifecycle & 50 Hz / 250 Hz stepping loop
    # ------------------------------------------------------------------

    def _schedule_coro(self, coro: Any) -> None:
        if self._loop and self._running and not self._loop.is_closed():
            asyncio.run_coroutine_threadsafe(coro, self._loop)

    async def _broadcast_worker(self, payload: dict[str, Any]) -> None:
        if not self._worker_clients:
            return
        text = json.dumps(payload, separators=(",", ":"))
        dead: list[ServerConnection] = []
        for ws in list(self._worker_clients):
            try:
                await ws.send(text)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._worker_clients.discard(ws)

    async def _broadcast_pose(self, site: str, pose_frame: dict[str, Any]) -> None:
        targets = set(self._pose_clients.get(site, ())) | set(self._pose_clients.get("*", ()))
        if not targets:
            return
        text = json.dumps(pose_frame, separators=(",", ":"))
        dead: list[tuple[str, ServerConnection]] = []
        for ws in targets:
            try:
                await ws.send(text)
            except Exception:
                dead.append((site, ws))
        for s, ws in dead:
            self._pose_clients.get(s, set()).discard(ws)
            self._pose_clients.get("*", set()).discard(ws)

    async def _send_obs_to_ctrl_clients(self, machine_id: str, obs_bytes: bytes) -> None:
        targets = set(self._ctrl_clients.get(machine_id, ())) | set(self._ctrl_all_clients)
        if not targets:
            return
        dead: list[ServerConnection] = []
        for ws in targets:
            try:
                await ws.send(obs_bytes)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._ctrl_clients.get(machine_id, set()).discard(ws)
            self._ctrl_all_clients.discard(ws)

    def _run_bubble_loop(self, rec: BubbleRecord) -> None:
        """Per-bubble real-time 50 Hz control tick loop (5 x 250 Hz MuJoCo substeps)."""
        tick_period_s = 1.0 / PHYSICS_DEFAULTS["control_hz"]  # 0.02 s
        pose_stride = 2  # ~25 Hz -> emit every 2nd or 3rd tick for >= 20 Hz pose stream
        ckpt_stride = PHYSICS_DEFAULTS["control_hz"]  # 50 ticks = 1.0 s checkpoint
        next_deadline = time.perf_counter()

        while not rec.stop_event.is_set() and self._running:
            next_deadline += tick_period_s
            try:
                with rec.lock:
                    rec.bubble.step_control_tick()
                    tick = rec.bubble.tick
                    obs_batch: list[tuple[str, bytes]] = []
                    for m in rec.bubble.machines:
                        mid = m.spec.machine_id
                        if self._ctrl_clients.get(mid) or self._ctrl_all_clients:
                            obs_batch.append((mid, rec.bubble.get_observation_bytes(mid)))
                    pose_frame = rec.bubble.get_pose_frame() if (tick % pose_stride == 0) else None
                    ckpt_pair = rec.bubble.emit_checkpoint() if (tick % ckpt_stride == 0) else None
                    if ckpt_pair is not None:
                        rec.last_envelope = ckpt_pair[1]

                # Fan out on separate sockets (never sharing /ctrl with /pose or /worker!)
                for mid, ob in obs_batch:
                    self._schedule_coro(self._send_obs_to_ctrl_clients(mid, ob))
                if pose_frame is not None:
                    self._schedule_coro(self._broadcast_pose(rec.site, pose_frame))
                if ckpt_pair is not None:
                    receipt, envelope = ckpt_pair
                    self._schedule_coro(
                        self._broadcast_worker(
                            {
                                **receipt,
                                "replay_meta": {
                                    "terrain_patch_hash": envelope["terrain_patch_hash"],
                                    "seed": envelope["seed"],
                                    "control_log_len": len(envelope["control_log"]),
                                },
                            }
                        )
                    )
            except Exception as exc:
                self._schedule_coro(
                    self._broadcast_worker(
                        {
                            "type": "bubble_error",
                            "bubble_id": rec.bubble_id,
                            "error": str(exc),
                        }
                    )
                )
                break

            if rec.pace_realtime:
                now = time.perf_counter()
                if next_deadline < now - 0.1:
                    next_deadline = now
                pace_deadline(next_deadline)
            else:
                time.sleep(0.001)

    def open_bubble(self, msg: dict[str, Any]) -> dict[str, Any]:
        bubble_id = str(msg["bubble_id"])
        req_arch = msg.get("arch")
        if req_arch and req_arch != self.arch:
            raise ValueError(f"arch_mismatch: requested {req_arch}, worker is {self.arch}")
        if bubble_id in self._bubbles:
            existing = self._bubbles[bubble_id]
            return {
                "type": "bubble_opened",
                "bubble_id": bubble_id,
                "worker_id": self.worker_id,
                "arch": existing.arch,
                "model_hash": existing.bubble.model_hash,
                "terrain_patch_hash": existing.bubble.terrain_patch_hash,
                "initial_state_hash": existing.bubble.ckpt_initial_state_hash,
                "machines": [m.spec.machine_id for m in existing.bubble.machines],
            }
        if len(self._bubbles) >= self.capacity:
            raise RuntimeError(f"worker_capacity_exceeded ({self.capacity})")

        site = str(msg.get("site", "jezero"))
        machines_cfg = msg.get("machines") or []
        center = msg.get("center") or [0.0, 0.0]
        terrain_cfg = msg.get("terrain") or {}
        t_start_ms = int(msg.get("t_start_ms", int(time.time() * 1000)))
        seed = int(msg.get("seed", 0))

        bubble = PhysicsBubble(
            bubble_id=bubble_id,
            site=site,
            machines_cfg=machines_cfg,
            center_adf=center,
            terrain_cfg=terrain_cfg,
            t_start_ms=t_start_ms,
            seed=seed,
            arch=self.arch,
            parked=msg.get("parked") if isinstance(msg.get("parked"), list) else None,
        )
        if msg.get("snapshot"):
            bubble.restore_snapshot(msg["snapshot"])

        rec = BubbleRecord(
            bubble_id=bubble_id,
            site=site,
            arch=self.arch,
            bubble=bubble,
            pace_realtime=bool(msg.get("pace_realtime", self.pace_realtime)),
        )
        self._bubbles[bubble_id] = rec
        for m in bubble.machines:
            self._machine_to_bubble[m.spec.machine_id] = bubble_id

        rec.thread = threading.Thread(
            target=self._run_bubble_loop,
            args=(rec,),
            name=f"bubble-{bubble_id}",
            daemon=True,
        )
        rec.thread.start()

        return {
            "type": "bubble_opened",
            "bubble_id": bubble_id,
            "worker_id": self.worker_id,
            "arch": self.arch,
            "model_hash": bubble.model_hash,
            "terrain_patch_hash": bubble.terrain_patch_hash,
            "initial_state_hash": bubble.ckpt_initial_state_hash,
            "machines": [m.spec.machine_id for m in bubble.machines],
            "parked": list(bubble.parked_ids),
        }

    def _begin_hibernate(self, bubble_id: str) -> BubbleRecord | None:
        rec = self._bubbles.pop(bubble_id, None)
        if rec is not None:
            rec.stop_event.set()
        return rec

    def hibernate_bubble(self, bubble_id: str) -> dict[str, Any]:
        """Blocking hibernate; for callers outside the asyncio loop."""
        rec = self._begin_hibernate(bubble_id)
        if rec is None:
            return {"type": "bubble_hibernate", "bubble_id": bubble_id, "ok": False, "reason": "not_found"}
        if rec.thread and rec.thread.is_alive():
            rec.thread.join(timeout=2.0)
        return self._finish_hibernate(bubble_id, rec)

    async def hibernate_bubble_async(self, bubble_id: str) -> dict[str, Any]:
        """Hibernate without blocking the event loop while the step thread winds down."""
        rec = self._begin_hibernate(bubble_id)
        if rec is None:
            return {"type": "bubble_hibernate", "bubble_id": bubble_id, "ok": False, "reason": "not_found"}
        if rec.thread and rec.thread.is_alive():
            await asyncio.to_thread(rec.thread.join, 2.0)
        return self._finish_hibernate(bubble_id, rec)

    def _finish_hibernate(self, bubble_id: str, rec: BubbleRecord) -> dict[str, Any]:
        with rec.lock:
            receipt, envelope = rec.bubble.emit_checkpoint()
            snapshot = rec.bubble.capture_snapshot()
            for m in rec.bubble.machines:
                if self._machine_to_bubble.get(m.spec.machine_id) == bubble_id:
                    self._machine_to_bubble.pop(m.spec.machine_id, None)
        return {
            "type": "bubble_hibernate",
            "bubble_id": bubble_id,
            "arch": rec.arch,
            "ok": True,
            "final_checkpoint": receipt,
            "final_state_hash": receipt["final_state_hash"],
            "snapshot": snapshot,
            "replay_envelope_meta": {
                "terrain_patch_hash": envelope["terrain_patch_hash"],
                "control_log_len": len(envelope["control_log"]),
            },
        }

    # ------------------------------------------------------------------
    # Code control (Track E): telemetry, timed actuation, dampers, adf-ctrl/1 programs
    # ------------------------------------------------------------------

    def machine_control_rpc(self, mtype: str, msg: dict[str, Any]) -> dict[str, Any]:
        """One of the Wave 2 machine messages, applied under the bubble's lock between ticks."""
        mid = str(msg["machine_id"])
        bid = msg.get("bubble_id") or self._machine_to_bubble.get(mid)
        rec = self._bubbles.get(str(bid))
        if not rec or mid not in rec.bubble.machines_by_id:
            raise KeyError(f"machine {mid} not in active bubble")
        base = {"machine_id": mid, "bubble_id": rec.bubble_id, "ok": True}
        with rec.lock:
            b = rec.bubble
            if mtype == "machine_telemetry_req":
                return {"type": "machine_telemetry_res", **base, "telemetry": b.get_machine_telemetry(mid)}
            if mtype == "machine_actuate":
                res = b.set_actuate_command(mid, msg.get("cmd") or {})
                return {"type": "machine_actuate_ack", **base, "actuate": res, "control_mode": b.machines_by_id[mid].control_mode}
            if mtype == "machine_set_damping":
                applied = b.set_damping(mid, msg.get("dampers") or {})
                return {"type": "machine_set_damping_ack", **base, "applied": applied,
                        "dampers": dict(b.machines_by_id[mid].dampers)}
            action = msg.get("action")
            if action == "set":
                state = b.set_control_program(mid, msg.get("program"))
            elif action == "stop":
                state = b.stop_control_program(mid)
            else:
                raise ValueError('action: expected "set" or "stop"')
            m = b.machines_by_id[mid]
            return {"type": "machine_control_program_ack", **base, "action": action, "program": state,
                    "control_mode": m.control_mode}

    def control_mode_rpc(self, msg: dict[str, Any]) -> dict[str, Any]:
        """Handle `machine_control_mode`, optionally preserving active code control."""
        mid = str(msg["machine_id"])
        bid = msg.get("bubble_id") or self._machine_to_bubble.get(mid)
        rec = self._bubbles.get(str(bid))
        if not rec:
            raise KeyError(f"machine {mid} not in active bubble")
        with rec.lock:
            req_mode = str(msg["mode"])
            m_state = rec.bubble.machines_by_id.get(mid)
            if msg.get("preserve_code_control") and m_state is not None:
                prog_active = m_state.control_mode == "program" and m_state.program is not None and m_state.program.active
                act_active = m_state.control_mode == "manual_drive" and bool(m_state.actuate and m_state.actuate.get("active"))
                if prog_active or act_active:
                    req_mode = m_state.control_mode
                elif req_mode == "program":
                    req_mode = "stock_firmware"
                elif msg.get("speculative_mode") and req_mode == "manual_drive" and m_state.control_mode != "manual_drive":
                    req_mode = "stock_firmware"
            rec.bubble.set_control_mode(mid, req_mode)
            if "waypoint" in msg:
                rec.bubble.set_waypoint(mid, msg["waypoint"], dig=msg.get("dig"))
            if "manual" in msg and isinstance(msg["manual"], dict):
                rec.bubble.set_manual_command(mid, msg["manual"])
        return {"type": "machine_control_mode_ack", "machine_id": mid, "mode": req_mode, "ok": True}

    # ------------------------------------------------------------------
    # WebSocket route handlers
    # ------------------------------------------------------------------

    async def _handle_worker_ws(self, ws: ServerConnection) -> None:
        self._worker_clients.add(ws)
        try:
            await ws.send(json.dumps(self.hello_payload(), separators=(",", ":")))
            async for raw in ws:
                if not isinstance(raw, str):
                    continue
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    await ws.send(json.dumps({"type": "bubble_error", "error": "invalid_json"}))
                    continue

                mtype = msg.get("type")
                req_id = msg.get("req_id")
                try:
                    if mtype == "bubble_open":
                        reply = self.open_bubble(msg)
                    elif mtype == "bubble_machine_update":
                        bid = msg.get("bubble_id") or self._machine_to_bubble.get(str(msg.get("machine_id", "")))
                        rec = self._bubbles.get(str(bid))
                        if not rec:
                            raise KeyError(f"bubble not found: {bid}")
                        with rec.lock:
                            rec.bubble.apply_machine_update(msg)
                        reply = {"type": "bubble_machine_update_ack", "bubble_id": bid, "ok": True}
                    elif mtype == "bubble_voxel_edit":
                        bid = str(msg.get("bubble_id", ""))
                        rec = self._bubbles.get(bid)
                        if not rec:
                            raise KeyError(f"bubble not found: {bid}")
                        with rec.lock:
                            changed = rec.bubble.apply_voxel_edit(msg.get("edit", msg))
                        reply = {"type": "bubble_voxel_edit_ack", "bubble_id": bid, "changed": changed}
                    elif mtype == "bubble_hibernate":
                        reply = await self.hibernate_bubble_async(str(msg["bubble_id"]))
                    elif mtype == "machine_control_mode":
                        reply = self.control_mode_rpc(msg)
                    elif mtype in MACHINE_CONTROL_TYPES:
                        reply = self.machine_control_rpc(mtype, msg)
                    elif mtype == "bubble_step_once":
                        # Deterministic testing helper: force immediate checkpoint emission
                        bid = str(msg["bubble_id"])
                        rec = self._bubbles.get(bid)
                        if not rec:
                            raise KeyError(f"bubble not found: {bid}")
                        with rec.lock:
                            receipt, envelope = rec.bubble.emit_checkpoint()
                            rec.last_envelope = envelope
                        reply = receipt
                    elif mtype == "verify_replay" and self._executor is not None:
                        loop = asyncio.get_running_loop()
                        res = await loop.run_in_executor(self._executor, _verify_replay_in_process, msg["envelope"])
                        reply = {"type": "verify_replay_result", **res}
                    elif mtype == "proving_run":
                        # Answered later by its own task, so this reader goes on serving.
                        self._spawn_proving(ws, msg, req_id)
                        continue
                    elif mtype == "ping":
                        reply = self.heartbeat_payload()
                    else:
                        reply = {"type": "bubble_error", "error": f"unknown_message_type:{mtype}"}
                except Exception as exc:
                    reply = {"type": "bubble_error", "bubble_id": msg.get("bubble_id"), "error": str(exc)}

                if req_id is not None:
                    reply["req_id"] = req_id
                await ws.send(json.dumps(reply, separators=(",", ":")))
        finally:
            self._worker_clients.discard(ws)

    # ------------------------------------------------------------------
    # Headless proving runs
    # ------------------------------------------------------------------

    def _spawn_proving(self, ws: ServerConnection, msg: dict[str, Any], req_id: Any) -> None:
        task = asyncio.get_running_loop().create_task(self._proving_rpc(ws, msg, req_id))
        self._proving_tasks.add(task)
        task.add_done_callback(self._proving_tasks.discard)

    async def _proving_rpc(self, ws: ServerConnection, msg: dict[str, Any], req_id: Any) -> None:
        reply: dict[str, Any]
        try:
            if self._proving_sem is None or self._proving_pool is None:
                raise RuntimeError("worker not started")
            from proving import run_proving_request

            async with self._proving_sem:
                with self._proving_lock:
                    self._proving_active += 1
                    self.proving_peak = max(self.proving_peak, self._proving_active)
                try:
                    loop = asyncio.get_running_loop()
                    result = await loop.run_in_executor(self._proving_pool, run_proving_request, msg)
                finally:
                    with self._proving_lock:
                        self._proving_active -= 1
                        self.proving_runs += 1
            reply = {"type": "proving_result", "req_id": req_id, **result, "worker_id": self.worker_id, "arch": self.arch}
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            # Not a proving_result: the server must not store a failed proof for a worker fault.
            reply = {"type": "bubble_error", "error": f"proving_failed: {exc}"}
        if req_id is not None:
            reply["req_id"] = req_id
        try:
            await ws.send(json.dumps(reply, separators=(",", ":")))
        except Exception:
            pass

    async def _handle_ctrl_ws(self, ws: ServerConnection, machine_id: str | None) -> None:
        if machine_id:
            self._ctrl_clients.setdefault(machine_id, set()).add(ws)
        else:
            self._ctrl_all_clients.add(ws)
        try:
            async for raw in ws:
                if isinstance(raw, (bytes, bytearray)) and len(raw) == CTRL_FRAME_BYTES:
                    try:
                        frame = decode_control_frame(raw)
                    except ValueError:
                        # Bad version or non-finite values: drop the frame, keep the socket.
                        continue
                    target_mid = machine_id
                    if not target_mid:
                        continue
                    bid = self._machine_to_bubble.get(target_mid)
                    rec = self._bubbles.get(str(bid)) if bid else None
                    if rec:
                        with rec.lock:
                            rec.bubble.apply_control_frame(frame, machine_id=target_mid)
                            obs = rec.bubble.get_observation_bytes(target_mid)
                        await ws.send(obs)
                elif isinstance(raw, str):
                    try:
                        msg = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    # SECURITY (C2): Always bind to socket's authenticated machine_id;
                    # never allow client JSON to override machine_id.
                    mid = machine_id
                    if not mid:
                        continue
                    bid = self._machine_to_bubble.get(str(mid))
                    rec = self._bubbles.get(str(bid)) if bid else None
                    if rec:
                        with rec.lock:
                            if "manual" in msg and isinstance(msg["manual"], dict):
                                rec.bubble.set_manual_command(str(mid), msg["manual"])
                            elif "waypoint" in msg and isinstance(msg["waypoint"], (list, tuple)) and len(msg["waypoint"]) >= 2:
                                rec.bubble.set_waypoint(str(mid), msg["waypoint"], dig=msg.get("dig"))
        finally:
            if machine_id:
                self._ctrl_clients.get(machine_id, set()).discard(ws)
            else:
                self._ctrl_all_clients.discard(ws)

    async def _handle_pose_ws(self, ws: ServerConnection, site: str) -> None:
        self._pose_clients.setdefault(site, set()).add(ws)
        try:
            # Send immediate pose snapshot for matching bubbles
            for rec in list(self._bubbles.values()):
                if site == "*" or rec.site == site:
                    with rec.lock:
                        frame = rec.bubble.get_pose_frame()
                    await ws.send(json.dumps(frame, separators=(",", ":")))
            async for _ in ws:
                pass
        finally:
            self._pose_clients.get(site, set()).discard(ws)

    async def _route_ws(self, ws: ServerConnection) -> None:
        if not self._auth_ok(ws):
            await ws.close(code=4401, reason="unauthorized")
            return
        req = getattr(ws, "request", None)
        path = urlparse(req.path if req else "/").path.rstrip("/") or "/"
        if path == "/worker":
            await self._handle_worker_ws(ws)
        elif path == "/ctrl" or path.startswith("/ctrl/"):
            parts = [p for p in path.split("/") if p]
            # The bridge sends encodeURIComponent(machine_id); match the raw id.
            machine_id = unquote(parts[-1]) if len(parts) >= 2 else None
            await self._handle_ctrl_ws(ws, machine_id)
        elif path == "/pose" or path.startswith("/pose/"):
            parts = [p for p in path.split("/") if p]
            site = unquote(parts[1]) if len(parts) >= 2 else "*"
            await self._handle_pose_ws(ws, site)
        else:
            await ws.close(code=4404, reason="unknown_endpoint")

    async def _heartbeat_loop(self) -> None:
        while self._running:
            await asyncio.sleep(5.0)
            await self._broadcast_worker(self.heartbeat_payload())

    async def start(self) -> int:
        if ws_serve is None:
            raise RuntimeError("websockets package is required to run PhysicsWorkerServer")
        self._loop = asyncio.get_running_loop()
        self._running = True
        if self.pool_size > 1:
            self._executor = ProcessPoolExecutor(max_workers=self.pool_size)
        self._proving_sem = asyncio.Semaphore(self.proving_concurrency)
        if self.proving_mode == "thread":
            self._proving_pool = ThreadPoolExecutor(max_workers=self.proving_concurrency, thread_name_prefix="proving")
        else:
            import proving

            self._proving_pool = ProcessPoolExecutor(max_workers=self.proving_concurrency, mp_context=multiprocessing.get_context("spawn"))
            for _ in range(self.proving_concurrency):
                self._proving_pool.submit(proving.warm)  # start the processes now, not on the first run
        self._ws_server = await ws_serve(
            self._route_ws,
            self.host,
            self.port,
            compression=None,  # disable per-message deflate to keep 50 Hz p99 minimal
            max_size=16 * 1024 * 1024,  # wide 257x257 terrain + SDF bubble_open payloads exceed 1 MiB default
            max_queue=64,
        )
        # Resolve actual bound port (supports port=0 ephemeral binding in tests)
        sockets = getattr(self._ws_server, "sockets", None) or []
        if sockets:
            self.port = int(sockets[0].getsockname()[1])
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())
        return self.port

    async def stop(self) -> None:
        self._running = False
        if self._heartbeat_task:
            self._heartbeat_task.cancel()
            try:
                await self._heartbeat_task
            except asyncio.CancelledError:
                pass
        for task in list(self._proving_tasks):
            task.cancel()
        if self._proving_tasks:
            await asyncio.gather(*self._proving_tasks, return_exceptions=True)
        self._proving_tasks.clear()
        if self._proving_pool is not None:
            pool = self._proving_pool
            self._proving_pool = None
            procs = list((getattr(pool, "_processes", None) or {}).values())
            pool.shutdown(wait=False, cancel_futures=True)
            for p in procs:
                try:
                    if p.is_alive():
                        p.terminate()
                except Exception:
                    pass
            for p in procs:
                try:
                    p.join(timeout=1.5)
                    if p.is_alive():
                        p.kill()
                except Exception:
                    pass
        for bid in list(self._bubbles.keys()):
            await self.hibernate_bubble_async(bid)
        if self._ws_server is not None:
            self._ws_server.close()
            await self._ws_server.wait_closed()
            self._ws_server = None
        if self._executor is not None:
            ex = self._executor
            self._executor = None
            procs = list((getattr(ex, "_processes", None) or {}).values())
            ex.shutdown(wait=False, cancel_futures=True)
            for p in procs:
                try:
                    if p.is_alive():
                        p.terminate()
                except Exception:
                    pass
            for p in procs:
                try:
                    p.join(timeout=1.5)
                    if p.is_alive():
                        p.kill()
                except Exception:
                    pass


async def _run_cli(args: argparse.Namespace) -> None:
    srv = PhysicsWorkerServer(
        host=args.host,
        port=args.port,
        worker_id=args.worker_id,
        token=args.token,
        capacity=args.capacity,
        pool_size=args.workers,
        proving_concurrency=args.proving_concurrency,
        proving_mode=args.proving_mode,
    )
    bound_port = await srv.start()
    print(
        json.dumps(
            {
                "event": "physics_worker_started",
                "worker_id": srv.worker_id,
                "arch": srv.arch,
                "host": srv.host,
                "port": bound_port,
                "mujoco_version": mujoco.__version__,
                "endpoints": ["/worker", "/ctrl", "/pose"],
            }
        ),
        flush=True,
    )
    stop_ev = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop_ev.set)
        except (NotImplementedError, RuntimeError):
            pass
    try:
        await stop_ev.wait()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        await srv.stop()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Ad Futurum V3 Headless MuJoCo 4.1 Physics Worker")
    parser.add_argument("--host", default=os.environ.get("ADF_WORKER_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("ADF_WORKER_PORT", "4410")))
    parser.add_argument("--worker-id", default=os.environ.get("ADF_WORKER_ID"))
    parser.add_argument("--token", default=os.environ.get("ADF_PHYSICS_TOKEN", ""))
    parser.add_argument("--capacity", type=int, default=int(os.environ.get("ADF_WORKER_CAPACITY", "32")))
    parser.add_argument("--workers", type=int, default=int(os.environ.get("ADF_WORKER_POOL_SIZE", "0")))
    parser.add_argument("--proving-concurrency", type=int, default=int(os.environ.get("ADF_PROVING_CONCURRENCY", "2")))
    parser.add_argument("--proving-mode", choices=("process", "thread"), default=os.environ.get("ADF_PROVING_MODE", "process"))
    args = parser.parse_args(argv)
    try:
        asyncio.run(_run_cli(args))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
