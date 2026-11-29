"""Other detectors on the Behaviour world's data (experiments/gen_behaviour.py, 5 seeds), per request.

The unit and the measure are the paper's (experiments/metrics.py): one request on a test day, pooled
over the seeds; AUC = P(an anomalous request scores as more anomalous than a normal one), ties half.
The engine row replays the Behaviour world alone exactly as experiments/eval_behaviour.py does and
reproduces the paper's 0.653; its operating point is the full engine's (Identity + Behaviour +
Device), as in the paper's metrics table.

Features of a request (its user, its first packet's time, its resource, its sender):
  engine   what the Behaviour world sees: hour of day (sine, cosine), the resource, and the
           resource of the same user's previous request (or none)
  all      the above plus: weekend, log minutes since the same user's previous request, the
           user's requests in the previous 10 minutes, whether the sender device was seen for this
           user in training, and log packets in the request

Detectors, one model per user like the Behaviour world (except the labelled upper bound):
  offline     isolation forest, one-class SVM, local outlier factor, autoencoder (scikit-learn
              MLP). Fitted on the user's normal training requests of days 1-11; the alarm line is
              the 99th percentile of their scores on days 12-14 (all 14 days in-sample when a user
              has fewer than 5 requests there).
  upper bound random forest over all users, trained WITH labels on the other four seeds' requests
              (normal and anomalous), tested on this seed: an attacker the model has seen before
  online      half-space trees (river): learn the training days, then score and learn every test
              request in time order, anomalies included (no gate)

    python experiments/compare_behaviour.py <dir with seed1..seed5> <out dir>
(the engine must be importable: PYTHONPATH=continuous-trust-engine, or the engine's image)
"""
import copy
import json
import math
import os
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "continuous-trust-engine"))

LOCAL = timezone(timedelta(hours=5))    # gen_behaviour.py's start_local offset
TRAIN_DAYS, FIT_DAYS = 14, 11
RATE_WINDOW_S = 600


def load_seed(d):
    labels = [json.loads(l) for l in open(d / "labels.jsonl")]
    events = [json.loads(l) for l in open(d / "events.jsonl")]
    return labels, events


def requests_of(labels, events, users):
    """One row per labelled request, in time order, with its sender and packet count."""
    by_key = defaultdict(list)
    for e in events:
        by_key[(e["user_id"], e["resource_id"])].append(e)
    rows = []
    for l in labels:
        evs = [e for e in by_key[(users[l["user"]], l["resource"])] if l["start_ts"] <= e["ts"] <= l["end_ts"]]
        rows.append({**l, "device": evs[0]["sender_device_id"] if evs else None, "packets": len(evs)})
    rows.sort(key=lambda r: (r["start_ts"], r["user"]))
    return rows


def features(rows, resources):
    """Feature vectors for both sets, computed in time order from each user's own history."""
    last, recent, known = {}, defaultdict(list), defaultdict(set)
    for r in rows:
        if r["phase"] == "train" and r["kind"] == "normal" and r["device"]:
            known[r["user"]].add(r["device"])
    for r in rows:
        u, t = r["user"], r["start_ts"]
        dt = datetime.fromtimestamp(t, LOCAL)
        h = dt.hour + dt.minute / 60
        res = [float(r["resource"] == x) for x in resources]
        prev = last.get(u)
        prev_res = [float(prev is not None and prev["resource"] == x) for x in resources] + [float(prev is None)]
        r["x_engine"] = [math.sin(2 * math.pi * h / 24), math.cos(2 * math.pi * h / 24)] + res + prev_res
        gap = (t - prev["start_ts"]) / 60 if prev else 24 * 60
        recent[u] = [s for s in recent[u] if t - s <= RATE_WINDOW_S]
        r["x_all"] = r["x_engine"] + [float(dt.weekday() >= 5), math.log1p(max(gap, 0.0)), float(len(recent[u])),
                                      float(r["device"] in known[u]), math.log1p(r["packets"])]
        recent[u].append(t)
        last[u] = r
    return rows


# ---------- detectors ----------

def offline_model(name, n):
    from sklearn.ensemble import IsolationForest
    from sklearn.neighbors import LocalOutlierFactor
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler
    from sklearn.svm import OneClassSVM
    if name == "isolation_forest":
        return IsolationForest(n_estimators=100, random_state=0)
    if name == "one_class_svm":
        return make_pipeline(StandardScaler(), OneClassSVM(nu=0.01, gamma="scale"))
    if name == "local_outlier_factor":
        return make_pipeline(StandardScaler(), LocalOutlierFactor(n_neighbors=max(1, min(20, n - 1)), novelty=True))
    if name == "autoencoder":
        return AE()
    raise ValueError(name)


class AE:
    def fit(self, x):
        from sklearn.neural_network import MLPRegressor
        from sklearn.preprocessing import StandardScaler
        d = x.shape[1]
        self.sc = StandardScaler().fit(x)
        z = self.sc.transform(x)
        h1, h2 = max(2, round(0.75 * d)), max(1, round(0.5 * d))
        self.m = MLPRegressor(hidden_layer_sizes=(h1, h2, h1), max_iter=2000, random_state=0).fit(z, z)
        return self

    def score(self, x):
        z = self.sc.transform(x)
        return ((self.m.predict(z).reshape(z.shape) - z) ** 2).mean(axis=1)


def anomaly_score(model, x):
    if isinstance(model, AE):
        return model.score(x)
    return -model.score_samples(x)


def run_offline(name, rows, fset):
    """Per user: fit on normal training days 1-11, alarm line from days 12-14; score test requests."""
    out, timings = {}, []
    for u in sorted({r["user"] for r in rows}):
        tr = [r for r in rows if r["user"] == u and r["phase"] == "train" and r["kind"] == "normal"]
        fit = [r for r in tr if r["day"] <= FIT_DAYS]
        val = [r for r in tr if r["day"] > FIT_DAYS]
        if len(val) < 5:
            fit, val = tr, tr
        X = lambda rs: np.array([r[fset] for r in rs], dtype=float)
        m = offline_model(name, len(fit))
        m.fit(X(fit))
        thr = float(np.quantile(anomaly_score(m, X(val)), 0.99))
        for r in rows:
            if r["user"] == u and r["phase"] == "test":
                t0 = time.perf_counter()
                s = float(anomaly_score(m, X([r]))[0])
                timings.append(time.perf_counter() - t0)
                out[id(r)] = (s, s > thr)
    return out, timings


def run_hst(rows, fset):
    """Ungated streaming detector per user: learns training requests, then scores and learns every test one."""
    from river import anomaly
    out, timings, models, lo, hi = {}, [], {}, {}, {}
    for u in {r["user"] for r in rows}:
        x = np.array([r[fset] for r in rows if r["user"] == u and r["phase"] == "train" and r["kind"] == "normal"])
        lo[u], hi[u] = x.min(axis=0), x.max(axis=0)
        models[u] = anomaly.HalfSpaceTrees(n_trees=10, height=8, window_size=50, seed=0)
    vec = lambda u, v: {i: float(np.clip((a - lo[u][i]) / (hi[u][i] - lo[u][i]), 0, 1)) if hi[u][i] > lo[u][i] else 0.0
                        for i, a in enumerate(v)}
    val = defaultdict(list)
    for r in rows:
        u = r["user"]
        if r["phase"] == "train":
            if r["kind"] == "normal":
                x = vec(u, r[fset])
                if r["day"] > FIT_DAYS:
                    val[u].append(models[u].score_one(x))
                models[u].learn_one(x)
            continue
        x = vec(u, r[fset])
        t0 = time.perf_counter()
        s = models[u].score_one(x)
        timings.append(time.perf_counter() - t0)
        models[u].learn_one(x)
        thr = float(np.quantile(val[u], 0.99)) if val[u] else 1.0
        out[id(r)] = (s, s > thr)
    return out, timings


def run_rf(all_rows, seed, fset, users):
    """Labelled upper bound: trained on the other seeds' requests, normal and anomalous."""
    from sklearn.ensemble import RandomForestClassifier
    uidx = {u: i for i, u in enumerate(sorted(users))}
    X = lambda rs: np.array([r[fset] + [float(uidx[r["user"]] == i) for i in range(len(uidx))] for r in rs])
    tr = [r for s, rs in all_rows.items() if s != seed for r in rs if r["phase"] == "test" or r["kind"] == "normal"]
    m = RandomForestClassifier(n_estimators=200, random_state=0).fit(X(tr), [r["kind"] != "normal" for r in tr])
    te = [r for r in all_rows[seed] if r["phase"] == "test"]
    t0 = time.perf_counter()
    p = m.predict_proba(X(te))[:, 1]
    per = (time.perf_counter() - t0) / max(1, len(te))
    return {id(r): (float(s), s > 0.5) for r, s in zip(te, p)}, [per] * len(te)


def run_engine(seed_dir):
    """The paper's Behaviour rows: Behaviour world alone for the AUC, full engine for the decision."""
    import eval_behaviour as eb
    from gen_behaviour import USERS
    labels = [json.loads(l) for l in open(seed_dir / "labels.jsonl")]
    events = [json.loads(l) for l in open(seed_dir / "events.jsonl")]
    t0 = time.perf_counter()
    beh = eb.judge(labels, eb.replay(eb.CTEngine([eb.BehaviorEvidence(min_days=eb.WARMUP_DAYS)]), events), USERS)
    per = (time.perf_counter() - t0) / max(1, len(events))
    full = eb.judge(labels, eb.replay(eb.CTEngine([eb.IdentityEvidence(), eb.BehaviorEvidence(min_days=eb.WARMUP_DAYS),
                                                   eb.DeviceEvidence(min_events=60)]), events), USERS)
    key = lambda r: (r["day"], r["user"], r["resource"], r["start_ts"], r["kind"])
    flag = {key(r): r["flagged"] for r in full}
    return {key(r): (1.0 - r["min_behaviour"], flag[key(r)]) for r in beh if r["phase"] == "test"}, per


# ---------- measures ----------

def auc(pos, neg):
    if not pos or not neg:
        return None
    pooled = sorted([(s, 1) for s in pos] + [(s, 0) for s in neg])
    rank_sum, i, rank = 0.0, 0, 1
    while i < len(pooled):
        j = i
        while j < len(pooled) and pooled[j][0] == pooled[i][0]:
            j += 1
        avg = (rank + rank + (j - i) - 1) / 2
        rank_sum += avg * sum(1 for k in range(i, j) if pooled[k][1] == 1)
        rank += j - i
        i = j
    return (rank_sum - len(pos) * (len(pos) + 1) / 2) / (len(pos) * len(neg))


def summarise(name, fset, scored):
    """scored: list of (request row, score, flagged) for every test request of every seed."""
    scored = [(r, float(s), bool(f)) for r, s, f in scored]
    pos = [s for r, s, _ in scored if r["kind"] != "normal"]
    neg = [s for r, s, _ in scored if r["kind"] == "normal"]
    tp = sum(f for r, _, f in scored if r["kind"] != "normal")
    fp = sum(f for r, _, f in scored if r["kind"] == "normal")
    fn, tn = len(pos) - tp, len(neg) - fp
    inst = defaultdict(bool)
    kinds = defaultdict(lambda: [0, 0])
    for r, _, f in scored:
        if r["kind"] != "normal":
            inst[(r["seed"], r["kind"])] |= bool(f)
            kinds[r["kind"]][0] += int(f)
            kinds[r["kind"]][1] += 1
    caught = defaultdict(int)
    for (seed, k), v in inst.items():
        caught[k] += v
    return {"detector": name, "features": fset, "AUC": round(auc(pos, neg), 3),
            "TP": tp, "FP": fp, "TN": tn, "FN": fn, "FPR": round(fp / max(1, fp + tn), 4),
            "recall": round(tp / max(1, tp + fn), 3),
            "instances_caught": f"{sum(inst.values())}/{len(inst)}",
            "per_kind_seeds_caught": dict(sorted(caught.items())),
            "per_kind_requests_flagged": {k: f"{a}/{b}" for k, (a, b) in sorted(kinds.items())}}


def main(root, out_dir):
    from gen_behaviour import USERS
    root, out_dir = Path(root), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    seeds = sorted(p for p in root.iterdir() if p.is_dir() and p.name.startswith("seed"))
    all_rows, resources = {}, None
    for sd in seeds:
        labels, events = load_seed(sd)
        resources = resources or sorted({l["resource"] for l in labels})
        rows = features(requests_of(labels, events, USERS), resources)
        for r in rows:
            r["seed"] = sd.name
        all_rows[sd.name] = rows

    results = []
    # The engine, exactly as in the paper
    scored, per_ev = [], []
    for sd in seeds:
        eng, per = run_engine(sd)
        per_ev.append(per)
        for r in all_rows[sd.name]:
            if r["phase"] == "test":
                s, f = eng[(r["day"], r["user"], r["resource"], r["start_ts"], r["kind"])]
                scored.append((r, s, f))
    e = summarise("certus_behaviour_world", "engine", scored)
    e["ms_per_request"] = round(1000 * float(np.mean(per_ev)), 3)   # here: per packet event
    results.append(e)
    print(f"  {'certus_behaviour_world':22s} engine  AUC {e['AUC']:.3f}  FPR {e['FPR']:.3f}  recall {e['recall']:.3f}  "
          f"instances {e['instances_caught']}   (before the 12 Nov backoff and rate: AUC 0.653, TP 73 FP 16 TN 410 FN 157)", flush=True)

    for fset in ("x_engine", "x_all"):
        label = fset[2:]
        for name in ("isolation_forest", "one_class_svm", "local_outlier_factor", "autoencoder", "half_space_trees",
                     "random_forest"):
            scored, ts = [], []
            for sd in seeds:
                rows = all_rows[sd.name]
                if name == "half_space_trees":
                    out, t = run_hst(rows, fset)
                elif name == "random_forest":
                    out, t = run_rf(all_rows, sd.name, fset, USERS)
                else:
                    out, t = run_offline(name, rows, fset)
                ts += t
                scored += [(r, *out[id(r)]) for r in rows if r["phase"] == "test"]
            res = summarise(name, label, scored)
            res["ms_per_request"] = round(1000 * float(np.median(ts)), 3) if ts else None
            results.append(res)
            print(f"  {name:22s} {label:7s} AUC {res['AUC']:.3f}  FPR {res['FPR']:.3f}  recall {res['recall']:.3f}  "
                  f"instances {res['instances_caught']}", flush=True)

    (out_dir / "behaviour_comparison.json").write_text(json.dumps(
        {"seeds": [s.name for s in seeds], "unit": "request on a test day, pooled over seeds", "results": results},
        indent=1))
    import pandas as pd
    t = pd.DataFrame([{k: v for k, v in r.items() if not k.startswith("per_kind")} for r in results])
    t.to_csv(out_dir / "behaviour_comparison.csv", index=False)
    with pd.option_context("display.width", 220, "display.max_columns", 20):
        print(t.to_string(index=False))
    kinds = sorted(results[0]["per_kind_seeds_caught"])
    print("\nseeds caught per anomaly kind (of 5):")
    print(f"  {'detector':38s}" + "".join(f"{k[:3]:>5s}" for k in kinds))
    for r in results:
        print(f"  {r['detector'] + ' / ' + r['features']:38s}" + "".join(f"{r['per_kind_seeds_caught'].get(k, 0):5d}" for k in kinds))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
