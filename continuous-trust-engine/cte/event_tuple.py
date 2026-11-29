"""
Universal Event Tuple — the single normalized shape every evidence extractor
reads, regardless of source. Retained as a first-class abstraction (one of
the strongest ideas of the design): raw telemetry is translated ONCE here, so the
Evidence Engine never touches wire formats or source-specific fields.

Shape (spyguard-trust-engine-notes.md):
    EventType, Actor, Target, Action, Observation, Context, Timestamp, Confidence

Only time-of-event derivations (hour_of_day, day_of_week) are computed here —
they are pure functions of `ts`. Stateful derivations (inter-arrival gap,
rolling rate) are per-entity and belong to the Device evidence extractor, not
the tuple.
"""

from __future__ import annotations

import time
from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from cte.contracts import TelemetryEvent

EventType = Literal["actuation", "control"]


class Actor(BaseModel):
    model_config = ConfigDict(frozen=True)
    device_id: str
    user_id: str


class Target(BaseModel):
    model_config = ConfigDict(frozen=True)
    resource_id: str
    dst_ip: str


class UniversalEventTuple(BaseModel):
    """One normalized event. `observation` holds the measurable payload; `context`
    holds decision context (policy status, destination). Derived time fields are
    filled from `ts` so every extractor shares one definition of 'hour'."""

    model_config = ConfigDict(frozen=True)

    event_type: EventType
    actor: Actor
    target: Target
    action: str
    observation: dict[str, Any]
    context: dict[str, Any]
    ts: int
    hour_of_day: int = Field(..., ge=0, le=23)
    day_of_week: int = Field(..., ge=0, le=6)
    confidence: float = 1.0

    @classmethod
    def from_telemetry(cls, ev: TelemetryEvent, *, tz=timezone.utc) -> "UniversalEventTuple":
        dt = datetime.fromtimestamp(ev.ts, tz=tz)
        return cls(
            event_type="actuation" if ev.msg_type == 1 else "control",
            actor=Actor(device_id=ev.sender_device_id, user_id=ev.user_id),
            target=Target(resource_id=ev.resource_id, dst_ip=ev.dst_ip),
            action="actuate" if ev.msg_type == 1 else "control",
            observation={"payload_bytes": ev.payload_bytes, "msg_type": ev.msg_type,
                         **({"flow_features": ev.flow_features} if ev.flow_features else {}),
                         **{k: v for k, v in (("ts_ms", ev.ts_ms), ("src_port", ev.src_port),
                                              ("dst_port", ev.dst_port), ("l4_protocol", ev.l4_protocol))
                            if v is not None}},
            context={"policy_status": ev.policy_status,
                     "token_iat": ev.token_iat, "token_exp": ev.token_exp},
            ts=ev.ts,
            hour_of_day=dt.hour,
            day_of_week=dt.weekday(),
            # A policy-denied event gets lower intrinsic confidence than an allowed one, but
            # CTEngine.process does not score it at all: the static gate already refused it.
            # Denied packets are therefore no evidence today (a per-device denied rate would be).
            confidence=1.0 if ev.policy_status == "ALLOW" else 0.5,
        )

    @property
    def is_allowed(self) -> bool:
        return self.context.get("policy_status") == "ALLOW"


def now_ts() -> int:
    return int(time.time())
