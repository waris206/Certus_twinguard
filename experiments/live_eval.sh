#!/usr/bin/env bash
# The live measurements of the Experimental Evaluation (enforcement and overhead), in one run on the
# testbed (secure mode, client container signed in; the sensor board is not needed: home/away publish
# signed readings as the bridge does). Leaves the lock held, as it started.
#   1 lock held:     request latency (bench_tunnel), 30 legitimate unlocks
#   2 lock not held: request latency, throughput and resources, 30 legitimate unlocks, 30 attack unlocks
#
#   OUT=experiments/data/results/<dir> bash experiments/live_eval.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$ROOT"
. "$ROOT/experiments/lib.sh"
export BOARD="${BOARD:-1}"   # BOARD=0: no ESP32; the scripts below keep readings fresh themselves
OUT="${OUT:-$ROOT/experiments/data/results/$(date +%Y-%m-%d)_live_eval}"; mkdir -p "$OUT"
log() { echo "[$(date +%H:%M:%S)] $*"; }
trap 'log "restoring: lock held"; bash experiments/set_hold.sh on >/dev/null 2>&1' EXIT

log "== 1. lock held"; bash experiments/set_hold.sh on
log "latency, held"; N=200 N_OFF=10 OUT_FILE="$OUT/latency_held.json" bash experiments/bench_tunnel.sh 2>&1 | tail -6
docker_client >/dev/null 2>&1   # the engine restart in bench_tunnel can leave the session stale
log "legitimate unlocks, held"; N=30 OUT_FILE="$OUT/legit_held.json" bash experiments/legit_trials.sh 2>&1 | tail -12

log "== 2. lock not held (asynchronous enforcement)"; bash experiments/set_hold.sh off
log "latency, not held"; N=200 N_OFF=10 OUT_FILE="$OUT/latency_notheld.json" bash experiments/bench_tunnel.sh 2>&1 | tail -6
docker_client >/dev/null 2>&1
log "throughput and resources"; N=20 OUT_FILE="$OUT/throughput.json" bash experiments/bench_throughput.sh 2>&1 | tail -16
log "legitimate unlocks, not held"; N=30 OUT_FILE="$OUT/legit_notheld.json" bash experiments/legit_trials.sh 2>&1 | tail -12
log "attack unlocks, not held"; N=30 GAP=1 BOARD=0 OUT_FILE="$OUT/attack_notheld.json" bash experiments/hold_trials.sh 2>&1 | tail -4
log "done"
