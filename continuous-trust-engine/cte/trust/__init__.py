"""Trust Engine — fuses I/D/B/E evidence into a continuous EWMA trust T(t) and
applies gate-then-score to produce a decision."""

from cte.trust.engine import TrustConfig, TrustEngine

__all__ = ["TrustConfig", "TrustEngine"]
