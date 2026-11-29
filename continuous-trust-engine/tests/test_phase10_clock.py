"""Phase 10 — a clock that steps backwards (an NTP correction on the gateway, or a replay that rewinds).

Found by the 11 Nov 2026 audit: the N-BaIoT harness rewound the clock for every attack class, the 60 s
rate window then never emptied (61, 62, 63 ... per minute), and the hold timers sat in the future so
the release could not fire. Both made attack rows look worse than they were.
"""

from __future__ import annotations

from cte.contracts import TelemetryEvent
from cte.evidence.device import DeviceEvidence
from cte.evidence.environment import EnvironmentEvidence
from cte.event_tuple import UniversalEventTuple

T0 = 1_700_000_000


def _ev(ts, payload=300):
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=ts, sender_device_id="dev", user_id="u", resource_id="r", dst_ip="10.0.0.2",
        msg_type=1, payload_bytes=payload, policy_status="ALLOW"))


def test_rate_stays_continuous_and_nothing_is_flagged_across_a_step_back():
    dev = DeviceEvidence(min_events=60)
    for i in range(900):                      # one event a second: a steady 61 per minute
        dev.process(_ev(T0 + i))
    before = len(dev._state["dev"].ts_window)
    evs = [dev.process(_ev(T0 - 6000 + i)) for i in range(300)]   # the clock jumps back 6900 s
    st = dev._state["dev"]
    assert before == len(st.ts_window) == 61  # without the guard: 361 after 300 events
    # The step is taken to last no time, so one second is counted twice (62 once): a dip to
    # about 0.99, never a flag. Without the guard the device is flagged as a flood.
    assert all(e.reason == "device_normal" for e in evs)
    assert min(e.value for e in evs) > 0.95


def test_a_hold_in_progress_restarts_instead_of_sitting_in_the_future():
    dev = DeviceEvidence(min_events=60)
    for i in range(600):
        dev.process(_ev(T0 + i, 300))
    for i in range(600, 700):                 # a lasting deviation: held out of learning
        dev.process(_ev(T0 + i, 3000))
    st = dev._state["dev"]
    assert st.held_since is not None and st.held_since <= T0 + 700
    dev.process(_ev(T0 + 100, 3000))          # the clock steps back 600 s
    assert st.held_since == T0 + 100          # the hold restarted at the new time, not in the future


def test_environment_precondition_hold_restarts_on_a_step_back():
    env = EnvironmentEvidence(lambda: None)
    assert env._release("lock", "occupancy", False, T0) is False
    assert env._release("lock", "occupancy", False, T0 + 600) is False
    assert env._release("lock", "occupancy", False, T0 - 5000) is False      # restarts here
    assert env._held[("lock", "occupancy", False)] == [T0 - 5000, T0 - 5000]
