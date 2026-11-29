"""Per-attack and per-device detection results from the recorded runs (no reruns): the simulated
household by anomaly kind, the camera by injected attack, the UNSW traces by attack kind and by device,
and N-BaIoT by device. Each block first reproduces the total the paper reports, then breaks it down.

    python experiments/paper_per_attack.py experiments/data/results <out.json>
"""
import json
import sys
from collections import defaultdict
from pathlib import Path
from statistics import mean

R = Path(sys.argv[1])
F = R / "2026-11-19_final"
out = {}

# ---- simulated household, 5 seeds: per anomaly kind ----
kinds = defaultdict(lambda: {"instances": 0, "caught": 0, "requests": 0, "flagged": 0})
normal = {"requests": 0, "flagged": 0}
for seed in range(1, 6):
    s = json.load(open(F / "core" / f"beh_seed{seed}.json"))["runs"]["engine"]["summary"]
    for k, a in s["anomalies"].items():
        kk = kinds[k]
        kk["instances"] += 1
        kk["caught"] += bool(a["detected"])
        kk["requests"] += a["requests"]
        kk["flagged"] += a["flagged"]
    normal["requests"] += s["normal_test"]["requests"]
    normal["flagged"] += s["normal_test"]["flagged"]
out["household"] = {"kinds": dict(kinds), "normal_test": normal,
                    "caught_total": sum(v["caught"] for v in kinds.values()),
                    "instances_total": sum(v["instances"] for v in kinds.values())}

# ---- camera, deployed variant (both features, one event per second): per attack ----
cam = json.load(open(F / "core" / "cam.json"))
run = next(r for r in cam["runs"] if r["variant"] == "both_features")
# Caught means flagged inside the attack's own window; a first flag after the window ends (the beacon's,
# at 302.6 s after a 150 s attack) is not counted.
out["camera"] = {k: {"caught": bool(a["flagged_share_in_attack"]), "first_flag_s": a["latency_s"],
                     "share_flagged": a["flagged_share_in_attack"], "seconds": a["attack_events"]}
                 for k, a in run["attacks"].items()}
out["camera_caught_total"] = f'{sum(v["caught"] for v in out["camera"].values())}/{len(out["camera"])}'
out["camera_normal"] = {k: v["flagged"] / v["packets"] if v.get("packets") else None
                        for k, v in run["normal"].items()}

# ---- UNSW, deployed engine (packets to the device, release on): per device and per attack kind ----
unsw = json.load(open(R / "2026-11-19_unsw" / "variants" / "FINAL_428f7db" / "unsw_replay.json"))
dep = [x for x in unsw if x["view"] == "in" and x["config"] == "engine" and x["release"] == "on"]
eps = [e for x in dep for e in x["episodes"]]
out["unsw_check"] = {"rows": len(dep), "attacks": len(eps), "caught": sum(e["flagged"] for e in eps),
                     "mean_auc": round(mean(e["auc"] for e in eps if e["auc"] is not None), 3)}
dev = {}
for x in dep:
    ee = x["episodes"]
    dev[x["device"]] = {"attacks": len(ee), "caught": sum(e["flagged"] for e in ee),
                        "mean_auc": round(mean(e["auc"] for e in ee if e["auc"] is not None), 3),
                        "normal_day_fpr": round(x["normal_day_fpr"], 4)}
out["unsw_by_device"] = dev
KIND = [("ArpSpoof", "ARP spoofing"), ("PingOfDeath", "Ping of death"), ("Smurf", "Smurf"),
        ("Ssdp", "SSDP reflection"), ("TcpSynReflection", "TCP SYN reflection"),   # before "TcpSyn"
        ("TcpSynDevice", "TCP SYN flood"), ("UdpDevice", "UDP flood")]
by_kind = defaultdict(lambda: {"attacks": 0, "caught": 0, "aucs": []})
unmatched = []
for e in eps:
    name = next((n for p, n in KIND if e["label"].lower().startswith(p.lower())), None)
    if name is None:
        unmatched.append(e["label"]); continue
    b = by_kind[name]
    b["attacks"] += 1; b["caught"] += bool(e["flagged"])
    if e["auc"] is not None: b["aucs"].append(e["auc"])
out["unsw_by_kind"] = {k: {"attacks": v["attacks"], "caught": v["caught"], "mean_auc": round(mean(v["aucs"]), 3)}
                       for k, v in by_kind.items()}
out["unsw_unmatched_labels"] = sorted(set(unmatched))
by_rate = defaultdict(lambda: [0, 0])
for e in eps:
    rate = next((r for r in ("100", "10", "1") if f"{r}L2" in e["label"] or f"{r}W2" in e["label"]), "?")
    by_rate[rate][0] += 1; by_rate[rate][1] += bool(e["flagged"])
out["unsw_by_rate"] = {k: {"attacks": v[0], "caught": v[1]} for k, v in by_rate.items()}

# ---- N-BaIoT, engine on one column: per device (rows), and mean AUC per attack class ----
nb = json.load(open(F / "nbaiot_115" / "engine_1col" / "model_comparison_detail.json"))["results"][0]["per_device"]
nb_dev, per_class = {}, defaultdict(list)
for d in nb:
    tp, fp, tn, fn = d["tp"], d["fp"], d["tn"], d["fn"]
    nb_dev[d["device"]] = {"classes": sorted(d["auc_per_class"]), "auc": round(d["auc_mean"], 3),
                           "auc_first900": round(d["auc_first900"], 3),
                           "recall": round(tp / (tp + fn), 4), "fpr": round(fp / (fp + tn), 4)}
    for c, a in d["auc_per_class"].items():
        per_class[c].append(a)
out["nbaiot_by_device"] = nb_dev
out["nbaiot_by_class"] = {c: {"devices": len(v), "mean_auc": round(mean(v), 3)} for c, v in sorted(per_class.items())}
out["nbaiot_check_mean_auc"] = round(mean(d["auc_mean"] for d in nb), 3)
Path(sys.argv[2]).write_text(json.dumps(out, indent=1))
print(json.dumps({k: v for k, v in out.items() if k not in ("camera_normal",)}, indent=1)[:4000])
