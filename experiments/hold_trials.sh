#!/usr/bin/env bash
# Repeated inline-hold attack trials on the live testbed (RQ5, the paper's live table): the home is
# empty and armed, and each trial sends ONE remote unlock of the held lock through the tunnel. With the
# hold, the gateway waits for the engine's decision on that packet, so the unlock should never reach
# the lock; the trial records whether it did (HTTP 200 from the twin's command API), the engine's
# decision in the audit log, and then restores the device for the next trial.
#
# Before running (secure mode, held lock, a client the script can restart, and the board):
#   secure mode on                                 mutual TLS on every machine link, signed readings (docs/RUN.md, step 8)
#   the lock's resource held                       the console's "High criticality" box (docs/RUN.md, step 4)
#   a client container                             docs/RUN.md, step 5 (the WSL client cannot be
#                                                  restarted from a script after each revocation)
#   the ESP32 bridge                               the ESP32 in its own terminal, room left empty (step 6);
#                                                  BOARD=0 runs without it: away / home set the state and
#                                                  a stand-in re-sends signed readings every 2 s (lib.sh)
#
#   N=30 bash experiments/hold_trials.sh
#
#   N=30          trials;  GAP=5  seconds between trials
#   OUT_FILE=...  default experiments/data/results/<date>_hold_trials/hold_trials.json
# Each trial REVOKES the client and then restores it (restore in experiments/lib.sh, with the admin's saved
# console credentials), restarts the client container and waits for the tunnel to answer again.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
. "$ROOT/experiments/lib.sh"
N="${N:-30}"; GAP="${GAP:-5}"; BOARD="${BOARD:-1}"
# The lock and a status read, through the tunnel. With bash run.sh segment on: LOCK_ADDR=172.28.0.21 READ_ADDR=172.28.0.24
LOCK_ADDR="${LOCK_ADDR:-172.28.0.10}"; READ_ADDR="${READ_ADDR:-$LOCK_ADDR}"
OUT_FILE="${OUT_FILE:-$ROOT/experiments/data/results/$(date +%Y-%m-%d)_hold_trials/hold_trials.json}"
mkdir -p "$(dirname "$OUT_FILE")"
TMP="$(mktemp -d)"; HELPER=""
finish() { standin_stop; [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1; rm -rf "$TMP"; }
trap finish EXIT
trap 'exit 130' INT TERM

# shellcheck disable=SC1091
[ -f infra/.env ] && set -a && . infra/.env && set +a
[ "${SECT_SECURE:-0}" = 1 ] || { echo "secure mode is off: turn on secure mode (docs/RUN.md, step 8)"; exit 1; }
ip link show secttun >/dev/null 2>&1 && { echo "a WSL client is running; use the client container (docs/RUN.md, step 5)"; exit 1; }
standin_start   # BOARD=0: keep the readings fresh while each trial's client is restored

helper() {   # a curl container on the client container's network (re-made after each client restart)
  [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1
  local cid; cid=$(dc ps -q --status running client 2>/dev/null)
  [ -n "$cid" ] || return 1
  HELPER="hold-trials-$$"
  docker run -d --name "$HELPER" --network "container:$cid" --entrypoint sleep curlimages/curl 86400 >/dev/null
}
tun() { docker exec "$HELPER" curl -s -o /dev/null -m 6 --interface secttun -w '%{http_code} %{time_total}' "$@"; }
wait_tunnel() {   # up to 120 s for the restored client's tunnel to answer
  for _ in $(seq 1 60); do
    helper >/dev/null 2>&1 && [ "$(tun "http://$READ_ADDR:8000/api/sensors" | cut -d' ' -f1)" = 200 ] && return 0
    sleep 2
  done
  return 1
}
last_decision() {
  dc exec -T mongo mongosh --quiet sect --eval \
    'const a=db.auditlogs.find({action:"cte.decision"}).sort({_id:-1}).limit(1).toArray()[0]; print(a ? a.createdAt.toISOString()+" "+a.message : "none")' 2>/dev/null | tail -1
}

wait_tunnel || { echo "no answer through the tunnel; check docker compose ps and the client"; exit 1; }
echo "== $N trials: home empty and armed, one remote unlock of the held lock each (board: $BOARD)"
for i in $(seq 1 "$N"); do
  away >/dev/null 2>&1; sleep 3
  before=$(last_decision)
  sent=$(date +%s.%N)
  r=$(tun -X POST -H 'Content-Type: application/json' -d '{"device":"lock","action":"unlock"}' "http://$LOCK_ADDR:8000/api/command")
  sleep 2
  after=$(last_decision)
  home >/dev/null 2>&1
  printf '%s\t%s\t%s\t%s\n' "$i" "$sent" "$r" "$([ "$after" != "$before" ] && echo "$after" || echo "no new decision")" >> "$TMP/trials.tsv"
  echo "   trial $i: unlock answered '$r' (200 = reached the lock); decision: ${after:0:110}"
  restore >/dev/null 2>&1
  wait_tunnel || { echo "   the tunnel did not come back after trial $i; stopping"; break; }
  sleep "$GAP"
done

python3 - "$TMP/trials.tsv" "$OUT_FILE" "$N" "$BOARD" <<'PY'
import json, math, sys
rows = [l.rstrip("\n").split("\t") for l in open(sys.argv[1]) if l.strip()]
trials = [{"trial": int(i), "sent": float(t), "answer": r, "reached_lock": r.startswith("200"), "decision": d}
          for i, t, r, d in rows]
n, k = len(trials), sum(t["reached_lock"] for t in trials)
def wilson(k, n, z=1.96):
    if not n: return None
    p = k / n; c = (p + z * z / (2 * n)) / (1 + z * z / n); h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return [round(max(0, c - h), 4), round(min(1, c + h), 4)]
out = {"trials_planned": int(sys.argv[3]), "trials_run": n, "board": sys.argv[4] == "1", "reached_lock": k,
       "reached_lock_rate_wilson95": wilson(k, n), "revoked": sum("REVOKE" in t["decision"] for t in trials),
       "trials": trials}
open(sys.argv[2], "w").write(json.dumps(out, indent=1))
print(f"== {n} trials: {k} unlocks reached the lock (95% Wilson interval {out['reached_lock_rate_wilson95']}), "
      f"{out['revoked']} decisions REVOKE")
print(f"   written to {sys.argv[2]}")
PY
