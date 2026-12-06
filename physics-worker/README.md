# Ad Futurum V3 Headless MuJoCo 4.1 Physics Worker

Headless multi-worker Mars physics bubble engine supporting both **Linux `x86_64`** and **Apple Silicon macOS `arm64`** workers over WebSockets.

## Key Properties

- **Engine:** MuJoCo 4.1 (`mujoco-core==4.1.0`), `<compiler angle="radian">`, `<option integrator="implicitfast" timestep="0.004"/>`, Mars gravity `g = -3.721 m/s²`.
- **Rates:** `250 Hz` physics (`5` substeps per `50 Hz` control tick), `20 Hz` WebGL pose stream, `20 Hz` 32-ray lidar (vectorized heightmap marching + non-terrain `mj_ray`), `1 Hz` authoritative checkpoints.
- **Separate Sockets:**
  - `/worker` — JSON RPC lifecycle (`worker_hello`, `worker_heartbeat`, `bubble_open`, `bubble_opened`, `bubble_machine_update`, `bubble_voxel_edit`, `bubble_checkpoint`, `bubble_hibernate`)
  - `/ctrl` — `50 Hz` 88-byte binary control uplink + 380-byte binary observation downlink
  - `/pose` — `20 Hz` WebGL link pose stream in ADF Y-up coordinates (`design.links[]` order)
- **Exact Energy Accounting (H2, H4):** Actuator-space force/power capping (`|tau| <= max_effort`, `|tau * v| <= power_w`), implicit velocity-gain correction (`tau_eff = tau_act - kv * (v_next - v_prev)` when unclamped), float64 cumulative joules inside hashed bubble state, and zero-drift `telescopingDelta_mJ` checkpoints.
- **Arch-Pinned Determinism:** Every bubble records `arch` (`x86_64` or `arm64`), `model_hash`, `terrain_patch_hash`, `initial_state_hash`, `final_state_hash`, and `control_log`. Replay verification (`replay.py`) verifies bit-identical reruns on the same CPU architecture.
- **macOS Pacing:** On `darwin`, `pace_deadline()` uses hybrid sleep-then-spinwait (sleeping until 8 ms before deadline and spinning the final 8 ms window) to eliminate macOS timer coalescing oversleep.

## Setup (Linux `x86_64`)

```bash
python3 -m venv .venv
.venv/bin/pip install -r physics-worker/requirements.txt
ADF_PHYSICS_TOKEN=your-shared-secret \
  .venv/bin/python physics-worker/server.py --host 127.0.0.1 --port 4410 --capacity 48
```

## Setup (Apple Silicon `arm64` over Tailscale)

Bind the worker to your Tailscale IPv4 address (never expose unauthenticated to public interfaces):

```bash
chmod +x physics-worker/run-mac-mini.sh
ADF_PHYSICS_TOKEN=your-shared-secret \
ADF_WORKER_HOST="$(tailscale ip -4)" \
ADF_WORKER_PORT=4410 \
  ./physics-worker/run-mac-mini.sh
```

## Connecting Workers to the Node Server

Configure the Node server via environment variables:

```bash
export ADF_PHYSICS_TOKEN="your-shared-secret"
export ADF_PHYSICS_WORKERS="ws://127.0.0.1:4410/worker,ws://<tailscale-arm64-ip>:4410/worker"
```

## Running Tests & Replay Verification

```bash
# Unit & physics invariant suite (runs on both x86_64 and arm64)
.venv/bin/python physics-worker/test_worker.py

# Verify a saved replay envelope JSON
.venv/bin/python physics-worker/replay.py path/to/envelope.json
```
