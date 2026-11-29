"""Evidence Engine — the first-class Evidence Layer. Detectors live here and emit
*calibrated evidence* (never trust directly) into one of four worlds:
Identity, Device, Behavior, Environment. Fusion into trust happens in cte.trust."""

from cte.evidence.base import Evidence, EvidenceEngine, EvidenceExtractor

__all__ = ["Evidence", "EvidenceEngine", "EvidenceExtractor"]
