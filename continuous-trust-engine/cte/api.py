"""
FastAPI surface for the CTE. Phase 1 provides ingestion (telemetry batch →
Universal Event Tuple); Phase 2 wires the Evidence + Trust engines behind it and
adds decision output. Keeping the HTTP surface thin means the same core engine
is callable directly from tests and, at integration, embeddable unchanged.

Endpoints:
  GET  /health           liveness
  POST /telemetry        accept a TelemetryBatch (the connector's shape)
  GET  /stats            debug: how many events normalized so far
"""

from __future__ import annotations

from typing import Callable

from fastapi import FastAPI

from cte.contracts import TelemetryBatch
from cte.event_tuple import UniversalEventTuple


class Ingestor:
    """Normalizes telemetry batches into Universal Event Tuples and hands each to
    an `on_tuple` sink. Phase 1 default sink just counts; Phase 2 replaces it with
    the Engine's `process`."""

    def __init__(self, on_tuple: Callable[[UniversalEventTuple], None] | None = None):
        self.count = 0
        self._on_tuple = on_tuple or (lambda _t: None)

    def ingest(self, batch: TelemetryBatch) -> int:
        for ev in batch.events:
            self.ingest_one(ev)
        return len(batch.events)

    def ingest_one(self, ev):
        """One event; returns whatever the sink returns (the engine's decision, live)."""
        result = self._on_tuple(UniversalEventTuple.from_telemetry(ev))
        self.count += 1
        return result


def create_app(ingestor: Ingestor | None = None) -> FastAPI:
    app = FastAPI(title="Continuous Trust Engine", version="0.1.0")
    ing = ingestor or Ingestor()
    app.state.ingestor = ing

    @app.get("/health")
    def health():
        return {"status": "ok"}

    @app.post("/telemetry")
    def telemetry(batch: TelemetryBatch):
        n = app.state.ingestor.ingest(batch)
        return {"ingested": n, "total": app.state.ingestor.count}

    @app.get("/stats")
    def stats():
        return {"total": app.state.ingestor.count}

    return app


app = create_app()
