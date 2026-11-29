"""Phase 11 — the Behaviour world's backoff for a cold pair and its per-user request rate.

Both come from the 11 Nov 2026 comparison and audit: a (user, resource) pair with under seven days of
its own was scored neutral, so resident 1's first weekday view of the 3D twin was never caught; and
a 30-request burst at a usual hour was invisible, because nothing counted requests.

1. A cold pair at an hour the user never acts is challenged, never revoked on this alone; at a usual
   hour it passes.
2. A burst is flagged, and its peak never enters the baseline.
3. A normal episode's peak is learned only once the episode has ended.
"""

from __future__ import annotations

from cte.contracts import TelemetryEvent
from cte.evidence.behavior import BACKOFF_FLOOR, RATE_WINDOW_S, BehaviorEvidence
from cte.event_tuple import UniversalEventTuple

MIDNIGHT = 1_699_920_000      # 2023-11-14 00:00 UTC; the tuple's hour is UTC


def _ev(ts, res="lock", user="alice"):
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=ts, sender_device_id="phone", user_id=user, resource_id=res, dst_ip="10.0.0.5",
        msg_type=1, payload_bytes=200, policy_status="ALLOW"))


def _visit(world, day, hour, n, res="lock", minute=0):
    """n events one second apart: one request burst as the gateway reports it."""
    start = MIDNIGHT + day * 86400 + hour * 3600 + minute * 60
    return [world.process(_ev(start + i, res)) for i in range(n)]


def _routine(world, days, sizes=(5,)):
    """Every day, one visit to the lock at 08:00 and one at 18:00."""
    for d in range(days):
        n = sizes[d % len(sizes)]
        _visit(world, d, 8, n)
        _visit(world, d, 18, n)


def test_cold_pair_at_a_never_used_hour_is_challenged_not_revoked():
    world = BehaviorEvidence(min_days=7)
    _routine(world, 10)
    night = _visit(world, 10, 3, 3, res="camera")          # first use of the camera, at 03:00
    assert min(e.value for e in night) == BACKOFF_FLOOR    # below the step-up line (0.25) ...
    assert min(e.value for e in night) > 0.10              # ... and above the revoke line (0.10)
    assert "off_hours(user)" in night[-1].reason
    usual = _visit(world, 11, 8, 3, res="garage")          # another new pair, at a usual hour
    assert min(e.value for e in usual) >= 0.5


def test_a_burst_is_flagged_and_its_peak_is_not_learned():
    world = BehaviorEvidence(min_days=7)
    _routine(world, 10)
    before = world._rate_stat["alice"][0]
    burst = _visit(world, 10, 8, 200)                       # 200 events at the usual 08:00
    assert min(e.value for e in burst) == BACKOFF_FLOOR
    assert any(e.reason.startswith("request_burst") for e in burst)
    _visit(world, 10, 18, 5)                                # the next visit, after a long silence
    after = world._rate_stat["alice"][0]
    assert abs(after - before) < 1.0                        # the 200-event peak never became normal


def test_an_episode_is_learned_only_after_it_ends():
    world = BehaviorEvidence(min_days=7)
    _routine(world, 8, sizes=(4, 6))
    start = MIDNIGHT + 8 * 86400 + 8 * 3600
    seen = []
    for i in range(6):                                      # an episode in progress
        world.process(_ev(start + i))
        seen.append(world._rate_stat["alice"])
    assert len(set(seen)) == 1                              # the baseline does not move within it
    world.process(_ev(start + 6 + RATE_WINDOW_S + 1))       # after a silence longer than the window
    assert world._rate_stat["alice"] != seen[-1]            # the finished episode is folded in
