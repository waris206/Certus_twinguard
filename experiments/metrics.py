"""Paper metrics from the replay outputs: TP, FP, TN, FN, accuracy, precision, recall, FPR, F1, AUC.

"Positive" means anomaly. Predicted positive means the engine did not ALLOW (step-up or revoke);
for N-BaIoT, Device-world evidence below 0.25 (the trust engine's single-signal step-up line), since
that harness runs the Device world on its own. AUC is threshold-free: the probability that a random
anomalous unit scores LOWER evidence than a random normal unit (ties count half); 0.5 is chance.

Units differ per dataset and are stated in the output: a labelled lab step, a request on a test
day, a camera event (one per second), an N-BaIoT row.

    python experiments/metrics.py --lab lab.json --behaviour beh_seed*.json --camera cam.json \
        --nbaiot-detect nb_detect.json --nbaiot-auc nb.json [nb_cts.json] [--out metrics.json]
"""
import argparse, json


def auc(anomaly_scores, normal_scores):
    """P(anomaly evidence < normal evidence) + 0.5 P(tie), by ranks (Mann-Whitney U)."""
    if not anomaly_scores or not normal_scores:
        return None
    pooled = sorted([(s, 1) for s in anomaly_scores] + [(s, 0) for s in normal_scores])
    rank_sum, i, rank = 0.0, 0, 1
    while i < len(pooled):
        j = i
        while j < len(pooled) and pooled[j][0] == pooled[i][0]:
            j += 1
        avg = (rank + rank + (j - i) - 1) / 2
        rank_sum += avg * sum(1 for k in range(i, j) if pooled[k][1] == 1)
        rank += j - i
        i = j
    n_a, n_n = len(anomaly_scores), len(normal_scores)
    u = rank_sum - n_a * (n_a + 1) / 2          # anomalies ranked high = scored high evidence
    return round(1 - u / (n_a * n_n), 4)


def confusion(tp, fp, tn, fn, auc_value=None, unit=""):
    n = tp + fp + tn + fn
    prec = tp / (tp + fp) if tp + fp else None
    rec = tp / (tp + fn) if tp + fn else None
    f1 = 2 * prec * rec / (prec + rec) if prec and rec else None

    def r(x):
        return None if x is None else round(x, 4)

    return {"unit": unit, "TP": tp, "FP": fp, "TN": tn, "FN": fn,
            "accuracy": r((tp + tn) / n) if n else None, "precision": r(prec), "recall": r(rec),
            "FPR": r(fp / (fp + tn)) if fp + tn else None, "F1": r(f1), "AUC": auc_value}


def lab(path):
    steps = [s for s in json.load(open(path))["steps"] if s["events"]]
    pos = [s for s in steps if s["expect"] == "anomaly"]
    neg = [s for s in steps if s["expect"] != "anomaly"]
    score = lambda s: min(s["lowest_evidence"].values())
    return confusion(sum(s["flagged"] for s in pos), sum(s["flagged"] for s in neg),
                     sum(not s["flagged"] for s in neg), sum(not s["flagged"] for s in pos),
                     auc([score(s) for s in pos], [score(s) for s in neg]), "labelled lab step")


def behaviour(paths):
    tp = fp = tn = fn = 0
    a_scores, n_scores = [], []
    for p in paths:
        runs = json.load(open(p))["runs"]
        for r in runs["engine"]["requests"]:
            if r["phase"] != "test":
                continue
            if r["kind"] == "normal":
                fp += r["flagged"]; tn += not r["flagged"]
            else:
                tp += r["flagged"]; fn += not r["flagged"]
        for r in runs["behaviour"]["requests"]:      # AUC on the Behaviour world's own evidence
            if r["phase"] == "test":
                (n_scores if r["kind"] == "normal" else a_scores).append(r["min_behaviour"])
    return confusion(tp, fp, tn, fn, auc(a_scores, n_scores), f"request on a test day, {len(paths)} seeds")


def camera(path):
    run = next(r for r in json.load(open(path))["runs"] if r["variant"] == "both_features")
    fp = sum(v["flagged"] for v in run["normal"].values())
    tn = sum(v["packets"] - v["flagged"] for v in run["normal"].values())
    tp = sum(v["flagged_in_attack"] for v in run["attacks"].values())
    fn = sum(v["attack_events"] - v["flagged_in_attack"] for v in run["attacks"].values())
    n_scores = [x for v in run["normal"].values() for x in v["evidence"]]
    a_scores = [x for v in run["attacks"].values() for x in v["attack_evidence"]]
    return confusion(tp, fp, tn, fn, auc(a_scores, n_scores), f"camera event ({run['unit']}), 8 injected attacks pooled")


def nbaiot(detect_path, auc_paths):
    d = json.load(open(detect_path))
    fp = sum(v["benign_flagged"] for v in d.values())
    tn = sum(v["benign_n"] - v["benign_flagged"] for v in d.values())
    tp = sum(c["flagged"] for v in d.values() for c in v["classes"].values())
    fn = sum(c["n"] - c["flagged"] for v in d.values() for c in v["classes"].values())
    aucs = {}
    for p in auc_paths:
        rs = json.load(open(p))["results_per_device"]
        aucs[p.replace("\\", "/").split("/")[-1]] = round(sum(r["mean_auc_evidence_device"] for r in rs) / len(rs), 4)
    m = confusion(tp, fp, tn, fn, None, "N-BaIoT row, 9 devices, continuous clock")
    m["AUC_mean_per_device"] = aucs
    return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lab"); ap.add_argument("--behaviour", nargs="*"); ap.add_argument("--camera")
    ap.add_argument("--nbaiot-detect"); ap.add_argument("--nbaiot-auc", nargs="*", default=[])
    ap.add_argument("--out")
    a = ap.parse_args()
    out = {}
    if a.lab: out["Environment: lab day"] = lab(a.lab)
    if a.behaviour: out["Behaviour: 3 users"] = behaviour(a.behaviour)
    if a.camera: out["Device: camera"] = camera(a.camera)
    if a.nbaiot_detect: out["Device: N-BaIoT"] = nbaiot(a.nbaiot_detect, a.nbaiot_auc)
    keys = ["TP", "FP", "TN", "FN", "accuracy", "precision", "recall", "FPR", "F1", "AUC"]
    print(f"{'dataset':24} " + " ".join(f"{k:>9}" for k in keys))
    for name, m in out.items():
        print(f"{name:24} " + " ".join(f"{'-' if m.get(k) is None else m[k]:>9}" for k in keys))
        print(f"{'':24} unit: {m['unit']}" + (f"; AUC mean per device {m['AUC_mean_per_device']}" if "AUC_mean_per_device" in m else ""))
    if a.out:
        json.dump(out, open(a.out, "w"), indent=2)


if __name__ == "__main__":
    main()
