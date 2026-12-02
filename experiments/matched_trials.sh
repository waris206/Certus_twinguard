#!/usr/bin/env bash
# Held against not-held enforcement under identical conditions: only the lock's hold changes.
# Blocks in ABBA order (on off off on on off off on by default); before every block the trust engine
# restarts and gets the same warm-up (legitimate unlocks, resident home), then the same attack trials
# (experiments/hold_trials.sh: home empty and armed, one remote unlock per trial, then restore).
# Same sensor source in both arms: BOARD=0 (signed stand-in readings, ESP32 bridge stopped) or BOARD=1.
#
#   bash experiments/matched_trials.sh            8 blocks x N=8 attack trials = 32 held, 32 not held
#   ORDER="on off" N=1 WARM=1 bash experiments/matched_trials.sh      quick check
#
# Needs secure mode and a client container (docs/RUN.md, steps 5 and 8). Ends with the hold on.
# Results: experiments/data/results/<date>_matched/ and its summary.json (experiments/matched_summary.py)
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
. "$ROOT/experiments/lib.sh"
ORDER="${ORDER:-on off off on on off off on}"; N="${N:-8}"; WARM="${WARM:-5}"; GAP="${GAP:-5}"
export BOARD="${BOARD:-0}"
OUT="${OUT:-$ROOT/experiments/data/results/$(date +%F)_matched}"; mkdir -p "$OUT"
trap 'bash experiments/set_hold.sh on >/dev/null 2>&1' EXIT
echo "order: $ORDER   attack trials per block: $N   warm-up: $WARM   gap: ${GAP}s   board: $BOARD   lock: $LOCK_ADDR ($LOCK_RES)"
i=0
for mode in $ORDER; do
  i=$((i + 1))
  echo "== block $i: hold $mode ($(date +%T))"
  dc restart cte >/dev/null 2>&1; sleep 20              # the same fresh engine before every block
  bash experiments/set_hold.sh "$mode" | tail -1         # also reconnects gateway and client
  N=$WARM GAP=2 OUT_FILE="$OUT/warmup_$i.json" bash experiments/legit_trials.sh >/dev/null 2>&1
  N=$N GAP=$GAP OUT_FILE="$OUT/block${i}_hold_$mode.json" bash experiments/hold_trials.sh 2>&1 | grep "trial "
done
python3 experiments/matched_summary.py "$OUT"
