"""
CTEngine — orchestrates the full pipeline for one event:

    Universal Event Tuple
       │  GATE: policy DENY → hard drop, engine not consulted (return None)
       ▼  (only ALLOW events are scored)
    Evidence Engine  → I/D/B/E breakdown + reasons
       ▼
    Trust Engine     → fused EWMA T(t) → gate-then-score → TrustDecision
       ▼
    sink(decision)   (mock sink in standalone; controller /ai-decision at integration)

The sink is called for every scored event; it acts (enforces) only on non-ALLOW
decisions — mirroring the live path where a decision reaches the controller but a
policy revocation is issued only when trust is low.
"""

from __future__ import annotations

from typing import Callable

from cte.contracts import TrustDecision
from cte.evidence.base import EvidenceEngine, EvidenceExtractor
from cte.event_tuple import UniversalEventTuple
from cte.trust.engine import TrustConfig, TrustEngine


class CTEngine:
    def __init__(self, extractors: list[EvidenceExtractor], trust_cfg: TrustConfig | None = None,
                 sink: Callable[[TrustDecision], None] | None = None):
        self.evidence = EvidenceEngine(extractors)
        self.trust = TrustEngine(trust_cfg)
        self.sink = sink or (lambda _d: None)

    def process(self, tup: UniversalEventTuple) -> TrustDecision | None:
        if not tup.is_allowed:
            # GATE: a policy denial is final and never scored around.
            return None
        breakdown, reasons = self.evidence.assess(tup)
        decision = self.trust.decide(tup, breakdown, reasons,
                                     worlds=self.evidence.registered)
        self.sink(decision)
        return decision
