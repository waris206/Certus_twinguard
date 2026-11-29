"""Phase 3 — UC-3.1 Device world: MAD/EWD/CUSUM/Mahalanobis fingerprint.

A stolen-token high-rate/oversized burst breaks the device's rhythm and is
flagged — but only after the deviation PERSISTS, never on the first packet — while
normal rhythm produces no Device flags."""

from cte.engine import CTEngine
from cte.evidence.behavior import BehaviorEvidence
from cte.evidence.device import DeviceEvidence
from cte.event_tuple import UniversalEventTuple
from harness.mock_sink import MockEnforcementSink
from harness.simulator import (HomeProfile, generate_normal,
                               inject_high_rate_burst)


def build():
    sink = MockEnforcementSink()
    engine = CTEngine([BehaviorEvidence(min_days=7), DeviceEvidence(min_events=60)], sink=sink)
    return engine, sink


def _feed(engine, events):
    return [engine.process(UniversalEventTuple.from_telemetry(e)) for e in events]


def test_normal_rhythm_no_device_flags():
    engine, sink = build()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    assert sink.enforced == [], f"unexpected: {[(d.worst_world, d.reason) for d in sink.enforced]}"


def test_high_rate_burst_is_flagged_after_persistence():
    engine, sink = build()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    burst = inject_high_rate_burst(HomeProfile.default(), day=22, device_id="dev-thermostat", n=40)

    decisions = [engine.process(UniversalEventTuple.from_telemetry(lab.event)) for lab in burst]
    flagged = [i for i, d in enumerate(decisions) if d.decision != "ALLOW" and d.worst_world == "device"]

    assert flagged, "burst was never flagged by the Device world"
    # not on the very first burst packet — persistence window must fill first
    assert flagged[0] >= 1, f"flagged on packet {flagged[0]} (should need persistence)"
    # once flagged, the device is the culprit and the reason names the fingerprint
    d = decisions[flagged[-1]]
    assert d.evidence.device < 0.5 and "device_fingerprint" in d.reason


def test_device_and_behavior_are_independent_worlds():
    # an off-hours actuation flags BEHAVIOR, not DEVICE — worlds stay separated
    from harness.simulator import inject_off_hours_actuation
    engine, sink = build()
    _feed(engine, generate_normal(HomeProfile.default(), days=21))
    atk = inject_off_hours_actuation(HomeProfile.default(), day=22, hour=3)
    d = engine.process(UniversalEventTuple.from_telemetry(atk.event))
    assert d.worst_world == "behavior" and d.evidence.device >= 0.9
