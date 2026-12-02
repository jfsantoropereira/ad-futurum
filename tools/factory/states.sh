#!/usr/bin/env bash
# Factory screenshots against a running dev server.
#   tools/factory/states.sh [outdir] [port]
set -euo pipefail
cd "$(dirname "$0")/../.."
export OUT=${1:-/tmp/adf-factory/states}
export BASE="http://127.0.0.1:${2:-4423}"
node tools/factory/check-view.mjs
node tools/factory/check-cargo.mjs
node tools/factory/check-cost.mjs
node tools/factory/cargo-live.mjs
