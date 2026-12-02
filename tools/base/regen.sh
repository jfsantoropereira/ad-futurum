#!/bin/bash
# Lays both Season 0 bases out again and makes the terrain follow, in the order that keeps the
# site file, the terrain's worked ground and the placements' heights together.
#   tools/base/regen.sh          the whole of it (layout2 takes about a minute a site)
#   tools/base/regen.sh works    from the works programme on (after a change to works2.mjs only)
# Working files, maps and summaries go to $ADF_BASE_OUT (default /tmp/adf-r2/base5/plan), which
# must hold fleet-<site>.json (tools/content/fleet.mjs writes them when the manifest changes).
# Each step writes its whole output to a log in $ADF_BASE_OUT and the script stops at the first step
# that fails, saying which (pipefail: a step piped into tail no longer hides its own failure, and a
# map step no longer ends the run after the first map).
# Afterwards a dev server wants ADF_TERRAIN_REBASE=reset: the terrain's version follows the layout.
set -euo pipefail
cd "$(dirname "$0")/../.."
export ADF_BASE_OUT=${ADF_BASE_OUT:-/tmp/adf-r2/base5/plan}
mkdir -p "$ADF_BASE_OUT"
step() {   # step <name> <command...>: run it, log to $ADF_BASE_OUT/<name>.log, show its last lines
  local name=$1; shift
  if ! "$@" > "$ADF_BASE_OUT/$name.log" 2>&1; then
    echo "regen: step $name failed; its log, $ADF_BASE_OUT/$name.log, ends:" >&2
    tail -20 "$ADF_BASE_OUT/$name.log" >&2
    exit 1
  fi
  tail -${TAIL:-4} "$ADF_BASE_OUT/$name.log" | cut -c1-400
}
if [ "${1:-}" != "works" ]; then
  node tools/base/layout2.mjs jezero > "$ADF_BASE_OUT/layout2-jezero.log" 2>&1 &
  A=$!
  node tools/base/layout2.mjs korolev > "$ADF_BASE_OUT/layout2-korolev.log" 2>&1 &
  B=$!
  ok=1
  wait $A || { echo "regen: layout2 jezero failed" >&2; ok=0; }
  wait $B || { echo "regen: layout2 korolev failed" >&2; ok=0; }
  cut -c1-400 "$ADF_BASE_OUT"/layout2-*.log
  [ $ok = 1 ] || exit 1
fi
step works2 node tools/base/works2.mjs
step terrain-layout node tools/mars/layout.mjs
step heights node tools/base/heights.mjs
# The machines' programs, from the layout and the ground just written (it changes no ground:
# the terrain reads only works from the site file, and the second layout.mjs run records the file as it now is).
step programs node tools/base/programs.mjs
step terrain-layout-2 node tools/mars/layout.mjs
# The maps: one site at a time, each its own step.
TAIL=2 step maps-jezero node tools/base/render2.mjs jezero
TAIL=2 step maps-korolev node tools/base/render2.mjs korolev
step check node tools/content/check-v2.mjs --quiet
echo "regen: done; maps and logs in $ADF_BASE_OUT"
