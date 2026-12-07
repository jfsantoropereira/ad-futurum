#!/bin/bash
# Rerun the round 2 council scripts (fable, opus) against a server of this tree
# and print each old result beside the new one.
#
#   tools/harden/round2-rerun.sh <evidence dir> <port>
#
# <evidence dir> holds ../council2 (the reviews) beside it, e.g.
# /srv/workspaces/personal/scratch/adf-r3-evidence/fix2 . The server must already
# be running on <port> with fresh data in <evidence dir>/data-<port>, with
# ADF_TRUST_PROXY=loopback and ADF_ADMIN_KEY=$ADMIN (default below). The two
# sign-up scripts spend the hour's places, so they want servers of their own:
# pass their ports as $SIGNUP_OPUS and $SIGNUP_FABLE to include them.
set -u
F=$(realpath "$1"); PORT=$2
C=$F/../council2
TREE=$(realpath "$(dirname "$0")/../..")
OUT=$F/ev/final; RUN=$F/run2
export B=http://127.0.0.1:$PORT ADMIN=${ADMIN:-fix2-admin-key-not-a-secret} PORT
rm -rf "$RUN"; mkdir -p "$OUT" "$RUN/data"
cp -r "$C/fable/scripts" "$RUN/fable"; cp -r "$C/opus/scripts" "$RUN/opus"
# The reviewers' scripts read these relative paths; one names its server outright.
ln -s "$TREE" "$RUN/tree"; ln -s "$F/data-$PORT" "$RUN/data/attack"
sed -i "s#http://127.0.0.1:4420#$B#" "$RUN/opus/stream-hog.mjs"
cd "$RUN"
node fable/a0-accounts.mjs > "$OUT/a0-accounts.txt" 2>&1
# The agent key the later scripts use (the reviewers' came from their upgrade rehearsal).
node -e "
const fs=require('fs');const acc=JSON.parse(fs.readFileSync('data/attack-accounts.json','utf8'));const a=acc[13];
fetch(process.env.B+'/api/auth/keys',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+a.token,'x-forwarded-for':a.ip},body:JSON.stringify({label:'agent'})})
  .then((r)=>r.json()).then((j)=>fs.writeFileSync('data/rehearsal-state.json',JSON.stringify({key:j.secret})))"
node fable/a8-ceiling.mjs > "$OUT/fable-a8-ceiling.txt" 2>&1
node fable/a9-agent-loop.mjs > "$OUT/fable-a9-agent-loop.txt" 2>&1
node fable/a5-names-mcp.mjs > "$OUT/fable-a5-names-mcp.txt" 2>&1
node fable/a2-previews.mjs 2>&1 | tr -cd '\11\12\15\40-\176' > "$OUT/fable-a2-previews.txt"
node fable/a6-drafts.mjs > "$OUT/fable-a6-drafts.txt" 2>&1
node fable/a7-streams.mjs > "$OUT/fable-a7-streams.txt" 2>&1
(cd opus && node stream-hog.mjs > "$OUT/opus-stream-hog.txt" 2>&1)
(cd opus && PREVIEWS=$F/data-$PORT/previews node agent-previews.mjs > "$OUT/opus-agent-previews.txt" 2>&1)
(cd opus && node agent-pace.mjs 10 > "$OUT/opus-agent-pace10.txt" 2>&1)
[ -n "${SIGNUP_OPUS:-}" ] && (cd opus && B=http://127.0.0.1:$SIGNUP_OPUS node signup-flood.mjs > "$OUT/opus-signup-flood.txt" 2>&1)
[ -n "${SIGNUP_FABLE:-}" ] && B=http://127.0.0.1:$SIGNUP_FABLE node fable/a3-signup.mjs > "$OUT/fable-a3-signup.txt" 2>&1

side() { # <title> <old file> <new file>
  echo; echo "=================== $1"; echo "--- round 2 (old)"; tr -cd '\11\12\15\40-\176' < "$2" | cut -c1-700
  echo "--- now (new)"; cut -c1-700 "$3"
}
{
  echo "Round 2 scripts, old against new. Server: this tree on port $PORT, $(date -u +%FT%TZ)."
  side "fable a8-ceiling: read ceilings held shut by one account / one IPv6 /56" "$C/fable/ev/a8-ceiling.txt" "$OUT/fable-a8-ceiling.txt"
  side "fable a9-agent-loop: an agent saving every 5 s" "$C/fable/ev/a9-agent-loop.txt" "$OUT/fable-a9-agent-loop.txt"
  side "opus agent-previews: back to back, then with four accounts draining renders" "$C/opus/logs/agent-previews.log" "$OUT/opus-agent-previews.txt"
  side "opus agent-pace 10: a save and a look every 10 s" "$C/opus/logs/agent-pace10.log" "$OUT/opus-agent-pace10.txt"
  side "fable a2-previews: cold renders without an account" "$C/fable/ev/a2-previews-paced.txt" "$OUT/fable-a2-previews.txt"
  side "fable a5-names-mcp: callsigns, what an agent is told, batches" "$C/fable/ev/a5-names-mcp.txt" "$OUT/fable-a5-names-mcp.txt"
  side "fable a7-streams: who can take a site's streams" "$C/fable/ev/a7-streams.txt" "$OUT/fable-a7-streams.txt"
  side "opus stream-hog: one IPv6 /48 against both sites" "$C/opus/logs/stream-hog.log" "$OUT/opus-stream-hog.txt"
  side "fable a6-drafts: private drafts and moderation (regression check; see the one-colour-digit line)" "$C/fable/ev/a6-drafts.txt" "$OUT/fable-a6-drafts.txt"
  [ -f "$OUT/opus-signup-flood.txt" ] && side "opus signup-flood: one IPv6 /48 against sign-up" "$C/opus/logs/signup-flood.log" "$OUT/opus-signup-flood.txt"
  [ -f "$OUT/fable-a3-signup.txt" ] && side "fable a3-signup: 40 addresses, a carrier address, one /48" "$C/fable/ev/a3-signup.txt" "$OUT/fable-a3-signup.txt"
} > "$F/ev/old-vs-new.txt"
echo "written $F/ev/old-vs-new.txt"
