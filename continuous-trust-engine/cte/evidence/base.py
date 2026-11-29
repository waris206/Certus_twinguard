"""
Evidence framework. Each world's extractor turns an event into an `Evidence`
value in [0,1] (1.0 = fully trusted, 0.0 = maximally anomalous) plus a
human-readable reason. Extractors learn ONLINE: they score the event against the
current baseline, THEN fold it in (score-then-learn — learning first would make
every event look normal).

The `EvidenceEngine` runs all registered extractors on one event and returns a
per-world `EvidenceBreakdown` + reasons. Worlds with no registered extractor
default to fully-trusted (1.0), so later phases slot in without touching fusion.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from cte.contracts import EvidenceBreakdown, World
from cte.event_tuple import UniversalEventTuple

WORLDS: tuple[World, ...] = ("identity", "device", "behavior", "environment")
# Below this, a world's evidence corroborates another world's deviation (see EvidenceEngine).
CORROBORATE_BELOW = 0.5


@dataclass
class Evidence:
    """Calibrated evidence from one world for one event."""

    value: float          # [0,1], 1.0 = trusted
    reason: str           # human-readable, e.g. "off_hours: P(hour=03)=0.004"
    ready: bool = True    # False during cold-start → value should be neutral (1.0)


@runtime_checkable
class EvidenceExtractor(Protocol):
    world: World

    def process(self, ev: UniversalEventTuple) -> Evidence:
        """Score the event against the current baseline, then update the baseline."""
        ...


class EvidenceEngine:
    """Holds one extractor per world (missing worlds → neutral 1.0)."""

    def __init__(self, extractors: list[EvidenceExtractor] | None = None):
        self.extractors: dict[World, EvidenceExtractor] = {}
        # Per acting device, every registered world's evidence on its last event.
        # A world that releases its learning gate for a persisting deviation
        # (device.ADAPT_AFTER_S) must not do so while another world agrees that
        # this actor is anomalous; `corroborated` tells it, one event behind.
        self._last: dict[str, dict[str, float]] = {}
        for ex in extractors or []:
            self.register(ex)

    def register(self, extractor: EvidenceExtractor) -> None:
        self.extractors[extractor.world] = extractor

    @property
    def registered(self) -> set:
        """Worlds that actually have an extractor. Fusion and attribution are
        restricted to these: a world with no extractor contributes a neutral
        1.0 by construction, so including it both floors the fused score and
        lets a decision be attributed to a world that observed nothing."""
        return set(self.extractors)

    def assess(self, ev: UniversalEventTuple) -> tuple[EvidenceBreakdown, dict[str, str]]:
        values: dict[str, float] = {w: 1.0 for w in WORLDS}
        reasons: dict[str, str] = {w: "no-extractor" for w in WORLDS}
        last = self._last.get(ev.actor.device_id, {})
        for world, ex in self.extractors.items():
            if hasattr(ex, "corroborated"):
                ex.corroborated = any(v < CORROBORATE_BELOW for w, v in last.items() if w != world)
            e = ex.process(ev)
            values[world] = e.value
            reasons[world] = e.reason
        self._last[ev.actor.device_id] = {w: values[w] for w in self.extractors}
        return EvidenceBreakdown(**values), reasons
