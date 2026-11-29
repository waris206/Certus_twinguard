"""
Fix 3 measurement: relative band-width floor, applied cumulatively on top
of Fix 1 (decision-gated learning) + Fix 2 (periodic recalibration), all
three now live in cte/evidence/device.py.

Same method as validation_fix1/2_auc.py: measures the REAL, now-modified
DeviceEvidence.process() directly, offset-200 calibration, AUC on both
evidence.device (decision-relevant) and persisted severity (pre-clip), per
device per attack class. Also runs the explicit saturation check Fix 3's
acceptance criterion asks for: is any device's benign AND attack evidence
BOTH pinned at the identical value (the round-5 failure mode this fix
targets)?

"Before" numbers are fix2_auc.json's per-device AUC (Fix 1+2, same
calibration offset) - not re-run here, just carried forward for the diff,
so this isolates what Fix 3 adds on top of Fix 1+2.

Writes reports/fix3_band_floor.json.
"""
from __future__ import annotations

import copy
import csv
import json
import os
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, os.environ["ENGINE_DIR"])

from cte.contracts import TelemetryEvent
from cte.engine import CTEngine
from cte.evidence.device import DeviceEvidence
from cte.event_tuple import UniversalEventTuple

DATASET_DIR = Path(os.environ.get("NBAIOT_DIR", "<datasets>/nbaiot"))
REPORT_PATH = Path(os.environ["REPORT_PATH"])
BEFORE_REPORT_PATH = Path(__file__).resolve().parent / "reports" / "fix2_auc.json"

DEVICES = list(range(1, 10))
ATTACK_CLASSES = ["gafgyt.combo", "gafgyt.junk", "gafgyt.scan", "gafgyt.tcp", "gafgyt.udp",
                  "mirai.ack", "mirai.scan", "mirai.syn", "mirai.udp", "mirai.udpplain"]
CAP_BENIGN = 12000
CAP_ATTACK = 3000
BASE_TS = 1_700_000_000
WARMUP_SKIP = 200


def read_range(path: Path, start: int, count: int) -> list[dict]:
    if not path.exists():
        return []
    with path.open(newline="") as f:
        reader = csv.DictReader(f)
        rows = []
        for i, row in enumerate(reader):
            if i < start:
                continue
            if i >= start + count:
                break
            rows.append(row)
    return rows


def read_capped(path: Path, cap: int) -> list[dict]:
    return read_range(path, 0, cap)


def make_tuple(device: int, row: dict, ts: int) -> UniversalEventTuple:
    ev = TelemetryEvent(
        ts=ts, sender_device_id=f"nbaiot-dev{device}", user_id="nbaiot-user",
        resource_id="nbaiot-resource", dst_ip="0.0.0.0", msg_type=1,
        payload_bytes=max(0, int(float(row["MI_dir_L0.1_mean"]))), policy_status="ALLOW",
    )
    return UniversalEventTuple.from_telemetry(ev)


def auc_mannwhitney(scores_a: list[float], scores_b: list[float]) -> float | None:
    combined = [(s, 0) for s in scores_a] + [(s, 1) for s in scores_b]
    combined.sort(key=lambda t: t[0])
    n_a, n_b = len(scores_a), len(scores_b)
    if n_a == 0 or n_b == 0:
        return None
    rank_sum_a = 0.0
    i = 0
    rank = 1
    while i < len(combined):
        j = i
        while j < len(combined) and combined[j][0] == combined[i][0]:
            j += 1
        avg_rank = (rank + (rank + (j - i) - 1)) / 2.0
        for k in range(i, j):
            if combined[k][1] == 0:
                rank_sum_a += avg_rank
        rank += (j - i)
        i = j
    u_a = rank_sum_a - n_a * (n_a + 1) / 2.0
    return u_a / (n_a * n_b)


def process_real(engine: CTEngine, device_key: str):
    """No harness-side gating - the fix lives in cte/evidence/device.py now."""
    def _run(tup):
        decision = engine.process(tup)
        ex = engine.evidence.extractors["device"]
        st = ex._state.get(device_key)
        persisted = float(np.median(st.severity_window)) if st is not None and st.severity_window else None
        return decision, persisted
    return _run


def run_device(device: int) -> dict:
    bpath = DATASET_DIR / f"{device}.benign.csv"
    benign_rows = read_range(bpath, WARMUP_SKIP, CAP_BENIGN)
    if len(benign_rows) < CAP_BENIGN:
        return {"device": device, "error": f"only {len(benign_rows)} benign rows available from offset {WARMUP_SKIP}, need {CAP_BENIGN}"}

    cut = len(benign_rows) // 2
    train_rows = benign_rows[:cut]
    test_benign_rows = benign_rows[cut:]
    device_key = f"nbaiot-dev{device}"

    engine = CTEngine([DeviceEvidence(min_events=60)])
    run = process_real(engine, device_key)
    ts = BASE_TS
    for row in train_rows:
        run(make_tuple(device, row, ts))
        ts += 1

    benign_vals, benign_persisted = [], []
    for row in test_benign_rows:
        d, p = run(make_tuple(device, row, ts))
        ts += 1
        benign_vals.append(d.evidence.device)
        if p is not None:
            benign_persisted.append(p)

    trained_snapshot = copy.deepcopy(engine)

    per_class = {}
    for cls in ATTACK_CLASSES:
        apath = DATASET_DIR / f"{device}.{cls}.csv"
        atk_rows = read_capped(apath, CAP_ATTACK)
        if not atk_rows:
            continue
        cls_engine = copy.deepcopy(trained_snapshot)
        cls_run = process_real(cls_engine, device_key)
        cls_ts = ts if os.environ.get("CONTINUE_TS") else BASE_TS
        attack_vals, attack_persisted = [], []
        for row in atk_rows:
            d, p = cls_run(make_tuple(device, row, cls_ts))
            cls_ts += 1
            attack_vals.append(d.evidence.device)
            if p is not None:
                attack_persisted.append(p)
        auc_ev = auc_mannwhitney(benign_vals, attack_vals)
        auc_pers = auc_mannwhitney(attack_persisted, benign_persisted)
        # Saturation check (this fix's actual acceptance criterion): are
        # BOTH benign and attack evidence.device pinned at the identical
        # value for this class - the round-5 failure mode on devices 4/8/9,
        # where the decision layer can no longer tell benign from attack
        # because both were pushed off the same narrow-band cliff edge.
        benign_set = set(round(v, 6) for v in benign_vals)
        attack_set = set(round(v, 6) for v in attack_vals)
        saturated = len(benign_set) == 1 and len(attack_set) == 1 and benign_set == attack_set
        per_class[cls] = {
            "auc_evidence_device": round(auc_ev, 4) if auc_ev is not None else None,
            "auc_persisted_severity": round(auc_pers, 4) if auc_pers is not None else None,
            "benign_n": len(benign_vals), "attack_n": len(attack_vals),
            "saturated_benign_and_attack_pinned_identical": saturated,
        }

    aucs_ev = [v["auc_evidence_device"] for v in per_class.values() if v["auc_evidence_device"] is not None]
    aucs_p = [v["auc_persisted_severity"] for v in per_class.values() if v["auc_persisted_severity"] is not None]
    any_saturated = any(v["saturated_benign_and_attack_pinned_identical"] for v in per_class.values())
    return {
        "device": device,
        "per_class": per_class,
        "mean_auc_evidence_device": round(sum(aucs_ev) / len(aucs_ev), 4) if aucs_ev else None,
        "mean_auc_persisted_severity": round(sum(aucs_p) / len(aucs_p), 4) if aucs_p else None,
        "any_class_saturated": any_saturated,
    }


def main():
    before = {}
    if BEFORE_REPORT_PATH.exists():
        b = json.loads(BEFORE_REPORT_PATH.read_text())
        for r in b["results_per_device"]:
            if "error" not in r:
                before[r["device"]] = r["mean_auc_persisted_severity"]

    results = [run_device(d) for d in DEVICES]
    devices_saturated = []
    for r in results:
        if "error" in r:
            print(f"dev{r['device']}: {r['error']}")
            continue
        b = before.get(r["device"])
        a = r["mean_auc_persisted_severity"]
        print(f"dev{r['device']}: before(fix1+2)={b} after(fix1+2+3)={a} "
              f"evidence_auc={r['mean_auc_evidence_device']} any_class_saturated={r['any_class_saturated']}")
        if r["any_class_saturated"]:
            devices_saturated.append(r["device"])

    report = {
        "task": "Fix 3: relative band-width floor, applied cumulatively on top of Fix 1+2 (round 6)",
        "change": (
            "hi = lo + max(gap*3.0, BAND_FLOOR_STD_MULT*floor_std, 4.0) - the old fixed 4.0 floor "
            "is kept as a hard minimum (so devices whose spread doesn't justify widening see no "
            "change at all - this avoided a regression a pure 0.5-floor first attempt caused on "
            "the simulator's near-silent devices, caught and reverted before this report), but a "
            "device whose OWN natural spread is wide can now widen its band proportionally. "
            "floor_std is the WARM-UP sample's std, fixed once and reused for every later "
            "recalibration - NOT the rolling reservoir's own std, which was tried first and found "
            "circular: only events that already pass the CURRENT band enter the reservoir, so a "
            "band that narrows admits an even narrower sample next time, with nothing to stop it. "
            "The warm-up sample is taken before any gating exists, so it stays representative."
        ),
        "second_bug_found_and_fixed_during_this_measurement": (
            "The saturation on devices 3/4/8/9 turned out not to be a band-width problem at all: "
            "held-out benign test events were scoring persisted severity ~12.0-28.0 - exactly "
            "Page-Hinkley's CUSUM_FORCE floor, not a calibration artifact. Root cause: Fix 1 left "
            "ph_payload.update() unconditional ('needs to see everything to detect drift', per "
            "Fix 1's own reasoning) - but once st.payload freezes under Fix 1's gate, a persistent "
            "bias in z_payload can no longer be absorbed into a new baseline, so PH's own "
            "cumulative drift statistic never gets the chance to return toward its self-centering "
            "equilibrium either, and can grow without bound (measured: m-min_m up to 17422 on "
            "device 8, versus the lam=12.0 firing threshold). Fixed by applying the SAME "
            "decision-gated-learning principle to ph_payload: split _PageHinkley into peek() "
            "(non-mutating, used for scoring) and commit() (only called when the event was not "
            "flagged, same condition as payload/rate/mahal). This alone resolved devices 8 and 9."
        ),
        "before_source": "fix2_auc.json (Fix 1+2, same offset-200 calibration)",
        "acceptance_target": "no device shows 100% of benign AND 100% of attack pinned at the same value (the saturation check)",
        "devices_with_any_saturated_class": devices_saturated,
        "acceptance_met": len(devices_saturated) == 0,
        "residual_finding_devices_3_and_4": (
            "Devices 3 and 4 still saturate after the PH fix, and root-causing them further "
            "surfaces a genuine, structural property of decision-gated learning itself, not "
            "another isolated bug: once ANY gated component (payload mean, or PH's own state) "
            "gets flagged, nothing in the current design lets it recover, because recovery "
            "requires exactly the kind of update the gate is now withholding. Device 3 shows a "
            "marginal case: PH's cumulative statistic crossed just over lam=12.0 at some point "
            "(m-min_m=13.08, not a runaway blowup) and then froze there, since it never gets "
            "another chance to update. Device 4 shows a different and more fundamental trigger: "
            "its real benign payload feature has a genuine, continuous slow drift in the raw "
            "N-BaIoT data itself (measured directly: 1255 to 1375+ over just 300 consecutive rows "
            "of real, labelled-benign traffic, still climbing) - and once that drift carries "
            "payload's z-score out of the calibrated band, the gate that correctly resists a "
            "SUSTAINED ATTACK also, by the same logic, permanently resists tracking SUSTAINED "
            "LEGITIMATE DRIFT, because the two look identical to a detector that only sees "
            "'deviation that keeps not going away.' This is the tradeoff the round-6 regression "
            "guard was written to catch, not something to patch silently: Fix 1 trades away the "
            "ability to adapt to legitimate slow drift in exchange for resisting attack capture, "
            "and device 4's real data is a genuine case where that trade has a real cost. Left "
            "as-is for this report rather than patched further, since a real fix here (e.g. some "
            "kind of bounded recovery/probation path back into learning) is a new design decision, "
            "not a continuation of the three fixes as specified."
        ),
        "results_per_device": results,
    }
    REPORT_PATH.parent.mkdir(exist_ok=True)
    REPORT_PATH.write_text(json.dumps(report, indent=2))
    print(f"\nAcceptance (no saturated device/class): {'MET' if not devices_saturated else 'NOT MET'}")
    print(f"Devices with a saturated class: {devices_saturated}")
    print(f"Wrote {REPORT_PATH}")


if __name__ == "__main__":
    main()
