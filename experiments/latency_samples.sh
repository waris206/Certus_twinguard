#!/usr/bin/env bash
# Raw per-request latency samples for the latency figure: the twin answering inside its own container
# (in the home), and through the tunnel with the lock's resource held and not held. Same request as
# bench_tunnel.sh (GET /api/sensors through the client container's tunnel); every sample is kept.
# Leaves the lock held, as it started. Needs the client container (docs/RUN.md, step 5).
#
#   N=300 GAP=0.2 OUT_FILE=... bash experiments/latency_samples.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$ROOT"
. "$ROOT/experiments/lib.sh"
N="${N:-300}"; GAP="${GAP:-0.2}"   # address: READ_ADDR (experiments/lib.sh)
OUT_FILE="${OUT_FILE:-$ROOT/experiments/data/results/latency_samples.json}"; mkdir -p "$(dirname "$OUT_FILE")"
TMP="$(mktemp -d)"; HELPER=""
log() { echo "[$(date +%H:%M:%S)] $*"; }
finish() {
  standin_stop
  [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1
  log "restoring: lock held"; bash experiments/set_hold.sh on >/dev/null 2>&1; rm -rf "$TMP"
}
trap finish EXIT
trap 'exit 130' INT TERM
standin_start   # BOARD=0: keep the readings fresh (experiments/lib.sh)

# The client container is recreated by set_hold.sh, so the helper joins its network anew each time.
helper() {
  [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1
  cid=$(dc ps -q --status running client 2>/dev/null)
  [ -n "$cid" ] || { echo "no client container"; exit 1; }
  HELPER="lat-samples-$$-$RANDOM"
  docker run -d --name "$HELPER" --network "container:$cid" --entrypoint sleep curlimages/curl 86400 >/dev/null
  for _ in $(seq 1 30); do tun | grep -q '^200' && return 0; sleep 1; done
  echo "no answer through the tunnel"; exit 1
}
tun() { docker exec "$HELPER" curl -s -o /dev/null -m 6 --interface secttun -w '%{http_code} %{time_total}\n' "http://$READ_ADDR:8000/api/sensors"; }
series() { helper; for _ in $(seq 1 "$N"); do tun >> "$TMP/$1.txt"; sleep "$GAP"; done; log "$1: $(grep -c '^200' "$TMP/$1.txt")/$N answered"; }

log "in the home ($N requests)"
docker exec certus-backend-1 python -c '
import sys, time, urllib.request as u
for _ in range(int(sys.argv[1])):
    t = time.perf_counter(); u.urlopen("http://127.0.0.1:8000/api/sensors", timeout=5).read()
    print("200", time.perf_counter() - t)' "$N" > "$TMP/in_home.txt"
log "lock held"; bash experiments/set_hold.sh on | tail -2; series tunnel_held
log "lock not held"; bash experiments/set_hold.sh off | tail -2; series tunnel_notheld

python3 - "$TMP" "$OUT_FILE" <<'PY'
import json, sys
tmp, out = sys.argv[1], sys.argv[2]
res = {}
for name in ("in_home", "tunnel_held", "tunnel_notheld"):
    rows = [l.split() for l in open(f"{tmp}/{name}.txt") if l.strip()]
    ok = [round(float(t) * 1000, 3) for c, t in rows if c == "200"]
    s = sorted(ok); q = lambda p: s[min(len(s) - 1, int(p * (len(s) - 1)))]
    res[name] = {"sent": len(rows), "answered": len(ok), "median_ms": round(q(0.5), 1), "p95_ms": round(q(0.95), 1),
                 "samples_ms": ok}
    print(f"{name}: {len(ok)}/{len(rows)}  median {q(0.5):.1f}  p95 {q(0.95):.1f}")
json.dump(res, open(out, "w"), indent=1)
PY
