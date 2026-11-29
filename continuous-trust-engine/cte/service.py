"""
Runtime service — the CTE as it runs in a live home, fed only by real components.

This is the integration counterpart to `cte/api.py`. `api.py` is the Phase-1
ingest surface used by the tests; this module is what actually runs on the edge
box next to a connector, with every stand-in replaced:

    harness/simulator.py       -> the connector's MSG_DATA emit   (POST /telemetry)
    harness/mock_state_feed.py -> the digital-twin state publisher (POST /state)
    harness/mock_sink.py       -> the controller /api/ai-decision  (outbound POST)

NOTHING IS ASSUMED. Three rules enforce that, and they are the reason this file
exists rather than the harness being pointed at a real URL:

  1. A stale snapshot is NOT current state. The mock feed held whatever it was
     last given, forever. Here a snapshot expires: once it is older than
     `state_max_age_s` the Environment world is told the state is UNKNOWN (None)
     and returns a neutral 1.0. Judging a 3 AM unlock against this morning's
     occupancy reading would be worse than not judging it at all.

  2. Staleness is measured on OUR receipt clock, not the snapshot's `ts` field.
     The digital-twin backend is a separate process, possibly a separate box, and
     we do not assume its clock agrees with ours.

  3. A sensor that never arrives is absent, not zero, and an unknown state is
     None, not False. The digital twin has no alarm, so `alarm_armed` is None and
     the Environment world skips that key entirely instead of learning that the
     alarm is "always off".

Configuration comes from the environment. There are no default endpoints: if the
controller URL is unset the service runs in observe-only mode and says so, rather
than silently pretending it can enforce.
"""

from __future__ import annotations

import atexit
import json
import logging
import os
import queue
import threading
import time
from collections import deque
from typing import Callable

import httpx
from fastapi import FastAPI, HTTPException

from cte.api import Ingestor
from cte.contracts import DecideRequest, DeviceStateSnapshot, TelemetryBatch, TrustDecision
from cte.engine import CTEngine
from cte.evidence.behavior import BehaviorEvidence
from cte.evidence.device import DeviceEvidence
from cte.evidence.environment import (CATEGORICAL_MIN_OBS, DEFAULT_UNLOCK_RESOURCES,
                                      EnvironmentEvidence)
from cte.evidence.identity import IdentityEvidence
from cte.tls import client_kwargs

log = logging.getLogger("cte.service")


class EngineRecorder:
    """Appends everything the engine receives and decides to a JSONL file per UTC day.

    Off unless CTE_RECORD_DIR is set. It observes; it never changes what the engine does.
    One line per record: {"rec_ts": <ms, this service's clock>, "kind": "telemetry" |
    "state" | "decision", "data": {...}}. With these files an experiment can be replayed
    offline and every reported number traced back to its inputs.

    Writing happens on a background thread, in the order records were made: the record (and its
    rec_ts) is formed on the caller's thread, the file I/O is not. Opening and appending to the file
    per record cost 30-40 ms on a Docker bind mount of a Windows folder, inside the engine's lock,
    which made a held packet miss its 50 ms decision deadline.
    """

    def __init__(self, directory: str):
        os.makedirs(directory, exist_ok=True)
        self.directory = directory
        self.records = 0
        self.errors = 0
        self._q: queue.Queue[tuple[str, str] | None] = queue.Queue()
        self._writer = threading.Thread(target=self._drain, daemon=True, name="cte-recorder")
        self._writer.start()
        atexit.register(self.flush)

    def write(self, kind: str, data: dict) -> None:
        now_ms = time.time_ns() // 1_000_000
        line = json.dumps({"rec_ts": now_ms, "kind": kind, "data": data}, default=str)
        path = os.path.join(self.directory, time.strftime("engine-%Y%m%d.jsonl", time.gmtime(now_ms / 1000)))
        self._q.put((path, line))

    def flush(self, timeout_s: float = 10.0) -> None:
        """Wait until everything written so far is on disk (tests, shutdown)."""
        done = threading.Event()
        self._flushed = done          # before the marker, so the writer sets this one
        self._q.put(None)
        done.wait(timeout_s)

    def _drain(self) -> None:
        f, open_path = None, None
        while True:
            item = self._q.get()
            if item is None:                       # a flush marker
                if f is not None:
                    f.flush()
                getattr(self, "_flushed", threading.Event()).set()
                continue
            path, line = item
            try:
                if path != open_path:              # a new UTC day, or the first record
                    if f is not None:
                        f.close()
                    f, open_path = open(path, "a", encoding="utf-8"), path
                f.write(line + "\n")
                self.records += 1
                if self._q.empty():                # flush at the end of each burst
                    f.flush()
            except OSError as e:  # recording must never take the engine down
                self.errors += 1
                f, open_path = None, None
                if self.errors in (1, 100):
                    log.error("recorder cannot write %s: %s", path, e)

    def wrap(self, sink: Callable[[TrustDecision], None]) -> Callable[[TrustDecision], None]:
        def recording_sink(decision: TrustDecision) -> None:
            self.write("decision", decision.model_dump())
            sink(decision)
        return recording_sink


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    return default if raw is None or raw == "" else int(raw)


class LiveStateFeed:
    """Holds the most recent digital-twin snapshot, and expires it.

    `current()` is what the Environment world calls per event. Returning None
    means "the physical state is unknown right now", which that world already
    handles as neutral evidence. That is the honest answer when the twin has gone
    quiet, and it is why this class exists instead of a plain attribute.
    """

    def __init__(self, max_age_s: int):
        self.max_age_s = max_age_s
        self._snap: DeviceStateSnapshot | None = None
        self._received_at: float = 0.0
        self._lock = threading.Lock()
        self.published = 0
        self.expired_reads = 0

    def publish(self, snap: DeviceStateSnapshot) -> None:
        with self._lock:
            self._snap = snap
            self._received_at = time.time()   # our clock, not the twin's
            self.published += 1

    def current(self) -> DeviceStateSnapshot | None:
        with self._lock:
            if self._snap is None:
                return None
            if time.time() - self._received_at > self.max_age_s:
                self.expired_reads += 1
                return None
            return self._snap

    def age_s(self) -> float | None:
        with self._lock:
            return None if self._snap is None else time.time() - self._received_at


class ControllerSink:
    """Forwards non-ALLOW decisions to the controller, off the ingest thread.

    Ingestion must never block on the controller: a slow or dead control plane
    would otherwise back-pressure into the connector's telemetry POST and from
    there onto a data path that is supposed to be fire-and-forget. So decisions
    go through a bounded queue drained by a daemon worker, and the queue drops
    when full rather than growing without limit.

    ALLOW decisions are not forwarded. There is nothing to enforce on them, and
    at one POST per packet they would swamp the controller.
    """

    def __init__(self, url: str | None, secret: str | None = None, timeout_s: float = 3.0,
                 maxsize: int = 512, client: httpx.Client | None = None):
        self.url = url
        self.secret = secret
        self.timeout_s = timeout_s
        self.sent = 0
        self.failed = 0
        self.dropped = 0
        self.observed_only = 0
        # Mutual TLS (cte/tls.py): the engine proves itself to the controller with its certificate,
        # which replaces the shared bearer secret; the secret is sent only on a plain-HTTP setup.
        tls = client_kwargs()
        self.mtls = bool(tls)
        self._client = client if client is not None else (httpx.Client(**tls) if tls else None)
        self._q: queue.Queue[TrustDecision] = queue.Queue(maxsize=maxsize)
        self._worker = threading.Thread(target=self._drain, daemon=True, name="cte-sink")
        self._worker.start()

    def __call__(self, decision: TrustDecision) -> None:
        if decision.decision == "ALLOW":
            return
        if self.url is None:
            self.observed_only += 1
            log.warning("observe-only, no controller configured: %s %s %s",
                        decision.decision, decision.sender_device_id, decision.reason)
            return
        try:
            self._q.put_nowait(decision)
        except queue.Full:
            self.dropped += 1
            log.error("decision queue full, dropped: %s %s",
                      decision.sender_device_id, decision.reason)

    def _drain(self) -> None:
        while True:
            decision = self._q.get()
            try:
                client = self._client or httpx
                headers = {"Authorization": f"Bearer {self.secret}"} if self.secret and not self.mtls else {}
                resp = client.post(self.url, json=decision.model_dump(),
                                   headers=headers, timeout=self.timeout_s)
                if resp.status_code >= 400:
                    self.failed += 1
                    log.error("controller rejected decision (%s): %s",
                              resp.status_code, resp.text[:200])
                else:
                    self.sent += 1
                    log.info("enforced %s on %s: %s", decision.decision,
                             decision.sender_device_id, decision.reason)
            except Exception as e:                       # noqa: BLE001 - never kill the worker
                self.failed += 1
                log.error("controller unreachable: %s", e)
            finally:
                self._q.task_done()


def build_engine(state_feed: LiveStateFeed, sink: Callable[[TrustDecision], None],
                 min_days: int, min_events: int, min_obs: int,
                 unlock_resources: set[str] | None = None) -> CTEngine:
    """All four evidence worlds, pointed at the live feed."""
    return CTEngine(
        [
            IdentityEvidence(),
            BehaviorEvidence(min_days=min_days),
            DeviceEvidence(min_events=min_events),
            EnvironmentEvidence(state_feed.current, min_obs=min_obs,
                                unlock_resources=unlock_resources),
        ],
        sink=sink,
    )


def create_service_app(state_feed: LiveStateFeed | None = None,
                       sink: Callable[[TrustDecision], None] | None = None) -> FastAPI:
    controller_url = os.getenv("CTE_CONTROLLER_URL") or None
    controller_secret = os.getenv("CTE_SHARED_SECRET") or None
    feed = state_feed or LiveStateFeed(max_age_s=_env_int("CTE_STATE_MAX_AGE_S", 30))
    out = sink if sink is not None else ControllerSink(controller_url, controller_secret)
    record_dir = os.getenv("CTE_RECORD_DIR") or None
    recorder = EngineRecorder(record_dir) if record_dir else None
    engine_sink = recorder.wrap(out) if recorder else out

    # Default is CATEGORICAL_MIN_OBS, not a literal. It was a literal 10, which
    # silently reimposed the readiness bug B-8 closed: the categorical priors
    # declared themselves ready two observations before their strongest possible
    # evidence could move a decision on its own. A default written out by hand
    # here does not track the constant it is meant to mirror.
    unlock_env = os.getenv("CTE_UNLOCK_RESOURCES") or ""
    unlock = {r.strip() for r in unlock_env.split(",") if r.strip()} or None
    engine = build_engine(
        feed, engine_sink,
        min_days=_env_int("CTE_MIN_DAYS", 7),
        min_events=_env_int("CTE_MIN_EVENTS", 60),
        min_obs=_env_int("CTE_MIN_OBS", CATEGORICAL_MIN_OBS),
        # The safety override applies to a CLASS of resource. Unset, this falls back
        # to DEFAULT_UNLOCK_RESOURCES, which holds only the canonical test id, so a
        # real deployment that never sets this has an override that fires for one
        # resource name. Set it to the deployment's lock and aperture resource ids.
        unlock_resources=unlock,
    )
    if unlock is None:
        log.warning("CTE_UNLOCK_RESOURCES is not set: the environment safety "
                    "override will apply only to %s", sorted(DEFAULT_UNLOCK_RESOURCES))
    # Validation-ladder Task 1 (smoke test): /stats reports counts, not values,
    # so a field-mapping bug (e.g. a silently empty user_id/resource_id) is
    # invisible there. This ring buffer is the only way to see what the engine
    # actually received. Read-only, does not touch engine.process's behavior.
    recent: deque = deque(maxlen=20)
    def _on_tuple(tup):
        recent.append(tup)
        return engine.process(tup)
    ingestor = Ingestor(on_tuple=_on_tuple)
    # FastAPI runs sync endpoints on a thread pool, so two telemetry batches, a state snapshot
    # and a held packet can arrive at once. Every world keeps per-entity state, and scoring two
    # events of one device at the same time would interleave its score-then-learn steps. One
    # lock serialises everything that changes engine state; a decision takes well under 1 ms.
    engine_lock = threading.Lock()

    app = FastAPI(title="Continuous Trust Engine", version="1.0.0")
    app.state.engine = engine
    app.state.feed = feed
    app.state.sink = out
    app.state.recorder = recorder
    app.state.ingestor = ingestor
    # The Environment world, so the state endpoint can advance its continuous
    # sensor trackers on every snapshot rather than only when something is
    # actuated. Without this a tracker needing 30 observations waits for 30
    # actuations, which in a real home is days.
    app.state.env = engine.evidence.extractors.get("environment")
    app.state.recent = recent
    app.state.held = 0
    app.state.home_id = os.getenv("CTE_HOME_ID") or None

    if controller_url is None:
        log.warning("CTE_CONTROLLER_URL is not set: running OBSERVE-ONLY, "
                    "decisions will be logged but nothing will be enforced")
    elif controller_secret is None and not client_kwargs():
        # The controller fails closed on a missing secret, so say so here rather
        # than letting every decision come back 401 at 3 AM.
        log.error("CTE_CONTROLLER_URL is set but CTE_SHARED_SECRET is not: "
                  "the controller will reject every decision with 401")

    @app.get("/health")
    def health():
        return {"status": "ok", "home_id": app.state.home_id,
                "enforcing": controller_url is not None}

    @app.post("/telemetry")
    def telemetry(batch: TelemetryBatch):
        """The connector's MSG_DATA emit lands here, already batched."""
        with engine_lock:
            if app.state.recorder:
                app.state.recorder.write("telemetry", batch.model_dump())
            n = app.state.ingestor.ingest(batch)
        return {"ingested": n, "total": app.state.ingestor.count}

    @app.post("/decide")
    def decide(req: DecideRequest):
        """Hold-until-decide: the connector holds a packet to a high-criticality resource until
        this returns. The connector's unflushed telemetry is scored first, then the held packet;
        a non-ALLOW decision is also forwarded to the controller as usual, for the audit log and
        the other connectors.

        The answer is the TrustDecision plus "enforce": false when the engine runs observe-only
        (no controller configured). Observe-only means scoring without acting, so the connector
        then forwards the packet whatever the decision says."""
        if req.event.policy_status != "ALLOW":
            # The connector asks only after its own policy check passed; a denied packet is
            # final and is never scored (gate-then-score), so asking about one is a bug.
            raise HTTPException(status_code=422, detail="a denied packet is not scored")
        with engine_lock:
            if app.state.recorder:
                app.state.recorder.write("telemetry", {"events": [e.model_dump() for e in req.pending]
                                                       + [req.event.model_dump()]})
            for ev in req.pending:
                app.state.ingestor.ingest_one(ev)
            decision = app.state.ingestor.ingest_one(req.event)
            app.state.held += 1
        # Observe-only = the controller sink has no URL (the demo swaps app.state.sink for its own
        # ControllerSink, so read it now). A sink without a URL attribute (a test's) enforces.
        enforce = getattr(app.state.sink, "url", "custom sink") is not None
        return {**decision.model_dump(), "enforce": enforce}

    @app.post("/state")
    def state(snapshot: DeviceStateSnapshot):
        """The digital-twin backend publishes the home's physical state here."""
        with engine_lock:
            if app.state.recorder:
                app.state.recorder.write("state", snapshot.model_dump())
            app.state.feed.publish(snapshot)
            if app.state.env is not None:
                app.state.env.observe_state(snapshot)
        return {"accepted": True, "sensors": sorted(snapshot.sensors)}

    @app.get("/stats")
    def stats():
        s = app.state.sink
        return {
            "events_ingested": app.state.ingestor.count,
            "held_decided": app.state.held,
            "state": {
                "published": app.state.feed.published,
                "age_s": app.state.feed.age_s(),
                "max_age_s": app.state.feed.max_age_s,
                "expired_reads": app.state.feed.expired_reads,
            },
            "decisions": {
                "sent": getattr(s, "sent", None),
                "failed": getattr(s, "failed", None),
                "dropped": getattr(s, "dropped", None),
                "observe_only": getattr(s, "observed_only", None),
            },
            "recording": None if app.state.recorder is None else {
                "dir": app.state.recorder.directory,
                "records": app.state.recorder.records,
                "errors": app.state.recorder.errors,
            },
        }

    @app.get("/debug/recent")
    def debug_recent():
        """Validation-ladder Task 1 only: the last N tuples as actually received,
        so a field-mapping bug is visible without guessing from /stats' counts."""
        return [t.model_dump() for t in app.state.recent]

    return app


app = create_service_app()
