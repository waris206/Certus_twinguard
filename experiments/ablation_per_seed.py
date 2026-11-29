"""Per-seed household metrics for the ablation table (mean and SD over the 5 seeds), with F1 pooled over
the seeds and on the laboratory day. Same runs and judging as decision_study.py (it is imported), which
saved only the pooled household metrics.

    python experiments/ablation_per_seed.py <out.json>
"""
import json
import statistics
import sys

import decision_study as ds

HW = ("identity", "behavior", "device")


def seed_metrics(rows):
    an = [r for r in rows if r["kind"] != "normal"]
    no = [r for r in rows if r["kind"] == "normal" and r["phase"] == "test"]
    tp = sum(r["flagged"] for r in an); fp = sum(r["flagged"] for r in no)
    fn = len(an) - tp
    return {"tp": tp, "fp": fp, "fn": fn, "tn": len(no) - fp,
            "caught": sum(any(r["flagged"] for r in an if r["kind"] == k) for k in {r["kind"] for r in an}),
            "kinds": len({r["kind"] for r in an}),
            "recall": tp / max(1, len(an)), "fpr": fp / max(1, len(no)), "f1": 2 * tp / max(1, 2 * tp + fp + fn)}


def summarise(per_seed):
    out = {"per_seed": per_seed}
    for k in ("recall", "fpr", "f1", "caught"):
        v = [s[k] for s in per_seed]
        out[k + "_mean"], out[k + "_sd"] = statistics.fmean(v), statistics.stdev(v)
    tp, fp, fn = (sum(s[k] for s in per_seed) for k in ("tp", "fp", "fn"))
    out["pooled"] = {"tp": tp, "fp": fp, "fn": fn, "recall": tp / (tp + fn), "f1": 2 * tp / (2 * tp + fp + fn)}
    return out


def household(worlds=HW, **kw):
    per = []
    for s in ds.SEEDS:
        run = ds.household_run(s, worlds)
        per.append(seed_metrics(ds.judge_household(run, ds.decide(run["records"], run["worlds"], **{**ds.DEPLOYED, **kw}))))
        print(f"  {worlds} {kw} seed {s}: {per[-1]}", flush=True)
    return summarise(per)


def lab(worlds=ds.WORLDS, **kw):
    run = ds.lab_run(worlds)
    rows = ds.judge_lab(run, ds.decide(run["records"], run["worlds"], **{**ds.DEPLOYED, **kw}))
    tp = sum(r["flagged"] for r in rows if r["expect"] == "anomaly")
    fp = sum(r["flagged"] for r in rows if r["expect"] == "normal")
    fn = sum(r["expect"] == "anomaly" for r in rows) - tp
    return {"tp": tp, "fp": fp, "fn": fn, "f1": 2 * tp / max(1, 2 * tp + fp + fn)}


res = {"full": {"household": household(), "lab": lab()},
       "no_override": {"household": household(override=False), "lab": lab(override=False)}}
for w in HW:
    rest = tuple(x for x in HW if x != w)
    res[f"without_{w}"] = {"household": household(rest), "lab": lab(tuple(x for x in ds.WORLDS if x != w))}
res["without_environment"] = {"lab": lab(tuple(x for x in ds.WORLDS if x != "environment"))}
json.dump(res, open(sys.argv[1], "w"), indent=1)
for k, v in res.items():
    h = v.get("household")
    hs = (f"recall {h['recall_mean']:.3f}±{h['recall_sd']:.3f} FPR {h['fpr_mean']:.3f}±{h['fpr_sd']:.3f} "
          f"F1 {h['f1_mean']:.3f}±{h['f1_sd']:.3f} pooled F1 {h['pooled']['f1']:.3f} {h['pooled']}") if h else "-"
    print(f"{k:22} {hs}  lab {v['lab']}")
