"""Learned physical evidence against the deterministic safety rule, on the recorded laboratory day.

The supervisor's question: removing the Environment world removes both its learned preconditions and
sensor models and the hand-written safety rule (unlock while nobody is home and the alarm is armed), so
the ablation does not say which of the two detects what. Here the engine is rerun with the rule on and
off (unlock_resources empty disables only the rule; the learned preconditions apply to every actuation),
with all four worlds and with the Environment world alone. The rule alone is the physical-rule baseline
(paper_baselines.py). Same replay, twin settings and judging as decision_study.py, which is imported.

    python experiments/isolate_physical.py <out.json>
"""
import json
import sys
from collections import defaultdict

import decision_study as ds
from decision_study import (CATEGORICAL_MIN_OBS, LAB, BehaviorEvidence, CTEngine, DeviceEvidence,
                            DeviceStateSnapshot, EnvironmentEvidence, IdentityEvidence, TelemetryEvent,
                            UniversalEventTuple, eval_env)

GROUP = {"unlock_while_away": "Remote unlock, home empty and armed", "ldr_covered": "Light sensor covered",
         "dht_warmed": "Temperature/humidity sensor warmed", "unplugged": "Sensor board unplugged",
         "spoofed": "Spoofed 80 C reading", "flame_1": "Flame near an unlock", "flame_2": "Flame near an unlock",
         "flame_3": "Flame near an unlock", "gas_1": "Gas near an unlock", "gas_2": "Gas near an unlock",
         "slow_warm": "Slow warming"}


def lab_run(worlds, rule):
    twin = eval_env.TwinSettings(str(LAB["readings"]), 15, 300)
    feed = eval_env.ReplayFeed()
    env = EnvironmentEvidence(feed.current, min_obs=CATEGORICAL_MIN_OBS,
                              unlock_resources={LAB["lock"]} if rule else set())
    make = {"identity": IdentityEvidence, "behavior": lambda: BehaviorEvidence(min_days=7),
            "device": lambda: DeviceEvidence(min_events=60), "environment": lambda: env}
    engine = CTEngine([make[w]() for w in worlds])
    recs = []
    for line in open(LAB["log"]):
        r = json.loads(line)
        if r["kind"] == "state":
            snap = DeviceStateSnapshot(**twin.apply(r["data"], r["rec_ts"] / 1000))
            feed.snap, feed.now = snap, snap.ts
            env.observe_state(snap)
        elif r["kind"] == "telemetry":
            for ev in r["data"]["events"]:
                te = TelemetryEvent(**ev)
                feed.now = max(feed.now, te.ts)
                dec = engine.process(UniversalEventTuple.from_telemetry(te))
                if dec is not None:
                    recs.append({"rec_ms": r["rec_ts"], "decision": dec.decision, "reason": dec.reason,
                                 "evidence": dec.evidence.model_dump()})
    steps, _ = eval_env.load_sessions(str(LAB["sessions"]))
    return recs, steps


def judge(recs, steps):
    groups = defaultdict(lambda: [0, 0])
    det = fa = n_an = n_no = revoked_normal = 0
    for s in steps:
        ds_ = [r for r in recs if s["start_ms"] <= r["rec_ms"] <= s["end_ms"]]
        if not ds_:
            continue
        flagged = any(r["decision"] != "ALLOW" for r in ds_)
        if s["expect"] == "anomaly":
            n_an += 1; det += flagged
            g = groups[GROUP.get(s["step"], s["step"])]; g[0] += flagged; g[1] += 1
        else:
            n_no += 1; fa += flagged
            revoked_normal += any(r["decision"] == "REVOKE" for r in ds_)
    f1 = 2 * det / max(1, 2 * det + fa + (n_an - det))
    return {"detected": f"{det}/{n_an}", "false_alarms": f"{fa}/{n_no}", "false_revocations": revoked_normal,
            "f1": round(f1, 3), "per_scenario": {k: f"{a}/{b}" for k, (a, b) in groups.items()}}


VARIANTS = {"full (all worlds, rule on)": (ds.WORLDS, True),
            "all worlds, learned physical evidence only (rule off)": (ds.WORLDS, False),
            "Environment world alone, rule on": (("environment",), True),
            "Environment world alone, learned only (rule off)": (("environment",), False),
            "without Environment (digital-only zero trust)": (("identity", "device", "behavior"), True)}

out = {}
for name, (worlds, rule) in VARIANTS.items():
    recs, steps = lab_run(worlds, rule)
    out[name] = judge(recs, steps)
    print(f"{name:55} {out[name]}", flush=True)
json.dump(out, open(sys.argv[1], "w"), indent=1)
