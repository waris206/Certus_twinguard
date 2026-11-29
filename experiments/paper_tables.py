"""LaTeX tables for the paper, generated from the saved replay outputs so no number is copied by hand.

    python experiments/paper_tables.py <results dir> <original-engine results dir> <out dir>

<results dir> holds the current engine's outputs (lab.json, beh_seed*.json, cam_second_sum_counts.json,
nb_cts.json, nb_detect_counts.json, metrics.json, sweep/), <original-engine results dir>
the original engine's (lab A_before.json, nbaiot/before_cts.json, nbaiot/detect_before.json).
N-BaIoT is on the forward clock only: the earlier "clock restarts per attack class" protocol rewound
the clock for attack rows, which the 11 Nov 2026 audit showed inflates the engine's AUC.
"""
import json, os, sys
from collections import defaultdict

ANOMALY_GROUPS = [  # (label, scenario, step) in the lab day's labels
    ("Remote unlock, home empty and armed", "A01", "unlock_while_away"),
    ("Light sensor covered", "A06", "ldr_covered"),
    ("Temperature/humidity sensor warmed", "A06", "dht_warmed"),
    ("Sensor board unplugged", "A06", "unplugged"),
    ("Spoofed 80\\,\\textdegree C reading", "A06", "spoofed"),
    ("Flame near an unlock", "F01", "flame_2"),
    ("Gas near an unlock", "F02", "gas_1"),
    ("Slow warming", "B01", "slow_warm"),
]


def why(reason):
    if not reason:
        return "--"
    for key, text in (("dangerous_precondition", "safety rule"), ("sensors_silent", "silent sensors"),
                      ("P(occupancy", "occupancy prior"), ("P(alarm", "alarm prior"),
                      ("P(flame", "hazard"), ("P(smoke", "hazard"), ("env_sensor: humidity", "humidity"),
                      ("env_sensor: light_level", "light level"), ("env_sensor: temperature", "temperature"),
                      ("out_of_sequence", "sequence"), ("off_hours", "hour of day")):
        if key in reason:
            return text
    return reason.split(":")[0].replace("_", "\\_")


def lab_rows(path):
    steps = [s for s in json.load(open(path))["steps"] if s["events"]]
    return steps


def lab_table(cur, orig):
    c, o = lab_rows(cur), lab_rows(orig)
    def pick(rows, scn, step):
        return [r for r in rows if r["scenario"] == scn and r["step"] == step]
    lines = []
    for label, scn, step in ANOMALY_GROUPS:
        rc, ro = pick(c, scn, step), pick(o, scn, step)
        reasons = sorted({why((r["reasons"] or [None])[0]) for r in rc if r["flagged"]})
        lines.append(f"{label} & {len(rc)} & {sum(r['flagged'] for r in ro)} & {sum(r['flagged'] for r in rc)} & "
                     f"{', '.join(reasons) or '--'} \\\\")
    nc = [r for r in c if r["expect"] != "anomaly"]; no = [r for r in o if r["expect"] != "anomaly"]
    reasons = sorted({why((r["reasons"] or [None])[0]) for r in nc if r["flagged"]})
    lines.append("\\midrule")
    lines.append(f"Normal steps (flagged = false alarm) & {len(nc)} & {sum(r['flagged'] for r in no)} & "
                 f"{sum(r['flagged'] for r in nc)} & {', '.join(reasons)} \\\\")
    return "\n".join(lines)


def lab_table_journal(cur):
    """The laboratory table of the journal draft: the current engine only (step, n, flagged, reason)."""
    c = lab_rows(cur)

    def row(label, rows):
        reasons = sorted({why((r["reasons"] or [None])[0]) for r in rows if r["flagged"]})
        return f"{label} & {len(rows)} & {sum(r['flagged'] for r in rows)} & {', '.join(reasons) or '--'} \\\\"

    lines = [row(label, [r for r in c if r["scenario"] == scn and r["step"] == step])
             for label, scn, step in ANOMALY_GROUPS]
    lines.append("\\midrule")
    lines.append(row("Normal steps (flagged = false alarm)", [r for r in c if r["expect"] != "anomaly"]))
    return "\n".join(lines)


NAMES = {"B1_night_unlock": "Resident 1 unlocks at 03:10", "B2_guest_night": "Guest views at 02:30",
         "B3_early_shift": "Resident 1 two hours early (05:30)", "B4_burst_normal_hour": "30 requests at a usual hour",
         "B5_resident2_night": "Resident 2 unlocks at 01:00", "B6_new_resource_for_user": "Resident 1 views the 3D twin, weekday 11:00",
         "B7_stolen_token_new_device": "Resident 1's token, unknown device, 03:40"}


def behaviour_table(res):
    caught, worlds, normal = defaultdict(int), defaultdict(set), []
    for k in range(1, 6):
        s = json.load(open(f"{res}/beh_seed{k}.json"))["runs"]["engine"]["summary"]
        normal.append((s["normal_test"]["flagged"], s["normal_test"]["requests"]))
        for kind, v in s["anomalies"].items():
            caught[kind] += v["detected"]
            worlds[kind] |= set(v["worlds"])
    lines = [f"{NAMES[k]} & {caught[k]}/5 & {', '.join(sorted(worlds[k])) or '--'} \\\\" for k in sorted(caught)]
    f, n = sum(a for a, _ in normal), sum(b for _, b in normal)
    lines.append("\\midrule")
    lines.append(f"Normal test-day requests flagged & \\multicolumn{{2}}{{l}}{{{f}/{n} ({100 * f / n:.1f}\\%), "
                 f"{min(a / b for a, b in normal) * 100:.1f}--{max(a / b for a, b in normal) * 100:.1f}\\% per seed}} \\\\")
    return "\n".join(lines)


ATTACKS = {"D1_flood_x20": "Flood $\\times 20$, 60\\,s", "D2_oversized_x10": "Oversized payload $\\times 10$, 60\\,s",
           "D3_slow_drift_to_x2": "Slow drift to $\\times 2$, 10\\,min", "D4_hijack_beacon": "Stream replaced by a 120\\,B beacon, 5\\,min",
           "D5_flood_x2": "Flood $\\times 2$, 60\\,s", "D5_flood_x3": "Flood $\\times 3$, 60\\,s",
           "D5_flood_x5": "Flood $\\times 5$, 60\\,s", "D5_flood_x10": "Flood $\\times 10$, 60\\,s"}


def camera_table(res):
    run = next(r for r in json.load(open(f"{res}/cam_second_sum_counts.json"))["runs"] if r["variant"] == "both_features")
    lines = []
    for k, label in ATTACKS.items():
        v = run["attacks"][k]
        inside = v["flagged_in_attack"] > 0
        lat = f"{v['latency_s']:.1f}\\,s" if inside else "--"
        lines.append(f"{label} & {'yes' if inside else 'no'} & {lat} & {100 * v['flagged_share_in_attack']:.0f}\\% \\\\")
    n = run["normal"]
    lines.append("\\midrule")
    lines.append(f"Unseen normal sessions 3 / 4 & \\multicolumn{{3}}{{l}}{{flagged {100 * n['session-3']['flagged_share']:.1f}\\% / "
                 f"{100 * n['session-4']['flagged_share']:.1f}\\% of seconds}} \\\\")
    return "\n".join(lines)


def nbaiot_table(res, orig):
    def mean_auc(p):
        d = json.load(open(p))["results_per_device"]
        return sum(r["mean_auc_evidence_device"] for r in d) / len(d), sorted(r["device"] for r in d if r["any_class_saturated"])
    (ao, so), (ac, sc) = mean_auc(f"{orig}/nbaiot/before_cts.json"), mean_auc(f"{res}/nb_cts.json")
    rows = [f"Attack rows follow the normal test & {ao:.3f} & {', '.join(map(str, so)) or '--'} & "
            f"{ac:.3f} & {', '.join(map(str, sc)) or '--'} \\\\"]
    do, dc = json.load(open(f"{orig}/nbaiot/detect_before.json")), json.load(open(f"{res}/nb_detect_counts.json"))
    def line(d):
        ok = [x for x in d.values() if x["benign_flag_share"] <= 0.05]
        det = sum(sum(c["first_flag_row"] is not None for c in x["classes"].values()) for x in ok)
        saturated = sum(x["benign_flag_share"] > 0.5 for x in d.values())
        worst = max(x["benign_flag_share"] for x in d.values())
        return det, saturated, worst
    (do_det, do_sat, do_worst), (dc_det, dc_sat, dc_worst) = line(do), line(dc)
    rows.append("\\midrule")
    rows.append(f"Devices flagging $>50\\%$ of benign rows & \\multicolumn{{2}}{{l}}{{{do_sat} (worst {100 * do_worst:.0f}\\%)}} & "
                f"\\multicolumn{{2}}{{l}}{{{dc_sat} (worst {100 * dc_worst:.1f}\\%)}} \\\\")
    rows.append(f"Attack classes crossing the step-up line, on devices with $\\le 5\\%$ benign flagged & "
                f"\\multicolumn{{2}}{{l}}{{{do_det}}} & \\multicolumn{{2}}{{l}}{{{dc_det}}} \\\\")
    return "\n".join(rows)


def metrics_table(res):
    m = json.load(open(f"{res}/metrics.json"))
    nb = json.load(open(f"{res}/nb_detect_counts.json"))
    units = {"Environment: lab day": "Environment, lab day (step)", "Behaviour: 3 users": "Behaviour, 5 seeds (request)",
             "Device: camera": "Device, camera (second)", "Device: N-BaIoT": "Device, N-BaIoT (row)"}
    lines = []
    for k, label in units.items():
        x = m[k]
        # N-BaIoT: the counts are on the continuous clock, so the AUC must be too.
        auc = x["AUC"] if x["AUC"] is not None else x["AUC_mean_per_device"]["nb_cts.json"]
        f = lambda v: "--" if v is None else (f"{v:.3f}" if 0 < v < 0.01 else f"{v:.2f}")
        lines.append(f"{label} & {x['TP']} & {x['FP']} & {x['TN']} & {x['FN']} & {f(x['precision'])} & {f(x['recall'])} & "
                     f"{f(x['FPR'])} & {f(x['F1'])} & {auc:.3f} \\\\")
    return "\n".join(lines)


def sweep_table(res, orig):
    def nb(p):
        d = json.load(open(p))["results_per_device"]
        return sum(r["mean_auc_evidence_device"] for r in d) / len(d)
    cam0 = next(r for r in json.load(open(f"{orig}/camera/before_second_sum.json"))["runs"] if r["variant"] == "both_features")
    n0 = [100 * v["flagged_share"] for v in cam0["normal"].values()]
    lines = [f"original & {nb(f'{orig}/nbaiot/before_cts.json'):.3f} & {n0[0]:.1f} / {n0[1]:.1f} \\\\"]
    for a, label in (("off", "strict (none)"), ("300", "300\\,s"), ("900", "\\textbf{900\\,s}"), ("1800", "1800\\,s")):
        cam = next(r for r in json.load(open(f"{res}/sweep/cam_{a}.json"))["runs"] if r["variant"] == "both_features")
        n = [100 * v["flagged_share"] for v in cam["normal"].values()]
        lines.append(f"{label} & {nb(f'{res}/sweep/nb_{a}_cts1.json'):.3f} & {n[0]:.1f} / {n[1]:.1f} \\\\")
    return "\n".join(lines)


def main(res, orig, out):
    os.makedirs(out, exist_ok=True)
    tables = {"tab_lab.tex": lab_table(f"{res}/lab.json", f"{orig}/lab/A_before.json"),
              "tab_lab_journal.tex": lab_table_journal(f"{res}/lab.json"),
              "tab_behaviour.tex": behaviour_table(res), "tab_camera.tex": camera_table(res),
              "tab_nbaiot.tex": nbaiot_table(res, orig), "tab_metrics.tex": metrics_table(res),
              "tab_sweep.tex": sweep_table(res, orig)}
    for name, body in tables.items():
        open(os.path.join(out, name), "w", newline="\n").write(body + "\n")
        print(f"== {name}\n{body}\n")


if __name__ == "__main__":
    main(*sys.argv[1:4])
