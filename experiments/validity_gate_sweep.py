"""Sensitivity of the validity gate to its two settings: the evidence given to unknown physical state on a
lock (UNKNOWN_EVIDENCE, 0.15) and how old the occupancy observation may be (OBS_MAX_AGE_S, 30 s).

  value  0.09 and 0.25 (just outside the decision rule's step-up interval [0.10, 0.25)) and 0.10, 0.12,
         0.15, 0.20, 0.24 inside it: the scenarios of validity_gate_eval.py, and the recorded laboratory
         day (decisions compared with 0.15, one by one)
  limit  10, 30 and 60 s, on two timelines in which the board stops reporting and requests go on every 10 s
         for 2 min while the last occupancy reading ages:
           home_board_stops  resident home, alarm disarmed: when do legitimate unlocks stop being allowed
           away_board_stops  home empty and armed: what the attacker's unlocks get, and when
         and on the recorded laboratory day (its snapshots carry no observation times, so the limit cannot
         act there; checked, not assumed)

    python experiments/validity_gate_sweep.py <out.json>
"""
from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "continuous-trust-engine")]

import cte.evidence.environment as envmod  # noqa: E402
import eval_env  # noqa: E402
import validity_gate_eval as vg  # noqa: E402

VALUES = [0.09, 0.10, 0.12, 0.15, 0.20, 0.24, 0.25]
LIMITS = [10, 30, 60]
LAB_LOCK = "6ae79d234d7c8bbef59506e0"
DATA = HERE / "data"


def set_gate(value, limit):
    envmod.UNKNOWN_EVIDENCE, envmod.OBS_MAX_AGE_S, vg.OBS_MAX_AGE_S = value, float(limit), float(limit)


def lab_decisions():
    twin = eval_env.TwinSettings(str(DATA / "20261105-130154_LAB_DAY_ALL" / "readings.jsonl"), 15, 300)
    rows = eval_env.replay(str(DATA / "engine" / "engine-20261105.jsonl"), LAB_LOCK, twin)
    return [(r["decision"], r["worst"], round(r["t"], 6), r["reason"]) for r in rows]


def board_stops(home):
    """Fresh engine after the usual 10 min of normal use; then the last occupancy reading ages for 2 min."""
    feed = {"s": None}
    env = vg.EnvironmentEvidence(lambda: feed["s"], min_obs=12, unlock_resources={vg.LOCK})
    engine = vg.CTEngine([vg.IdentityEvidence(), vg.BehaviorEvidence(min_days=7),
                          vg.DeviceEvidence(min_events=60), env])
    t = vg.T0
    for _ in range(60):
        feed["s"] = vg.snap(t, True, False)
        engine.process(vg.tup(t, vg.LOCK)); engine.process(vg.tup(t + 1, vg.READ)); t += vg.STEP
    stopped, out = t, []
    for _ in range(13):                                    # ages 0, 10, ..., 120 s
        feed["s"] = vg.snap(t, home, not home, obs_ts=stopped)
        d = engine.process(vg.tup(t, vg.LOCK))
        out.append({"age_s": t - stopped, "decision": d.decision, "reason": d.reason.split(":")[0]})
        engine.process(vg.tup(t + 1, vg.READ)); t += vg.STEP
    return out


def main(out_path):
    res = {"value": {}, "limit": {}}
    set_gate(0.15, 30)
    lab_ref = lab_decisions()
    for v in VALUES:
        set_gate(v, 30)
        scen = {s: vg.run("gate", s) for s in vg.SCENARIOS}
        lab = lab_decisions()
        res["value"][str(v)] = {
            "scenarios": {s: {"unlocks": r["unlock_decisions"], "reads": r["read_decisions"], "recovery_s": r["recovery_s"]}
                          for s, r in scen.items()},
            "lab_day": {"decisions": len(lab), "differ_from_0.15": sum(a != b for a, b in zip(lab, lab_ref)),
                        "counts": dict(Counter(d[0] for d in lab))}}
    for lim in LIMITS:
        set_gate(0.15, lim)
        lab = lab_decisions()
        res["limit"][str(lim)] = {"home_board_stops": board_stops(True), "away_board_stops": board_stops(False),
                                  "lab_day_differ_from_30s": sum(a != b for a, b in zip(lab, lab_ref))}
    set_gate(0.15, 30)
    json.dump(res, open(out_path, "w"), indent=2)

    print("VALUE (limit 30 s). Unlocks ALLOW/STEP_UP/REVOKE per scenario; reads ALLOW/REVOKE; lab day vs 0.15")
    print(f"{'value':>6} | {'snapshot_loss':>14} | {'recovery':>12} | {'normal':>10} | {'stale_obs':>10} | "
          f"{'reads (loss)':>12} | lab-day decisions changed")
    for v, r in res["value"].items():
        s = r["scenarios"]
        f = lambda d: f"{d['ALLOW']}/{d['STEP_UP']}/{d['REVOKE']}"
        print(f"{v:>6} | {f(s['snapshot_loss']['unlocks']):>14} | {f(s['recovery']['unlocks']):>12} | "
              f"{f(s['normal']['unlocks']):>10} | {f(s['stale_obs']['unlocks']):>10} | "
              f"{str(s['snapshot_loss']['reads']['ALLOW']) + '/' + str(s['snapshot_loss']['reads']['REVOKE']):>12} | "
              f"{r['lab_day']['differ_from_0.15']} of {r['lab_day']['decisions']}")
    print("\nLIMIT (value 0.15). Lock decision at each age of the last occupancy reading (s), every 10 s")
    for lim, r in res["limit"].items():
        for name in ("home_board_stops", "away_board_stops"):
            seq = " ".join({"ALLOW": "A", "STEP_UP": "S", "REVOKE": "R"}[x["decision"]] for x in r[name])
            first = next((x["age_s"] for x in r[name] if x["reason"] == "physical_state_unknown"), None)
            print(f"  {lim:>3} s  {name:17} {seq}   gate first fires at age {first} s")
        print(f"         lab-day decisions changed vs 30 s: {r['lab_day_differ_from_30s']}")


if __name__ == "__main__":
    main(sys.argv[1])
