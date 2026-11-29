"""Phase 16 — mutual TLS on the engine's endpoints (cte/tls.py, cte/serve.py).

The unit tests check the role rules. The end-to-end tests run the real engine over real TLS with
certificates from infra/pki/make_home_ca.sh, so they need bash and openssl; without them they skip.
"""

from __future__ import annotations

import shutil
import socket
import ssl
import subprocess
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient

from cte.service import LiveStateFeed, create_service_app
from cte.tls import (PeerH11Protocol, RequirePeerRole, client_context, client_kwargs, common_name,
                     role_of)

REPO = Path(__file__).resolve().parents[2]
PKI_SCRIPT = REPO / "infra" / "pki" / "make_home_ca.sh"

EVENT = {"ts": 1751701967, "sender_device_id": "dev-1", "user_id": "alice@home.local",
         "resource_id": "r_camera", "dst_ip": "172.28.0.20", "msg_type": 1, "payload_bytes": 120,
         "policy_status": "ALLOW"}
STATE = {"ts": 1751701967, "sensors": {"temperature": 21.0}}


# ---------- the rules ----------

def test_role_is_the_common_name_before_any_colon():
    assert role_of("connector") == "connector"
    assert role_of("connector:6aec2506") == "connector"
    assert role_of(None) is None


def test_common_name_reads_the_subject():
    cert = {"subject": ((("organizationName", "Certus home"),), (("commonName", "twin"),))}
    assert common_name(cert) == "twin"
    assert common_name(None) is None


def _with_peer(app, peer):
    async def shim(scope, receive, send):
        await app({**scope, "certus_peer": peer} if scope["type"] == "http" else scope, receive, send)
    return shim


@pytest.mark.parametrize("peer,path,body,status", [
    ("connector", "/telemetry", {"events": [EVENT]}, 200),
    ("twin", "/telemetry", {"events": [EVENT]}, 403),
    ("twin", "/state", STATE, 200),
    ("connector", "/state", STATE, 403),
    ("cte", "/decide", {"event": EVENT}, 403),
    (None, "/telemetry", {"events": [EVENT]}, 403),
])
def test_each_endpoint_accepts_only_its_role(peer, path, body, status):
    app = create_service_app(state_feed=LiveStateFeed(max_age_s=60), sink=lambda d: None)
    client = TestClient(_with_peer(RequirePeerRole(app), peer))
    assert client.post(path, json=body).status_code == status


def test_health_is_open_to_any_home_certificate():
    app = create_service_app(state_feed=LiveStateFeed(max_age_s=60), sink=lambda d: None)
    client = TestClient(_with_peer(RequirePeerRole(app), "twin"))
    assert client.get("/health").status_code == 200


# ---------- real TLS ----------

def _make_pki(out: Path) -> Path:
    if shutil.which("bash") is None or shutil.which("openssl") is None:
        pytest.skip("needs bash and openssl")
    subprocess.run(["bash", str(PKI_SCRIPT), str(out)], check=True, capture_output=True)
    return out


@pytest.fixture(scope="module")
def pki(tmp_path_factory):
    return _make_pki(tmp_path_factory.mktemp("pki"))


@pytest.fixture(scope="module")
def other_ca(tmp_path_factory):
    return _make_pki(tmp_path_factory.mktemp("rogue"))


@pytest.fixture(scope="module")
def engine_url(pki):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    app = create_service_app(state_feed=LiveStateFeed(max_age_s=60), sink=lambda d: None)
    config = uvicorn.Config(RequirePeerRole(app), host="127.0.0.1", port=port, http=PeerH11Protocol,
                            ssl_certfile=str(pki / "cte.crt"), ssl_keyfile=str(pki / "cte.key"),
                            ssl_ca_certs=str(pki / "ca.crt"), ssl_cert_reqs=ssl.CERT_REQUIRED,
                            log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.time() + 10
    while not server.started and time.time() < deadline:
        time.sleep(0.05)
    assert server.started, "engine did not start"
    yield f"https://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(timeout=5)


def _client(pki: Path, role: str | None, ca: Path | None = None) -> httpx.Client:
    """A client holding `role`'s certificate from `pki`, trusting the CA in `ca` (default: pki)."""
    trust = str((ca or pki) / "ca.crt")
    if role is None:
        return httpx.Client(verify=ssl.create_default_context(cafile=trust), timeout=5)
    return httpx.Client(verify=client_context(str(pki / f"{role}.crt"), str(pki / f"{role}.key"), trust),
                        timeout=5)


def test_connector_certificate_posts_telemetry(pki, engine_url):
    with _client(pki, "connector") as c:
        assert c.post(f"{engine_url}/telemetry", json={"events": [EVENT]}).status_code == 200


def test_twin_certificate_cannot_post_telemetry(pki, engine_url):
    with _client(pki, "twin") as c:
        assert c.post(f"{engine_url}/telemetry", json={"events": [EVENT]}).status_code == 403
        assert c.post(f"{engine_url}/state", json=STATE).status_code == 200


def test_no_client_certificate_is_refused_at_the_handshake(pki, engine_url):
    with _client(pki, None) as c, pytest.raises((httpx.ConnectError, httpx.ReadError, httpx.RemoteProtocolError)):
        c.post(f"{engine_url}/state", json=STATE)


def test_certificate_from_another_ca_is_refused(pki, other_ca, engine_url):
    # the rogue twin trusts the real CA (so it reaches the engine) but its own cert is not ours
    with _client(other_ca, "twin", ca=pki) as rogue, \
            pytest.raises((httpx.ConnectError, httpx.ReadError, httpx.RemoteProtocolError)):
        rogue.post(f"{engine_url}/state", json=STATE)


def test_a_client_refuses_an_engine_outside_its_home_ca(other_ca, engine_url):
    """The client side too: a client that trusts only another CA will not talk to this engine."""
    with _client(other_ca, "connector") as c, pytest.raises(httpx.ConnectError):
        c.post(f"{engine_url}/telemetry", json={"events": [EVENT]})


def test_engine_outbound_client_presents_its_certificate(pki, engine_url, monkeypatch):
    """client_kwargs() is what the engine uses towards the controller. With the cte certificate it
    must actually present it: here the engine itself answers /health only to a home certificate."""
    monkeypatch.setenv("CTE_TLS_CERT", str(pki / "cte.crt"))
    monkeypatch.setenv("CTE_TLS_KEY", str(pki / "cte.key"))
    monkeypatch.setenv("CTE_TLS_CA", str(pki / "ca.crt"))
    with httpx.Client(timeout=5, **client_kwargs()) as c:
        assert c.get(f"{engine_url}/health").status_code == 200
