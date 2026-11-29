"""One row per dataset from a cross-dataset run (lab day, household, camera, N-BaIoT), for comparing engine
versions. Each argument is a folder written by the cross-dataset runner: lab.json, beh_seed*.json,
cam.json, metrics.json and nbaiot/model_comparison.csv.

    python experiments/xdataset_summary.py NAME=DIR [NAME=DIR ...] [--csv out.csv]
"""
from __future__ import annotations

import csv
import json
import sys
from pathlib import Path


def summarise(d: Path) -> dict:
    out = {}
    lab = json.loads((d / "lab.json").read_text())
    out["lab anomalies caught"] = f"{lab['anomalies_detected']}/{lab['anomaly_steps']}"
    out["lab normal flagged"] = f"{lab['normal_steps_flagged']}/{lab['normal_steps']}"
    caught = total = 0
    for f in sorted(d.glob("beh_seed*.json")):
        anomalies = json.loads(f.read_text())["runs"]["engine"]["summary"]["anomalies"]
        total += len(anomalies)
        caught += sum(a["detected"] for a in anomalies.values())
    m = json.loads((d / "metrics.json").read_text())
    beh = m["Behaviour: 3 users"]
    out["household anomalies caught"] = f"{caught}/{total}"
    out["household FPR"] = f"{beh['FPR'] * 100:.2f}%"
    out["household AUC"] = beh["AUC"]
    cam = json.loads((d / "cam.json").read_text())
    run = next(r for r in cam["runs"] if r["variant"] == "both_features")
    att = run["attacks"]
    out["camera attacks flagged during attack"] = f"{sum(a['flagged_share_in_attack'] > 0 for a in att.values())}/{len(att)}"
    out["camera attacks detected (any time)"] = f"{sum(a['detected'] for a in att.values())}/{len(att)}"
    for s, v in run["normal"].items():
        out[f"camera {s} flagged"] = f"{v['flagged'] / v['packets'] * 100:.1f}%"
    out["camera AUC"] = m["Device: camera"]["AUC"]
    nb = d / "nbaiot" / "model_comparison.csv"
    if nb.exists():
        for r in csv.DictReader(open(nb)):
            tag = "N-BaIoT 1 col" if r["features"].startswith("engine") else "N-BaIoT 4 col"
            out[f"{tag} AUC"] = r["AUC"]
            out[f"{tag} AUC first 900"] = r["AUC_first900"]
            out[f"{tag} episodes in 900"] = r["episodes_flagged_900"]
            out[f"{tag} FPR"] = f"{float(r['FPR']) * 100:.2f}%"
    return out


def main():
    args = [a for a in sys.argv[1:] if "=" in a]
    csv_out = sys.argv[sys.argv.index("--csv") + 1] if "--csv" in sys.argv else None
    cols = {name: summarise(Path(path)) for name, path in (a.split("=", 1) for a in args)}
    keys = list(dict.fromkeys(k for c in cols.values() for k in c))
    w = max(len(k) for k in keys)
    print(f"{'':{w}}  " + "  ".join(f"{n:>14}" for n in cols))
    for k in keys:
        print(f"{k:{w}}  " + "  ".join(f"{str(c.get(k, '-')):>14}" for c in cols.values()))
    if csv_out:
        with open(csv_out, "w", newline="") as f:
            wr = csv.writer(f)
            wr.writerow(["metric", *cols])
            for k in keys:
                wr.writerow([k, *(c.get(k, "") for c in cols.values())])


if __name__ == "__main__":
    main()
