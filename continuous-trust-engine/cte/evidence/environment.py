"""
Environment evidence — UC-1.2 (out-of-sequence / precondition violation), e.g.
"front door unlocked while nobody is home" or "garage opens while the alarm is
armed". This world judges whether the *physical world state* agrees with the
action, using device-state snapshots from the digital-twin state feed.

Rather than hardcoding rules ("unlock requires occupancy"), preconditions are
LEARNED per resource, so the model adapts to each home and stays explainable:
for each resource, it tracks how often each monitored state value (occupancy,
alarm_armed) accompanies an actuation. An actuation in a state value that is rare
for that resource → low evidence. "Alice's front lock is actuated with someone
home 100% of the time; this unlock has occupancy=False" is both learned and a
perfect demo answer.

(First-order/precondition here; a sequence model is the Behavior world's job.)
Needs a `state_provider()` returning the latest `DeviceStateSnapshot` (or None).
State unknown → neutral (cannot judge). Cold-start until `min_obs` actuations seen.

TWO KINDS OF SENSOR, ONE WORLD
------------------------------
Physical sensors are not all the same shape, and the routing rule is explicit so
adding a new sensor needs no new code:

    DISCRETE  (bool/str: occupancy, alarm_armed; and the on/off sensors in
              `binary_sensors` even when they arrive as 0/1 numbers)
        -> learned categorical precondition priors   (the block above).
           Of the on/off sensors, the hazards (`hazard_sensors`: flame, smoke,
           gas) are judged as preconditions, latched for HAZARD_HOLD_S after
           their last "on" reading; motion feeds occupancy and contact/light are
           ordinary, so those three are only kept off the continuous path.

    MISSING   a sensor this home has reported before is absent from the snapshot
              (the twin drops it after SENSOR_STALE_S) -> SILENT_EVIDENCE, a
              challenge: an actuation while the home's sensors are dark is not
              judged on the remaining ones as if nothing were wrong.

    CONTINUOUS (int/float: temperature, humidity, power, CO2, pressure, battery)
        -> _ContinuousSensor: the SAME online detectors the Device world uses
           (EWMA robust z, EWD, Page-Hinkley), never a Markov chain -- feeding
           floats into a categorical chain makes every distinct value its own
           state and explodes the transition table.

Both paths emit evidence in [0,1]; the world reports the WORST across all
signals, so one lying sensor cannot be averaged away by healthy ones.
"""

from __future__ import annotations

import os
from collections import deque
from typing import Callable

import numpy as np

from cte.contracts import DeviceStateSnapshot
from cte.evidence.base import Evidence
from cte.evidence.device import (ADAPT_AFTER_S, CUSUM_FORCE, RECALIBRATION_RESERVOIR, _EWD,
                                 _EWStat, _PageHinkley, _band_value, _calibrate, _option)
from cte.event_tuple import UniversalEventTuple

MONITORED = ("occupancy", "alarm_armed")
P_REF = 0.30  # a state value seen >= 30% of the time for a resource → full trust

# Observations before the categorical priors are declared ready.
#
# This is not an arbitrary warm-up length; it is the point at which the world can
# actually influence a decision. Evidence for a never-before-seen state value is
# min(1, p/P_REF) with p = 1/(n+2), so it falls below the trust engine's
# single-signal step-up threshold of 0.25 only once n >= 12. Declaring readiness
# at 10, as this did, meant the world reported that it could judge two
# observations before its strongest possible evidence could move anything on its
# own. Revoking on this signal alone needs n >= 32, which is left as it is: a
# precondition this world has never seen should ask for proof, and only sink
# trust outright once there is real history saying it does not happen.
CATEGORICAL_MIN_OBS = 12

# Deterministic safety override, NOT learned. The precondition priors above
# adapt to a home's habits on purpose -- that's the wrong behaviour for a
# combination that must never be normalized away just because an attacker (or
# a bug) repeats it: an unlock actuated while nobody is home AND the alarm is
# armed. This bypasses the learned model and cold-start entirely (a physical
# safety invariant doesn't need history to be trustworthy) and forces the
# hardest possible evidence value, which alone is enough to trip the trust
# engine's single-signal REVOKE override regardless of the fused score.
# The class membership is supplied by the deployment through the
# `unlock_resources` constructor argument (in production, every resource whose
# type is a lock or an aperture). This constant is only the default used when
# none is supplied; "r_frontlock" is the canonical example resource_id used
# throughout this codebase's tests and docs.
DEFAULT_UNLOCK_RESOURCES = {"r_frontlock"}

# Validity gate for the lock resources (the same `unlock_resources`). The safety rule needs two facts,
# who is home and whether the alarm is armed. When either is missing, or the occupancy observation is
# older than OBS_MAX_AGE_S (the snapshot itself is republished every second, so its own age says nothing
# about the observation), the state is Unknown, and Unknown on a lock must not end in ALLOW: the evidence
# is floored at UNKNOWN_EVIDENCE, which asks for proof (step-up) without revoking. Other resources need no
# physical context and are unaffected. The floor is applied after the learned part has run, so what the
# world learns from each event is the same as without the gate.
UNKNOWN_EVIDENCE = 0.15
OBS_MAX_AGE_S = float(os.environ.get("CTE_STATE_MAX_AGE_S", "30") or 30)

# Continuous-sensor scale guards. A physical signal's own spread is unknown up
# front, so the z-denominator is floored at a fraction of its own level (REL)
# plus a tiny absolute floor -- otherwise a near-constant sensor (a battery at a
# flat 100%) makes the variance collapse and every rounding wobble reads as a
# huge z. Same defence the Device world uses for its heartbeat devices.
SENSOR_REL = 0.10
# Absolute floor on the z-denominator, in the sensor's own raw units.
#
# This was 1e-3, which is not a physical quantity for any sensor a home has. At a
# benign baseline of zero the relative term vanishes and this floor is the ONLY
# thing left in the denominator, so it alone decides the score: with 1e-3, a
# half-unit wobble on a gas or light sensor that normally reads 0 produced a
# z of 500 and revoked on day one. Both of those sensors are on the deployment's
# own parts list and both sit at zero in normal conditions.
#
# 1.0 is one quantisation step for the integer-valued sensors this system reads
# (ADC counts, whole-degree DHT11 readings), so a change smaller than the sensor
# can actually resolve now scores below 1 sigma instead of above 500. A genuine
# spoof is unaffected: 22 C jumping to 500 C still scores z >> 1. Override
# per sensor through `sensor_floors` where a signal is on a different scale,
# for example a normalised 0-1 reading.
SENSOR_FLOOR = 1.0
SENSOR_MIN_OBS = 30

# On/off sensors. The ESP32 bridge reports every reading as a number, so these
# reached the engine as 0.0/1.0 and went down the continuous path, where a flame
# was a one-unit blip that never moved a decision (5 Nov lab day). They are
# discrete states and never enter the continuous trackers.
DEFAULT_BINARY_SENSORS = frozenset({"motion", "contact", "light", "flame", "smoke", "gas"})
# The on/off sensors judged as preconditions of an actuation. A flame or a gas puff
# lasts seconds and an actuation rarely lands inside it, so a hazard counts as
# present for HAZARD_HOLD_S after its last "on" reading.
DEFAULT_HAZARD_SENSORS = frozenset({"flame", "smoke", "gas"})
HAZARD_HOLD_S = 60
# A hazard asks for proof but never revokes on its own: during a real fire the
# resident may need the door. Between the trust engine's single-signal revoke
# (0.10) and step-up (0.25) lines.
HAZARD_FLOOR = 0.15
# Evidence when sensors this home has reported before are missing (see MISSING above).
SILENT_EVIDENCE = 0.15


def _is_on(raw) -> bool:
    if isinstance(raw, (bool, int, float)):
        return bool(raw)
    return str(raw).strip().lower() in {"1", "on", "true", "yes", "open", "detected"}


class _ContinuousSensor:
    """One numeric environmental signal (temperature, power draw, CO2, ...).

    Deliberately reuses the Device world's proven online detectors rather than
    inventing new ones: EWMA robust z catches a SUDDEN jump (a spoofed 500C or an
    overvoltage), EWD catches an implausible rate of change, Page-Hinkley catches
    a SLOW creep no single reading crosses a threshold on ("boiling frog"). All
    O(1) in time and memory -- no reading history is kept.

    Calibration matches the Device world: warm up on the signal's own first
    `min_obs` severities, then map severity -> [0,1] against that benign spread,
    so "how unusual is unusual" is set by this home's own sensor, not a constant.
    """

    def __init__(self, min_obs: int = SENSOR_MIN_OBS, floor: float = SENSOR_FLOOR,
                 adapt_after_s: float | None = ADAPT_AFTER_S):
        self.floor = floor
        self.adapt_after_s = adapt_after_s   # see device.ADAPT_AFTER_S; None = strictly gated
        self.held_since: int | None = None
        self.held_last: int | None = None
        # Result of the most recent observation, so an actuation can be judged
        # against readings already folded in by the state stream rather than
        # re-scoring and double-counting them.
        self.last: tuple[float, float, bool] = (1.0, 0.0, False)
        self.level = _EWStat()
        self.ewd = _EWD()
        self.ph = _PageHinkley()
        self.min_obs = min_obs
        self.n = 0
        self.warmup: list[float] = []
        self.warmup_std: float | None = None   # fixed at calibration; band-width floor
        self.calib_reservoir: deque = deque(maxlen=RECALIBRATION_RESERVOIR)
        self.lo: float | None = None
        self.hi: float | None = None

    def rebaseline(self) -> None:
        """One fresh warm-up from the current level. The drift test starts over too:
        Page-Hinkley centres on the mean of everything it has seen, so after a level
        change it would score CUSUM_FORCE on every reading for good."""
        self.lo = self.hi = self.warmup_std = self.held_since = None
        self.warmup = []
        self.calib_reservoir.clear()
        self.ph = _PageHinkley()

    def score(self, x: float, ts: int | None = None,
              corroborated: bool = False) -> tuple[float, float, bool]:
        """Returns (evidence in [0,1], raw severity, ready).

        Scores against the current baseline, then folds the reading in ONLY if it
        was not flagged, the same decision-gated rule the Device world uses. The
        drift test is peeked rather than updated for the same reason it is gated
        there: once `level` freezes, a self-centring statistic cannot re-centre
        against a baseline that has stopped moving, so committing it regardless
        lets a persistent bias accumulate without limit. `ewd` stays
        unconditional because its update IS the current derivative reading, not
        bookkeeping that can be deferred until a decision exists."""
        z = self.level.z(x, rel=SENSOR_REL, floor=self.floor)
        std = self.level.std(rel=SENSOR_REL, floor=self.floor)
        ewd_z = abs(self.ewd.update(x)) / std
        sev = max(z, ewd_z)
        ph_fired, ph_state = self.ph.peek(z)
        if ph_fired:
            sev = max(sev, CUSUM_FORCE)
        sev = min(sev, 50.0)

        self.n += 1
        # Release of the gate for a deviation that persists uncorroborated (a
        # window opened, the AC changed the room's climate): the same rule and
        # hold time as the Device world -- one fresh warm-up from the current
        # level, then strict gating again. Needs the reading's time; without it
        # (ts=None) the tracker stays strictly gated.
        if self.lo is not None and ts is not None and self.adapt_after_s is not None:
            value = _band_value(sev, self.lo, self.hi)
            if value >= 1.0:
                self.held_since = None
            elif (self.held_since is None or corroborated or ts - self.held_last > self.adapt_after_s
                  or ts < self.held_last):
                # corroboration, a silence longer than the hold, or a clock that stepped back
                # (the hold would otherwise sit in the future and never end) restarts it
                self.held_since = ts
            elif ts - self.held_since >= self.adapt_after_s:
                self.rebaseline()
                ph_state = None   # computed against the drift test just discarded
            if value < 1.0:
                self.held_last = ts

        if self.lo is None:
            # Warm-up: unconditional. No band exists to flag against yet.
            self.level.update(x)
            if ph_state is not None:
                self.ph.commit(ph_state)
            self.warmup.append(sev)
            if len(self.warmup) >= self.min_obs:
                w = np.array(self.warmup, dtype=float)
                self.warmup_std = float(np.std(w))
                self.lo, self.hi = _calibrate(w, self.warmup_std)
                self.calib_reservoir.extend(self.warmup)
            self.last = (1.0, sev, False)
            return self.last

        value = _band_value(sev, self.lo, self.hi)
        if value >= 1.0:
            self.level.update(x)
            self.ph.commit(ph_state)
            # Non-flagged severities only, and the band WIDTH floor stays the
            # warm-up spread measured before any gating existed, so the accepted
            # band cannot narrow toward a sample it selected itself.
            self.calib_reservoir.append(sev)
            self.lo, self.hi = _calibrate(np.array(self.calib_reservoir, dtype=float),
                                          self.warmup_std)
        self.last = (value, sev, True)
        return self.last


class EnvironmentEvidence:
    world = "environment"

    def __init__(self, state_provider: Callable[[], DeviceStateSnapshot | None],
                 min_obs: int = CATEGORICAL_MIN_OBS, alpha: float = 1.0,
                 unlock_resources: set[str] | None = None,
                 sensor_floors: dict[str, float] | None = None,
                 adapt_after_s: float | None = ADAPT_AFTER_S,
                 binary_sensors=DEFAULT_BINARY_SENSORS,
                 hazard_sensors=DEFAULT_HAZARD_SENSORS, ungated: bool | None = None):
        self.state_provider = state_provider
        self.min_obs = min_obs
        # Ablation only (CTE_UNGATED=1): learn every actuation's preconditions, flagged or not.
        # The deterministic safety rule is not learned either way. Off in every deployment.
        self.ungated = _option(ungated, "CTE_UNGATED", lambda v: v == "1", False)
        self.adapt_after_s = adapt_after_s   # gate release, see device.ADAPT_AFTER_S; None = off
        self.binary_sensors = frozenset(binary_sensors) | frozenset(hazard_sensors)
        self.hazard_sensors = frozenset(hazard_sensors)
        self._hazard_on_at: dict[str, int] = {}   # hazard -> snapshot ts of its last "on" reading
        self._known_sensors: set[str] = set()     # every sensor name this home has reported
        # (resource, key, value) -> [first, last] actuation ts the value was kept out of learning
        self._held: dict[tuple, list[int]] = {}
        self.corroborated = False   # set by EvidenceEngine, see base.py
        # Per-sensor override of the z-denominator floor, for signals whose raw
        # units are not on the same scale as the default. See SENSOR_FLOOR.
        self.sensor_floors = dict(sensor_floors or {})
        self.alpha = alpha
        # The safety override applies to a CLASS of resource, not to one literal
        # id. The deployment supplies the membership of that class (in production,
        # every resource whose type is a lock or an aperture); the default keeps
        # the canonical test resource so existing behaviour is unchanged.
        self.unlock_resources = (DEFAULT_UNLOCK_RESOURCES if unlock_resources is None
                                 else set(unlock_resources))
        # counts[resource][key] = {True: n, False: n}
        self._counts: dict[str, dict[str, dict[bool, float]]] = {}
        self._n: dict[str, int] = {}
        # one online tracker per CONTINUOUS sensor name (home-level, not per-resource:
        # room temperature is a property of the home, not of the lock that was actuated)
        self._sensors: dict[str, _ContinuousSensor] = {}

    def _cell(self, res: str, key: str) -> dict[bool, float]:
        return self._counts.setdefault(res, {}).setdefault(key, {True: 0.0, False: 0.0})

    def observe_state(self, state: DeviceStateSnapshot | None) -> None:
        """Fold one state snapshot into the continuous sensor trackers.

        This is what makes a sensor's warm-up a property of TIME rather than of
        how often somebody actuates something. The trackers used to advance only
        inside `process`, which runs per actuation, so a tracker needing 30
        observations needed 30 ACTUATIONS: days in a real home, during which the
        physical signals were unmonitored. The live service now calls this from
        the state endpoint at the twin's publish rate, so 30 observations is 30
        seconds. `process` also calls it, which keeps the harness and the offline
        studies advancing exactly as before and costs one duplicate reading per
        actuation against a 1 Hz stream.

        bool is excluded deliberately: in Python bool IS an int subtype, and a
        boolean belongs on the categorical path, not the continuous one.
        """
        if state is None:
            return
        for name, raw in (state.sensors or {}).items():
            self._known_sensors.add(name)
            if name in self.hazard_sensors and _is_on(raw):
                self._hazard_on_at[name] = state.ts
            if (name in self.binary_sensors or isinstance(raw, bool)
                    or not isinstance(raw, (int, float))):
                continue  # discrete/textual → categorical path
            tracker = self._sensors.setdefault(
                name, _ContinuousSensor(floor=self.sensor_floors.get(name, SENSOR_FLOOR),
                                        adapt_after_s=self.adapt_after_s))
            tracker.score(float(raw), ts=state.ts, corroborated=self.corroborated)

    def _release(self, res: str, key: str, val, ts: int) -> bool:
        """A precondition value the gate keeps out of learning is learned anyway
        once it has kept recurring for adapt_after_s with no other world
        corroborating it. This is what unfreezes a prior that warm-up got wrong:
        warm up in an empty room and "someone is home" stayed rare forever
        (5 Nov lab day: P(occupancy=True) fell to 0.002). A gap longer than the
        hold time, corroboration, or a clock that stepped back restarts the clock.
        The deterministic unlock-while-away-and-armed override is unaffected."""
        if self.adapt_after_s is None:
            return False
        k = (res, key, val)
        h = self._held.get(k)
        if self.corroborated or h is None or ts - h[1] > self.adapt_after_s or ts < h[1]:
            self._held[k] = [ts, ts]
            return False
        h[1] = ts
        return ts - h[0] >= self.adapt_after_s

    def _score_continuous(self, state: DeviceStateSnapshot) -> tuple[float, str]:
        """Worst evidence across the continuous sensors, read from the values the
        trackers already computed in `observe_state`. Scoring here rather than
        re-running the detectors is what keeps one reading counted once."""
        worst, reason = 1.0, "env_normal"
        for name, raw in (state.sensors or {}).items():
            if isinstance(raw, bool) or not isinstance(raw, (int, float)):
                continue
            tracker = self._sensors.get(name)
            if tracker is None:
                continue
            value, sev, ready = tracker.last
            if ready and value < worst:
                worst = value
                reason = f"env_sensor: {name}={raw} severity={sev:.1f}"
        return worst, reason

    def _unknown(self, ev: UniversalEventTuple, state: DeviceStateSnapshot | None) -> str | None:
        """Why a lock resource's physical context is Unknown (see UNKNOWN_EVIDENCE), or None when it
        is known and fresh, or the resource is not a lock."""
        if ev.target.resource_id not in self.unlock_resources:
            return None
        if state is None:
            return "no fresh twin snapshot"
        if state.occupancy is None:
            return "occupancy unknown"
        if state.occupancy_ts is not None and ev.ts - state.occupancy_ts > OBS_MAX_AGE_S:
            return f"occupancy observed {ev.ts - state.occupancy_ts:.0f} s ago"
        if state.alarm_armed is None:
            return "alarm state unknown"
        return None

    @staticmethod
    def _floor(e: Evidence, unknown: str | None) -> Evidence:
        if unknown is None or e.value <= UNKNOWN_EVIDENCE:
            return e
        return Evidence(UNKNOWN_EVIDENCE, f"physical_state_unknown: {unknown}", ready=True)

    def process(self, ev: UniversalEventTuple) -> Evidence:
        if ev.event_type != "actuation":
            return Evidence(1.0, "not-an-actuation", ready=True)
        state = self.state_provider()
        if state is None:
            # cannot judge → neutral, except on a lock (validity gate)
            return self._floor(Evidence(1.0, "no-state-feed", ready=True), self._unknown(ev, None))
        # Advance the continuous trackers on this snapshot before judging against
        # them, so the offline harnesses behave exactly as they did when scoring
        # and learning both happened inside _score_continuous.
        self.observe_state(state)

        res = ev.target.resource_id
        unknown = self._unknown(ev, state)

        # Hard override — checked first, bypasses learning/cold-start entirely. Not on a stale
        # occupancy observation: that state is Unknown, which asks for proof instead.
        if (res in self.unlock_resources and unknown is None
                and state.occupancy is False
                and state.alarm_armed is True):
            return Evidence(
                0.0,
                f"dangerous_precondition: actuation on {res} while occupancy=False "
                f"and alarm_armed=True (state age handled upstream by state_provider)",
                ready=True,
            )

        # The categorical preconditions of this actuation: occupancy, the alarm,
        # and each hazard the home reports (present, or seen within HAZARD_HOLD_S).
        prec: dict[str, bool] = {}
        for key in MONITORED:
            val = getattr(state, key)
            if val is not None:
                prec[key] = val
        for name in self.hazard_sensors:
            if name in (state.sensors or {}):
                on_at = self._hazard_on_at.get(name)
                prec[name] = on_at is not None and state.ts - on_at <= HAZARD_HOLD_S

        worst, worst_reason = 1.0, "env_normal"
        per_key: dict[str, float] = {}
        for key, val in prec.items():
            c = self._cell(res, key)
            p = (c[val] + self.alpha) / (c[True] + c[False] + 2 * self.alpha)
            value = min(1.0, p / P_REF)
            if key in self.hazard_sensors:
                value = max(value, HAZARD_FLOOR)
            per_key[key] = value
            if value < worst:
                worst = value
                worst_reason = f"env_precondition: P({key}={val}|{res})={p:.3f}"

        # CONTINUOUS path — runs regardless of the categorical cold-start, because
        # a sensor tracker warms up on its own schedule (per sensor, not per resource).
        cont_val, cont_reason = self._score_continuous(state)
        # MISSING sensors: known to this home, absent from this snapshot.
        silent = sorted(self._known_sensors - set(state.sensors or {}))
        if silent and SILENT_EVIDENCE < cont_val:
            cont_val, cont_reason = SILENT_EVIDENCE, f"sensors_silent: {','.join(silent)}"

        n = self._n.get(res, 0)
        # Decision-gated learning. An actuation this world already considers
        # anomalous must not enter the precondition baseline, or an attacker who
        # repeats "unlock while nobody is home" teaches the model that it is
        # ordinary. Cold start learns unconditionally, since no baseline exists
        # yet for anything to be flagged against. `_n` is only the readiness
        # counter and always advances, so a home under sustained attack still
        # leaves cold start rather than stalling in it forever. A held value is
        # released after persisting uncorroborated (see _release).
        gate_open = n < self.min_obs or worst >= 1.0 or self.ungated
        for key, val in prec.items():
            if gate_open:
                self._cell(res, key)[val] += 1.0
                self._held.pop((res, key, val), None)
            elif per_key[key] < 1.0 and self._release(res, key, val, ev.ts):
                self._cell(res, key)[val] += 1.0
        self._n[res] = n + 1

        if n < self.min_obs:
            # categorical priors are not ready, but a warmed-up continuous sensor
            # (or a silent one) is still real evidence and must not be thrown away.
            if cont_val < 1.0:
                return self._floor(Evidence(cont_val, cont_reason, ready=True), unknown)
            return self._floor(Evidence(1.0, f"cold_start: {n}/{self.min_obs} obs for {res}", ready=False),
                               unknown)

        if cont_val < worst:
            worst, worst_reason = cont_val, cont_reason
        return self._floor(Evidence(worst, worst_reason if worst < 0.5 else "env_normal", ready=True), unknown)
