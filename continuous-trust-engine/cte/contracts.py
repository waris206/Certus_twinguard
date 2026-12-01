"""
FROZEN I/O CONTRACTS — the boundary between the Continuous Trust Engine (CTE)
and the outside world.

These three schemas are the ONLY things that cross the CTE boundary, and they
are deliberately identical to the real Certus seams so that integrating
the tested engine into the live system is a drop-in swap (no CTE change):

  TelemetryEvent   -- IN  -- what the connector emits per data packet, exactly
                            per the event contract.
                            During standalone build the *telemetry simulator*
                            produces these; at integration the *connector* does.
  DeviceStateSnapshot -- IN -- a digital-twin device-state snapshot (Environment
                            world / UC-1.2). Standalone: the *mock state feed*
                            produces these; at integration the *digital-twin
                            backend* does.
  TrustDecision    -- OUT -- the engine's decision, in the exact shape the
                            future controller `/api/ai-decision` endpoint will
                            accept. Standalone: the *mock enforcement sink*
                            consumes these; at integration the *controller* does.

`frozen=True` on every model is a design signal: these shapes must not drift.
If a field here changes, the integration contract changes too.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

PolicyStatus = Literal["ALLOW", "DENY"]
Decision = Literal["ALLOW", "STEP_UP", "REVOKE"]
World = Literal["identity", "device", "behavior", "environment"]


class TelemetryEvent(BaseModel):
    """One event per data packet the connector evaluates.
    Source of every field: the event contract --
    all already resolved at connector/src/main.rs MSG_DATA branch (~line 990)."""

    model_config = ConfigDict(frozen=True)

    ts: int = Field(..., description="unix seconds when the event happened")
    sender_device_id: str = Field(..., description="UUIDv4 of the sending device")
    user_id: str = Field(..., description="resolved human/user id")
    resource_id: str = Field(..., description="what is being actuated, e.g. r_frontlock")
    dst_ip: str = Field(..., description="destination IPv4 (lateral-movement signal)")
    msg_type: int = Field(..., description="1 = DATA (actuation); others = control")
    payload_bytes: int = Field(..., ge=0, description="inner packet length")
    policy_status: PolicyStatus = Field(..., description="ALLOW or DENY from the static gate")
    # Authorisation-token window, for the Identity world's freshness sub-signal.
    # Optional: a connector that does not forward them makes that sub-signal
    # neutral, which is the honest reading. Absent claims are not a stale token.
    token_iat: int | None = Field(default=None, description="token issued-at, unix seconds")
    token_exp: int | None = Field(default=None, description="token expiry, unix seconds")
    # Optional per-flow traffic statistics (e.g. N-BaIoT's damped-window packet-size, rate and
    # jitter statistics). When present the Device world adds a k-feature joint test over them.
    # Absent (the live connector today), the Device world works on payload and rate only, as before.
    flow_features: dict[str, float] | None = Field(default=None, description="named flow statistics")
    # Optional packet detail for the Device world's live flow statistics (cte/evidence/flowstats.py):
    # the packet's time in milliseconds (inter-arrival jitter needs better than whole seconds), and
    # its transport ports and protocol. A gateway that does not send them changes nothing.
    ts_ms: int | None = Field(default=None, description="unix milliseconds when the packet was seen")
    src_port: int | None = Field(default=None, description="transport source port, if any")
    dst_port: int | None = Field(default=None, description="transport destination port, if any")
    l4_protocol: str | None = Field(default=None, description="tcp, udp, icmp, ...")


class TelemetryBatch(BaseModel):
    """The connector batches (50 events / 500 ms) and POSTs a batch, never one
    event per packet (GAP1 emit rule 3). The CTE ingest accepts a batch."""

    model_config = ConfigDict(frozen=True)

    events: list[TelemetryEvent]


class DecideRequest(BaseModel):
    """Hold-until-decide (POST /decide): a packet to a high-criticality resource waits at the
    connector until the engine has scored it. `pending` is the connector's telemetry not yet
    flushed, scored first so the engine sees every event in the order the connector saw it
    (score-then-learn and the clock guard both depend on that order); `event` is the held
    packet, whose decision is returned."""

    model_config = ConfigDict(frozen=True)

    pending: list[TelemetryEvent] = Field(default_factory=list)
    event: TelemetryEvent


class DeviceStateSnapshot(BaseModel):
    """A snapshot of the home's physical device/sensor state at a moment in time
    -- the Environment evidence source (UC-1.2). Sensors mirror the digital-twin
    backend's required set: temperature, humidity, motion, light, contact
    (digital-twin/backend .../controller/logic.py). `occupancy` is derived from
    motion but carried explicitly so the Environment world does not have to know
    the derivation rule."""

    model_config = ConfigDict(frozen=True)

    ts: int
    sensors: dict[str, float | int | str | bool] = Field(
        default_factory=dict,
        description="raw sensor readings, e.g. {'motion':0,'contact':1,'light':1}",
    )
    occupancy: bool | None = Field(
        default=None, description="is someone home (derived from motion); None = unknown"
    )
    alarm_armed: bool | None = Field(default=None, description="alarm state, None = unknown")
    # When the twin last received each reading (wall clock, seconds). Optional: snapshots recorded
    # before these existed parse unchanged and are judged as before.
    sensor_ts: dict[str, float] | None = Field(
        default=None, description="per sensor, when its last reading arrived at the twin")
    occupancy_ts: float | None = Field(
        default=None, description="when the reading occupancy was derived from (motion) arrived")


class EvidenceBreakdown(BaseModel):
    """Per-world calibrated evidence in [0,1] (1.0 = fully trusted, 0.0 =
    maximally anomalous). Carried on every decision for explainability/audit --
    this is what lets the engine answer 'why did it block?'."""

    model_config = ConfigDict(frozen=True)

    identity: float = 1.0
    device: float = 1.0
    behavior: float = 1.0
    environment: float = 1.0


class TrustDecision(BaseModel):
    """The engine's output, with an explicit evidence breakdown. This is what the
    controller's `/api/ai-decision` endpoint accepts."""

    model_config = ConfigDict(frozen=True)

    ts: int
    sender_device_id: str
    user_id: str
    resource_id: str
    t_score: float = Field(..., ge=0.0, le=1.0, description="fused continuous trust after gate-then-score")
    decision: Decision
    reason: str = Field(..., description="human-readable explanation, e.g. 'off_hours: P(hour=03)=0.004'")
    evidence: EvidenceBreakdown = Field(default_factory=EvidenceBreakdown)
    worst_world: World | None = Field(default=None, description="which world drove the decision")
