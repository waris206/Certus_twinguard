"""How much the decision rule's settings matter, what each world contributes, and what the engine
costs a resident: on the simulated household (5 seeds) and the recorded laboratory day.

  sweep     one setting at a time around the deployed values: theta_a (allow line), theta_s
            (step-up line), tau_r and tau_s (single-world revoke and step-up lines), lambda (the
            trust score's memory) and T0 (a new device's starting trust)
  fusion    the equal-weight mean against the minimum, the maximum and weights learned from labels
            (logistic regression, leave one seed out, so no household is scored with weights fitted
            on it); and the decision rule without its single-world override, and without fusion
  ablation  the engine rerun without each world in turn
  cost      what residents see on normal days: step-ups and revocations per user per day

Settings change only how the worlds' evidence becomes a decision, never what a world learns (a
world gates on its own evidence), so the sweep and fusion recompute decisions from the recorded
evidence of one run; the recomputation with the deployed settings is checked to reproduce the
engine's own decisions exactly. Removing a world can change what the others learn (a release
needs no other world objecting), so the ablation reruns the engine.

Judging is the paper's: a household request counts as flagged when one of its events is not
allowed and the world that decided it saw that event as anomalous (evidence below 0.5); a
laboratory step counts as flagged when any of its events is not allowed.

    python experiments/decision_study.py <out.json>
"""
from __future__ import annotations

import json
import sys
import time
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "continuous-trust-engine"))

import numpy as np  # noqa: E402

import eval_env  # noqa: E402
from cte.contracts import DeviceStateSnapshot, TelemetryEvent  # noqa: E402
from cte.engine import CTEngine  # noqa: E402
from cte.event_tuple import UniversalEventTuple  # noqa: E402
from cte.evidence.behavior import BehaviorEvidence  # noqa: E402
from cte.evidence.device import DeviceEvidence  # noqa: E402
from cte.evidence.environment import CATEGORICAL_MIN_OBS, EnvironmentEvidence  # noqa: E402
from cte.evidence.identity import IdentityEvidence  # noqa: E402
from gen_behaviour import USERS  # noqa: E402

DATA = HERE / "data"
SEEDS = [1, 2, 3, 4, 5]
LAB = dict(log=DATA / "engine" / "engine-20261105.jsonl", sessions=DATA / "sessions",
           readings=DATA / "20261105-130154_LAB_DAY_ALL" / "readings.jsonl", lock="6ae79d234d7c8bbef59506e0")
WARMUP_DAYS = 7
DEPLOYED = dict(theta_a=0.75, theta_s=0.40, tau_r=0.10, tau_s=0.25, lam=0.7, prior=0.85)
WORLDS = ("identity", "device", "behavior", "environment")


# ---------- one run of the engine, recording every decision with its evidence ----------

def household_run(seed, worlds=("identity", "behavior", "device")):
    d = DATA / "behaviour" / f"seed{seed}"
    events = [json.loads(l) for l in open(d / "events.jsonl")]
    labels = [json.loads(l) for l in open(d / "labels.jsonl")]
    make = {"identity": IdentityEvidence, "behavior": lambda: BehaviorEvidence(min_days=WARMUP_DAYS),
            "device": lambda: DeviceEvidence(min_events=60)}
    engine = CTEngine([make[w]() for w in worlds])
    recs = []
    for e in events:
        dec = engine.process(UniversalEventTuple.from_telemetry(TelemetryEvent(**e)))
        if dec is not None:
            recs.append({"ts": e["ts"], "device": e["sender_device_id"], "user": e["user_id"],
                         "resource": e["resource_id"], "decision": dec.decision,
                         "evidence": dec.evidence.model_dump()})
    return {"records": recs, "labels": labels, "worlds": tuple(worlds)}


def lab_run(worlds=WORLDS):
    """eval_env.replay with a chosen set of worlds (same twin settings as the paper: 15 s, 300 s)."""
    twin = eval_env.TwinSettings(str(LAB["readings"]), 15, 300)
    feed = eval_env.ReplayFeed()
    env = EnvironmentEvidence(feed.current, min_obs=CATEGORICAL_MIN_OBS, unlock_resources={LAB["lock"]})
    make = {"identity": IdentityEvidence, "behavior": lambda: BehaviorEvidence(min_days=7),
            "device": lambda: DeviceEvidence(min_events=60), "environment": lambda: env}
    engine = CTEngine([make[w]() for w in worlds])
    recs = []
    for line in open(LAB["log"]):
        r = json.loads(line)
        if r["kind"] == "state":
            snap = DeviceStateSnapshot(**twin.apply(r["data"], r["rec_ts"] / 1000))
            feed.snap, feed.now = snap, snap.ts
            if "environment" in worlds:
                env.observe_state(snap)
        elif r["kind"] == "telemetry":
            for ev in r["data"]["events"]:
                te = TelemetryEvent(**ev)
                feed.now = max(feed.now, te.ts)
                dec = engine.process(UniversalEventTuple.from_telemetry(te))
                if dec is not None:
                    recs.append({"rec_ms": r["rec_ts"], "ts": te.ts, "device": te.sender_device_id,
                                 "user": te.user_id, "resource": te.resource_id, "decision": dec.decision,
                                 "evidence": dec.evidence.model_dump()})
    steps, _ = eval_env.load_sessions(str(LAB["sessions"]))
    return {"records": recs, "steps": steps, "worlds": tuple(worlds)}


# ---------- the decision rule, recomputed from recorded evidence ----------

def fuse(ev, worlds, how, weights=None):
    vals = [ev[w] for w in worlds]
    if how == "mean":
        return sum(vals) / len(vals)
    if how == "min":
        return min(vals)
    if how == "max":
        return max(vals)
    if how == "weighted":
        return sum(weights[w] * ev[w] for w in worlds) / sum(weights[w] for w in worlds)
    raise ValueError(how)


def decide(records, worlds, theta_a, theta_s, tau_r, tau_s, lam, prior, how="mean", weights=None,
           override=True, fused=True):
    """-> [(decision, worst world)] for each record, in order (trust per device, as the engine)."""
    prev, out = {}, []
    for r in records:
        ev = r["evidence"]
        t = lam * prev.get(r["device"], prior) + (1 - lam) * fuse(ev, worlds, how, weights)
        prev[r["device"]] = t
        worst = min(worlds, key=lambda w: ev[w])
        if not fused:
            d = "ALLOW"
        elif t > theta_a:
            d = "ALLOW"
        elif t > theta_s:
            d = "STEP_UP"
        else:
            d = "REVOKE"
        if override:
            if ev[worst] < tau_r:
                d = "REVOKE"
            elif ev[worst] < tau_s and d == "ALLOW":
                d = "STEP_UP"
        out.append((d, worst))
    return out


# ---------- judging ----------

def judge_household(run, decisions):
    emails = USERS
    by_key = defaultdict(list)
    for r, (d, worst) in zip(run["records"], decisions):
        by_key[(r["user"], r["resource"])].append((r["ts"], d, r["evidence"][worst]))
    rows = []
    for l in run["labels"]:
        ds = [(d, e) for t, d, e in by_key[(emails[l["user"]], l["resource"])] if l["start_ts"] <= t <= l["end_ts"]]
        flagged = [d for d, e in ds if d != "ALLOW" and e < 0.5]
        rows.append({"kind": l["kind"], "phase": l["phase"], "day": l["day"], "user": l["user"],
                     "flagged": bool(flagged), "revoked": "REVOKE" in flagged, "events": len(ds)})
    return rows


def household_metrics(rows_by_seed):
    an = [r for rows in rows_by_seed for r in rows if r["kind"] != "normal"]
    no = [r for rows in rows_by_seed for r in rows if r["kind"] == "normal" and r["phase"] == "test"]
    caught = sum(any(r["flagged"] for r in rows if r["kind"] == k) for rows in rows_by_seed
                 for k in sorted({r["kind"] for r in rows if r["kind"] != "normal"}))
    kinds = sum(len({r["kind"] for r in rows if r["kind"] != "normal"}) for rows in rows_by_seed)
    return {"recall": round(sum(r["flagged"] for r in an) / max(1, len(an)), 4),
            "fpr": round(sum(r["flagged"] for r in no) / max(1, len(no)), 4),
            "caught": f"{caught}/{kinds}", "caught_n": caught}


def judge_lab(run, decisions):
    rows = []
    recs = run["records"]
    for s in run["steps"]:
        ds = [d for r, (d, _) in zip(recs, decisions) if s["start_ms"] <= r["rec_ms"] <= s["end_ms"]]
        if ds:
            rows.append({"expect": s["expect"], "flagged": any(d != "ALLOW" for d in ds)})
    return rows


def lab_metrics(rows):
    an = [r for r in rows if r["expect"] == "anomaly"]
    no = [r for r in rows if r["expect"] == "normal"]
    return {"detected": f"{sum(r['flagged'] for r in an)}/{len(an)}", "detected_n": sum(r["flagged"] for r in an),
            "false_alarms": f"{sum(r['flagged'] for r in no)}/{len(no)}", "false_alarms_n": sum(r["flagged"] for r in no)}


# ---------- what a resident sees ----------

def resident_cost(runs, decisions_by_seed):
    """Per seed and user, on test days: requests to normal resources challenged (step-up) or revoked."""
    per_user_day, revokes = [], []
    for run, decisions in zip(runs, decisions_by_seed):
        rows = judge_household(run, decisions)
        normal = [r for r in rows if r["kind"] == "normal" and r["phase"] == "test"]
        days = sorted({r["day"] for r in normal})
        users = sorted({r["user"] for r in normal})
        for u in users:
            for dday in days:
                mine = [r for r in normal if r["user"] == u and r["day"] == dday]
                per_user_day.append(sum(r["flagged"] for r in mine))
                revokes.append(sum(r["revoked"] for r in mine))
    a, b = np.array(per_user_day), np.array(revokes)
    return {"user_days": len(a), "challenges_per_user_day_mean": round(float(a.mean()), 3),
            "challenges_per_user_day_p90": float(np.percentile(a, 90)), "user_days_with_none": round(float((a == 0).mean()), 3),
            "revocations_per_user_day_mean": round(float(b.mean()), 3), "user_days_with_a_revocation": int((b > 0).sum())}


# ---------- learned weights ----------

def request_features(run):
    """Per labelled test request: the lowest evidence of each world over its events, and its label."""
    emails = USERS
    by_key = defaultdict(list)
    for r in run["records"]:
        by_key[(r["user"], r["resource"])].append(r)
    X, y = [], []
    for l in run["labels"]:
        if l["phase"] != "test":
            continue
        ev = [r["evidence"] for r in by_key[(emails[l["user"]], l["resource"])] if l["start_ts"] <= r["ts"] <= l["end_ts"]]
        if ev:
            X.append([min(e[w] for e in ev) for w in run["worlds"]])
            y.append(int(l["kind"] != "normal"))
    return np.array(X), np.array(y)


def learned_weights(train_runs, worlds):
    from sklearn.linear_model import LogisticRegression
    X = np.vstack([request_features(r)[0] for r in train_runs])
    y = np.concatenate([request_features(r)[1] for r in train_runs])
    coef = LogisticRegression(max_iter=1000).fit(X, y).coef_[0]
    # low evidence predicts an anomaly, so a world's weight is how strongly its evidence counts against
    w = np.clip(-coef, 0, None)
    w = w / w.sum() if w.sum() > 0 else np.ones(len(worlds)) / len(worlds)
    return {k: float(v) + 1e-9 for k, v in zip(worlds, w)}


# ---------- main ----------

def main(out_path):
    started = time.time()
    report = {"deployed": DEPLOYED}

    hh = [household_run(s) for s in SEEDS]
    lab = lab_run()
    hw, lw = hh[0]["worlds"], lab["worlds"]

    # the recomputation must reproduce the engine
    for run, worlds in [(r, hw) for r in hh] + [(lab, lw)]:
        mine = [d for d, _ in decide(run["records"], worlds, **DEPLOYED)]
        assert mine == [r["decision"] for r in run["records"]], "recomputed decisions differ from the engine's"
    report["check"] = "recomputed decisions with the deployed settings equal the engine's, event for event"

    def evaluate(**kw):
        cfg = {**DEPLOYED, **{k: v for k, v in kw.items() if k in DEPLOYED}}
        extra = {k: v for k, v in kw.items() if k not in DEPLOYED}
        dh = [decide(r["records"], hw, **cfg, **extra) for r in hh]
        h = household_metrics([judge_household(r, d) for r, d in zip(hh, dh)])
        extra_lab = {k: v for k, v in extra.items() if k != "weights"}
        if extra.get("how") == "weighted":
            extra_lab = {**extra_lab, "how": "mean"}   # weights are fitted on households only
        l = lab_metrics(judge_lab(lab, decide(lab["records"], lw, **cfg, **extra_lab)))
        return {"household": h, "lab": l, "cost": resident_cost(hh, dh)}

    report["deployed_result"] = evaluate()

    grid = {"theta_a": [0.65, 0.70, 0.75, 0.80, 0.85], "theta_s": [0.30, 0.35, 0.40, 0.45, 0.50],
            "tau_r": [0.05, 0.10, 0.15, 0.20], "tau_s": [0.15, 0.20, 0.25, 0.30, 0.35],
            "lam": [0.0, 0.3, 0.5, 0.7, 0.8, 0.9], "prior": [0.75, 0.85, 0.95]}
    report["sweep"] = {k: [{"value": v, **evaluate(**{k: v})} for v in vals] for k, vals in grid.items()}

    fusion = {name: evaluate(how=name) for name in ("mean", "min", "max")}
    fusion["no_override"] = evaluate(override=False)
    fusion["override_only"] = evaluate(fused=False)
    # learned weights, leave one seed out
    loso, weights_seen = [], []
    for i, run in enumerate(hh):
        w = learned_weights([r for j, r in enumerate(hh) if j != i], hw)
        weights_seen.append(w)
        loso.append(judge_household(run, decide(run["records"], hw, **DEPLOYED, how="weighted", weights=w)))
    fusion["learned_weights"] = {"household": household_metrics(loso), "lab": "not fitted (15 labelled steps)",
                                 "weights_per_fold": weights_seen}
    report["fusion"] = fusion

    ablation = {"all": {"household": report["deployed_result"]["household"], "lab": report["deployed_result"]["lab"]}}
    for w in WORLDS:
        entry = {}
        if w in hw:
            runs = [household_run(s, tuple(x for x in hw if x != w)) for s in SEEDS]
            entry["household"] = household_metrics([judge_household(r, decide(r["records"], r["worlds"], **DEPLOYED))
                                                    for r in runs])
        rl = lab_run(tuple(x for x in WORLDS if x != w))
        entry["lab"] = lab_metrics(judge_lab(rl, decide(rl["records"], rl["worlds"], **DEPLOYED)))
        ablation[f"without_{w}"] = entry
    report["ablation"] = ablation
    report["seconds"] = round(time.time() - started)
    Path(out_path).write_text(json.dumps(report, indent=1))

    d = report["deployed_result"]
    print(f"deployed: household recall {d['household']['recall']:.3f} FPR {d['household']['fpr']:.3f} caught {d['household']['caught']}; "
          f"lab {d['lab']['detected']} detected, {d['lab']['false_alarms']} false; cost {d['cost']}")
    for k, rows in report["sweep"].items():
        print(f"\n{k}:")
        for r in rows:
            print(f"  {r['value']:>5}: household recall {r['household']['recall']:.3f} FPR {r['household']['fpr']:.3f} "
                  f"caught {r['household']['caught']:>5}  lab {r['lab']['detected']:>5} / {r['lab']['false_alarms']:>5}  "
                  f"challenges/user/day {r['cost']['challenges_per_user_day_mean']}")
    print("\nfusion:")
    for k, v in report["fusion"].items():
        print(f"  {k:16} household {v['household']}  lab {v['lab']}")
    print("\nablation:")
    for k, v in report["ablation"].items():
        print(f"  {k:20} {v}")


if __name__ == "__main__":
    main(sys.argv[1])
