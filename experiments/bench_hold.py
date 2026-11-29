"""What holding a packet costs: the round trip of POST /decide to the real engine on loopback, as the
gateway makes it, for every telemetry event of the recorded laboratory day, in order.

The engine is served by uvicorn exactly as cte.serve does, over plain HTTP and over mutual TLS
(certificates from infra/pki/make_home_ca.sh), and called with one persistent client, as the
gateway's reqwest client keeps its connection. Each event is sent as a held packet with no pending
telemetry, so every number is one full decision plus the HTTP round trip: the delay a held packet
waits before it is forwarded. Twin state snapshots are posted as they were recorded.

    python experiments/bench_hold.py <out.json> [pki dir]
"""
from __future__ import annotations

import json
import socket
import ssl
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "continuous-trust-engine"))

import httpx  # noqa: E402
import numpy as np  # noqa: E402
import uvicorn  # noqa: E402

from cte.service import LiveStateFeed, create_service_app  # noqa: E402
from cte.tls import PeerH11Protocol, RequirePeerRole, client_context  # noqa: E402

LOG = HERE / "data" / "engine" / "engine-20261105.jsonl"


def serve(app, tls=None):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    kw = dict(host="127.0.0.1", port=port, log_level="warning")
    if tls:
        kw.update(http=PeerH11Protocol, ssl_certfile=tls["cert"], ssl_keyfile=tls["key"],
                  ssl_ca_certs=tls["ca"], ssl_cert_reqs=ssl.CERT_REQUIRED)
        app = RequirePeerRole(app)
    server = uvicorn.Server(uvicorn.Config(app, **kw))
    threading.Thread(target=server.run, daemon=True).start()
    while not server.started:
        time.sleep(0.02)
    return server, f"{'https' if tls else 'http'}://127.0.0.1:{port}"


def replay(base, client):
    lat = []
    for line in open(LOG):
        r = json.loads(line)
        if r["kind"] == "state":
            client.post(f"{base}/state", json=r["data"])
        elif r["kind"] == "telemetry":
            for ev in r["data"]["events"]:
                if ev["policy_status"] != "ALLOW":
                    continue
                t0 = time.perf_counter()
                resp = client.post(f"{base}/decide", json={"event": ev})
                lat.append((time.perf_counter() - t0) * 1000)
                assert resp.status_code == 200, resp.text
    a = np.array(lat)
    return {"n": len(a), "median_ms": round(float(np.median(a)), 3), "p95_ms": round(float(np.percentile(a, 95)), 3),
            "p99_ms": round(float(np.percentile(a, 99)), 3), "max_ms": round(float(a.max()), 3),
            "over_50ms": int((a > 50).sum())}


def main(out, pki=None):
    report = {"log": str(LOG), "note": "loopback, one persistent client, every allowed lab-day event held"}
    app = create_service_app(state_feed=LiveStateFeed(max_age_s=30), sink=lambda d: None)
    server, base = serve(app)
    with httpx.Client(timeout=5) as c:
        report["plain_http"] = replay(base, c)
    server.should_exit = True
    if pki:
        tls = {"cert": f"{pki}/cte.crt", "key": f"{pki}/cte.key", "ca": f"{pki}/ca.crt"}
        app = create_service_app(state_feed=LiveStateFeed(max_age_s=30), sink=lambda d: None)
        server, base = serve(app, tls)
        # the connector certificate may post /decide; the twin certificate posts /state
        conn = httpx.Client(timeout=5, verify=client_context(f"{pki}/connector.crt", f"{pki}/connector.key", f"{pki}/ca.crt"))
        twin = httpx.Client(timeout=5, verify=client_context(f"{pki}/twin.crt", f"{pki}/twin.key", f"{pki}/ca.crt"))

        class Both:
            def post(self, url, json):
                return (twin if url.endswith("/state") else conn).post(url, json=json)

        report["mutual_tls"] = replay(base, Both())
        server.should_exit = True
    Path(out).write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main(*sys.argv[1:3])
