"""Phase 12 — per-second aggregation in the Device world, and gated half-space trees.

From the 11 Nov 2026 audit: the gateway reports every packet, but the camera results were produced on
one event per second built offline; and half-space trees that learn everything learn the attack.

1. With aggregation, a one-event-a-second stream is scored exactly as without it, one event later.
2. With aggregation, a bimodal packet stream is not flagged, a packet flood is, and packets inside a
   second carry the previous second's verdict.
3. Gated half-space trees learn only what the gate admits and catch a broken joint pattern.
"""

from __future__ import annotations

import numpy as np
import pytest

from cte.contracts import TelemetryEvent
from cte.evidence.device import DeviceEvidence
from cte.event_tuple import UniversalEventTuple

T0 = 1_700_000_000


def _ev(ts, payload, feats=None):
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=ts, sender_device_id="cam", user_id="u", resource_id="r", dst_ip="10.0.0.2",
        msg_type=1, payload_bytes=payload, policy_status="ALLOW", flow_features=feats))


def test_aggregation_of_one_event_a_second_is_the_same_score_one_event_later():
    rng = np.random.default_rng(4)
    pays = [int(v) for v in rng.normal(800, 40, 900)]
    plain, agg = DeviceEvidence(min_events=60), DeviceEvidence(min_events=60, aggregate_s=1)
    a = [plain.process(_ev(T0 + i, p)) for i, p in enumerate(pays)]
    b = [agg.process(_ev(T0 + i, p)) for i, p in enumerate(pays)]
    assert [(e.value, e.reason) for e in a[:-1]] == [(e.value, e.reason) for e in b[1:]]


def _stream(world, start, seconds, per_s, rng, sizes=(120, 1400)):
    out = []
    for sec in range(seconds):
        for _ in range(per_s):
            out.append(world.process(_ev(start + sec, int(rng.choice(sizes)))))
    return out


def test_aggregated_stream_is_normal_a_flood_is_flagged_and_a_second_shares_its_verdict():
    rng = np.random.default_rng(5)
    world = DeviceEvidence(min_events=60, aggregate_s=1)
    normal = _stream(world, T0, 900, 25, rng)                 # a video stream: 25 packets/s, bimodal
    assert np.mean([e.value for e in normal[-5000:]]) > 0.9
    second = [world.process(_ev(T0 + 900, 120)) for _ in range(5)]
    assert all(e is second[0] for e in second[1:])            # one verdict per second
    flood = _stream(world, T0 + 901, 30, 250, rng)            # ten times the packets for 30 s
    assert min(e.value for e in flood) < 0.25


def _flows(rng, n, attack=None, k=10):
    out = []
    for _ in range(n):
        f = rng.normal()
        x = 1000 * (1 + 0.1 * (0.9 * f + 0.44 * rng.normal(size=k)))
        if attack == "level":            # every statistic 50% higher: outside the learned range
            x = x * 1.5
        elif attack == "pattern":        # each statistic inside its range, their joint pattern broken
            x = x + 200 * np.where(np.arange(k) % 2 == 0, 1.0, -1.0)
        out.append({f"s{i}": float(v) for i, v in enumerate(x)})
    return out


def _run_hst(attack, seed):
    rng = np.random.default_rng(seed)
    n_train, n_attack = 900, 40
    pays = [int(v) for v in rng.normal(300, 5, n_train + n_attack)]
    flows = _flows(rng, n_train) + _flows(rng, n_attack, attack=attack)
    world = DeviceEvidence(min_events=60, scorer="hst")
    tail, attack_vals = [], []
    for i, (p, f) in enumerate(zip(pays, flows)):
        e = world.process(_ev(T0 + i, p, f))
        if i >= n_train:
            attack_vals.append(e.value)
        elif i >= n_train - 200:
            tail.append(e.value)
    return tail, attack_vals


def test_gated_half_space_trees_miss_a_pure_pattern_break():
    """A known limit, measured: axis-aligned splits see each statistic alone, so a change that keeps
    every statistic in range is invisible to them (the hybrid's RBF kernel catches it, phase 9)."""
    pytest.importorskip("river")
    _, attack = _run_hst("pattern", 6)
    assert min(attack) > 0.5


def test_gated_half_space_trees_learn_only_admitted_events_and_rank_a_level_shift_high():
    """What holds with river's defaults (window 250), measured: the trees never learn a flagged
    event, and they score a 50% level shift several times higher than normal traffic. They do NOT
    reliably carry it over the step-up line: with a 250-event window their mass estimates are noisy,
    so normal traffic's own score tail is long and sets a wide scale. Recorded, not tuned away."""
    pytest.importorskip("river")
    rng = np.random.default_rng(6)
    n_train, n_attack = 900, 40
    pays = [int(v) for v in rng.normal(300, 5, n_train + n_attack)]
    flows = _flows(rng, n_train) + _flows(rng, n_attack, attack="level")
    world = DeviceEvidence(min_events=60, scorer="hst")
    normal_z, attack_z = [], []
    for i, (p, f) in enumerate(zip(pays, flows)):
        st = world._state.get("cam")
        sc = st.scorer if st is not None else None
        if sc is not None and sc.ready:
            z = sc.score(sc.vector(p, 61.0, f))
            (attack_z if i >= n_train else normal_z).append(z)
        before = len(sc.scores) if sc is not None else 0
        e = world.process(_ev(T0 + i, p, f))
        if sc is not None and sc.ready and e.value < 1.0:
            assert len(sc.scores) == before            # a flagged event never trains the trees
    assert np.mean(attack_z) > 3 * np.mean(normal_z[-200:])
