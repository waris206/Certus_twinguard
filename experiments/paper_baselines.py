"""The supervisor's three system-level baselines, on the laboratory day, from the recorded replay
(lab.json) and the decision study (no reruns):

  static zero trust         authentication and resource policy only. Every labelled request on the lab day
                            was sent by an enrolled user to a resource its policy allows (the anomalies
                            are physical, not policy violations), so it flags nothing.
  continuous ZT, no twin    Identity, Device and Behaviour worlds, no Environment world: the decision
                            study's "without environment" rerun.
  physical rule-based       static policy plus the hand-written safety rule only (unlock-class action while
                            the home is unoccupied and armed), with no learned world: a step is flagged when
                            the safety rule fired on one of its events (reason "dangerous_precondition").

    python experiments/paper_baselines.py experiments/data/results <out.json>
"""
import json
import sys
from collections import defaultdict
from pathlib import Path

R = Path(sys.argv[1]) / "2026-11-19_final"
lab = json.load(open(R / "core" / "lab.json"))
steps = [s for s in lab["steps"] if s["events"]]
GROUP = {"unlock_while_away": "Remote unlock, home empty and armed", "ldr_covered": "Light sensor covered",
         "dht_warmed": "Temperature/humidity sensor warmed", "unplugged": "Sensor board unplugged",
         "spoofed": "Spoofed 80 C reading", "flame_1": "Flame near an unlock", "flame_2": "Flame near an unlock",
         "flame_3": "Flame near an unlock", "gas_1": "Gas near an unlock", "gas_2": "Gas near an unlock",
         "slow_warm": "Slow warming"}


def rule_fired(s):
    return any(str(r).startswith("dangerous_precondition") for r in s["reasons"])


rows = defaultdict(lambda: {"n": 0, "twinguard": 0, "rule_based": 0})
for s in steps:
    g = GROUP.get(s["step"], "Normal steps") if s["expect"] == "anomaly" else "Normal steps"
    rows[g]["n"] += 1
    rows[g]["twinguard"] += bool(s["flagged"])
    rows[g]["rule_based"] += rule_fired(s)

ds = json.load(open(R / "decision" / "decision_study.json"))
no_env = ds["ablation"]["without_environment"]["lab"]
an = [s for s in steps if s["expect"] == "anomaly"]
no = [s for s in steps if s["expect"] != "anomaly"]
out = {
    "lab_rows": dict(rows),
    "lab_totals": {
        "twinguard": {"detected": sum(s["flagged"] for s in an), "false_alarms": sum(s["flagged"] for s in no)},
        "static_zero_trust": {"detected": 0, "false_alarms": 0},
        "continuous_zt_without_twin": {"detected": no_env["detected_n"], "false_alarms": no_env["false_alarms_n"]},
        "physical_rule_based": {"detected": sum(rule_fired(s) for s in an), "false_alarms": sum(rule_fired(s) for s in no)},
        "anomaly_steps": len(an), "normal_steps": len(no)},
    "check_paper": {"detected": lab["anomalies_detected"], "normal_flagged": lab["normal_steps_flagged"]},
}
Path(sys.argv[2]).write_text(json.dumps(out, indent=1))
print(json.dumps(out, indent=1))
