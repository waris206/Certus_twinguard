"""Phase 9 — the Device world's k-feature flow test (TelemetryEvent.flow_features).

1. An event without flow features is scored exactly as before (the live connector sends none).
2. A change that no single feature shows, but that breaks how the features move together,
   is caught by the flow test and missed without it.
"""

from __future__ import annotations

import numpy as np

from cte.contracts import TelemetryEvent
from cte.evidence.device import DeviceEvidence
from cte.event_tuple import UniversalEventTuple

T0 = 1_700_000_000
K = 10


def _ev(ts, payload, feats=None):
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=ts, sender_device_id="dev", user_id="u", resource_id="r", dst_ip="10.0.0.2",
        msg_type=1, payload_bytes=payload, policy_status="ALLOW", flow_features=feats))


def _flows(rng, n, shift=False):
    """K correlated statistics around 1000 (one shared factor, 10% spread). The shift moves every
    feature by 2 of its own standard deviations, alternating up and down: each one alone still
    looks ordinary, but the shared pattern is broken."""
    out = []
    for _ in range(n):
        f = rng.normal()
        x = 1000 * (1 + 0.1 * (0.9 * f + 0.44 * rng.normal(size=K)))
        if shift:
            x = x + 200 * np.where(np.arange(K) % 2 == 0, 1.0, -1.0)
        out.append({f"s{i}": float(v) for i, v in enumerate(x)})
    return out


def _payloads(rng, n):
    return [int(v) for v in rng.normal(300, 5, size=n)]


def test_no_flow_features_scores_as_before():
    rng = np.random.default_rng(1)
    pays, flows = _payloads(rng, 400), _flows(rng, 400)
    plain, off = DeviceEvidence(min_events=60), DeviceEvidence(min_events=60, use_flow=False)
    for i, (p, f) in enumerate(zip(pays, flows)):
        a = plain.process(_ev(T0 + i, p))          # no features at all
        b = off.process(_ev(T0 + i, p, f))         # features present, flow test switched off
        assert (a.value, a.reason) == (b.value, b.reason)
    assert plain._state["dev"].flow is None
    assert "flow_features" not in _ev(T0, 1).observation


def test_flow_test_catches_a_broken_joint_pattern():
    rng = np.random.default_rng(2)
    n_train, n_attack = 600, 40
    pays = _payloads(rng, n_train + n_attack)
    flows = _flows(rng, n_train) + _flows(rng, n_attack, shift=True)
    with_flow, without = DeviceEvidence(min_events=60), DeviceEvidence(min_events=60, use_flow=False)
    normal_tail, attack_with, attack_without = [], [], []
    for i, (p, f) in enumerate(zip(pays, flows)):
        a = with_flow.process(_ev(T0 + i, p, f))
        b = without.process(_ev(T0 + i, p, f))
        if n_train - 200 <= i < n_train:
            normal_tail.append(a.value)
        elif i >= n_train:
            attack_with.append(a.value)
            attack_without.append(b.value)
    assert np.mean(normal_tail) > 0.9          # normal traffic stays trusted with the flow test on
    assert min(attack_with) < 0.25             # the broken pattern reaches the step-up line
    assert min(attack_without) > 0.5           # payload and rate alone see nothing


def test_hybrid_scorer_catches_it_and_trains_only_on_gated_traffic():
    rng = np.random.default_rng(3)
    n_train, n_attack = 600, 40
    pays = _payloads(rng, n_train + n_attack)
    flows = _flows(rng, n_train) + _flows(rng, n_attack, shift=True)
    hybrid = DeviceEvidence(min_events=60, scorer="ocsvm")
    normal_tail, attack = [], []
    for i, (p, f) in enumerate(zip(pays, flows)):
        st = hybrid._state.get("dev")
        before = len(st.scorer.reservoir) if st is not None and st.scorer is not None else 0
        e = hybrid.process(_ev(T0 + i, p, f))
        after = len(hybrid._state["dev"].scorer.reservoir)
        if n_train - 200 <= i < n_train:
            normal_tail.append(e.value)
        elif i >= n_train:
            attack.append(e.value)
            if e.value < 1.0:
                assert after == before  # a flagged event never becomes training data
    assert hybrid._state["dev"].scorer.ready
    assert hybrid._state["dev"].flow is None  # the hybrid replaces the k-feature Mahalanobis test
    assert np.mean(normal_tail) > 0.9
    assert min(attack) < 0.25


def test_unknown_scorer_is_refused():
    import pytest
    with pytest.raises(ValueError):
        DeviceEvidence(scorer="xgboost")
