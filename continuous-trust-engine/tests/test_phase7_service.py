"""Phase 7 — the runtime service: LiveStateFeed staleness, /state None-preservation,
ControllerSink ALLOW-suppression, and the /telemetry -> /stats round trip."""

from __future__ import annotations

import time

from fastapi.testclient import TestClient

from cte.contracts import DeviceStateSnapshot, TelemetryBatch, TelemetryEvent, TrustDecision
from cte.service import ControllerSink, LiveStateFeed, create_service_app


def _decision(decision: str = "ALLOW", sender_device_id: str = "d1") -> TrustDecision:
    return TrustDecision(
        ts=1751701967, sender_device_id=sender_device_id, user_id="alice@home.local",
        resource_id="r_frontlock", t_score=0.9, decision=decision, reason="test",
    )


class _FakeClient:
    def __init__(self):
        self.calls = []

    def post(self, url, json, headers, timeout):
        self.calls.append((url, json, headers, timeout))
        return type("Resp", (), {"status_code": 200, "text": ""})()


def test_state_feed_returns_snapshot_while_fresh():
    feed = LiveStateFeed(max_age_s=60)
    feed.publish(DeviceStateSnapshot(ts=1751701967, sensors={"temperature": 21.0}))
    assert feed.current() is not None


def test_state_feed_expires_snapshot():
    feed = LiveStateFeed(max_age_s=0)
    feed.publish(DeviceStateSnapshot(ts=1751701967, sensors={"temperature": 21.0}))
    time.sleep(0.05)
    assert feed.current() is None
    assert feed.expired_reads == 1


def test_staleness_uses_receipt_time_not_snapshot_ts():
    feed = LiveStateFeed(max_age_s=60)
    feed.publish(DeviceStateSnapshot(ts=0, sensors={"temperature": 21.0}))
    assert feed.current() is not None


def test_post_state_preserves_unknown_alarm_as_none():
    feed = LiveStateFeed(max_age_s=60)
    app = create_service_app(state_feed=feed, sink=lambda decision: None)
    client = TestClient(app)
    r = client.post("/state", json={"ts": 1751701967, "sensors": {"temperature": 21.0}})
    assert r.status_code == 200
    assert feed.current().alarm_armed is None


def test_sink_does_not_forward_allow():
    fake = _FakeClient()
    sink = ControllerSink(url="http://x/api/ai-decision", client=fake)
    sink(_decision(decision="ALLOW"))
    time.sleep(0.05)
    assert fake.calls == []


def test_sink_forwards_revoke():
    fake = _FakeClient()
    sink = ControllerSink(url="http://x/api/ai-decision", secret="s3cret", client=fake)
    sink(_decision(decision="REVOKE", sender_device_id="d1"))
    deadline = time.time() + 2
    while time.time() < deadline and not fake.calls:
        time.sleep(0.01)
    assert len(fake.calls) == 1
    url, posted_json, headers, timeout = fake.calls[0]
    assert posted_json["decision"] == "REVOKE"
    assert posted_json["sender_device_id"] == "d1"
    # the controller fails closed without this header
    assert headers["Authorization"] == "Bearer s3cret"


def test_telemetry_batch_is_ingested():
    feed = LiveStateFeed(max_age_s=60)
    app = create_service_app(state_feed=feed, sink=lambda decision: None)
    client = TestClient(app)
    event = TelemetryEvent(
        ts=1751701967, sender_device_id="d1", user_id="alice@home.local",
        resource_id="r_frontlock", dst_ip="172.28.0.10", msg_type=1,
        payload_bytes=64, policy_status="ALLOW",
    )
    r = client.post("/telemetry", json=TelemetryBatch(events=[event]).model_dump())
    assert r.status_code == 200
    assert r.json()["ingested"] == 1

    stats = client.get("/stats")
    assert stats.json()["events_ingested"] == 1
