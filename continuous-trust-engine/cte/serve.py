"""Start the engine: `python -m cte.serve`.

Plain HTTP unless CTE_TLS_CERT, CTE_TLS_KEY and CTE_TLS_CA are set; then HTTPS that requires a client
certificate from the home CA and checks its role per endpoint (cte/tls.py).

    CTE_APP   the ASGI app, default cte.service:app (the demo uses cte_demo:app)
    CTE_HOST  default 0.0.0.0
    CTE_PORT  default 9000
"""

from __future__ import annotations

import importlib
import os
import ssl

import uvicorn

from cte.tls import PeerH11Protocol, RequirePeerRole, tls_files


def load_app(path: str):
    module, _, attr = path.partition(":")
    return getattr(importlib.import_module(module), attr or "app")


def main() -> None:
    app = load_app(os.getenv("CTE_APP", "cte.service:app"))
    host = os.getenv("CTE_HOST", "0.0.0.0")
    port = int(os.getenv("CTE_PORT", "9000"))
    files = tls_files()
    if files is None:
        uvicorn.run(app, host=host, port=port)
        return
    cert, key, ca = files
    uvicorn.run(RequirePeerRole(app), host=host, port=port, http=PeerH11Protocol,
                ssl_certfile=cert, ssl_keyfile=key, ssl_ca_certs=ca, ssl_cert_reqs=ssl.CERT_REQUIRED)


if __name__ == "__main__":
    main()
