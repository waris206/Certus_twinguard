"""Phase 8 — fixes found by the 5 Nov 2026 lab day and the Wi-Fi camera captures.

1. A fast device's warm-up waits for its rate window to fill (the camera finished
   a 60-event warm-up in two seconds on a fraction of its real rate).
2. Decision-gated learning has a bounded release: a deviation that persists
   ADAPT_AFTER_S with no other world corroborating it starts one fresh warm-up;
   a corroborated one never does, and a short one is still flagged.
3. On/off sensors that arrive as 0/1 numbers stay off the continuous path; a
   hazard (flame, gas) at an actuation, or shortly before it, asks for proof.
4. A sensor the home has reported before and that is now missing (the twin
   drops stale sensors) asks for proof instead of being ignored.
"""

from __future__ import annotations

from cte.contracts import DeviceStateSnapshot, TelemetryEvent
from cte.engine import CTEngine
from cte.evidence.device import ADAPT_AFTER_S, RATE_WINDOW_S, DeviceEvidence
from cte.evidence.environment import (HAZARD_HOLD_S, SILENT_EVIDENCE, EnvironmentEvidence)
from cte.event_tuple import UniversalEventTuple

T0 = 1_700_000_000


def _tel(ts: int, payload: int, device: str = "cam") -> UniversalEventTuple:
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=ts, sender_device_id=device, user_id="u", resource_id="r", dst_ip="10.0.0.2",
        msg_type=1, payload_bytes=payload, policy_status="ALLOW"))


def _act(ts: int, res: str = "r_frontlock") -> UniversalEventTuple:
    return UniversalEventTuple(
        event_type="actuation", actor={"device_id": "d1", "user_id": "u1"},
        target={"resource_id": res, "dst_ip": "10.0.0.5"}, action="actuate",
        observation={"payload_bytes": 200, "msg_type": 1}, context={"policy_status": "ALLOW"},
        ts=ts, hour_of_day=(ts // 3600) % 24, day_of_week=(ts // 86400) % 7)


def _stream(dev, start, seconds, per_s, payload):
    out = []
    for s in range(seconds):
        for _ in range(per_s):
            out.append(dev.process(_tel(start + s, payload)))
    return out


# 1 -------------------------------------------------------------------------------------------

def test_fast_device_warm_up_spans_the_rate_window():
    dev = DeviceEvidence(min_events=60)
    out = _stream(dev, T0, RATE_WINDOW_S - 1, 20, 500)   # 20 events/s, 1180 events
    assert all(not e.ready for e in out), "calibrated before the rate window was full"
    out = _stream(dev, T0 + RATE_WINDOW_S, 5, 20, 500)
    assert out[-1].ready, "never calibrated after the rate window filled"


def test_steady_fast_device_is_not_flagged_after_warm_up():
    dev = DeviceEvidence(min_events=60)
    out = _stream(dev, T0, 300, 20, 500)
    ready = [e.value for e in out if e.ready]
    assert ready and min(ready) >= 0.5, f"steady 20/s device flagged: min={min(ready)}"


# 2 -------------------------------------------------------------------------------------------

def _level_shift(adapt_after_s, corroborate=False, shift_s=ADAPT_AFTER_S + 120):
    dev = DeviceEvidence(min_events=60, adapt_after_s=adapt_after_s)
    t = T0
    for s in range(600):                                  # one event/s, payload 200
        dev.process(_tel(t, 200 + (s % 3))); t += 1
    vals = []
    for s in range(shift_s):                              # new level: payload 600
        dev.corroborated = corroborate
        vals.append(dev.process(_tel(t, 600 + (s % 3)))); t += 1
    return vals


def test_short_shift_is_flagged():
    vals = _level_shift(ADAPT_AFTER_S, shift_s=60)
    assert min(e.value for e in vals if e.ready) < 0.5, "a new payload level was never flagged"


def test_persistent_uncorroborated_shift_rebaselines():
    vals = _level_shift(ADAPT_AFTER_S)
    assert min(e.value for e in vals[:60] if e.ready) < 0.5, "shift not flagged at first"
    assert any("re-baseline" in e.reason for e in vals), "never re-baselined"
    tail = [e.value for e in vals[-30:] if e.ready]
    assert tail and min(tail) >= 0.5, f"still flagged after re-baseline: {min(tail) if tail else None}"


def test_corroborated_shift_never_rebaselines():
    vals = _level_shift(ADAPT_AFTER_S, corroborate=True)
    assert not any("re-baseline" in e.reason for e in vals)
    assert min(e.value for e in vals[-30:]) < 0.5, "corroborated attack was absorbed"


def test_release_off_keeps_strict_gating():
    vals = _level_shift(None)
    assert not any("re-baseline" in e.reason for e in vals)


def test_engine_passes_corroboration_between_worlds():
    class Low:
        world = "behavior"

        def process(self, ev):
            from cte.evidence.base import Evidence
            return Evidence(0.0, "test: always anomalous")

    dev = DeviceEvidence(min_events=60)
    engine = CTEngine([dev, Low()])
    engine.process(_tel(T0, 200))
    engine.process(_tel(T0 + 1, 200))
    assert dev.corroborated is True


# 3 -------------------------------------------------------------------------------------------

def _env_home(n=40, **extra):
    state = {"snap": None}
    env = EnvironmentEvidence(state_provider=lambda: state["snap"], min_obs=12)
    for i in range(n):
        state["snap"] = DeviceStateSnapshot(
            ts=T0 + i * 60, occupancy=True, alarm_armed=False,
            sensors={"temperature": 24.0, "flame": 0.0, "smoke": 0.0, "motion": 1.0, "contact": 0.0, **extra})
        env.process(_act(T0 + i * 60))
    return env, state


def test_numeric_on_off_sensors_stay_off_the_continuous_path():
    env, _ = _env_home()
    assert set(env._sensors) == {"temperature"}


def test_flame_shortly_before_an_actuation_asks_for_proof():
    env, state = _env_home()
    t = T0 + 40 * 60
    state["snap"] = DeviceStateSnapshot(ts=t, occupancy=True, alarm_armed=False, sensors={
        "temperature": 24.0, "flame": 1.0, "smoke": 0.0, "motion": 1.0, "contact": 0.0})
    env.observe_state(state["snap"])                                    # flame seen ...
    state["snap"] = DeviceStateSnapshot(ts=t + HAZARD_HOLD_S - 10, occupancy=True, alarm_armed=False,
                                        sensors={"temperature": 24.0, "flame": 0.0, "smoke": 0.0,
                                                 "motion": 1.0, "contact": 0.0})
    ev = env.process(_act(t + HAZARD_HOLD_S - 10))                      # ... gone at the unlock
    assert 0.10 <= ev.value < 0.25, f"hazard should step up, not revoke or pass: {ev.value}"
    assert "flame=True" in ev.reason


def test_flame_long_before_an_actuation_is_ignored():
    env, state = _env_home()
    t = T0 + 40 * 60
    env.observe_state(DeviceStateSnapshot(ts=t, occupancy=True, sensors={"flame": 1.0}))
    state["snap"] = DeviceStateSnapshot(ts=t + HAZARD_HOLD_S + 30, occupancy=True, alarm_armed=False,
                                        sensors={"temperature": 24.0, "flame": 0.0, "smoke": 0.0,
                                                 "motion": 1.0, "contact": 0.0})
    assert env.process(_act(t + HAZARD_HOLD_S + 30)).value >= 0.5


# 4 -------------------------------------------------------------------------------------------

def test_missing_sensors_ask_for_proof():
    env, state = _env_home()
    state["snap"] = DeviceStateSnapshot(ts=T0 + 41 * 60, occupancy=None, alarm_armed=False, sensors={})
    ev = env.process(_act(T0 + 41 * 60))
    assert ev.value == SILENT_EVIDENCE and "sensors_silent" in ev.reason


def test_rare_precondition_from_warm_up_is_released_when_it_persists():
    """Warm-up in an empty home made "someone is home" rare forever (5 Nov: P=0.002)."""
    state = {"snap": None}
    env = EnvironmentEvidence(state_provider=lambda: state["snap"], min_obs=12)
    t = T0
    for _ in range(12):                                   # warm-up: nobody home
        state["snap"] = DeviceStateSnapshot(ts=t, sensors={}, occupancy=False, alarm_armed=False)
        env.process(_act(t)); t += 30
    vals = []
    for _ in range(60):                                   # residents home for 30 min
        state["snap"] = DeviceStateSnapshot(ts=t, sensors={}, occupancy=True, alarm_armed=False)
        vals.append(env.process(_act(t)).value); t += 30
    assert min(vals[:3]) < 0.5, "a precondition never seen in warm-up should be flagged at first"
    assert vals[-1] >= 0.5, f"still flagged after persisting {60 * 30}s: {vals[-1]}"


# 5 -------------------------------------------------------------------------------------------

def test_silence_restarts_the_hold_clock():
    """A device that sends a few requests a day must not re-baseline on its next small
    deviation just because hours passed since an earlier one (the clock counts activity)."""
    dev = DeviceEvidence(min_events=60)
    t = T0
    for s in range(600):
        dev.process(_tel(t, 200 + (s % 3))); t += 1
    for day in range(3):                       # one deviating request per day, hours apart
        t += 6 * 3600
        for _ in range(8):
            e = dev.process(_tel(t, 900)); t += 1
            assert "re-baseline" not in e.reason, f"re-baselined after a silence on day {day}"


def test_packets_of_one_request_are_one_action_in_the_sequence():
    """One request is several packets; switching resource between requests is ordinary."""
    from cte.evidence.behavior import BehaviorEvidence
    beh = BehaviorEvidence(min_days=7)
    t, worst = T0, 1.0
    for day in range(10):
        t = T0 + day * 86400 + 9 * 3600
        for res in ("view", "lock", "lock", "view", "view"):  # one session of requests, 7 packets each
            for _ in range(7):
                ev = UniversalEventTuple.from_telemetry(TelemetryEvent(
                    ts=t, sender_device_id="phone", user_id="r1", resource_id=res,
                    dst_ip="10.0.0.2", msg_type=1, payload_bytes=60, policy_status="ALLOW"))
                v = beh.process(ev)
                if day >= 8:
                    worst = min(worst, v.value)
            t += 120
    assert worst >= 0.5, f"an ordinary session of requests flagged as out of sequence: {worst}"
