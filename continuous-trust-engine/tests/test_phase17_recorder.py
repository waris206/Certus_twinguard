"""Phase 17 — the engine recorder writes off the request path, in order, and loses nothing."""

from __future__ import annotations

import json

from cte.service import EngineRecorder


def test_records_are_written_in_order_and_complete(tmp_path):
    rec = EngineRecorder(str(tmp_path))
    for i in range(500):
        rec.write("telemetry", {"i": i})
    rec.flush()
    files = list(tmp_path.glob("engine-*.jsonl"))
    assert len(files) == 1
    lines = [json.loads(l) for l in files[0].read_text(encoding="utf-8").splitlines()]
    assert [l["data"]["i"] for l in lines] == list(range(500))
    assert all(l["kind"] == "telemetry" and isinstance(l["rec_ts"], int) for l in lines)
    assert rec.records == 500 and rec.errors == 0


def test_write_does_not_wait_for_the_disk(tmp_path):
    """The caller only forms the record; a burst of writes returns before they are all on disk."""
    import time
    rec = EngineRecorder(str(tmp_path))
    t0 = time.perf_counter()
    for i in range(2000):
        rec.write("decision", {"i": i, "pad": "x" * 200})
    elapsed = time.perf_counter() - t0
    rec.flush()
    assert rec.records == 2000
    assert elapsed < 1.0
