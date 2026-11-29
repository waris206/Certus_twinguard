"""
Mock enforcement sink — stands in for the controller `/api/ai-decision` endpoint.
Accepts `TrustDecision`s in the exact shape the real controller will accept, and
records them. "Enforcement" here = remembering which devices would be revoked /
stepped-up; the real sink issues a policy revocation over the controller→connector
WSS channel (see docs/EXPLANATION.md).
"""

from __future__ import annotations

from cte.contracts import TrustDecision


class MockEnforcementSink:
    def __init__(self):
        self.decisions: list[TrustDecision] = []

    def __call__(self, decision: TrustDecision) -> None:
        self.decisions.append(decision)

    # --- inspection helpers for tests / eval ---
    @property
    def revocations(self) -> list[TrustDecision]:
        return [d for d in self.decisions if d.decision == "REVOKE"]

    @property
    def stepups(self) -> list[TrustDecision]:
        return [d for d in self.decisions if d.decision == "STEP_UP"]

    @property
    def enforced(self) -> list[TrustDecision]:
        """Anything that would trigger a real enforcement action (non-ALLOW)."""
        return [d for d in self.decisions if d.decision != "ALLOW"]

    def revoked_device_ids(self) -> set[str]:
        return {d.sender_device_id for d in self.revocations}
