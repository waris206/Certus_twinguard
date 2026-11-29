"""Phase 18 - release upgrades (19 Nov 2026), from the UNSW IoT attack traces. The hold resets are on by
default, the Day-1 floor is off (it lowered UNSW AUC); every option is pinned here.

1. Day-1 floor: after a release the band's floor and spread never drop below the first calibration's,
   so a release onto a quieter level does not leave a once-noisy device with a hair-trigger band.
2. Escalation reset: a campaign that escalates during a hold (x2, x3, x3 again) restarts the hold
   clock, so it cannot wait out the release.
3. No recovery rule: a repeat of a flagged attack after a gap is still flagged. A recovery rule that ended
   the hold and restarted the drift test once the device's own severities read normal was tried and
   dropped; on the camera it ended the hold during an abrupt attack the drift test was still flagging.
4. A lasting harmless change is still released with the hold rules on.
"""

from __future__ import annotations

import numpy as np

from cte.contracts import TelemetryEvent
from cte.evidence.device import ADAPT_AFTER_S, DeviceEvidence
from cte.event_tuple import UniversalEventTuple

T0 = 1_700_000_000
# Every option pinned, so a CTE_DEVICE_* setting in the environment cannot change what is tested
BASE = dict(min_events=60, ph_lambda=12.0, band_scale=1.0, day1_floor=False, hold_reset=False)


def _world(**kw):
    return DeviceEvidence(**{**BASE, **kw})


def _ev(ts, payload):
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=ts, sender_device_id="dev", user_id="u", resource_id="r", dst_ip="10.0.0.2",
        msg_type=1, payload_bytes=max(0, payload), policy_status="ALLOW"))


def _run(world, t, seconds, level, rng, spread=0.02):
    out = [world.process(_ev(t + i, int(rng.normal(level, level * spread)))) for i in range(seconds)]
    return out, t + seconds


def _flagged(out):
    return float(np.mean([e.value < 0.25 for e in out]))


def test_day1_floor_keeps_the_first_band_after_a_release_onto_a_quieter_level():
    for day1 in (False, True):
        rng = np.random.default_rng(7)
        world = _world(day1_floor=day1)
        _run(world, T0, 1200, 300, rng, spread=0.2)                       # noisy day 1
        st = world._state["dev"]
        lo_init, std_init = st.lo_init, st.std_init
        _run(world, T0 + 1200, ADAPT_AFTER_S + 400, 900, rng, spread=0.017)  # released onto a quiet level
        assert st.released
        if day1:
            assert st.lo >= lo_init and st.hi - st.lo >= 6.0 * std_init
        else:
            assert st.lo < 0.5 * lo_init                                   # measured: 0.19 against 1.63


def test_an_escalating_campaign_cannot_wait_out_the_release():
    for reset in (False, True):
        rng = np.random.default_rng(7)
        world = _world(hold_reset=reset)
        _, t = _run(world, T0, 1200, 300, rng)
        phases = []
        for level in (600, 1800, 5400):                                   # 10 minutes each
            out, t = _run(world, t, 600, level, rng)
            phases.append(_flagged(out))
        if reset:
            assert min(phases) > 0.95 and not world._state["dev"].released
        else:
            assert phases[1] < 0.6 and world._state["dev"].released       # released mid-campaign


def test_a_repeated_attack_after_a_gap_is_still_flagged():
    """Attack, 17 minutes of normal traffic, the same attack again (the UNSW attack days' rhythm). With
    the dropped recovery rule the second attack was flagged on 0% of its events."""
    for reset in (False, True):
        rng = np.random.default_rng(7)
        world = _world(hold_reset=reset)
        _, t = _run(world, T0, 1200, 300, rng)
        first, t = _run(world, t, 600, 3000, rng)
        _, t = _run(world, t, 1020, 300, rng)
        second, t = _run(world, t, 600, 3000, rng)
        assert _flagged(first) > 0.95 and _flagged(second) > 0.9, (reset, _flagged(second))


def test_a_lasting_harmless_change_is_still_released_with_the_resets_on():
    rng = np.random.default_rng(7)
    world = _world(hold_reset=True, day1_floor=True)
    _, t = _run(world, T0, 1200, 300, rng)
    out, _ = _run(world, t, ADAPT_AFTER_S + 600, 600, rng)
    assert world._state["dev"].released
    assert _flagged(out[-120:]) == 0.0
