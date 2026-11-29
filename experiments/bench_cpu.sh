#!/usr/bin/env bash
# CPU each service spends to carry traffic through the tunnel, from the processes' own CPU times
# (docker top ... times), since docker stats reports 0% CPU under WSL2 without cgroup CPU accounting.
# Sums each container's CPU seconds before and after N downloads of the 3D twin's script bundle and
# reports CPU milliseconds per MiB delivered and CPU share over the transfer's wall time.
#   N=20 OUT_FILE=... bash experiments/bench_cpu.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$ROOT"
. "$ROOT/experiments/lib.sh"
N="${N:-20}"; VIEW=172.28.0.11
OUT_FILE="${OUT_FILE:-$ROOT/experiments/data/results/cpu.json}"; mkdir -p "$(dirname "$OUT_FILE")"
HELPER=""; trap '[ -n "$HELPER" ] && docker rm -f "$HELPER" >/dev/null 2>&1' EXIT
asset=$(docker run --rm --network certus_sectnet curlimages/curl -s "http://$VIEW:8090/" | grep -oE 'src="/assets/[^"]+\.js"' | head -1 | cut -d'"' -f2)
cid=$(dc ps -q --status running client)
HELPER="cpu-$$"; docker run -d --name "$HELPER" --network "container:$cid" --entrypoint sleep curlimages/curl 86400 >/dev/null
SERVICES="client relay connector cte backend twin3d controller"
TICK=$(getconf CLK_TCK)
cpu() {   # "service seconds" for each service: user+system time of its processes, from /proc (1/CLK_TCK s;
          # docker top's "times" has whole-second resolution, too coarse for a few seconds of transfer)
  for s in $SERVICES; do
    t=0
    for p in $(docker top "certus-$s-1" -eo pid 2>/dev/null | awk 'NR>1 {print $1}'); do
      t=$((t + $(awk '{print $14 + $15}' "/proc/$p/stat" 2>/dev/null || echo 0)))
    done
    printf '%s %s\n' "$s" "$(awk -v t="$t" -v k="$TICK" 'BEGIN {print t / k}')"
  done
}
cpu > /tmp/cpu0.txt; t0=$(date +%s.%N); bytes=0
for i in $(seq 1 "$N"); do
  b=$(docker exec "$HELPER" curl -s -o /dev/null -m 60 --interface secttun -w '%{size_download}' "http://$VIEW:8090$asset")
  bytes=$((bytes + ${b%.*}))
done
t1=$(date +%s.%N); cpu > /tmp/cpu1.txt
python3 - /tmp/cpu0.txt /tmp/cpu1.txt "$t0" "$t1" "$bytes" "$OUT_FILE" <<'PY'
import json, sys
a = dict(l.split() for l in open(sys.argv[1])); b = dict(l.split() for l in open(sys.argv[2]))
wall = float(sys.argv[4]) - float(sys.argv[3]); mib = int(sys.argv[5]) / 2**20
out = {"wall_s": round(wall, 2), "mib": round(mib, 1),
       "services": {s: {"cpu_s": round(float(b[s]) - float(a[s]), 2),
                        "cpu_ms_per_mib": round(1000 * (float(b[s]) - float(a[s])) / mib, 1),
                        "cpu_pct_of_one_core": round(100 * (float(b[s]) - float(a[s])) / wall, 1)} for s in a}}
open(sys.argv[6], "w").write(json.dumps(out, indent=1)); print(json.dumps(out, indent=1))
PY
