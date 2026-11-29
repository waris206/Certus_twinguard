"""Phase 4 — UC-1.2 Environment world: learned preconditions + occupancy.

After learning that a home's locks/garage are actuated only when someone is home
and the alarm is disarmed, an actuation that contradicts the physical state
(door-unlock with occupancy=0, garage-open while armed) is flagged by the
Environment world — while state-consistent actuations pass."""

from cte.engine import CTEngine
from cte.evidence.behavior import BehaviorEvidence
from cte.evidence.device import DeviceEvidence
from cte.evidence.environment import EnvironmentEvidence
from cte.event_tuple import UniversalEventTuple
from harness.mock_sink import MockEnforcementSink
from harness.mock_state_feed import MockStateFeed
from harness.simulator import HomeProfile, generate_normal


def build():
    sink = MockEnforcementSink()
    feed = MockStateFeed()
    feed.set(occupancy=True, alarm_armed=False)  # normal: someone home, alarm off
    engine = CTEngine(
        [BehaviorEvidence(min_days=7), DeviceEvidence(min_events=60),
         EnvironmentEvidence(feed.current, min_obs=10)],
        sink=sink,
    )
    return engine, sink, feed


def _feed(engine, events):
    return [engine.process(UniversalEventTuple.from_telemetry(e)) for e in events]


def test_normal_state_no_environment_flags():
    engine, sink, feed = build()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    env_flags = [d for d in sink.enforced if d.worst_world == "environment"]
    assert env_flags == [], f"unexpected env flags: {[d.reason for d in env_flags]}"


def test_unlock_with_no_occupancy_is_flagged():
    engine, sink, feed = build()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    # in-pattern hour + normal payload → Behavior/Device are fine; only Environment differs
    from harness.simulator import inject_off_hours_actuation
    ev = inject_off_hours_actuation(HomeProfile.default(), day=22, hour=19).event  # 19:00 = in pattern
    feed.set(occupancy=False, alarm_armed=False)  # nobody home
    d = engine.process(UniversalEventTuple.from_telemetry(ev))
    assert d.decision == "REVOKE"
    assert d.worst_world == "environment"
    assert "occupancy=False" in d.reason


def test_garage_open_while_armed_is_flagged():
    engine, sink, feed = build()
    events = generate_normal(HomeProfile.default(), days=21)
    _feed(engine, events)
    garage_ev = next(e for e in events if e.sender_device_id == "dev-garage")
    feed.set(occupancy=True, alarm_armed=True)  # alarm armed = out-of-sequence for garage
    d = engine.process(UniversalEventTuple.from_telemetry(garage_ev))
    assert d.decision != "ALLOW"
    assert d.worst_world == "environment" and "alarm_armed=True" in d.reason


def test_state_consistent_actuation_passes():
    engine, sink, feed = build()
    events = generate_normal(HomeProfile.default(), days=21)
    _feed(engine, events)
    garage_ev = next(e for e in events if e.sender_device_id == "dev-garage")
    feed.set(occupancy=True, alarm_armed=False)  # consistent
    d = engine.process(UniversalEventTuple.from_telemetry(garage_ev))
    assert d.decision == "ALLOW" and d.evidence.environment >= 0.9


def test_no_state_feed_is_neutral():
    sink = MockEnforcementSink()
    engine = CTEngine([EnvironmentEvidence(lambda: None, min_obs=10)], sink=sink)
    d = engine.process(UniversalEventTuple.from_telemetry(
        generate_normal(HomeProfile.default(), days=1)[0]))
    assert d.evidence.environment == 1.0  # cannot judge without state → neutral
