#!/usr/bin/env bash
# Legitimate remote unlocks on the live testbed: the resident is home and the alarm disarmed, and each
# trial sends ONE remote unlock of the lock through the tunnel. Counts how many are allowed and how many
# are wrongly rejected (no answer, or a non-ALLOW decision), with each answer's latency. The counterpart
# of hold_trials.sh (attacks); run with the lock held or not (experiments/set_hold.sh).
#
#   N=30 GAP=2 OUT_FILE=... bash experiments/legit_trials.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$ROOT"
. "$ROOT/experiments/lib.sh"
N="${N:-30}"; GAP="${GAP:-2}"
# The lock and a status read, through the tunnel. With bash run.sh segment on: LOCK_ADDR=172.28.0.21 READ_ADDR=172.28.0.24
LOCK_ADDR="${LOCK_ADDR:-172.28.0.10}"; READ_ADDR="${READ_ADDR:-$LOCK_ADDR}"
OUT_FILE="${OUT_FILE:-$ROOT/experiments/data/results/$(date +%Y-%m-%d)_legit_trials/legit_trials.json}"
mkdir -p "$(dirname "$OUT_FILE")"; TMP="$(mktemp -d)"; HELPER=""
finish() { standin_stop; [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1; rm -rf "$TMP"; }
trap finish EXIT
standin_start   # BOARD=0: keep the readings fresh (experiments/lib.sh)
helper() {
  [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1
  local cid; cid=$(dc ps -q --status running client 2>/dev/null); [ -n "$cid" ] || return 1
  HELPER="legit-$$"; docker run -d --name "$HELPER" --network "container:$cid" --entrypoint sleep curlimages/curl 86400 >/dev/null
}
tun() { docker exec "$HELPER" curl -s -o /dev/null -m 6 --interface secttun -w '%{http_code} %{time_total}' "$@"; }
wait_tunnel() { for _ in $(seq 1 60); do helper >/dev/null 2>&1 && [ "$(tun "http://$READ_ADDR:8000/api/sensors" | cut -d' ' -f1)" = 200 ] && return 0; sleep 2; done; return 1; }
decisions_since() {   # non-ALLOW decisions logged since $1 (ISO time); ALLOW is never logged
  dc exec -T mongo mongosh --quiet sect --eval \
    "db.auditlogs.find({action:'cte.decision', createdAt:{\$gte:new Date('$1')}}).toArray().map(a=>a.message.split(' ')[0]+' '+(a.message.split('reason=')[1]||'').slice(0,90)).join(' | ')" 2>/dev/null | tail -1
}
wait_tunnel || { echo "no answer through the tunnel"; exit 1; }
hold=$(dc exec -T mongo mongosh --quiet sect --eval 'print(db.resources.findOne({name:"front-door-lock"}).hold)' | tail -1)
echo "== $N legitimate unlocks: resident home, alarm disarmed (lock held: $hold)"
for i in $(seq 1 "$N"); do
  home >/dev/null 2>&1; sleep 3
  t0=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
  r=$(tun -X POST -H 'Content-Type: application/json' -d '{"device":"lock","action":"unlock"}' "http://$LOCK_ADDR:8000/api/command")
  sleep 2
  d=$(decisions_since "$t0")
  printf '%s\t%s\t%s\n' "$i" "$r" "${d:-none}" >> "$TMP/t.tsv"
  echo "   trial $i: '$r' decisions: ${d:-none (ALLOW)}"
  if [[ "$d" == *REVOKE* ]]; then restore >/dev/null 2>&1; fi
  wait_tunnel || { echo "   tunnel did not come back; stopping"; break; }
  sleep "$GAP"
done
python3 - "$TMP/t.tsv" "$OUT_FILE" "$N" "$hold" <<'PY'
import json, math, statistics as st, sys
rows = [l.rstrip("\n").split("\t") for l in open(sys.argv[1]) if l.strip()]
tr = [{"trial": int(i), "code": r.split()[0], "s": float(r.split()[1]), "decisions": d} for i, r, d in rows]
n = len(tr); allowed = [t for t in tr if t["code"] == "200"]
def wilson(k, n, z=1.96):
    p = k / n; c = (p + z*z/(2*n)) / (1 + z*z/n); h = z*math.sqrt(p*(1-p)/n + z*z/(4*n*n)) / (1 + z*z/n)
    return [round(max(0, c-h), 4), round(min(1, c+h), 4)]
lat = sorted(t["s"] * 1000 for t in allowed)
out = {"lock_held": sys.argv[4], "trials_planned": int(sys.argv[3]), "trials_run": n, "allowed": len(allowed),
       "wrongly_rejected": n - len(allowed), "wrongly_rejected_wilson95": wilson(n - len(allowed), n),
       "non_allow_decisions": sum(t["decisions"] != "none" for t in tr),
       "latency_ms_median": round(st.median(lat), 1) if lat else None,
       "latency_ms_p95": round(lat[min(len(lat)-1, int(round(0.95*(len(lat)-1))))], 1) if lat else None, "trials": tr}
open(sys.argv[2], "w").write(json.dumps(out, indent=1))
print(json.dumps({k: v for k, v in out.items() if k != "trials"}, indent=1))
PY
