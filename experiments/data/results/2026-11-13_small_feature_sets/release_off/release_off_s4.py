"""Engine on N-BaIoT's four columns (compare_models SMALL_SETS["s4"]), forward clock, with the 900 s
release and with it off. Full-window AUC of the Device evidence, mean over classes, then devices.

    python release_off_s4.py <repo> <nbaiot csv dir> <900|off>
"""
import copy
import sys
from pathlib import Path

import numpy as np
from sklearn.metrics import roc_auc_score

repo = Path(sys.argv[1])
sys.path.insert(0, str(repo / "experiments"))
sys.path.insert(0, str(repo / "continuous-trust-engine"))
import compare_models as cm
from cte.contracts import TelemetryEvent
from cte.engine import CTEngine
from cte.event_tuple import UniversalEventTuple
from cte.evidence.device import DeviceEvidence

data = Path(sys.argv[2])
release = None if sys.argv[3] == "off" else float(sys.argv[3])
cols = cm.SMALL_SETS["s4"]
pi = cols.index(cm.ENGINE_COLUMN)
caps = {"benign": cm.CAP_BENIGN, "attack": cm.CAP_ATTACK, "rf": 0}


def run(eng, rows, ts):
    scores = []
    for row in rows:
        feats = dict(zip(cols, row.tolist()))
        e = TelemetryEvent(ts=ts, sender_device_id="d", user_id="u", resource_id="r", dst_ip="0.0.0.0",
                           msg_type=1, payload_bytes=max(0, int(row[pi])), policy_status="ALLOW",
                           flow_features=feats)
        ts += 1
        scores.append(1 - eng.process(UniversalEventTuple.from_telemetry(e)).evidence.device)
    return np.array(scores), ts


per_dev = []
for dev in range(1, 10):
    d = cm.load_device(data, dev, cols, caps, False)
    kw = {} if release == 900 else {"adapt_after_s": release}
    eng = CTEngine([DeviceEvidence(min_events=60, **kw)])
    _, ts = run(eng, d["train"], cm.BASE_TS)
    normal, ts = run(eng, d["normal"], ts)
    aucs = []
    for rows in d["attacks"].values():
        attack, _ = run(copy.deepcopy(eng), rows, ts)   # forward clock: attack follows the normal test
        aucs.append(roc_auc_score(np.r_[np.zeros(len(normal)), np.ones(len(attack))], np.r_[normal, attack]))
    per_dev.append(float(np.mean(aucs)))
    print(dev, round(per_dev[-1], 3), flush=True)
print("MEAN", round(float(np.mean(per_dev)), 3))
