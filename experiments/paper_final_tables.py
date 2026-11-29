"""The paper's generated tables and ROC data from one final results folder (engine 428f7db).

Writes <paper>/tables/tab_lab_journal.tex, tab_camera.tex, tab_metrics.tex and <paper>/data/roc_lab.csv,
roc_behaviour.csv, roc_camera.csv. Reads <final>/core (eval_env, eval_behaviour, eval_device second_sum,
metrics.py) and <final>/nbaiot_115/engine_1col (compare_models: the metrics table's N-BaIoT row, the engine
on one column, forward clock).

    python experiments/paper_final_tables.py <final results dir> <paper dir>
"""
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import paper_figures as pf  # noqa: E402
import paper_tables as pt   # noqa: E402


def main(final: Path, paper: Path) -> None:
    res = final / "paper_res"
    res.mkdir(exist_ok=True)
    for f in ["lab.json", "metrics.json"] + [f"beh_seed{k}.json" for k in range(1, 6)]:
        shutil.copy2(final / "core" / f, res / f)
    shutil.copy2(final / "core" / "cam.json", res / "cam_second_sum_counts.json")

    d = json.loads((final / "nbaiot_115/engine_1col/model_comparison_detail.json").read_text())
    r = next(x for x in d["results"] if x["model"] == "certus_engine")
    pd = [x for x in r["per_device"] if "auc_mean" in x]
    tp, fp, tn, fn = (sum(x[k] for x in pd) for k in ("tp", "fp", "tn", "fn"))
    prec, rec = tp / (tp + fp), tp / (tp + fn)
    m = json.loads((res / "metrics.json").read_text())
    m["Device: N-BaIoT"] = {"TP": tp, "FP": fp, "TN": tn, "FN": fn, "precision": prec, "recall": rec,
                            "FPR": fp / (fp + tn), "F1": 2 * prec * rec / (prec + rec),
                            "AUC": sum(x["auc_mean"] for x in pd) / len(pd)}
    (res / "metrics.json").write_text(json.dumps(m, indent=1))

    tables = {"tab_lab_journal.tex": pt.lab_table_journal(str(res / "lab.json")),
              "tab_camera.tex": pt.camera_table(str(res)),
              "tab_metrics.tex": pt.metrics_table(str(res))}
    for name, body in tables.items():
        (paper / "tables" / name).write_bytes((body + "\n").encode("utf-8"))

    out = paper / "data"
    steps = [s for s in json.load(open(res / "lab.json"))["steps"] if s["events"]]
    score = lambda s: min(s["lowest_evidence"].values())  # noqa: E731
    pf.write(str(out / "roc_lab.csv"), ["fpr", "tpr"],
             pf.roc([score(s) for s in steps if s["expect"] == "anomaly"],
                    [score(s) for s in steps if s["expect"] != "anomaly"]))
    a, n = [], []
    for k in range(1, 6):
        for q in json.load(open(res / f"beh_seed{k}.json"))["runs"]["behaviour"]["requests"]:
            if q["phase"] == "test":
                (n if q["kind"] == "normal" else a).append(q["min_behaviour"])
    pf.write(str(out / "roc_behaviour.csv"), ["fpr", "tpr"], pf.roc(a, n))
    run = next(x for x in json.load(open(res / "cam_second_sum_counts.json"))["runs"]
               if x["variant"] == "both_features")
    pf.write(str(out / "roc_camera.csv"), ["fpr", "tpr"],
             pf.roc([x for v in run["attacks"].values() for x in v["attack_evidence"]],
                    [x for v in run["normal"].values() for x in v["evidence"]]))


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
