"""Phase 14 — live damped-window flow statistics (cte/evidence/flowstats.py).

Checked against Kitsune's incremental statistic by hand, then end to end through the Device world.
"""

from __future__ import annotations

import pytest

from cte.contracts import TelemetryEvent
from cte.evidence.device import DeviceEvidence
from cte.evidence.flowstats import MAX_SOCKETS, FlowStats, feature_names
from cte.event_tuple import UniversalEventTuple


def test_sixty_named_features_like_n_baiot():
    names = feature_names()
    assert len(names) == 60 == len(set(names))
    assert "MI_dir_L0.1_mean" in names and "HH_jit_L5_variance" in names and "HpHp_L0.01_std" in names
    out = FlowStats().update(0.0, 100, "10.0.0.5", 40000, 80)
    assert set(out) == set(names)


def test_kitsune_incremental_statistic_by_hand():
    fs = FlowStats()
    fs.update(0.0, 100, "10.0.0.5", 40000, 80)
    out = fs.update(1.0, 200, "10.0.0.5", 40000, 80)
    # lambda = 1, one second later: decay 2^-1 = 0.5, then add the new packet
    # w = 0.5 * 1 + 1 = 1.5;  LS = 0.5 * 100 + 200 = 250;  SS = 0.5 * 10000 + 40000 = 45000
    assert out["MI_dir_L1_weight"] == pytest.approx(1.5)
    assert out["MI_dir_L1_mean"] == pytest.approx(250 / 1.5)
    assert out["MI_dir_L1_variance"] == pytest.approx(abs(45000 / 1.5 - (250 / 1.5) ** 2))
    assert out["HH_L1_mean"] == pytest.approx(250 / 1.5)      # one destination: the same stream


def test_jitter_is_the_gap_since_the_channel_s_last_packet():
    fs = FlowStats()
    fs.update(0.0, 100, "10.0.0.5", 40000, 80)                 # first packet inserts 0
    fs.update(0.5, 100, "10.0.0.5", 40000, 80)                 # gap 0.5
    out = fs.update(1.5, 100, "10.0.0.5", 40000, 80)           # gap 1.0
    # lambda = 0.01 barely decays over 1.5 s: mean of (0, 0.5, 1.0), weighted almost equally
    assert out["HH_jit_L0.01_mean"] == pytest.approx(0.5, abs=0.01)
    other = fs.update(1.6, 100, "10.0.0.9", 40000, 80)         # another destination: its own channel
    assert other["HH_jit_L0.01_mean"] == pytest.approx(0.0)


def test_socket_streams_are_bounded():
    fs = FlowStats()
    for port in range(MAX_SOCKETS + 50):
        fs.update(port * 0.01, 100, "10.0.0.5", port, 80)
    assert len(fs.sockets) == MAX_SOCKETS


def test_the_device_world_extracts_features_and_scores_them():
    world = DeviceEvidence(min_events=60, extract_flow=True)
    for i in range(400):
        ev = UniversalEventTuple.from_telemetry(TelemetryEvent(
            ts=1_700_000_000 + i // 10, ts_ms=1_700_000_000_000 + i * 100, sender_device_id="cam",
            user_id="u", resource_id="r", dst_ip="10.0.0.5", msg_type=1, payload_bytes=500,
            policy_status="ALLOW", src_port=40000, dst_port=554, l4_protocol="udp"))
        world.process(ev)
    st = world._state["cam"]
    assert st.flowstats is not None and st.flow is not None and st.flow.k == 60
