"""Contract tests — the frozen I/O schemas must accept the exact shapes the real
Certus seams produce, and reject drift. This is the drop-in guarantee."""

import pytest
from pydantic import ValidationError

from cte.contracts import (DeviceStateSnapshot, EvidenceBreakdown,
                           TelemetryBatch, TelemetryEvent, TrustDecision)


# The literal example from the event contract.
GAP1_EXAMPLE = {
    "ts": 1751701967,
    "sender_device_id": "a3f1c2d4-5b6e-4f70-8a9b-1c2d3e4f5061",
    "user_id": "alice@home.local",
    "resource_id": "r_frontlock",
    "dst_ip": "172.28.0.10",
    "msg_type": 1,
    "payload_bytes": 64,
    "policy_status": "ALLOW",
}


def test_telemetry_event_accepts_gap1_contract():
    ev = TelemetryEvent(**GAP1_EXAMPLE)
    assert ev.resource_id == "r_frontlock"
    assert ev.policy_status == "ALLOW"


def test_telemetry_event_is_frozen():
    ev = TelemetryEvent(**GAP1_EXAMPLE)
    with pytest.raises(ValidationError):
        ev.payload_bytes = 999  # frozen contract must not mutate


def test_telemetry_batch_roundtrips():
    batch = TelemetryBatch(events=[TelemetryEvent(**GAP1_EXAMPLE)] * 3)
    assert len(batch.events) == 3


def test_policy_status_rejects_unknown():
    bad = dict(GAP1_EXAMPLE, policy_status="MAYBE")
    with pytest.raises(ValidationError):
        TelemetryEvent(**bad)


def test_device_state_snapshot():
    snap = DeviceStateSnapshot(ts=1751701967, sensors={"motion": 0, "contact": 1}, occupancy=False)
    assert snap.occupancy is False


def test_trust_decision_shape_matches_ai_guide():
    dec = TrustDecision(
        ts=1751701967,
        sender_device_id="a3f1c2d4-5b6e-4f70-8a9b-1c2d3e4f5061",
        user_id="alice@home.local",
        resource_id="r_frontlock",
        t_score=0.12,
        decision="REVOKE",
        reason="off_hours: P(hour=03)=0.004",
        evidence=EvidenceBreakdown(behavior=0.12),
        worst_world="behavior",
    )
    assert dec.decision == "REVOKE"
    assert 0.0 <= dec.t_score <= 1.0
    assert dec.evidence.behavior == 0.12


def test_trust_decision_rejects_out_of_range_score():
    with pytest.raises(ValidationError):
        TrustDecision(
            ts=1, sender_device_id="d", user_id="u", resource_id="r",
            t_score=1.5, decision="ALLOW", reason="x",
        )
