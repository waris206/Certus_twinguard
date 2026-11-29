"""
Mock state feed — stands in for the digital-twin device-state publisher during
standalone development. Holds the home's current physical state as a
`DeviceStateSnapshot` (the frozen state-feed contract) and lets tests/evaluation
set occupancy / alarm / raw sensors. At integration this is swapped for the real
digital-twin feed — the Environment world is unchanged.
"""

from __future__ import annotations

from cte.contracts import DeviceStateSnapshot


class MockStateFeed:
    def __init__(self):
        self._snap: DeviceStateSnapshot | None = None

    def set(self, ts: int = 0, occupancy: bool | None = None,
            alarm_armed: bool | None = None, **sensors) -> None:
        self._snap = DeviceStateSnapshot(
            ts=ts, occupancy=occupancy, alarm_armed=alarm_armed, sensors=sensors
        )

    def current(self) -> DeviceStateSnapshot | None:
        return self._snap
