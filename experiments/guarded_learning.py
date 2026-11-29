"""Ablation of decision-gated learning on the simulated household, in the two directions it trades:

  poison   an attacker with resident 1's phone unlocks the door at about 03:10 on EVERY test night.
           With gated learning each night stays anomalous; without it the night hour is learned from
           the attack itself, and the question is from which night the attack passes.
  change   resident 1 moves to a late shift: from the first test day the weekday return home moves for
           good from 18:30 to 01:30 (three requests), an hour never used in training. This is legitimate;
           the question is how long it keeps being flagged (the price of gating), with and without it.
           (A first version moved the 07:40 departure to 05:30; that hour was never flagged even with
           gating, the household's known early-shift blind spot, so it measured nothing.)

The household is generated exactly as gen_behaviour.py does (same routines, the same recorded lab-day
requests), with 14 learning days and 10 test days, 5 seeds. Engines: Identity, Behaviour and Device
worlds as in the paper's household; "ungated" sets every world's ungated option (CTE_UNGATED), so each
folds every observation into its baseline, flagged or not.

    python experiments/guarded_learning.py <out.json>
"""
from __future__ import annotations

import json
import random
import sys
from datetime import timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "continuous-trust-engine"))

import gen_behaviour as gb  # noqa: E402
from eval_behaviour import judge, replay  # noqa: E402
from cte.engine import CTEngine  # noqa: E402
from cte.evidence.behavior import BehaviorEvidence  # noqa: E402
from cte.evidence.device import DeviceEvidence  # noqa: E402
from cte.evidence.identity import IdentityEvidence  # noqa: E402

LOG = HERE / "data" / "engine" / "engine-20261105.jsonl"
TRAIN, TEST, SEEDS = 14, 10, [1, 2, 3, 4, 5]


def household(seed: int, scenario: str):
    """gen_behaviour.main's household, with the scenario in place of the seven one-off anomalies."""
    rng = random.Random(seed)
    bursts = gb.load_bursts(str(LOG))
    pool = {u: {r: bursts[(e, r)] for r in (gb.LOCK, gb.VIEW) if bursts.get((e, r))} for u, e in gb.USERS.items()}

    def burst_for(user, res):
        if res in pool[user]:
            return rng.choice(pool[user][res])
        donor = rng.choice(pool["resident2"][res])
        dev = rng.choice(pool[user][gb.LOCK])[0]["sender_device_id"]
        return [dict(e, user_id=gb.USERS[user], sender_device_id=dev) for e in donor]

    events, labels, tokens = [], [], {}
    for d in range(TRAIN + TEST):
        day = gb.START + timedelta(days=d)
        test = d >= TRAIN
        plan = []
        for user in gb.USERS:
            for res, hhmm, jit, p, n in gb.routine(user, day, rng):
                if rng.random() > p:
                    continue
                kind = "normal"
                if scenario == "change" and test and user == "resident1" and hhmm == "18:30":
                    hhmm, jit, kind = "01:30", 20, "changed_routine"     # late shift: home at 01:30 now
                t = gb.at(day, hhmm, jit, rng)
                for i in range(n):
                    plan.append((t + i * rng.randint(20, 60), user, res, kind))
        if scenario == "poison" and test:
            t = gb.at(day, "03:10", 5, rng)
            for i in range(3):
                plan.append((t, "resident1", gb.LOCK, "night_unlock"))
                t += rng.randint(20, 60)
        plan.sort()
        for t, user, res, kind in plan:
            tokens.setdefault((user, d), t - 5)
            b = gb.emit(burst_for(user, res), t, tokens[(user, d)])
            events.extend(b)
            labels.append({"day": d + 1, "phase": "test" if test else "train", "user": user, "resource": res,
                           "kind": kind, "note": "", "start_ts": b[0]["ts"], "end_ts": b[-1]["ts"]})
    events.sort(key=lambda e: e["ts"])
    return events, labels


def run(events, labels, ungated: bool):
    engine = CTEngine([IdentityEvidence(), BehaviorEvidence(min_days=7, ungated=ungated),
                       DeviceEvidence(min_events=60, ungated=ungated)])
    return judge(labels, replay(engine, events), gb.USERS)


def per_test_day(rows, kind):
    out = []
    for day in range(TRAIN + 1, TRAIN + TEST + 1):
        rs = [r for r in rows if r["day"] == day and r["kind"] == kind]
        if rs:
            out.append({"test_day": day - TRAIN, "requests": len(rs), "flagged": sum(r["flagged"] for r in rs)})
    return out


def main(out_path):
    report = {"train_days": TRAIN, "test_days": TEST, "seeds": SEEDS, "poison": {}, "change": {}}
    for scenario, kind in (("poison", "night_unlock"), ("change", "changed_routine")):
        for gated in (True, False):
            name = "gated" if gated else "ungated"
            seeds = []
            for s in SEEDS:
                events, labels = household(s, scenario)
                rows = run(events, labels, ungated=not gated)
                normal = [r for r in rows if r["kind"] == "normal" and r["phase"] == "test"]
                seeds.append({"seed": s, "days": per_test_day(rows, kind),
                              "normal_test_requests": len(normal),
                              "normal_test_flagged": sum(r["flagged"] for r in normal)})
                print(f"{scenario:6s} {name:7s} seed {s}: "
                      + " ".join(f"{d['flagged']}/{d['requests']}" for d in seeds[-1]["days"])
                      + f"  normal {seeds[-1]['normal_test_flagged']}/{len(normal)}", flush=True)
            report[scenario][name] = seeds
    Path(out_path).write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main(sys.argv[1])
