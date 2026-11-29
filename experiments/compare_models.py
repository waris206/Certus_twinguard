"""Other detectors on the same N-BaIoT data as the Device world: what each one costs and catches.

The split is the one behind the paper's N-BaIoT numbers:
  per device: benign rows 200..12,200; the first half trains, the second half is the normal test;
              the first 3,000 rows of each attack class are that class's test, each class on its own
              copy of the trained model, its rows following the normal test on the clock (one row per
              second). Until 12 Nov the clock was rewound to the start for each class; that rewind
              made the engine's rate window grow without limit and its release timer sit in the
              future, so the engine rows of that protocol (0.709, 0.811, 0.812) are an artefact.
              On this forward clock the engine reads 0.656.
  AUC:        per attack class (normal test vs that class), mean over classes, then over devices
  episodes:   beside the full-window AUC, what enforcement acts on: the AUC over each attack's first
              900 rows (the engine's hold time), the attack episodes (device x class) flagged within
              900 rows, and the median rows to the first flag

Models, in three tiers:
  A  no limits      autoencoder (scikit-learn MLP), random forest (trained WITH attack labels:
                    rows 3,000..4,500 of each class, never the test rows)
  B  classic        isolation forest, one-class SVM, local outlier factor (normal data only)
  C  online         half-space trees (river), and the Certus engine itself (the real cte package).
                    Half-space trees learn every row they score, attacks included (no decision gate);
                    "half_space_trees_frozen" stops learning after training, to show what that costs.
  -  none           loads the data and the libraries only: the memory every row below includes

Offline models train on the first 80% of the training half; the last 20% sets their alarm line at
its 99th percentile. Online models learn the whole training half, then keep learning while they
score (test-then-learn), as a deployed detector would. The engine's alarm line is its own step-up
line (Device evidence below 0.25); it reads one column, MI_dir_L0.1_mean, as it did for the paper.

Feature sets: "engine" = that one column; "uni" = the 60 one-directional columns; "s3"/"s4" = the
small sets of SMALL_SETS; "all" = every column in the CSV files. Our local copy
keeps 4 of N-BaIoT's 115 columns; point --data at the full download for the 115-column run.

Each (model, feature set) runs in its own process, so its peak memory is its own, with one thread
(OMP/BLAS) and, with --pin-core, pinned to one CPU core, so inference time is one core's. Its peak
memory is checked against --mem-budget-mb (512, a Raspberry Pi-class hub's share). Measured, not
enforced: WSL's kernel ignores docker --memory and rejects --cpus (no cgroup controllers), so
Running it in experiments/Dockerfile.compare with a pinned core measures instead. A laptop core approximates, not equals, a Pi.

    python experiments/compare_models.py --data DIR --out DIR [--features engine,all]
           [--models isolation_forest,...] [--devices 1,2] [--quick]
"""
from __future__ import annotations

import argparse
import copy
import json
import os
import pickle
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ATTACK_CLASSES = ["gafgyt.combo", "gafgyt.junk", "gafgyt.scan", "gafgyt.tcp", "gafgyt.udp",
                  "mirai.ack", "mirai.scan", "mirai.syn", "mirai.udp", "mirai.udpplain"]
ENGINE_COLUMN = "MI_dir_L0.1_mean"
# Small sets, fixed from what each column means and never from attack labels: at the engine's own
# window (L0.1), the source's packet count, mean size and size variance (s3), plus the mean gap
# between packets (s4). All four are one-directional, so the gateway's extractor computes them.
SMALL_SETS = {"s3": ["MI_dir_L0.1_weight", "MI_dir_L0.1_mean", "MI_dir_L0.1_variance"],
              "s4": ["MI_dir_L0.1_weight", "MI_dir_L0.1_mean", "MI_dir_L0.1_variance", "HH_jit_L0.1_mean"]}
FEATURE_SETS = ("engine", "all", "uni", *SMALL_SETS)
WARMUP_SKIP, CAP_BENIGN, CAP_ATTACK, RF_ATTACK = 200, 12000, 3000, 1500
BASE_TS = 1_700_000_000
EPISODE = 900          # rows: the engine's hold time at one row per second
STEP_UP = 0.25          # the engine's single-signal step-up line (Device evidence)
TIMED_ROWS = 300        # offline models: rows scored one at a time to time inference

MODELS = {  # name: (tier, uses attack labels, learns online, needs several features)
    "none": ("-", False, False, False),
    "autoencoder": ("A", False, False, True),
    "random_forest": ("A", True, False, False),
    "isolation_forest": ("B", False, False, False),
    "one_class_svm": ("B", False, False, False),
    "local_outlier_factor": ("B", False, False, False),
    "half_space_trees": ("C", False, True, False),
    "half_space_trees_frozen": ("C", False, False, False),
    "certus_engine": ("C", False, True, False),
    "certus_engine_flow": ("C", False, True, True),          # + k-feature flow test, all columns
    "certus_hybrid": ("C", False, True, False),               # + one-class SVM on gated traffic
    "certus_hst": ("C", False, True, False),                  # + half-space trees on gated traffic
}


# ---------- data ----------

def one_directional(col: str) -> bool:
    """The 60 columns the gateway's live extractor computes (cte/evidence/flowstats.py): weight, mean
    and variance of the source (MI_dir), channel (HH), channel jitter (HH_jit) and socket (HpHp)
    streams. The two-stream statistics need the reverse direction, which the gateway does not see,
    and H equals MI_dir for a single device."""
    group, _, stat = col.rpartition("_")
    family = group.split("_L")[0]
    return family in ("MI_dir", "HH", "HH_jit", "HpHp") and stat in ("weight", "mean", "variance", "std")


def read_rows(path, start, count, cols):
    import pandas as pd
    if not path.exists():
        return None
    df = pd.read_csv(path, skiprows=range(1, start + 1), nrows=count, usecols=cols)
    x = df[cols].to_numpy(dtype=np.float64, copy=True)  # pandas 3 may hand back a read-only view
    x[~np.isfinite(x)] = 0.0
    return x


def load_device(data, dev, cols, caps, with_rf):
    benign = read_rows(data / f"{dev}.benign.csv", WARMUP_SKIP, caps["benign"], cols)
    if benign is None or len(benign) < caps["benign"]:
        return None
    half = len(benign) // 2
    out = {"train": benign[:half], "normal": benign[half:], "attacks": {}, "rf_attacks": {}}
    for cls in ATTACK_CLASSES:
        a = read_rows(data / f"{dev}.{cls}.csv", 0, caps["attack"], cols)
        if a is not None and len(a):
            out["attacks"][cls] = a
            if with_rf:
                r = read_rows(data / f"{dev}.{cls}.csv", caps["attack"], caps["rf"], cols)
                if r is not None and len(r):
                    out["rf_attacks"][cls] = r
    return out


# ---------- models ----------

class Offline:
    """Fit once on normal (and, for the random forest, labelled attack) rows; never learns again."""

    def __init__(self, name, d):
        from sklearn.pipeline import make_pipeline
        from sklearn.preprocessing import StandardScaler
        self.name = name
        if name == "isolation_forest":
            from sklearn.ensemble import IsolationForest
            self.model = IsolationForest(n_estimators=100, random_state=0, n_jobs=1)
        elif name == "one_class_svm":
            from sklearn.svm import OneClassSVM
            self.model = make_pipeline(StandardScaler(), OneClassSVM(nu=0.01, gamma="scale"))
        elif name == "local_outlier_factor":
            from sklearn.neighbors import LocalOutlierFactor
            self.model = make_pipeline(StandardScaler(), LocalOutlierFactor(n_neighbors=20, novelty=True))
        elif name == "random_forest":
            from sklearn.ensemble import RandomForestClassifier
            self.model = RandomForestClassifier(n_estimators=100, random_state=0, n_jobs=1)
        elif name == "autoencoder":
            from sklearn.neural_network import MLPRegressor
            # Layer sizes in the spirit of N-BaIoT's own autoencoders: 75% and 50% of the input
            h1, h2 = max(2, round(0.75 * d)), max(1, round(0.5 * d))
            self.scaler = StandardScaler()
            self.model = MLPRegressor(hidden_layer_sizes=(h1, h2, h1), max_iter=300, early_stopping=True,
                                      random_state=0)
        else:
            raise ValueError(name)

    def fit(self, normal, attack=None):
        if self.name == "random_forest":
            x = np.vstack([normal, attack])
            y = np.r_[np.zeros(len(normal)), np.ones(len(attack))]
            self.model.fit(x, y)
        elif self.name == "autoencoder":
            z = self.scaler.fit_transform(normal)
            self.model.fit(z, z)
        else:
            self.model.fit(normal)
        return self

    def score(self, x):
        """Higher = more anomalous."""
        if self.name == "random_forest":
            return self.model.predict_proba(x)[:, 1]
        if self.name == "autoencoder":
            z = self.scaler.transform(x)
            return ((self.model.predict(z).reshape(z.shape) - z) ** 2).mean(axis=1)
        return -self.model.score_samples(x)


class HalfSpaceTrees:
    """river's streaming detector: scores each row, then learns it (it has no decision gate)."""

    def __init__(self, cols, lo, hi, learn_while_scoring=True):
        self.learn_while_scoring = learn_while_scoring
        from river import anomaly
        self.cols, self.lo, self.span = cols, lo, np.where(hi > lo, hi - lo, 1.0)
        self.model = anomaly.HalfSpaceTrees(n_trees=10, height=8, window_size=250, seed=0)  # river's defaults

    def _x(self, row):
        z = np.clip((row - self.lo) / self.span, 0.0, 1.0)
        return dict(zip(self.cols, z.tolist()))

    def learn(self, row):
        self.model.learn_one(self._x(row))

    def step(self, row):
        x = self._x(row)
        s = self.model.score_one(x)
        if self.learn_while_scoring:
            self.model.learn_one(x)
        return s


class Engine:
    """The real Certus engine, Device world only, fed exactly as the paper's N-BaIoT harness feeds it.
    With flow=True every column also goes in as TelemetryEvent.flow_features (the k-feature test)."""

    def __init__(self, engine_dir, dev, cols, flow=False, scorer=None):
        sys.path.insert(0, str(engine_dir))
        from cte.contracts import TelemetryEvent
        from cte.engine import CTEngine
        from cte.evidence.device import DeviceEvidence
        from cte.event_tuple import UniversalEventTuple
        self._ev, self._tuple = TelemetryEvent, UniversalEventTuple
        self.dev, self.ts = dev, BASE_TS
        self.cols, self.flow, self.payload_at = cols, flow, cols.index(ENGINE_COLUMN)
        # ADAPT_AFTER_S: unset = the engine's release (900 s), "off" = strict gating, else seconds
        adapt = os.environ.get("ADAPT_AFTER_S")
        kw = {} if adapt is None else {"adapt_after_s": None if adapt == "off" else float(adapt)}
        self.engine = CTEngine([DeviceEvidence(min_events=60, scorer=scorer, **kw)])

    def step(self, row):
        feats = dict(zip(self.cols, row.tolist())) if self.flow else None
        ev = self._ev(ts=self.ts, sender_device_id=f"nbaiot-dev{self.dev}", user_id="nbaiot-user",
                      resource_id="nbaiot-resource", dst_ip="0.0.0.0", msg_type=1,
                      payload_bytes=max(0, int(row[self.payload_at])), policy_status="ALLOW",
                      flow_features=feats)
        self.ts += 1
        return 1.0 - self.engine.process(self._tuple.from_telemetry(ev)).evidence.device

    learn = step


# ---------- one (model, feature set): runs in its own process ----------

def size_mb(obj):
    try:
        return len(pickle.dumps(obj, protocol=pickle.HIGHEST_PROTOCOL)) / 2**20
    except Exception:
        return None


def peak_rss_mb():
    try:
        import resource
        r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return r / 2**20 if sys.platform == "darwin" else r / 1024
    except ImportError:  # Windows, for a local check
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + \
                       [(n, ctypes.c_size_t) for n in ("PeakWorkingSetSize", "WorkingSetSize",
                        "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage",
                        "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage")]
        c = Counters()
        c.cb = ctypes.sizeof(c)
        k32, psapi = ctypes.windll.kernel32, ctypes.windll.psapi
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
        psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(c), c.cb)
        return c.PeakWorkingSetSize / 2**20


def run_one(model, fset, args):
    from sklearn.metrics import roc_auc_score
    data = Path(args.data)
    import pandas as pd
    all_cols = list(pd.read_csv(data / "1.benign.csv", nrows=0).columns)
    cols = {"engine": [ENGINE_COLUMN], "uni": [c for c in all_cols if one_directional(c)],
            **SMALL_SETS}.get(fset, all_cols)
    caps = {"benign": args.cap_benign, "attack": args.cap_attack, "rf": args.cap_rf}
    streaming = model.startswith(("certus", "half_space_trees"))
    per_device, timings = [], []

    for dev in args.devices:
        d = load_device(data, dev, cols, caps, with_rf=(model == "random_forest"))
        if d is None:
            per_device.append({"device": dev, "error": "not enough benign rows"})
            continue
        if model == "none":
            per_device.append({"device": dev, "rows": int(len(d["train"]) + len(d["normal"]) +
                                                         sum(len(a) for a in d["attacks"].values()))})
            continue

        t0 = time.perf_counter()
        if streaming:
            scorer = {"certus_hybrid": "ocsvm", "certus_hst": "hst"}.get(model)
            m = (Engine(args.engine_dir, dev, cols, flow=("flow" in model or (scorer is not None and fset != "engine")),
                        scorer=scorer) if model.startswith("certus")
                 else HalfSpaceTrees(cols, d["train"].min(axis=0), d["train"].max(axis=0),
                                     learn_while_scoring=(model == "half_space_trees")))
            cut = int(len(d["train"]) * 0.8)
            for row in d["train"][:cut]:
                m.learn(row)
            val = np.array([m.step(row) for row in d["train"][cut:]])
            fit_s = time.perf_counter() - t0
            normal = []
            for row in d["normal"]:
                t = time.perf_counter(); normal.append(m.step(row)); timings.append(time.perf_counter() - t)
            normal = np.array(normal)
            trained = m
            attack_scores = {}
            for cls, rows in d["attacks"].items():
                mc = copy.deepcopy(trained)   # the engine's clock carries on from the normal test
                s = []
                for row in rows:
                    t = time.perf_counter(); s.append(mc.step(row)); timings.append(time.perf_counter() - t)
                attack_scores[cls] = np.array(s)
            state = trained.engine.evidence.extractors["device"]._state if hasattr(trained, "engine") else trained.model
            msize = size_mb(state)
            thr = 1.0 - STEP_UP if model.startswith("certus") else float(np.quantile(val, 0.99))
        else:
            cut = int(len(d["train"]) * 0.8)
            m = Offline(model, len(cols))
            rf_attack = np.vstack(list(d["rf_attacks"].values())) if model == "random_forest" else None
            if model == "random_forest" and (rf_attack is None or not len(rf_attack)):
                per_device.append({"device": dev, "error": "no labelled attack rows outside the test rows"})
                continue
            m.fit(d["train"][:cut], rf_attack)
            fit_s = time.perf_counter() - t0
            thr = float(np.quantile(m.score(d["train"][cut:]), 0.99))
            normal = m.score(d["normal"])
            attack_scores = {cls: m.score(rows) for cls, rows in d["attacks"].items()}
            # Inference as a deployed detector does it: one row at a time
            sample = np.vstack([d["normal"][:TIMED_ROWS // 2]] +
                               [rows[:max(1, TIMED_ROWS // 2 // len(d["attacks"]))] for rows in d["attacks"].values()])
            for row in sample:
                t = time.perf_counter(); m.score(row[None, :]); timings.append(time.perf_counter() - t)
            msize = size_mb(m)

        aucs = {cls: float(roc_auc_score(np.r_[np.zeros(len(normal)), np.ones(len(s))], np.r_[normal, s]))
                for cls, s in attack_scores.items()}
        att = np.concatenate(list(attack_scores.values()))
        first = {cls: (int(np.argmax(s > thr)) if (s > thr).any() else None) for cls, s in attack_scores.items()}
        auc900 = [float(roc_auc_score(np.r_[np.zeros(len(normal)), np.ones(len(s[:EPISODE]))], np.r_[normal, s[:EPISODE]]))
                  for s in attack_scores.values()]
        per_device.append({
            "device": dev, "auc_per_class": aucs, "auc_mean": float(np.mean(list(aucs.values()))),
            "fp": int((normal > thr).sum()), "tn": int((normal <= thr).sum()),
            "tp": int((att > thr).sum()), "fn": int((att <= thr).sum()),
            "dr_at_1pct_fpr": float((att > np.quantile(normal, 0.99)).mean()),
            "threshold": thr, "fit_s": fit_s, "model_mb": msize,
            "auc_first900": float(np.mean(auc900)), "first_flag_row": first,
        })

    return {"model": model, "features": fset, "n_features": len(cols), "per_device": per_device,
            "infer_ms": [t * 1000 for t in timings], "peak_rss_mb": peak_rss_mb()}


# ---------- the driver ----------

def summarise(r):
    tier, labels, online, _ = MODELS[r["model"]]
    ok = [d for d in r["per_device"] if "auc_mean" in d]
    row = {"tier": tier, "model": r["model"], "features": f'{r["features"]} ({r["n_features"]})',
           "attack_labels": "yes" if labels else "no", "online": "yes" if online else "no",
           "devices": len(ok), "AUC": None, "AUC_worst_device": None, "AUC_first900": None,
           "episodes_flagged_900": None, "median_rows_to_flag": None, "FPR": None, "DR": None,
           "DR_at_1pct_FPR": None, "infer_ms_median": None, "infer_ms_p99": None,
           "model_MB": None, "peak_RSS_MB": round(r["peak_rss_mb"], 1) if r.get("peak_rss_mb") else None,
           "fit_s": None, "status": r.get("status", "ok")}
    if ok:
        tp, fp, tn, fn = (sum(d[k] for d in ok) for k in ("tp", "fp", "tn", "fn"))
        t = np.array(r["infer_ms"]) if r["infer_ms"] else None
        sizes = [d["model_mb"] for d in ok if d["model_mb"] is not None]
        firsts = [v for d in ok for v in d["first_flag_row"].values()]
        hits = [v for v in firsts if v is not None and v < EPISODE]   # episodes flagged within the hold
        row.update({
            "AUC": round(float(np.mean([d["auc_mean"] for d in ok])), 3),
            "AUC_worst_device": round(min(d["auc_mean"] for d in ok), 3),
            "AUC_first900": round(float(np.mean([d["auc_first900"] for d in ok])), 3),
            "episodes_flagged_900": f"{len(hits)}/{len(firsts)}",
            "median_rows_to_flag": round(float(np.median(hits)), 1) if hits else None,
            "FPR": round(fp / (fp + tn), 4), "DR": round(tp / (tp + fn), 4),
            "DR_at_1pct_FPR": round(float(np.mean([d["dr_at_1pct_fpr"] for d in ok])), 3),
            "infer_ms_median": None if t is None else round(float(np.median(t)), 3),
            "infer_ms_p99": None if t is None else round(float(np.quantile(t, 0.99)), 3),
            "model_MB": round(float(np.mean(sizes)), 3) if sizes else None,
            "fit_s": round(float(np.mean([d["fit_s"] for d in ok])), 2),
        })
    return row


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--data", required=True, help="folder with <device>.<class>.csv (N-BaIoT)")
    ap.add_argument("--out", required=True, help="folder for model_comparison.csv and the details")
    ap.add_argument("--features", default="engine,all")
    ap.add_argument("--models", default=",".join(MODELS))
    ap.add_argument("--devices", default="1,2,3,4,5,6,7,8,9")
    ap.add_argument("--engine-dir", default=str(HERE.parent / "continuous-trust-engine"))
    ap.add_argument("--quick", action="store_true", help="a small check: device 1, fewer rows")
    ap.add_argument("--pin-core", type=int, help="run every model on this one CPU core (Linux)")
    ap.add_argument("--mem-budget-mb", type=float, default=512.0, help="flag a model whose peak memory exceeds it")
    ap.add_argument("--one", nargs=2, metavar=("MODEL", "FEATURES"), help=argparse.SUPPRESS)
    ap.add_argument("--json-out", help=argparse.SUPPRESS)
    args = ap.parse_args()
    args.devices = [1] if args.quick else [int(x) for x in args.devices.split(",")]
    args.cap_benign, args.cap_attack, args.cap_rf = (3000, 500, 300) if args.quick else (CAP_BENIGN, CAP_ATTACK, RF_ATTACK)

    if args.one:
        result = run_one(*args.one, args)
        Path(args.json_out).write_text(json.dumps(result))
        return

    import pandas as pd
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    n_cols = len(pd.read_csv(Path(args.data) / "1.benign.csv", nrows=0).columns)
    fsets = [f for f in args.features.split(",") if f in FEATURE_SETS]
    if n_cols == 1:
        fsets = ["engine"]
    env = {**os.environ, "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1", "MKL_NUM_THREADS": "1",
           "PYTHONHASHSEED": "0"}
    rows, details = [], []
    for model in args.models.split(","):
        if model not in MODELS:
            sys.exit(f"unknown model {model}; choose from {', '.join(MODELS)}")
        for fset in fsets:
            n = {"engine": 1, "uni": 60, **{k: len(v) for k, v in SMALL_SETS.items()}}.get(fset, n_cols)
            if model.startswith("certus_engine") and (("flow" in model) != (fset != "engine")):
                continue  # the plain engine reads one column; the flow variant reads them all
            if MODELS[model][3] and n < 3:
                continue  # an autoencoder on one column has nothing to compress
            tmp = out / f".{model}.{fset}.json"
            cmd = [sys.executable, __file__, "--one", model, fset, "--json-out", str(tmp), "--data", args.data,
                   "--out", args.out, "--engine-dir", args.engine_dir, "--devices", ",".join(map(str, args.devices))]
            if args.quick:
                cmd.append("--quick")
            print(f"  {model:32s} {fset:7s}", end="", flush=True)
            t0 = time.time()
            pin = None
            if args.pin_core is not None and hasattr(os, "sched_setaffinity"):
                pin = lambda: os.sched_setaffinity(0, {args.pin_core})  # noqa: E731 (inherited by the child)
            p = subprocess.run(cmd, env=env, capture_output=True, text=True, preexec_fn=pin)
            if p.returncode == 0:
                r = json.loads(tmp.read_text())
                tmp.unlink()
            else:
                why = "killed: out of memory under the limit?" if p.returncode in (-9, 137) else f"failed ({p.returncode})"
                r = {"model": model, "features": fset, "n_features": n, "per_device": [], "infer_ms": [],
                     "status": why, "stderr": p.stderr[-2000:]}
            if r.get("peak_rss_mb") and r["peak_rss_mb"] > args.mem_budget_mb:
                r["status"] = f"over the {args.mem_budget_mb:.0f} MB budget"
            print(f"  {time.time() - t0:6.1f} s  {r.get('status', 'ok')}")
            rows.append(summarise(r))
            details.append({k: v for k, v in r.items() if k != "infer_ms"})

    table = pd.DataFrame(rows)
    table.to_csv(out / "model_comparison.csv", index=False)
    (out / "model_comparison_detail.json").write_text(json.dumps(
        {"devices": args.devices, "quick": args.quick, "caps": [args.cap_benign, args.cap_attack, args.cap_rf],
         "pinned_core": args.pin_core, "mem_budget_mb": args.mem_budget_mb,
         "data_columns": n_cols, "results": details}, indent=1))
    with pd.option_context("display.width", 250, "display.max_columns", 30):
        print(table.to_string(index=False))
    print(f"\nWrote {out / 'model_comparison.csv'} and model_comparison_detail.json")


if __name__ == "__main__":
    main()
