"""Summary of a matched held / not-held run (experiments/matched_trials.sh): per arm, how many attack unlocks
reached the lock (with a 95% Wilson interval), the engine's decisions, and the warm-up.

    python experiments/matched_summary.py <run dir>      writes <run dir>/summary.json
"""
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path


def wilson(k, n, z=1.96):
    if n == 0:
        return None
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0.0, c - h), 3), round(min(1.0, c + h), 3)]


def decision(text):
    m = re.search(r"\b(ALLOW|STEP_UP|REVOKE)\b", text or "")
    return m.group(1) if m else "none"


def main(run_dir):
    run = Path(run_dir)
    arms = {"on": {"blocks": [], "trials": []}, "off": {"blocks": [], "trials": []}}
    for f in sorted(run.glob("block*_hold_*.json"), key=lambda p: int(re.search(r"block(\d+)", p.name).group(1))):
        mode = f.stem.rsplit("_", 1)[1]
        block = int(re.search(r"block(\d+)", f.name).group(1))
        d = json.loads(f.read_text())
        warm = run / f"warmup_{block}.json"
        w = json.loads(warm.read_text()) if warm.exists() else {}
        arms[mode]["blocks"].append({"block": block, "trials": len(d["trials"]),
                                     "reached_lock": sum(t["reached_lock"] for t in d["trials"]),
                                     "warmup_allowed": f"{w.get('allowed', '?')}/{w.get('trials_run', '?')}"})
        arms[mode]["trials"] += d["trials"]
    out = {}
    for mode, a in arms.items():
        n, k = len(a["trials"]), sum(t["reached_lock"] for t in a["trials"])
        out["held" if mode == "on" else "not_held"] = {
            "trials": n, "reached_lock": k, "reached_lock_wilson95": wilson(k, n),
            "decisions": dict(Counter(decision(t["decision"]) for t in a["trials"])), "blocks": a["blocks"]}
    (run / "summary.json").write_text(json.dumps(out, indent=2))
    print(f"{'arm':9} {'trials':>6} {'reached the lock':>17} {'95% Wilson':>14}  decisions")
    for arm, r in out.items():
        print(f"{arm:9} {r['trials']:>6} {r['reached_lock']:>17} {str(r['reached_lock_wilson95']):>14}  {r['decisions']}")
    for arm, r in out.items():
        print(f"  {arm}: " + ", ".join(f"block {b['block']} {b['reached_lock']}/{b['trials']} (warm-up {b['warmup_allowed']})"
                                       for b in r["blocks"]))


if __name__ == "__main__":
    main(sys.argv[1])
