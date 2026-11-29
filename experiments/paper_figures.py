"""Data files for the paper's plots, from the saved replay outputs (no new measurement here).

ROC curves (flag = evidence below a threshold, swept over every observed value) for the lab day
(labelled steps, lowest evidence across worlds), the Behaviour dataset (test-day requests, the
Behaviour world's own evidence, all seeds pooled) and the camera (per-second events, Device
evidence, the injected attacks pooled), plus N-BaIoT per-device AUC for the original and the
current engine. Writes one CSV per curve into <out dir>, columns named for pgfplots.

    python experiments/paper_figures.py <results dir> <original-engine results dir> <out dir>
"""
import csv, json, os, sys


def roc(anomaly, normal):
    pts, thr = [(0.0, 0.0)], sorted(set(anomaly) | set(normal)) + [float("inf")]
    for t in thr:
        tpr = sum(a < t for a in anomaly) / len(anomaly)
        fpr = sum(n < t for n in normal) / len(normal)
        pts.append((round(fpr, 5), round(tpr, 5)))
    pts.append((1.0, 1.0))
    out = []
    for p in sorted(set(pts)):
        if not out or p != out[-1]:
            out.append(p)
    if len(out) > 400:                      # keep the plot light; the end points stay
        step = len(out) / 400
        out = [out[int(i * step)] for i in range(400)] + [out[-1]]
    return out


def write(path, header, rows):
    with open(path, "w", newline="") as f:
        w = csv.writer(f); w.writerow(header); w.writerows(rows)
    print(f"{path}: {len(rows)} rows")


def main(res, orig, out):
    os.makedirs(out, exist_ok=True)
    steps = [s for s in json.load(open(f"{res}/lab.json"))["steps"] if s["events"]]
    score = lambda s: min(s["lowest_evidence"].values())
    write(f"{out}/roc_lab.csv", ["fpr", "tpr"],
          roc([score(s) for s in steps if s["expect"] == "anomaly"], [score(s) for s in steps if s["expect"] != "anomaly"]))

    a, n = [], []
    for k in range(1, 6):
        for r in json.load(open(f"{res}/beh_seed{k}.json"))["runs"]["behaviour"]["requests"]:
            if r["phase"] == "test":
                (n if r["kind"] == "normal" else a).append(r["min_behaviour"])
    write(f"{out}/roc_behaviour.csv", ["fpr", "tpr"], roc(a, n))

    run = next(r for r in json.load(open(f"{res}/cam_second_sum_counts.json"))["runs"] if r["variant"] == "both_features")
    write(f"{out}/roc_camera.csv", ["fpr", "tpr"],
          roc([x for v in run["attacks"].values() for x in v["attack_evidence"]],
              [x for v in run["normal"].values() for x in v["evidence"]]))

    # Forward clock only (see paper_tables.py)
    before = {r["device"]: r for r in json.load(open(f"{orig}/before_cts.json"))["results_per_device"]}
    after = {r["device"]: r for r in json.load(open(f"{res}/nb_cts.json"))["results_per_device"]}
    write(f"{out}/nbaiot_auc.csv", ["device", "original", "current", "original_saturated", "current_saturated"],
          [[d, before[d]["mean_auc_evidence_device"], after[d]["mean_auc_evidence_device"],
            int(before[d]["any_class_saturated"]), int(after[d]["any_class_saturated"])] for d in sorted(after)])


if __name__ == "__main__":
    main(*sys.argv[1:4])
