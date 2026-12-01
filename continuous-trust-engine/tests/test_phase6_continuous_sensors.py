"""Phase 6 — continuous environmental sensors (temperature, power, CO2, ...).

Closes the gap that a categorical Markov/prior model cannot cover: raw numeric
readings. Three things must hold:

  1. a steady sensor keeps FULL trust                       (no new false positives)
  2. a SUDDEN jump (Stuxnet-style overvoltage) sinks trust  (EWMA robust z / EWD)
  3. a SLOW creep sinks trust                               (Page-Hinkley)

and the discrete path must still behave exactly as before.
"""

from __future__ import annotations

import random

from cte.contracts import DeviceStateSnapshot
from cte.evidence.environment import EnvironmentEvidence
from cte.event_tuple import UniversalEventTuple


def _tup(ts: int, res: str = "r_frontlock") -> UniversalEventTuple:
    return UniversalEventTuple(
        event_type="actuation",
        actor={"device_id": "d1", "user_id": "u1"},
        target={"resource_id": res, "dst_ip": "10.0.0.5"},
        action="actuate",
        observation={"payload_bytes": 200, "msg_type": 1},
        context={"policy_status": "ALLOW"},
        ts=ts, hour_of_day=(ts // 3600) % 24, day_of_week=(ts // 86400) % 7,
    )


def _run(readings, sensor="temperature"):
    """Feed a list of readings through a fresh extractor; return the evidence values."""
    state = {"snap": None}
    env = EnvironmentEvidence(state_provider=lambda: state["snap"])
    out = []
    for i, x in enumerate(readings):
        # alarm_armed known: on the lock, unknown physical state is floored (validity gate)
        state["snap"] = DeviceStateSnapshot(ts=i, sensors={sensor: x}, occupancy=True, alarm_armed=False)
        out.append(env.process(_tup(1_700_000_000 + i * 60)).value)
    return out


def test_steady_sensor_keeps_full_trust():
    rng = random.Random(7)
    vals = _run([22.0 + rng.gauss(0, 0.2) for _ in range(120)])
    tail = vals[60:]
    assert min(tail) > 0.5, f"steady sensor lost trust: min={min(tail)}"


def test_sudden_spike_sinks_trust():
    rng = random.Random(7)
    normal = [22.0 + rng.gauss(0, 0.2) for _ in range(80)]
    vals = _run(normal + [500.0])          # spoofed reading / overvoltage
    assert vals[-1] < 0.5, f"sudden spike not caught: value={vals[-1]}"


def test_slow_drift_sinks_trust():
    rng = random.Random(7)
    normal = [22.0 + rng.gauss(0, 0.2) for _ in range(80)]
    creep = [22.0 + 0.25 * k + rng.gauss(0, 0.2) for k in range(1, 61)]
    vals = _run(normal + creep)
    assert min(vals[-30:]) < 0.5, f"slow creep not caught: min={min(vals[-30:])}"


def test_booleans_do_not_enter_the_continuous_path():
    """bool is an int subclass in Python — it must stay on the categorical path."""
    state = {"snap": None}
    env = EnvironmentEvidence(state_provider=lambda: state["snap"])
    for i in range(40):
        state["snap"] = DeviceStateSnapshot(
            ts=i, sensors={"contact": True, "motion": False}, occupancy=True)
        env.process(_tup(1_700_000_000 + i * 60))
    assert env._sensors == {}, "a boolean leaked into the continuous trackers"


def test_discrete_precondition_still_works():
    """Regression: the learned occupancy prior must still flag a lock actuated
    in an empty house after the categorical baseline is established."""
    state = {"snap": None}
    env = EnvironmentEvidence(state_provider=lambda: state["snap"])
    for i in range(40):                                   # always home
        state["snap"] = DeviceStateSnapshot(ts=i, sensors={}, occupancy=True)
        env.process(_tup(1_700_000_000 + i * 60))
    state["snap"] = DeviceStateSnapshot(ts=99, sensors={}, occupancy=False)
    ev = env.process(_tup(1_700_009_999))
    assert ev.value < 0.5, f"empty-house actuation not flagged: {ev.value}"
    assert "env_precondition" in ev.reason


if __name__ == "__main__":
    for fn in [test_steady_sensor_keeps_full_trust, test_sudden_spike_sinks_trust,
               test_slow_drift_sinks_trust, test_booleans_do_not_enter_the_continuous_path,
               test_discrete_precondition_still_works]:
        fn()
        print("ok", fn.__name__)
