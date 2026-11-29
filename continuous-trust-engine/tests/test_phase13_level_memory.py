"""Phase 13 — memory of accepted levels in the Device world.

A camera alternates between a few bitrate regimes. Each release re-baselined from scratch, so every
return to a regime the engine had already accepted was flagged again for a full hold (900 s).

1. A return to a remembered level is normal within a few events; without memory it is held again.
2. A level the device never had is still flagged.
3. While another world corroborates the deviation, the device is not switched back.
"""

from __future__ import annotations

import numpy as np

from cte.contracts import TelemetryEvent
from cte.evidence.device import ADAPT_AFTER_S, DeviceEvidence
from cte.event_tuple import UniversalEventTuple

T0 = 1_700_000_000


def _ev(ts, payload):
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=ts, sender_device_id="cam", user_id="u", resource_id="r", dst_ip="10.0.0.2",
        msg_type=1, payload_bytes=payload, policy_status="ALLOW"))


def _run(world, t, seconds, level, rng, corroborated=False):
    out = []
    for i in range(seconds):
        world.corroborated = corroborated
        out.append(world.process(_ev(t + i, int(rng.normal(level, level * 0.02)))))
    return out, t + seconds


def _a_then_b(memory):
    """Level A, then a lasting harmless change to B (released after the hold), then back to A."""
    rng = np.random.default_rng(7)
    world = DeviceEvidence(min_events=60, level_memory=memory, fresh_release=True)
    _, t = _run(world, T0, 1200, 300, rng)                       # learn A
    _, t = _run(world, t, ADAPT_AFTER_S + 400, 600, rng)         # B: held, released, re-learned
    back, t = _run(world, t, 300, 300, rng)                       # back to A
    return world, back, t, rng


def test_a_return_to_a_remembered_level_is_normal_within_a_few_events():
    world, back, _, _ = _a_then_b(memory=4)
    assert len(world._state["cam"].levels) == 1                  # B replaced A, then A came back
    # Normal again within a minute: the median of the level's own window must reach its floor, and
    # A's remembered mean is slightly off (B's first events were learned before B was flagged).
    assert all(e.value == 1.0 for e in back[60:])
    _, back_without, _, _ = _a_then_b(memory=0)
    assert np.mean([e.value < 1.0 for e in back_without]) > 0.9  # without memory: held again


def test_a_level_the_device_never_had_is_still_flagged():
    world, _, t, rng = _a_then_b(memory=4)
    new, _ = _run(world, t, 120, 3000, rng)                       # ten times A: never accepted
    assert min(e.value for e in new) < 0.25


def test_no_return_while_another_world_corroborates():
    rng = np.random.default_rng(7)
    world = DeviceEvidence(min_events=60, level_memory=4, fresh_release=True)
    _, t = _run(world, T0, 1200, 300, rng)
    _, t = _run(world, t, ADAPT_AFTER_S + 400, 600, rng)
    back, _ = _run(world, t, 120, 300, rng, corroborated=True)
    assert len(world._state["cam"].levels) == 1                  # A stays remembered, not restored
    assert np.mean([e.value < 1.0 for e in back]) > 0.9


def test_the_release_warm_up_is_calibrated_at_the_new_level():
    """The trackers were frozen at the old level for the whole hold; a warm-up that kept them crawled
    to the new level, the drift test fired on its own samples, and the band came out about 12 wide,
    leaving the device nearly blind. A fresh release calibrates like a new device; since 19 Nov the
    default release does too, because the drift test's forced severity no longer enters the
    calibration sample and the drift test restarts once the band is calibrated."""
    for fresh in (True, False):
        rng = np.random.default_rng(7)
        world = DeviceEvidence(min_events=60, fresh_release=fresh)
        _, t = _run(world, T0, 1200, 300, rng)
        _, t = _run(world, t, ADAPT_AFTER_S + 400, 600, rng)
        assert world._state["cam"].lo < 1.0, fresh


def test_the_drift_tests_forced_severity_never_sets_the_post_release_floor():
    """After a release the new drift test fires on the warm-up's own samples. Its forced severity
    (CUSUM_FORCE, 12) used to enter the calibration sample, so the floor came out at exactly 12.00
    (pre-release 0.28) and every later deviation scoring under 12 read as normal. Measured with the
    fix (unforced severities in the sample, drift test restarted after calibration): 0.23 for the
    default and the fresh release alike."""
    from cte.evidence.device import CUSUM_FORCE
    for fresh, bound in ((False, 2 * 0.28), (True, 2 * 0.28)):   # within twice the pre-release floor
        rng = np.random.default_rng(7)
        world = DeviceEvidence(min_events=60, fresh_release=fresh)
        _, t = _run(world, T0, 1200, 300, rng)
        before = world._state["cam"].lo
        _, t = _run(world, t, ADAPT_AFTER_S + 400, 600, rng)        # held, released, re-calibrated
        st = world._state["cam"]
        assert st.released and st.lo is not None
        assert st.lo != CUSUM_FORCE and st.lo < bound, (fresh, before, st.lo)
        assert before < 1.0
        # and a tenfold jump is still flagged against the new band
        new, _ = _run(world, t, 120, 6000, rng)
        assert min(e.value for e in new) < 0.25


def test_a_fresh_release_with_flow_features_keeps_learning_them():
    """The fresh release drops the flow tracker; the warm-up on that same event must start a new one
    (it raised AttributeError on the UNSW replay with the four flow statistics)."""
    rng = np.random.default_rng(7)
    world = DeviceEvidence(min_events=60, fresh_release=True)

    def ev(ts, level):
        p = int(rng.normal(level, level * 0.02))
        return UniversalEventTuple.from_telemetry(TelemetryEvent(
            ts=ts, sender_device_id="cam", user_id="u", resource_id="r", dst_ip="10.0.0.2", msg_type=1,
            payload_bytes=p, policy_status="ALLOW", flow_features={"mean": float(p), "weight": 1.0}))

    t = T0
    for level, seconds in ((300, 1200), (600, ADAPT_AFTER_S + 400)):
        for i in range(seconds):
            world.process(ev(t + i, level))
        t += seconds
    st = world._state["cam"]
    assert st.flow is not None and st.flow.n > 0 and st.lo is not None
