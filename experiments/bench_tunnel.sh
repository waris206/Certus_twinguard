#!/usr/bin/env bash
# Request latency through the tunnel, and the delay from an attack to enforcement, on the live stack.
#
# Needs a client: the native client in another terminal, or the client container
# (docs/RUN.md, step 5), whose tunnel is used through a helper container on its network. With
# the WSL client, no browser tab may be open on http://localhost:8000 or :8090 (this WSL routes those
# through the tunnel too). No sudo is used here.
#
#   N=200 GAP=0.2     requests per stage and the pause between them
#   N_OFF=N           requests with the engine stopped (with the lock held these are dropped, fail
#                     closed, and each waits for curl's 6 s timeout: use a small N_OFF)
#   OUT_FILE=...      where the summary goes (default experiments/data/results/tunnel_latency.json)
#
#   bash experiments/bench_tunnel.sh            latency: in the home, through the tunnel, and through
#                                               the tunnel with the trust engine stopped
#   bash experiments/bench_tunnel.sh --revoke   also the attack: away + remote unlocks until dropped.
#                                               This REVOKES the client; afterwards run
#                                               home and restore from experiments/lib.sh.
# Results: experiments/data/results/tunnel_latency.json
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
. "$ROOT/experiments/lib.sh"
N="${N:-200}"; GAP="${GAP:-0.2}"; N_OFF="${N_OFF:-$N}"   # addresses: LOCK_ADDR, READ_ADDR (experiments/lib.sh)
OUT_FILE="${OUT_FILE:-$ROOT/experiments/data/results/tunnel_latency.json}"; mkdir -p "$(dirname "$OUT_FILE")"
TMP="$(mktemp -d)"
ENGINE_STOPPED=0
HELPER=""
finish() {   # runs on Ctrl+C too: never leave the trust engine stopped
  standin_stop
  if [ "$ENGINE_STOPPED" = 1 ]; then echo "  starting the trust engine again"; dc start cte >/dev/null 2>&1; fi
  [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap finish EXIT
trap 'exit 130' INT TERM
standin_start   # BOARD=0: keep the readings fresh (experiments/lib.sh)
# Prints one stage's summary as soon as it is measured.
summary() {
  python3 - "$1" <<'PY'
import sys
rows = [l.split() for l in open(sys.argv[1]) if l.strip()]
ok = sorted(float(t) * 1000 for c, t in rows if c == "200")
q = lambda p: ok[min(len(ok) - 1, int(p * (len(ok) - 1)))] if ok else float("nan")
print(f"   answered {len(ok)}/{len(rows)}   median {q(0.5):.1f} ms   p95 {q(0.95):.1f} ms   p99 {q(0.99):.1f} ms")
PY
}

if ip link show secttun >/dev/null 2>&1; then
  ucurl() { curl "$@"; }
else
  cid=$(dc ps -q --status running client 2>/dev/null)
  [ -n "$cid" ] || { echo "no client: start one (docs/RUN.md, step 5)"; exit 1; }
  HELPER="bench-tunnel-$$"
  docker run -d --name "$HELPER" --network "container:$cid" --entrypoint sleep curlimages/curl 86400 >/dev/null
  ucurl() { docker exec "$HELPER" curl "$@"; }   # curl's own timing excludes docker exec
fi
tun() { ucurl -s -o /dev/null -m 6 --interface secttun -w '%{http_code} %{time_total}\n' "$@"; }
tun "http://$READ_ADDR:8000/api/sensors" | grep -q '^200' || { echo "no answer through the tunnel; check docker compose ps"; exit 1; }

echo "== 1/3 in the home: the twin answering inside its own container ($N requests)"
docker exec certus-backend-1 python -c '
import sys, time, urllib.request as u
for _ in range(int(sys.argv[1])):
    t = time.perf_counter(); u.urlopen("http://127.0.0.1:8000/api/sensors", timeout=5).read()
    print("200", time.perf_counter() - t)' "$N" > "$TMP/local.txt"
summary "$TMP/local.txt"

echo "== 2/3 through the tunnel, engine running ($N requests, ${GAP}s apart, about $((N * 2 / 5 + N / 4)) s)"
for i in $(seq 1 "$N"); do tun "http://$READ_ADDR:8000/api/sensors" >> "$TMP/tunnel.txt"; sleep "$GAP"; done
summary "$TMP/tunnel.txt"

echo "== 3/3 through the tunnel, engine stopped (it is started again afterwards, even on Ctrl+C)"
ENGINE_STOPPED=1; dc stop cte >/dev/null 2>&1
for i in $(seq 1 "$N_OFF"); do tun "http://$READ_ADDR:8000/api/sensors" >> "$TMP/tunnel_no_engine.txt"; sleep "$GAP"; done
dc start cte >/dev/null 2>&1; ENGINE_STOPPED=0
summary "$TMP/tunnel_no_engine.txt"

: > "$TMP/attack.txt"
if [ "${1:-}" = "--revoke" ]; then
  echo "== attack: nobody home and armed, then remote unlocks every 0.1 s until one is dropped"
  sleep 20   # let the restarted engine receive state snapshots again
  away >/dev/null; sleep 3
  for i in $(seq 1 100); do
    ts=$(date +%s.%N)
    r=$(ucurl -s -o /dev/null -m 3 --interface secttun -w '%{http_code} %{time_total}' -X POST \
        -H 'Content-Type: application/json' -d '{"device":"lock","action":"unlock"}' "http://$LOCK_ADDR:8000/api/command")
    echo "$ts $r" >> "$TMP/attack.txt"
    case "$r" in 200*) sleep 0.1 ;; *) break ;; esac
  done
  home >/dev/null
  echo "  the client is now revoked: restore (experiments/lib.sh)"
fi

python3 - "$TMP" "$OUT_FILE" "$N" <<'PY'
import json, statistics, sys
tmp, out, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
def series(name):
    rows = [l.split() for l in open(f"{tmp}/{name}.txt") if l.strip()]
    ok = sorted(float(t) * 1000 for c, t in rows if c == "200")
    q = lambda p: round(ok[min(len(ok) - 1, int(p * (len(ok) - 1)))], 1) if ok else None
    return {"sent": len(rows), "answered": len(ok), "median_ms": q(0.5), "p95_ms": q(0.95), "p99_ms": q(0.99),
            "mean_ms": round(statistics.fmean(ok), 1) if ok else None}
res = {"in_home": series("local"), "tunnel_engine_on": series("tunnel"), "tunnel_engine_off": series("tunnel_no_engine")}
rows = [l.split() for l in open(f"{tmp}/attack.txt") if l.strip()]
if rows:
    first = float(rows[0][0]); passed = [r for r in rows if r[1] == "200"]
    dropped = next((r for r in rows if r[1] != "200"), None)
    res["attack"] = {"unlocks_sent": len(rows), "unlocks_that_got_through": len(passed),
                     "first_dropped_after_s": round(float(dropped[0]) - first, 2) if dropped else None}
json.dump(res, open(out, "w"), indent=2)
print(json.dumps(res, indent=2))
PY
