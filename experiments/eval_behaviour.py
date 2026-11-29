"""Behaviour world on the simulated routines (experiments/gen_behaviour.py), judged per request.

Replays events.jsonl in time order through two engines, fresh from day 1:
  engine     Identity + Behaviour + Device (the Environment world needs live home state, which
             simulated days do not have, so it is left out rather than faked)
  behaviour  the Behaviour world alone

A request (one labelled burst of packets) counts as flagged when any of its events gets a decision
other than ALLOW. Reported per anomaly kind (flagged, by which world, first reason) and for normal
requests: on test days (false alarms), and on training days after the 7-day warm-up.

    python experiments/eval_behaviour.py <dataset dir> <report.json>
(run with the engine importable: PYTHONPATH=continuous-trust-engine, or in the engine's image)
"""
import json, os, sys
from collections import Counter, defaultdict

sys.path.insert(0, "/app")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gen_behaviour import USERS
from cte.contracts import TelemetryEvent
from cte.engine import CTEngine
from cte.evidence.behavior import BehaviorEvidence
from cte.evidence.device import DeviceEvidence
from cte.evidence.identity import IdentityEvidence
from cte.event_tuple import UniversalEventTuple

WARMUP_DAYS = 7


def replay(engine, events):
    out = defaultdict(list)    # (user email, resource) -> [(ts, decision)]
    for e in events:
        d = engine.process(UniversalEventTuple.from_telemetry(TelemetryEvent(**e)))
        if d is not None:
            out[(e["user_id"], e["resource_id"])].append((e["ts"], d))
    return out


def judge(labels, decisions, emails):
    rows = []
    for l in labels:
        ds = [d for t, d in decisions[(emails[l["user"]], l["resource"])] if l["start_ts"] <= t <= l["end_ts"]]
        # A flag counts only when the world it names saw this request as anomalous itself
        # (evidence < 0.5). Otherwise it is trust left low by an EARLIER flag on the same
        # device (the trust score is a moving average), which is reported separately.
        not_allowed = [d for d in ds if d.decision != "ALLOW"]
        flagged = [d for d in not_allowed if getattr(d.evidence, d.worst_world) < 0.5]
        rows.append({**l, "events": len(ds), "flagged": bool(flagged),
                     "carry_over_only": bool(not_allowed) and not flagged,
                     "world": flagged[0].worst_world if flagged else None,
                     "reason": flagged[0].reason[:100] if flagged else None,
                     "min_behaviour": round(min((d.evidence.behavior for d in ds), default=1.0), 3)})
    return rows


def summary(rows):
    s = {}
    normal_test = [r for r in rows if r["kind"] == "normal" and r["phase"] == "test"]
    normal_train = [r for r in rows if r["kind"] == "normal" and r["phase"] == "train" and r["day"] > WARMUP_DAYS]
    for name, group in (("normal_test", normal_test), ("normal_train_after_warmup", normal_train)):
        days = len({r["day"] for r in group}) or 1
        s[name] = {"requests": len(group), "flagged": sum(r["flagged"] for r in group),
                   "flagged_share": round(sum(r["flagged"] for r in group) / max(1, len(group)), 4),
                   "flagged_per_day": round(sum(r["flagged"] for r in group) / days, 2),
                   "carry_over_only": sum(r["carry_over_only"] for r in group),
                   "by_world": dict(Counter(r["world"] for r in group if r["flagged"]))}
    kinds = defaultdict(list)
    for r in rows:
        if r["kind"] != "normal":
            kinds[r["kind"]].append(r)
    s["anomalies"] = {k: {"requests": len(v), "flagged": sum(r["flagged"] for r in v),
                          "carry_over_only": sum(r["carry_over_only"] for r in v),
                          "detected": any(r["flagged"] for r in v),
                          "worlds": dict(Counter(r["world"] for r in v if r["flagged"])),
                          "first_reason": next((r["reason"] for r in v if r["flagged"]), None),
                          "min_behaviour_evidence": min(r["min_behaviour"] for r in v)}
                      for k, v in sorted(kinds.items())}
    return s


def main(ds_dir, report_path):
    events = [json.loads(l) for l in open(f"{ds_dir}/events.jsonl")]
    labels = [json.loads(l) for l in open(f"{ds_dir}/labels.jsonl")]
    report = {"dataset": json.load(open(f"{ds_dir}/meta.json")), "runs": {}}
    engines = {
        "engine": lambda: CTEngine([IdentityEvidence(), BehaviorEvidence(min_days=WARMUP_DAYS), DeviceEvidence(min_events=60)]),
        "behaviour": lambda: CTEngine([BehaviorEvidence(min_days=WARMUP_DAYS)]),
    }
    for name, make in engines.items():
        rows = judge(labels, replay(make(), events), USERS)
        report["runs"][name] = {"summary": summary(rows), "requests": rows}
        s = report["runs"][name]["summary"]
        print(f"== {name}: normal test requests flagged {s['normal_test']['flagged']}/{s['normal_test']['requests']} "
              f"({s['normal_test']['flagged_per_day']}/day, {s['normal_test']['by_world']}); "
              f"after warm-up on training days {s['normal_train_after_warmup']['flagged']}/{s['normal_train_after_warmup']['requests']}")
        for k, v in s["anomalies"].items():
            print(f"   {k:28} {'CAUGHT' if v['detected'] else 'missed'}  {v['flagged']}/{v['requests']} requests  "
                  f"{v['worlds']}  {v['first_reason'] or ''}")
    json.dump(report, open(report_path, "w"), indent=1, default=str)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
