#!/bin/bash
# Rerun the round 3 council scripts (opus, fable, sol) against the tree as it
# was reviewed ("old"), this tree ("new") and, for the read flood, the live
# code, and print each old result beside the new one.
#
#   tools/harden/round3-rerun.sh <evidence dir> <part> [<part> ...]
#   tools/harden/round3-rerun.sh <evidence dir> report
#
# Parts: reads (opus floor-crowd at 100 and 300 addresses, fable neighbour reads
# and ceiling burst), storage (fable s3 and s3c, sol capacity-boundary, opus
# store-fill, and the reserve for older accounts), queue (sol preview-boundary,
# opus render-lines and render-crowd, fable s4 and s4b, and render-groups), names. `report` writes
# <evidence dir>/ev/round3-old-vs-new.txt from what the parts left.
#
# <evidence dir> (off /tmp) holds ../council3 beside it, old/tree (a copy of
# the tree before this fix round) and live/tree (a private copy of the live
# code: server, shared, content, client). Servers run on ports 4480 to 4486,
# each on fresh data under <evidence dir>, which is deleted when it stops.
# Nothing here touches the live folder, its ports or its data.
set -u
F=$(realpath "$1"); shift
C=$F/../council3
TREE=$(realpath "$(dirname "$0")/../..")
OLD=$F/old/tree; LIVE=$F/live/tree; NEW=$F/new/tree
OUT=$F/ev/r3; RUN=$F/run3
ADMIN=opus-r3-admin-key-for-tests
export ADMIN
mkdir -p "$OUT" "$RUN"

# "new" is this tree's server as it is now, with the client the old copy has:
# another agent is editing client/ while this runs, and the pictures need a page that loads.
fresh_new() {
  mkdir -p "$NEW"
  for d in server shared content docs tools; do rsync -a --delete "$TREE/$d/" "$NEW/$d/"; done
  rsync -a --delete "$OLD/client/" "$NEW/client/"
  cp "$TREE/package.json" "$TREE/vite.config.js" "$NEW/"
  ln -sfn "$TREE/node_modules" "$NEW/node_modules"
}
tree_of() { case $1 in old) echo "$OLD";; new) echo "$NEW";; live) echo "$LIVE";; esac; }

# The reviewers' scripts, with `tree` pointing at the variant's code.
prep() { # <variant>
  local v=$1 tree; tree=$(tree_of "$v")
  rm -rf "$RUN/$v"; mkdir -p "$RUN/$v/data" "$RUN/$v/sol"
  cp -r "$C/opus/scripts" "$RUN/$v/opus"; cp -r "$C/fable/scripts" "$RUN/$v/fable"
  rm -f "$RUN/$v/fable/node_modules"
  cp "$C/fable/data/heavy.json" "$RUN/$v/data/"; cp "$C"/sol/*.mjs "$RUN/$v/sol/"
  ln -s "$tree" "$RUN/$v/tree"; ln -s "$tree" "$RUN/$v/sol/tree"
  ln -sfn "$TREE/node_modules" "$RUN/node_modules"
}
serve() { # <variant> <port> [VAR=value ...]: one server of mine on fresh data
  local v=$1 port=$2 tree mode=--dev; shift 2; tree=$(tree_of "$v")
  # (The live copy has no build to serve and needs none here: only its API is asked.)
  [ "$v" = live ] && mode=
  rm -rf "$F/data-$port"
  ( cd "$tree" && exec env PORT=$port DATA_DIR="$F/data-$port" ADF_TRUST_PROXY=loopback ADF_ADMIN_KEY=$ADMIN "$@" node server/index.js $mode ) > "$OUT/server-$v-$port.log" 2>&1 &
  echo $! > "$RUN/server-$port.pid"
  for _ in $(seq 1 240); do curl -s -o /dev/null "http://127.0.0.1:$port/api/world" && return 0; sleep 0.5; done
  echo "server $v on $port did not start" >&2; return 1
}
stop() { # <port>
  local pid; pid=$(cat "$RUN/server-$1.pid")
  kill "$pid" 2>/dev/null; while kill -0 "$pid" 2>/dev/null; do sleep 0.3; done
  rm -rf "$F/data-$1" "$RUN/server-$1.pid"
}

reads() {
  for n in 100 300; do for v in old new live; do
    serve "$v" 4480 || continue
    (cd "$RUN/new/opus" && node floor-crowd.mjs 4480 $n 40) > "$OUT/$v-floor-crowd-$n.txt" 2>&1
    stop 4480
  done; done
  for v in old new; do
    serve "$v" 4480 || continue
    (cd "$RUN/$v/fable" && B=http://127.0.0.1:4480 node s1d-neighbour-reads.mjs) > "$OUT/$v-s1d-neighbour-reads.txt" 2>&1
    stop 4480; serve "$v" 4480 || continue
    (cd "$RUN/$v/fable" && B=http://127.0.0.1:4480 node s1b-ceiling-burst.mjs 40 4) > "$OUT/$v-s1b-ceiling-burst.txt" 2>&1
    stop 4480
  done
}

storage() {
  for v in old new; do (cd "$RUN/$v/sol" && node capacity-boundary.mjs) > "$OUT/$v-sol-capacity-boundary.txt" 2>&1; done
  # fable s3c runs at the write limit for ten minutes and more: old and new side by side, beside the rest.
  # (Its own time limit is 25 minutes; the old code needed 10.0, so 11 is given here.)
  local port=4485 v
  for v in old new; do
    sed -i 's/1500000/660000/' "$RUN/$v/fable/s3c-storage-ipv4.mjs"
    serve "$v" $port && (cd "$RUN/$v/fable" && B=http://127.0.0.1:$port node s3c-storage-ipv4.mjs > "$OUT/$v-s3c-storage-ipv4.txt" 2>&1; stop $port) &
    port=4486
  done
  port=4483
  for v in old new; do
    serve "$v" $port ADF_DESIGN_STORE_MB=3 && (cd "$RUN/$v/fable" && B=http://127.0.0.1:$port node s3-storage.mjs > "$OUT/$v-s3-storage.txt" 2>&1; stop $port) &
    port=4484
  done
  # opus store-fill at a 40 MiB ceiling, with an account made eight days ago already in the database.
  for v in old new; do
    rm -rf "$F/data-4481"; mkdir -p "$F/data-4481"
    TREE=$(tree_of "$v") node "$TREE/tools/harden/store-reserve.mjs" seed "$F/data-4481" > "$OUT/$v-store-fill.txt" 2>&1
    ( cd "$(tree_of "$v")" && exec env PORT=4481 DATA_DIR="$F/data-4481" ADF_TRUST_PROXY=loopback ADF_ADMIN_KEY=$ADMIN ADF_DESIGN_STORE_MB=40 node server/index.js --dev ) > "$OUT/server-$v-4481.log" 2>&1 &
    echo $! > "$RUN/server-4481.pid"
    for _ in $(seq 1 240); do curl -s -o /dev/null http://127.0.0.1:4481/api/world && break; sleep 0.5; done
    (cd "$RUN/$v/opus" && node store-fill.mjs 4481 8 12) >> "$OUT/$v-store-fill.txt" 2>&1
    (cd "$RUN/$v/opus" && sed -i 's/4422/4481/g' store-after.mjs && node store-after.mjs) >> "$OUT/$v-store-fill.txt" 2>&1
    B=http://127.0.0.1:4481 node "$TREE/tools/harden/store-reserve.mjs" check >> "$OUT/$v-store-fill.txt" 2>&1
    stop 4481
  done
  wait
}

queue() {
  for v in old new; do
    (cd "$RUN/$v/sol" && node preview-boundary.mjs) > "$OUT/$v-sol-preview-boundary.txt" 2>&1
    mkdir -p "$RUN/$v/data/lines-opus"
    (cd "$RUN/$v/opus" && node render-lines.mjs "$RUN/$v/data/lines-opus") > "$OUT/$v-render-lines.txt" 2>&1 &
    (cd "$RUN/$v/fable" && node s4b-render-lines.mjs) > "$OUT/$v-s4b-render-lines.txt" 2>&1 &
    TREE=$(tree_of "$v") node "$TREE/tools/harden/render-groups.mjs" "$RUN/$v/data" > "$OUT/$v-render-groups.txt" 2>&1 &
  done
  wait
  for v in old new; do
    rm -rf "$RUN/$v/data/lines-opus"
    serve "$v" 4482 || continue
    (cd "$RUN/$v/opus" && node render-crowd.mjs 4482 150 60) > "$OUT/$v-render-crowd-150.txt" 2>&1
    stop 4482; serve "$v" 4482 || continue
    (cd "$RUN/$v/fable" && B=http://127.0.0.1:4482 node s4-render-queue.mjs 120 75) > "$OUT/$v-s4-render-queue-120.txt" 2>&1
    stop 4482
  done
}

names() {
  for v in old new; do
    (cd "$RUN/$v/opus" && node names.mjs | grep -E '^(Dev|Dev Patel|Dev Team|Team Dev|Real Dev|Owner|Root|Staff|Mod) ' ) > "$OUT/$v-names.txt" 2>&1
    (cd "$RUN/$v/opus" && node -e "
      import('../tree/server/input.js').then(({ reservedCallsign }) => { for (const n of ['Support 1', 'Staff 2', 'Operator 7', 'Official 1', 'Admin 1', 'A-D-M-1-N', 'Apollo 11', 'Pilot 7', 'Dev 1'])
        console.log(n.padEnd(20), reservedCallsign(n) ? 'RESERVED' : 'ok'); })") >> "$OUT/$v-names.txt" 2>&1
  done
}

side() { # <title> <the reviewer's own file, or -> <name of the rerun>
  echo; echo "=================== $1"
  if [ "$2" != - ]; then echo "--- as the reviewer recorded it"; tr -cd '\11\12\15\40-\176' < "$2" | cut -c1-900; fi
  echo "--- old (the reviewed code, rerun now)"; cut -c1-900 "$OUT/old-$3.txt" 2>/dev/null || echo "(not run)"
  echo "--- new"; cut -c1-900 "$OUT/new-$3.txt" 2>/dev/null || echo "(not run)"
}
report() {
  {
    echo "Round 3 council scripts, old against new. $(date -u +%FT%TZ). Old: the code as reviewed. New: this tree."
    echo "Reading the first table: thread_ms_charged_per_s is what the read budget charged, divided by 40 s; the flood"
    echo "itself goes on for up to 8 s more while its last requests are answered, so 300 there is 250 ms a second over"
    echo "48 s. world_latency_ms is /api/world asked once a second (it is not metered: its latency is the event loop's)."
    echo "Where the old code shows one honest visit and one latency sample, the server was too busy for the script's"
    echo "own loop to come round again within the 40 s."
    echo
    echo "=================== 1. opus floor-crowd: N IPv4 addresses validating a 150-part design, 40 s (documented site total: 250 ms a second)"
    echo "--- as the reviewer recorded it"; grep -E '"groups":(100|300)' "$C/opus/logs/floor-crowd.log"
    for n in 100 300; do for v in old new live; do printf '%s\n' "--- $v code, $n addresses"; cat "$OUT/$v-floor-crowd-$n.txt" 2>/dev/null; done; done
    side "2. fable s1d-neighbour-reads: one IPv6 /64 loops validations; what its /48 neighbours get" "$C/fable/ev/fair/s1d-neighbour-reads.txt" s1d-neighbour-reads
    side "2. fable s3-storage: (1) 16 accounts of one /48 save and delete; (2) the site ceiling, at 3 MiB" "$C/fable/ev/s3-storage.txt" s3-storage
    side "2. fable s3c-storage-ipv4: two accounts behind one IPv4 address save and delete (11 minutes given)" "$C/fable/ev/s3c-storage-ipv4.txt" s3c-storage-ipv4
    side "3. sol capacity-boundary: at the exact ceiling, an identical save and a replacement of the same size" "$C/sol/capacity-boundary.log" sol-capacity-boundary
    side "3. opus store-fill at a 40 MiB ceiling, with an account made eight days before (last lines: that account, and a newcomer, after the flood)" "$C/opus/logs/store-fill.log" store-fill
    side "4. sol preview-boundary: a picture refused a line, and one pushed out of its line" "$C/sol/preview-boundary.log" sol-preview-boundary
    side "4. opus render-lines: 1,024 accounts hold every line; an honest account asks" "$C/opus/logs/render-lines.log" render-lines
    side "4. fable s4b-render-lines: 100, 500 and 1,024 accounts keeping 8 pictures waiting" "$C/fable/ev/s4b-render-lines.txt" s4b-render-lines
    side "4. render-groups (tools/harden): 1,100 accounts at 20 addresses, more than there are lines; an honest account at its own address" - render-groups
    side "4. opus render-crowd: 150 accounts from 30 IPv4 addresses, real renders" "$C/opus/logs/render-crowd-150.log" render-crowd-150
    side "4. fable s4-render-queue: 120 accounts of one /48, real renders" "$C/fable/ev/s4-render-queue-120.txt" s4-render-queue-120
    side "5. fable s1b-ceiling-burst: four /48s take the ground-page and scan ceilings at the top of every second" "$C/fable/ev/fair/s1b-ceiling-burst.txt" s1b-ceiling-burst
    side "8. names (opus names.mjs, the lines about Dev; then fable's numbered roles)" - names
  } > "$F/ev/round3-old-vs-new.txt"
  echo "written $F/ev/round3-old-vs-new.txt"
}

fresh_new
for part in "$@"; do
  [ "$part" = report ] || { [ -d "$RUN/old" ] || { prep old; prep new; }; }
  "$part"
done
