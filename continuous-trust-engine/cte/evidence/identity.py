"""
Identity evidence — the credential and the endpoint behind the request.

The other three worlds ask whether an action looks normal. This one asks the
prior question: is the pair presenting this action the pair this household
normally presents? It is the world aimed most directly at the central adversary,
who holds a valid credential and is therefore invisible to the static policy.

Two sub-signals, fused by worst case:

  BINDING    Residents are habitual about the endpoints they act from. A
             household member acts from one or two devices for months, so the
             association between a user and the device carrying their actions is
             itself learnable, and a departure from it is informative even when
             the credential verifies perfectly. Learned online as a
             Laplace-smoothed categorical prior, deliberately the same form the
             Environment world uses for its preconditions: reusing a mechanism
             that is already exercised means this world inherits its cold-start
             and smoothing behaviour instead of introducing a new failure mode.

  FRESHNESS  How much of the authorisation token's validity window remains. A
             credential minted moments ago, or one whose holder has just
             re-authenticated in response to a step-up, carries more weight than
             one drifting toward expiry. This is what closes the loop with the
             step-up action: a forced re-handshake does not merely restore
             access, it restores this world's evidence, so the graduated response
             moves the trust score and not only session state.

WHY NEITHER SUB-SIGNAL REVOKES ON ITS OWN
-----------------------------------------
Both are floored at `EVIDENCE_FLOOR`, which sits between the trust engine's
single-signal revoke and step-up thresholds. The correct response to "valid
credential, unfamiliar endpoint" is to demand proof, not to terminate: the device
reached this point only by completing a handshake signed with a registered
identity key, so it is enrolled, and a resident's newly enrolled phone must not
be cut off the first time it is used. Revocation stays available through the
fused score, or through another world collapsing at the same time, which is the
combination that actually distinguishes an attack from a new handset.
"""

from __future__ import annotations

from cte.evidence.base import Evidence
from cte.event_tuple import UniversalEventTuple

ALPHA = 1.0        # Laplace smoothing, matching the Environment world
P_REF = 0.30       # a device carrying >= 30% of a user's actions is fully trusted
MIN_EVENTS = 20    # per-user observations before the binding prior is meaningful
EVIDENCE_FLOOR = 0.15   # above single_signal_revoke (0.10), below step_up (0.25)


class _UserProfile:
    """Per-user device histogram plus the total, which is all the prior needs."""

    def __init__(self) -> None:
        self.devices: dict[str, float] = {}
        self.n = 0.0

    def share(self, device_id: str) -> float:
        """Laplace-smoothed P(device | user). The +1 bucket is for a device this
        user has never been seen on, so an unseen endpoint is unusual rather than
        impossible."""
        vocab = len(self.devices) + 1
        return (self.devices.get(device_id, 0.0) + ALPHA) / (self.n + ALPHA * vocab)

    def learn(self, device_id: str) -> None:
        self.devices[device_id] = self.devices.get(device_id, 0.0) + 1.0
        self.n += 1.0


def _freshness(ev: UniversalEventTuple) -> tuple[float, str]:
    """Fraction of the token's validity window still remaining.

    Returns neutral evidence when the claims are absent or nonsensical rather
    than guessing: a connector that does not forward them is not evidence that
    the credential is stale.
    """
    iat = ev.context.get("token_iat")
    exp = ev.context.get("token_exp")
    if iat is None or exp is None or exp <= iat:
        return 1.0, "no-token-window"
    remaining = (exp - ev.ts) / float(exp - iat)
    value = min(1.0, max(0.0, remaining))
    return value, f"credential_age: {value:.2f} of window remaining"


class IdentityEvidence:
    world = "identity"

    def __init__(self, min_events: int = MIN_EVENTS, p_ref: float = P_REF):
        self.min_events = min_events
        self.p_ref = p_ref
        self._users: dict[str, _UserProfile] = {}

    def process(self, ev: UniversalEventTuple) -> Evidence:
        user, device = ev.actor.user_id, ev.actor.device_id
        if not user or not device:
            # The connector could not resolve one of them, which it reports as an
            # empty string rather than inventing a value. Nothing to judge.
            return Evidence(1.0, "identity-unresolved", ready=True)

        prof = self._users.setdefault(user, _UserProfile())
        ready = prof.n >= self.min_events

        # --- score against the current baseline, before folding this event in ---
        p_bind = prof.share(device)
        bind_val = min(1.0, p_bind / self.p_ref)
        fresh_val, fresh_reason = _freshness(ev)

        if bind_val <= fresh_val:
            raw, reason = bind_val, (
                f"unfamiliar_device: P({device}|{user})={p_bind:.4f}"
                if bind_val < 0.5 else "identity_normal")
        else:
            raw, reason = fresh_val, (fresh_reason if fresh_val < 0.5 else "identity_normal")

        # Decision-gated learning, the same rule the other worlds apply: an event
        # this world already considers anomalous must not become the baseline it
        # was scored against, or an attacker acting repeatedly from one endpoint
        # teaches the model that the endpoint is the resident's.
        if (not ready) or raw >= 0.5:
            prof.learn(device)

        if not ready:
            return Evidence(1.0, f"identity_cold_start: {int(prof.n)}/{self.min_events}",
                            ready=False)

        # Floored: unfamiliar or stale reaches step-up, never revoke on its own.
        return Evidence(max(EVIDENCE_FLOOR, raw), reason, ready=True)


def _demo() -> None:
    """Smallest runnable check of the two behaviours that matter."""
    from cte.contracts import TelemetryEvent

    def tup(user, dev, ts=1_000_000, iat=None, exp=None):
        e = TelemetryEvent(ts=ts, sender_device_id=dev, user_id=user,
                           resource_id="r_lamp", dst_ip="10.0.0.5", msg_type=1,
                           payload_bytes=64, policy_status="ALLOW",
                           token_iat=iat, token_exp=exp)
        return UniversalEventTuple.from_telemetry(e)

    ix = IdentityEvidence()
    for i in range(60):
        ix.process(tup("alice", "phone-a", ts=1_000_000 + i))

    known = ix.process(tup("alice", "phone-a"))
    novel = ix.process(tup("alice", "attacker-box"))
    assert known.value == 1.0, known
    assert novel.value <= 0.25, novel          # reaches step-up
    assert novel.value >= 0.10, novel          # but not revoke, on its own
    assert "unfamiliar_device" in novel.reason

    # An unfamiliar device must NOT be learned, or repeating it normalises it.
    for _ in range(30):
        ix.process(tup("alice", "attacker-box"))
    still = ix.process(tup("alice", "attacker-box"))
    assert still.value <= 0.25, f"attacker endpoint normalised itself: {still}"

    # Freshness: a token near expiry is weaker than a fresh one.
    iy = IdentityEvidence()
    for i in range(60):
        iy.process(tup("bob", "phone-b", ts=1_000_000 + i, iat=0, exp=2_000_000))
    fresh = iy.process(tup("bob", "phone-b", ts=1_000_000, iat=0, exp=2_000_000))
    stale = iy.process(tup("bob", "phone-b", ts=1_990_000, iat=0, exp=2_000_000))
    assert stale.value < fresh.value, (stale, fresh)
    print("identity world: all checks pass")


if __name__ == "__main__":
    _demo()
