"""The ungated option exists only for the guarded-learning ablation: off by default in every world, on only
when asked (constructor or CTE_UNGATED=1), and when on, a flagged hour is learned."""
from cte.evidence.behavior import BehaviorEvidence
from cte.evidence.device import DeviceEvidence
from cte.evidence.environment import EnvironmentEvidence


def test_ungated_is_off_by_default(monkeypatch):
    monkeypatch.delenv("CTE_UNGATED", raising=False)
    assert not BehaviorEvidence().ungated
    assert not DeviceEvidence().ungated
    assert not EnvironmentEvidence(lambda: None).ungated


def test_ungated_switches_on_by_option_or_environment(monkeypatch):
    assert BehaviorEvidence(ungated=True).ungated and DeviceEvidence(ungated=True).ungated
    monkeypatch.setenv("CTE_UNGATED", "1")
    assert BehaviorEvidence().ungated and DeviceEvidence().ungated and EnvironmentEvidence(lambda: None).ungated
    assert not BehaviorEvidence(ungated=False).ungated   # the constructor wins over the environment
