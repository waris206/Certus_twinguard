"""Operation-scoped addresses of the twin (opt-in).

TWIN_OP_ENDPOINTS lists extra addresses of this container, each serving one class of operation, e.g.
    TWIN_OP_ENDPOINTS=172.28.0.21=lock,172.28.0.22=alarm,172.28.0.23=light,172.28.0.24=read
(comma-separated, no spaces, so infra/.env stays valid for both docker compose and the shell)
A console resource registered at one of these addresses then stands for that class only, so the gateway
can hold the lock's commands without holding status reads, with no change to the gateway or the engine.

The class is chosen by the address the connection arrived on (the socket's local address), never by the
Host header, which the client writes. Addresses not listed, 172.28.0.10 included, are not restricted.
"""
from __future__ import annotations

import os

COMMAND_CLASSES = {"lock", "alarm", "light"}
READ_PATHS = {"/", "/api/sensors", "/api/devices", "/api/sensor/auth"}


def parse(spec: str) -> dict[str, str]:
    scopes = {}
    for item in spec.replace(",", " ").split():
        addr, _, cls = item.partition("=")
        if addr and cls in COMMAND_CLASSES | {"read"}:
            scopes[addr] = cls
    return scopes


SCOPES = parse(os.environ.get("TWIN_OP_ENDPOINTS", ""))


def local_ip(request) -> str | None:
    """The address this connection arrived on (the server side of the socket)."""
    return (request.scope.get("server") or (None, None))[0]


def check_request(local_ip: str | None, method: str, path: str, scopes: dict[str, str] = SCOPES):
    """None when the request may go on, otherwise (HTTP status, reason)."""
    cls = scopes.get(local_ip or "")
    if cls is None:
        return None
    if cls == "read":
        if method in ("GET", "HEAD") and path in READ_PATHS:
            return None
        return 403, f"{local_ip} serves status reads only"
    if method == "POST" and path == "/api/command":
        return None                                  # the device is checked by check_device
    return 403, f"{local_ip} serves {cls} commands only"


def check_device(local_ip: str | None, device: str, scopes: dict[str, str] = SCOPES):
    """None when this address may command this device, otherwise (HTTP status, reason)."""
    cls = scopes.get(local_ip or "")
    if cls is None or cls == device:
        return None
    return 403, f"{local_ip} serves {cls} commands only, not {device}"
