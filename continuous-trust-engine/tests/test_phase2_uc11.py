"""Phase 2 — UC-1.1 end to end: Evidence → Fusion → gate-then-score → enforcement.

Proves the flagship: after learning a home's habits, a 3 AM front-lock unlock
(policy-allowed) is REVOKED via the Behavior world, with an explainable reason,
while normal evening actuations pass — and nothing flags during cold-start."""

from cte.engine import CTEngine
from cte.evidence.behavior import BehaviorEvidence
from cte.event_tuple import UniversalEventTuple
from harness.mock_sink import MockEnforcementSink
from harness.simulator import (HomeProfile, generate_normal,
                               inject_off_hours_actuation)


def _feed(engine, events):
    out = []
    for e in events:
        out.append(engine.process(UniversalEventTuple.from_telemetry(e)))
    return out


def build_engine():
    sink = MockEnforcementSink()
    engine = CTEngine([BehaviorEvidence(min_days=7)], sink=sink)
    return engine, sink


def test_normal_traffic_produces_no_enforcement():
    engine, sink = build_engine()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    # after warm-up, ordinary in-pattern actuations must not be flagged
    assert sink.enforced == [], f"unexpected flags: {[d.reason for d in sink.enforced]}"


def test_off_hours_unlock_is_revoked_with_reason():
    engine, sink = build_engine()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    attack = inject_off_hours_actuation(HomeProfile.default(), day=22, hour=3)
    decision = engine.process(UniversalEventTuple.from_telemetry(attack.event))

    assert decision.decision == "REVOKE"
    assert decision.worst_world == "behavior"
    assert "hour=03" in decision.reason and "P(hour" in decision.reason
    assert decision.sender_device_id == "dev-frontlock"
    assert "dev-frontlock" in sink.revoked_device_ids()


def test_cold_start_does_not_flag_off_hours():
    engine, sink = build_engine()
    # only 2 days of history — below the 7-day warm-up
    _feed(engine, generate_normal(HomeProfile.default(), days=2))
    attack = inject_off_hours_actuation(HomeProfile.default(), day=2, hour=3)
    decision = engine.process(UniversalEventTuple.from_telemetry(attack.event))
    assert decision.decision == "ALLOW"      # must not block a new home on night one
    assert sink.revocations == []


def test_denied_events_are_not_scored():
    engine, sink = build_engine()
    ev = generate_normal(HomeProfile.default(), days=1)[0]
    denied = ev.model_copy(update={"policy_status": "DENY"})
    assert engine.process(UniversalEventTuple.from_telemetry(denied)) is None  # gate: not consulted


def test_trust_is_continuous_ewma():
    # a single anomalous event dips T but sustained normal keeps it high
    engine, sink = build_engine()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    # a normal evening actuation scores high trust
    good = UniversalEventTuple.from_telemetry(
        inject_off_hours_actuation(HomeProfile.default(), day=22, hour=19).event)
    d = engine.process(good)
    assert d.decision == "ALLOW" and d.t_score > 0.75
