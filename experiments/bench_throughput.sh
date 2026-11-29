#!/usr/bin/env bash
# Throughput through the tunnel against the same transfer inside the home, the bytes the Relay carries
# per byte of payload (QUIC, TLS and end-to-end framing), and each service's CPU and memory at idle and
# under that load. Needs the client container signed in (docs/RUN.md, step 5).
#
#   N=20 OUT_FILE=... bash experiments/bench_throughput.sh
# The payload is the 3D twin's JavaScript bundle (a resource the resident's policy allows, not held).
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$ROOT"
. "$ROOT/experiments/lib.sh"
N="${N:-20}"; VIEW=172.28.0.11
OUT_FILE="${OUT_FILE:-$ROOT/experiments/data/results/throughput.json}"; mkdir -p "$(dirname "$OUT_FILE")"
TMP="$(mktemp -d)"; HELPER=""; STATS_PID=""
finish() { [ -n "$STATS_PID" ] && kill "$STATS_PID" 2>/dev/null; [ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1; rm -rf "$TMP"; }
trap finish EXIT
asset=$(docker run --rm --network certus_sectnet curlimages/curl -s "http://$VIEW:8090/" | grep -oE 'src="/assets/[^"]+\.js"' | head -1 | cut -d'"' -f2)
[ -n "$asset" ] || { echo "no asset found on the 3D twin"; exit 1; }
cid=$(dc ps -q --status running client); relay=$(dc ps -q --status running relay)
HELPER="tp-$$"; docker run -d --name "$HELPER" --network "container:$cid" --entrypoint sleep curlimages/curl 86400 >/dev/null
relay_bytes() { docker run --rm --network "container:$relay" alpine cat /proc/net/dev | awk '/eth0/ {print $2, $10}'; }
stats() { docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' | sed 's/%//' ; }

stats > "$TMP/idle.txt"
# Inside the home: the same file straight from the 3D twin, no tunnel.
for i in $(seq 1 "$N"); do
  docker run --rm --network certus_sectnet curlimages/curl -s -o /dev/null -w '%{size_download} %{time_total}\n' "http://$VIEW:8090$asset" >> "$TMP/direct.txt"
done
# Through the tunnel, while the Relay's interface counters and each service's load are recorded.
( while :; do stats >> "$TMP/load.txt"; done ) & STATS_PID=$!
b0=$(relay_bytes)
for i in $(seq 1 "$N"); do
  docker exec "$HELPER" curl -s -o /dev/null -m 60 --interface secttun -w '%{http_code} %{size_download} %{time_total}\n' "http://$VIEW:8090$asset" >> "$TMP/tunnel.txt"
done
b1=$(relay_bytes)
kill "$STATS_PID" 2>/dev/null; STATS_PID=""

python3 - "$TMP" "$asset" "$b0" "$b1" "$OUT_FILE" <<'PY'
import json, statistics as st, sys
tmp, asset, b0, b1, out = sys.argv[1:6]
def q(xs, p):
    xs = sorted(xs); return xs[min(len(xs) - 1, int(round(p * (len(xs) - 1))))]
direct = [tuple(map(float, l.split())) for l in open(f"{tmp}/direct.txt") if l.strip()]
tun = [l.split() for l in open(f"{tmp}/tunnel.txt") if l.strip()]
ok = [(float(s), float(t)) for c, s, t in tun if c == "200"]
def mbps(rows): return [8 * s / t / 1e6 for s, t in rows]
rx0, tx0 = map(int, b0.split()); rx1, tx1 = map(int, b1.split())
payload = sum(s for s, _ in ok)
def load(path):
    per = {}
    for l in open(path):
        p = l.split()
        if len(p) < 3: continue
        name, cpu, mem = p[0].replace("certus-", "").rsplit("-1", 1)[0], float(p[1]), p[2]
        per.setdefault(name, {"cpu": [], "mem": mem})["cpu"].append(cpu); per[name]["mem"] = mem
    return {k: {"cpu_pct_median": round(st.median(v["cpu"]), 1), "cpu_pct_max": round(max(v["cpu"]), 1), "mem": v["mem"]}
            for k, v in per.items()}
res = {"asset": asset, "bytes": int(direct[0][0]) if direct else None, "n": len(tun), "ok": len(ok),
       "direct_mbps_median": round(st.median(mbps(direct)), 1), "direct_s_median": round(st.median(t for _, t in direct), 4),
       "tunnel_mbps_median": round(st.median(mbps(ok)), 1), "tunnel_mbps_p5": round(q(mbps(ok), 0.05), 1),
       "tunnel_s_median": round(st.median(t for _, t in ok), 4), "tunnel_s_p95": round(q([t for _, t in ok], 0.95), 4),
       "relay_rx_bytes": rx1 - rx0, "relay_tx_bytes": tx1 - tx0, "payload_bytes": int(payload),
       "relay_bytes_per_payload_byte": round((tx1 - tx0) / payload, 4) if payload else None,
       "idle": load(f"{tmp}/idle.txt"), "under_load": load(f"{tmp}/load.txt")}
open(out, "w").write(json.dumps(res, indent=1))
print(json.dumps({k: v for k, v in res.items() if k not in ("idle", "under_load")}, indent=1))
PY
