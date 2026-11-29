"""
Trust Engine — the second stage. Consumes per-world evidence (never raw
detectors) and produces a decision.

  R(t)   = weighted fusion of I/D/B/E evidence            (Evidence Fusion)
  T(t)   = lam * T(t-1) + (1 - lam) * R(t)                (EWMA continuous trust)
  decision = gate-then-score(T(t))  +  single-signal override

Two ideas from the original design are kept:
  - EWMA smoothing: trust moves gradually; one odd event dips it, sustained
    anomaly sinks it. Continuous, not step.
  - Single-signal override: equal-weight fusion alone would let three healthy
    worlds average away one crashed world (mean of 0,1,1,1 = 0.75). A world
    crashing below `single_signal_revoke` therefore forces STEP_UP/REVOKE
    directly — this is what catches an isolated one-world attack (e.g. a lone
    off-hours actuation). It is an OR on top of the fused score, not a replacement.

Trust is tracked per acting device (the entity a decision revokes).
"""

from __future__ import annotations

from dataclasses import dataclass, field

from cte.contracts import EvidenceBreakdown, TrustDecision, World
from cte.event_tuple import UniversalEventTuple

_WORLDS: tuple[World, ...] = ("identity", "device", "behavior", "environment")


@dataclass
class TrustConfig:
    weights: dict[str, float] = field(
        default_factory=lambda: {"identity": 0.25, "device": 0.25, "behavior": 0.25, "environment": 0.25}
    )
    lam: float = 0.7                    # EWMA memory
    prior: float = 0.85                 # optimistic starting trust for a new device
    allow_thresh: float = 0.75          # T(t) > this → ALLOW
    stepup_thresh: float = 0.40         # T(t) > this → STEP_UP; else REVOKE
    single_signal_revoke: float = 0.10  # any world below this → REVOKE
    single_signal_stepup: float = 0.25  # any world below this (and would-be ALLOW) → STEP_UP


class TrustEngine:
    def __init__(self, cfg: TrustConfig | None = None):
        self.cfg = cfg or TrustConfig()
        self._prev: dict[str, float] = {}   # device_id -> last T(t)

    @staticmethod
    def _vals(ev: EvidenceBreakdown) -> dict:
        return {"identity": ev.identity, "device": ev.device,
                "behavior": ev.behavior, "environment": ev.environment}

    def _fuse(self, ev: EvidenceBreakdown, worlds: tuple) -> float:
        w = self.cfg.weights
        vals = self._vals(ev)
        return sum(w[k] * vals[k] for k in worlds) / sum(w[k] for k in worlds)

    def decide(self, tup: UniversalEventTuple, breakdown: EvidenceBreakdown,
               reasons: dict[str, str], worlds=None) -> TrustDecision:
        cfg = self.cfg
        key = tup.actor.device_id

        # Only worlds with a registered extractor take part. A world without one
        # returns a neutral 1.0 that it never observed, which would otherwise floor
        # the fused score (three collapsed worlds still average 0.25) and could hold
        # the minimum, attributing a decision to a world that saw nothing.
        active = tuple(w for w in _WORLDS if worlds is None or w in worlds) or _WORLDS

        r = self._fuse(breakdown, active)
        t_prev = self._prev.get(key, cfg.prior)
        t = cfg.lam * t_prev + (1 - cfg.lam) * r
        self._prev[key] = t

        vals = {w: v for w, v in self._vals(breakdown).items() if w in active}
        worst_world = min(vals, key=vals.get)
        worst_val = vals[worst_world]

        # gate-then-score on the fused trend...
        if t > cfg.allow_thresh:
            decision = "ALLOW"
        elif t > cfg.stepup_thresh:
            decision = "STEP_UP"
        else:
            decision = "REVOKE"
        # ...then the single-signal override (OR on top).
        if worst_val < cfg.single_signal_revoke:
            decision = "REVOKE"
        elif worst_val < cfg.single_signal_stepup and decision == "ALLOW":
            decision = "STEP_UP"

        reason = "normal" if decision == "ALLOW" else reasons.get(worst_world, "anomaly")
        return TrustDecision(
            ts=tup.ts, sender_device_id=tup.actor.device_id, user_id=tup.actor.user_id,
            resource_id=tup.target.resource_id, t_score=round(t, 4), decision=decision,
            reason=reason, evidence=breakdown,
            worst_world=worst_world if decision != "ALLOW" else None,
        )
