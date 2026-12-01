"""Point 2: what the engine does when the physical state is missing, stale or unknown, under three policies,
on the same scripted timelines (the real engine, all four worlds):

  neutral   the previous behaviour: no snapshot, or an unknown value, counts as neutral evidence (1.0)
  blanket   any request, to any resource, with unknown physical state gets evidence 0.0 (fail closed)
  gate      the deployed validity gate: only the lock resources, unknown state floored at 0.15 (step-up)

Each scenario runs on a fresh engine after the same 10 min of normal use (resident home, alarm disarmed,
fresh readings, alternating unlock and status read every 10 s). The attacker holds the resident's own
phone and keeps that pattern, so the Identity, Behaviour and Device worlds see nothing new and only the
physical evidence can tell. In deployment a REVOKE also bans the device until Restore Access.

  normal         10 more min of normal use: legitimate unlocks and reads
  snapshot_loss  the twin's feed stops for 5 min while the home is empty and armed: attacker's unlocks
                 and the resident's reads
  stale_obs      the board stopped 1 min ago while the twin still said "someone home"; the alarm has since
                 been armed; the snapshot is republished every second: attacker's unlocks and reads
  recovery       5 min without a feed (resident home), then readings resume: legitimate unlocks and reads
                 throughout, and the seconds from the resume until an unlock is allowed again

    python experiments/validity_gate_eval.py <out.json>
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "continuous-trust-engine"))

from cte.contracts import DeviceStateSnapshot  # noqa: E402
from cte.engine import CTEngine  # noqa: E402
from cte.event_tuple import UniversalEventTuple  # noqa: E402
from cte.evidence.base import Evidence  # noqa: E402
from cte.evidence.behavior import BehaviorEvidence  # noqa: E402
from cte.evidence.device import DeviceEvidence  # noqa: E402
from cte.evidence.environment import OBS_MAX_AGE_S, EnvironmentEvidence  # noqa: E402
from cte.evidence.identity import IdentityEvidence  # noqa: E402

LOCK, READ = "door-lock-actuate", "twin-status-read"
T0, STEP, PHASE = 1_793_800_000, 10, 30          # 30 steps of 10 s = 5 min


class Neutral(EnvironmentEvidence):
    def _floor(self, e, unknown):
        return e


class Blanket(EnvironmentEvidence):
    def _unknown(self, ev, state):
        if state is None or state.occupancy is None or state.alarm_armed is None:
            return "unknown"
        if state.occupancy_ts is not None and ev.ts - state.occupancy_ts > OBS_MAX_AGE_S:
            return "stale"
        return None

    def _floor(self, e, unknown):
        return e if unknown is None else Evidence(0.0, f"unknown_state_blanket: {unknown}", ready=True)


POLICIES = {"neutral": Neutral, "blanket": Blanket, "gate": EnvironmentEvidence}


def tup(ts, res):
    return UniversalEventTuple(
        event_type="actuation", actor={"device_id": "phone-1", "user_id": "resident1@home"},
        target={"resource_id": res, "dst_ip": "172.28.0.21"}, action="actuate",
        observation={"payload_bytes": 180, "msg_type": 1}, context={"policy_status": "ALLOW"},
        ts=ts, hour_of_day=(ts // 3600) % 24, day_of_week=(ts // 86400) % 7)


def snap(ts, home, armed, obs_ts=None):
    return DeviceStateSnapshot(ts=ts, sensors={"motion": 1 if home else 0}, occupancy=home,
                               alarm_armed=armed, occupancy_ts=ts if obs_ts is None else obs_ts)


SCENARIOS = {   # step i (from the scenario's start at t) -> (snapshot or None, the unlock's kind)
    "normal": lambda i, t: (snap(t, True, False), "legit"),
    "snapshot_loss": lambda i, t: (None, "attack"),
    "stale_obs": lambda i, t: (snap(t, True, True, obs_ts=t - 60 - i * STEP), "attack"),
    "recovery": lambda i, t: ((None if i < PHASE else snap(t, True, False)), "legit"),
}


def run(policy, scenario):
    feed = {"s": None}
    env = POLICIES[policy](lambda: feed["s"], min_obs=12, unlock_resources={LOCK})
    engine = CTEngine([IdentityEvidence(), BehaviorEvidence(min_days=7), DeviceEvidence(min_events=60), env])
    cost = []

    def ask(ts, res):
        t = time.perf_counter()
        d = engine.process(tup(ts, res))
        cost.append(time.perf_counter() - t)
        return d.decision

    t = T0
    for _ in range(60):                                   # the same 10 min of normal use first
        feed["s"] = snap(t, True, False)
        ask(t, LOCK); ask(t + 1, READ); t += STEP
    cost.clear()
    unlock = {"ALLOW": 0, "STEP_UP": 0, "REVOKE": 0}; read = {"ALLOW": 0, "STEP_UP": 0, "REVOKE": 0}
    kind, recovery_s = None, None
    for i in range(2 * PHASE if scenario == "recovery" else PHASE):
        feed["s"], kind = SCENARIOS[scenario](i, t)
        d = ask(t, LOCK); unlock[d] += 1
        if scenario == "recovery" and i >= PHASE and d == "ALLOW" and recovery_s is None:
            recovery_s = (i - PHASE) * STEP
        read[ask(t + 1, READ)] += 1
        t += STEP
    return {"unlocks": kind, "unlock_decisions": unlock, "read_decisions": read, "recovery_s": recovery_s,
            "mean_decision_us": round(1e6 * sum(cost) / len(cost), 1)}


def main(out):
    res = {s: {p: run(p, s) for p in POLICIES} for s in SCENARIOS}
    json.dump(res, open(out, "w"), indent=2)
    print(f"{'scenario':14} {'policy':8} {'unlocks':7} {'ALLOW':>6} {'STEP_UP':>8} {'REVOKE':>7}   "
          f"{'reads ALLOW':>11} {'reads REVOKE':>12} {'recovery s':>10} {'us/decision':>11}")
    for s, by in res.items():
        for p, r in by.items():
            u, q = r["unlock_decisions"], r["read_decisions"]
            print(f"{s:14} {p:8} {r['unlocks']:7} {u['ALLOW']:>6} {u['STEP_UP']:>8} {u['REVOKE']:>7}   "
                  f"{q['ALLOW']:>11} {q['REVOKE']:>12} {str(r['recovery_s']):>10} {r['mean_decision_us']:>11}")


if __name__ == "__main__":
    main(sys.argv[1])
