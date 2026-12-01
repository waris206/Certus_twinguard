"""Validity gate (environment.py, UNKNOWN_EVIDENCE): on a lock resource, missing, stale or unknown
physical state must not end in ALLOW; it asks for proof (step-up) and never revokes on its own. Other
resources are judged as before."""
from fastapi.testclient import TestClient

from cte.contracts import DeviceStateSnapshot
from cte.event_tuple import UniversalEventTuple
from cte.evidence.environment import OBS_MAX_AGE_S, UNKNOWN_EVIDENCE, EnvironmentEvidence
from cte.service import LiveStateFeed, create_service_app

T0 = 1_751_700_000
LOCK, READ = "r_frontlock", "r_status_read"


def _act(ts, res=LOCK):
    return UniversalEventTuple(
        event_type="actuation", actor={"device_id": "d1", "user_id": "u1"},
        target={"resource_id": res, "dst_ip": "172.28.0.21"}, action="actuate",
        observation={"payload_bytes": 200, "msg_type": 1}, context={"policy_status": "ALLOW"},
        ts=ts, hour_of_day=(ts // 3600) % 24, day_of_week=(ts // 86400) % 7)


def _env(snap):
    state = {"snap": snap}
    return EnvironmentEvidence(state_provider=lambda: state["snap"], min_obs=12), state


def _home(ts, **kw):
    return DeviceStateSnapshot(**{"ts": ts, "sensors": {"motion": 1}, "occupancy": True, "alarm_armed": False, **kw})


def test_missing_snapshot_on_the_lock_asks_for_proof():
    env, _ = _env(None)
    ev = env.process(_act(T0))
    assert ev.value == UNKNOWN_EVIDENCE and "physical_state_unknown" in ev.reason


def test_a_republished_snapshot_with_an_old_occupancy_observation_asks_for_proof():
    t = T0 + 600
    env, _ = _env(_home(t, occupancy_ts=t - OBS_MAX_AGE_S - 5))   # the snapshot is new, the reading is not
    ev = env.process(_act(t))
    assert ev.value == UNKNOWN_EVIDENCE and "occupancy observed" in ev.reason


def test_a_fresh_occupancy_observation_is_judged_as_before():
    t = T0 + 600
    env, _ = _env(_home(t, occupancy_ts=t - 2))
    assert env.process(_act(t)).value > UNKNOWN_EVIDENCE


def test_unknown_alarm_after_a_twin_restart_asks_for_proof():
    env, _ = _env(_home(T0, alarm_armed=None))
    ev = env.process(_act(T0))
    assert ev.value == UNKNOWN_EVIDENCE and "alarm state unknown" in ev.reason


def test_a_read_resource_without_a_snapshot_is_unaffected():
    env, _ = _env(None)
    assert env.process(_act(T0, res=READ)).value == 1.0


def test_stale_occupancy_does_not_fire_the_safety_rule():
    """An old "nobody home" is Unknown, not a fact: step-up, not revoke."""
    t = T0 + 600
    env, _ = _env(_home(t, occupancy=False, alarm_armed=True, occupancy_ts=t - OBS_MAX_AGE_S - 5))
    assert env.process(_act(t)).value == UNKNOWN_EVIDENCE
    env, _ = _env(_home(t, occupancy=False, alarm_armed=True, occupancy_ts=t - 2))
    assert env.process(_act(t)).value == 0.0


def test_unknown_state_on_the_lock_steps_up_and_never_revokes():
    client = TestClient(create_service_app(state_feed=LiveStateFeed(max_age_s=30), sink=lambda d: None))
    ev = {"sender_device_id": "dev-1", "user_id": "alice@home.local", "resource_id": LOCK,
          "dst_ip": "172.28.0.21", "msg_type": 1, "payload_bytes": 120, "policy_status": "ALLOW"}
    decisions = [client.post("/decide", json={"event": {**ev, "ts": T0 + i}}).json()["decision"]
                 for i in range(10)]
    assert decisions == ["STEP_UP"] * 10
