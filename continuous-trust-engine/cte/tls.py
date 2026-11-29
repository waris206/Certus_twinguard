"""Mutual TLS for the engine's HTTP endpoints, and the engine's own client certificate.

Off unless configured. With CTE_TLS_CERT, CTE_TLS_KEY and CTE_TLS_CA set (infra/pki/make_home_ca.sh
issues them), `python -m cte.serve` serves HTTPS, requires a client certificate issued by the home
CA, and checks the certificate's common name against the endpoint:

    /telemetry, /decide   connector    (the gateway's packets)
    /state                twin         (the home's physical state)

So the twin cannot post packets and the connector cannot post physical state: a forged snapshot
now needs the twin's key, not just a route to the engine. /health and /stats stay open to any
certificate the CA issued.

uvicorn does not pass the peer certificate to the application, so `PeerH11Protocol` reads it from
the TLS connection and adds it to every request's ASGI scope as "certus_peer".
"""

from __future__ import annotations

import os
import ssl

from uvicorn.protocols.http.h11_impl import H11Protocol

ROLES: dict[str, frozenset[str]] = {
    "/telemetry": frozenset({"connector"}),
    "/decide": frozenset({"connector"}),
    "/state": frozenset({"twin"}),
}


def tls_files() -> tuple[str, str, str] | None:
    """(cert, key, ca) from the environment, or None for plain HTTP. All three or none."""
    files = (os.getenv("CTE_TLS_CERT") or "", os.getenv("CTE_TLS_KEY") or "", os.getenv("CTE_TLS_CA") or "")
    if not any(files):
        return None
    if not all(files):
        raise RuntimeError("set all of CTE_TLS_CERT, CTE_TLS_KEY and CTE_TLS_CA, or none of them")
    return files


def role_of(common_name: str | None) -> str | None:
    """'connector' and 'connector:<id>' are both the connector role."""
    return common_name.split(":", 1)[0] if common_name else None


def common_name(peercert: dict | None) -> str | None:
    for rdn in (peercert or {}).get("subject", ()):
        for key, value in rdn:
            if key == "commonName":
                return value
    return None


class PeerH11Protocol(H11Protocol):
    """uvicorn's h11 protocol, plus the verified client certificate's common name in the scope."""

    def connection_made(self, transport):  # type: ignore[override]
        super().connection_made(transport)
        ssl_object = transport.get_extra_info("ssl_object")
        peer = common_name(ssl_object.getpeercert()) if ssl_object is not None else None
        inner = self.app

        async def app(scope, receive, send):
            if scope["type"] == "http":
                scope = {**scope, "certus_peer": peer}
            await inner(scope, receive, send)

        self.app = app


class RequirePeerRole:
    """ASGI middleware: an endpoint in ROLES answers 403 unless the client certificate's role is
    one it accepts. Installed only when the engine serves mutual TLS."""

    def __init__(self, app, roles: dict[str, frozenset[str]] = ROLES):
        self.app = app
        self.roles = roles

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            allowed = self.roles.get(scope.get("path", ""))
            if allowed is not None and role_of(scope.get("certus_peer")) not in allowed:
                body = b'{"detail":"client certificate not allowed on this endpoint"}'
                await send({"type": "http.response.start", "status": 403,
                            "headers": [(b"content-type", b"application/json"),
                                        (b"content-length", str(len(body)).encode())]})
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


def client_context(cert: str, key: str, ca: str) -> ssl.SSLContext:
    """A client TLS context that presents `cert` and trusts only the CA in `ca`.

    Built here rather than passed to httpx as verify=<path>, cert=(...): httpx 0.28 returns early
    on a string `verify` and silently drops `cert`, so no client certificate is ever sent."""
    ctx = ssl.create_default_context(cafile=ca)
    ctx.load_cert_chain(cert, key)
    return ctx


def client_kwargs() -> dict:
    """httpx keyword arguments for the engine's own outbound calls (decisions to the controller):
    present the engine's certificate and trust only the home CA. Empty without TLS."""
    files = tls_files()
    if files is None:
        return {}
    cert, key, ca = files
    return {"verify": client_context(cert, key, ca)}
