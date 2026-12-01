"""Phase 15 — hold-until-decide (POST /decide): the connector holds a packet to a high-criticality
resource until the engine has scored it, so the first unlock of an attack is stopped, not only
the second."""

from __future__ import annotations

from fastapi.testclient import TestClient

from cte.service import LiveStateFeed, create_service_app

LOCK = "r_frontlock"   # DEFAULT_UNLOCK_RESOURCES: the safety rule applies to it


def _event(ts: int, resource: str = LOCK, status: str = "ALLOW", device: str = "dev-1") -> dict:
    return {"ts": ts, "sender_device_id": device, "user_id": "alice@home.local", "resource_id": resource,
            "dst_ip": "172.28.0.10", "msg_type": 1, "payload_bytes": 120, "policy_status": status}


def _app():
    decisions = []
    feed = LiveStateFeed(max_age_s=60)
    app = create_service_app(state_feed=feed, sink=decisions.append)
    return TestClient(app), decisions


def test_decide_allows_an_ordinary_held_packet():
    client, _ = _app()
    # the resident is home and the alarm disarmed: without a known state a lock packet is stepped up
    client.post("/state", json={"ts": 1751701966, "sensors": {"motion": 1}, "occupancy": True,
                                "alarm_armed": False})
    r = client.post("/decide", json={"event": _event(1751701967)})
    assert r.status_code == 200
    assert r.json()["decision"] == "ALLOW"   # every world is still warming up: neutral


def test_decide_revokes_the_first_unlock_while_empty_and_armed():
    """The case the hold exists for: without it this packet reaches the lock before the
    engine's REVOKE does."""
    client, decisions = _app()
    client.post("/state", json={"ts": 1751701967, "sensors": {"motion": 0}, "occupancy": False,
                                "alarm_armed": True})
    r = client.post("/decide", json={"event": _event(1751701968)})
    assert r.status_code == 200
    body = r.json()
    assert body["decision"] == "REVOKE"
    assert body["worst_world"] == "environment"
    # still forwarded to the controller sink (audit log, the other connectors)
    assert [d.decision for d in decisions][-1] == "REVOKE"


def test_decide_scores_pending_telemetry_first_and_in_order():
    client, _ = _app()
    pending = [_event(1751701960 + i, resource="r_camera") for i in range(3)]
    r = client.post("/decide", json={"pending": pending, "event": _event(1751701970)})
    assert r.status_code == 200
    recent = client.get("/debug/recent").json()
    assert [t["ts"] for t in recent[-4:]] == [1751701960, 1751701961, 1751701962, 1751701970]
    stats = client.get("/stats").json()
    assert stats["events_ingested"] == 4
    assert stats["held_decided"] == 1


def test_an_observe_only_engine_tells_the_connector_not_to_act(monkeypatch):
    """No controller configured: the engine still scores and reports the decision, but says
    enforce=false, so a held packet is forwarded (observe-only must not interrupt anyone)."""
    monkeypatch.delenv("CTE_CONTROLLER_URL", raising=False)
    client = TestClient(create_service_app(state_feed=LiveStateFeed(max_age_s=60)))
    client.post("/state", json={"ts": 1751701967, "sensors": {"motion": 0}, "occupancy": False,
                                "alarm_armed": True})
    body = client.post("/decide", json={"event": _event(1751701968)}).json()
    assert body["decision"] == "REVOKE" and body["enforce"] is False


def test_an_enforcing_engine_says_so():
    client, _ = _app()
    assert client.post("/decide", json={"event": _event(1751701967)}).json()["enforce"] is True


def test_decide_refuses_a_denied_packet():
    """Gate-then-score: a packet the static policy denied is final and never scored."""
    client, _ = _app()
    r = client.post("/decide", json={"event": _event(1751701967, status="DENY")})
    assert r.status_code == 422
    assert client.get("/stats").json()["events_ingested"] == 0
