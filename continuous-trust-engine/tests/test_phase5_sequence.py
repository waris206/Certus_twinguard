"""Phase 5 — 2nd-order Markov actuation sequence (Behavior world) + full fusion.

The unit test proves the model; the engine test proves an out-of-sequence
actuation (in-pattern hour, normal device rhythm) is caught by the Behavior world
via the sequence sub-signal, not the hour histogram."""

from cte.engine import CTEngine
from cte.evidence.behavior import BehaviorEvidence, _SecondOrderMarkov
from cte.event_tuple import UniversalEventTuple
from harness.mock_sink import MockEnforcementSink
from harness.simulator import (HomeProfile, generate_routine,
                               inject_out_of_sequence)


def test_second_order_markov_flags_novel_triple():
    m = _SecondOrderMarkov(min_context=4)
    # train A B C A B C ... so (A,B)->C is the only learned continuation
    for _ in range(20):
        m.learn(("A", "B"), "C")
        m.learn(("B", "C"), "A")
        m.learn(("C", "A"), "B")
    v_known, _, ready = m.score(("A", "B"), "C")
    v_novel, _, _ = m.score(("A", "B"), "Z")
    assert ready and v_known >= 0.9
    assert v_novel < 0.3  # a continuation never seen after (A,B)


def _feed(engine, events):
    return [engine.process(UniversalEventTuple.from_telemetry(e)) for e in events]


def test_out_of_sequence_actuation_flagged_by_behavior():
    sink = MockEnforcementSink()
    engine = CTEngine([BehaviorEvidence(min_days=7)], sink=sink)
    _feed(engine, generate_routine(HomeProfile.default(), days=21))

    labelled = inject_out_of_sequence(HomeProfile.default(), day=22)
    decisions = [engine.process(UniversalEventTuple.from_telemetry(l.event)) for l in labelled]

    final = decisions[-1]
    assert final.decision != "ALLOW"
    assert final.worst_world == "behavior"
    assert "out_of_sequence" in final.reason


def test_routine_is_learned_without_false_positives():
    sink = MockEnforcementSink()
    engine = CTEngine([BehaviorEvidence(min_days=7)], sink=sink)
    decisions = _feed(engine, generate_routine(HomeProfile.default(), days=21))
    # the recurring routine itself must not flag once learned
    late = decisions[-10:]
    assert all(d.decision == "ALLOW" for d in late), [d.reason for d in late if d.decision != "ALLOW"]
