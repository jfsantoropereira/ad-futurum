#!/usr/bin/env bash
# Launch an Apple Silicon (arm64) MuJoCo 4.1 physics worker bound to a Tailscale
# or local interface. Configure via environment variables (no hardcoded hosts/tokens).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV_DIR="${ADF_WORKER_VENV:-$SCRIPT_DIR/.venv}"
HOST="${ADF_WORKER_HOST:-127.0.0.1}"
PORT="${ADF_WORKER_PORT:-4410}"
CAPACITY="${ADF_WORKER_CAPACITY:-24}"
POOL_SIZE="${ADF_WORKER_POOL_SIZE:-4}"

if [[ ! -x "$VENV_DIR/bin/python" ]]; then
  echo "Creating Python venv at $VENV_DIR..." >&2
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip
  "$VENV_DIR/bin/pip" install -r "$SCRIPT_DIR/requirements.txt"
fi

# Prevent BLAS/OpenMP oversubscription on Apple Silicon performance cores
export OMP_NUM_THREADS=1
export OPENBLAS_NUM_THREADS=1
export VECLIB_MAXIMUM_THREADS=1

exec "$VENV_DIR/bin/python" "$SCRIPT_DIR/server.py" \
  --host "$HOST" \
  --port "$PORT" \
  --capacity "$CAPACITY" \
  --workers "$POOL_SIZE"
