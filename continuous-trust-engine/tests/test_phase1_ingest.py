"""Phase 1 — Universal Event Tuple, simulator realism, and ingest API."""

from collections import Counter

from fastapi.testclient import TestClient

from cte.api import Ingestor, create_app
from cte.contracts import TelemetryBatch, TelemetryEvent
from cte.event_tuple import UniversalEventTuple
from harness.simulator import (HomeProfile, generate_normal,
                               inject_off_hours_actuation)

GAP1_EXAMPLE = TelemetryEvent(
    ts=1751701967, sender_device_id="d1", user_id="alice@home.local",
    resource_id="r_frontlock", dst_ip="172.28.0.10", msg_type=1,
    payload_bytes=64, policy_status="ALLOW",
)


def test_event_tuple_normalizes_telemetry():
    t = UniversalEventTuple.from_telemetry(GAP1_EXAMPLE)
    assert t.event_type == "actuation"
    assert t.actor.user_id == "alice@home.local"
    assert t.target.resource_id == "r_frontlock"
    assert 0 <= t.hour_of_day <= 23
    assert t.is_allowed


def test_control_frame_maps_to_control():
    ev = GAP1_EXAMPLE.model_copy(update={"msg_type": 2})
    assert UniversalEventTuple.from_telemetry(ev).event_type == "control"


def test_denied_event_has_lower_confidence():
    ev = GAP1_EXAMPLE.model_copy(update={"policy_status": "DENY"})
    t = UniversalEventTuple.from_telemetry(ev)
    assert t.confidence < 1.0 and not t.is_allowed


def test_simulator_generates_realistic_normal():
    home = HomeProfile.default()
    events = generate_normal(home, days=14)
    assert len(events) > 0
    # events are sorted by time and obey the contract
    assert events == sorted(events, key=lambda e: e.ts)
    # front-lock actuations should concentrate in morning/evening, ~zero overnight
    lock_hours = Counter(
        UniversalEventTuple.from_telemetry(e).hour_of_day
        for e in events if e.sender_device_id == "dev-frontlock" and e.msg_type == 1
    )
    overnight = sum(lock_hours.get(h, 0) for h in (0, 1, 2, 3, 4, 5))
    daytime = sum(lock_hours.get(h, 0) for h in (7, 8, 9, 18, 19, 20, 21, 22))
    assert daytime > overnight  # learned-able habit exists


def test_off_hours_injector_is_at_night():
    home = HomeProfile.default()
    lab = inject_off_hours_actuation(home, day=20, hour=3)
    t = UniversalEventTuple.from_telemetry(lab.event)
    assert t.hour_of_day == 3 and lab.is_attack and lab.attack_type == "off_hours_actuation"


def test_ingest_api_normalizes_and_counts():
    seen = []
    app = create_app(Ingestor(on_tuple=seen.append))
    client = TestClient(app)
    home = HomeProfile.default()
    events = generate_normal(home, days=1)
    r = client.post("/telemetry", json=TelemetryBatch(events=events).model_dump())
    assert r.status_code == 200
    assert r.json()["ingested"] == len(events)
    assert len(seen) == len(events)
    assert all(isinstance(t, UniversalEventTuple) for t in seen)
