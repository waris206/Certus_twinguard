"""
Device evidence — UC-3.1 (telemetry-fingerprint deviation / stolen-token abuse).

Each device has a *rhythm*: a thermostat sends a small frame on a steady cadence;
a camera streams larger frames. A stolen token that blasts commands breaks the
rhythm — the rate spikes, frames inflate, behaviour drifts. This world learns each
device's rhythm ONLINE (O(1) per event, EWMA — cheap enough for a Pi and the
method the AI-engineer guide recommends) and scores deviation with the four proven
detectors, then requires the deviation to PERSIST before it sinks trust (a single
odd packet must not flag — GAP1_AI_ENGINEER_GUIDE UC-3.1).

  MAD-style z  — robust z on payload size and on events/min rate (point outlier)
  EWD          — exponentially-weighted derivative of the rate (sudden change)
  CUSUM        — Page-Hinkley on payload z (slow drift / creep)
  Mahalanobis  — joint (payload, rate) anomaly on standardized features
  Flow Mahalanobis — joint test over k per-flow traffic statistics, only when the
                 event carries them (TelemetryEvent.flow_features); see _EWMahalK
  Hybrid scorer — opt-in one-class SVM trained only on gated traffic, in place of the
                 flow Mahalanobis test; see _OneClassScorer

Features are payload size + a rolling events/min RATE — both smooth. (Raw
inter-arrival is deliberately avoided: a heartbeat device's iat is near-constant,
which makes MAD and covariance degenerate.)

Persistence: per-event severity feeds a small window; the device evidence reflects
the window MEDIAN, so a lone spike is ignored and only a sustained break (majority
of the window) sinks trust.
"""

from __future__ import annotations

import copy
import os
from collections import deque

import numpy as np

from cte.evidence.base import Evidence
from cte.evidence.flowstats import FlowStats
from cte.event_tuple import UniversalEventTuple

CUSUM_FORCE = 12.0
RATE_WINDOW_S = 60
# Release of decision-gated learning. The gate (see process()) keeps a flagged
# event out of the baseline so an attack cannot become its own normal. On real
# devices that gate locked up: a camera's bitrate follows the scene, so the
# first lasting change was flagged, never learned, and flagged forever after
# (5 Nov camera captures: 99-100% of unseen normal traffic flagged; N-BaIoT
# devices 3 and 4 in the Sept validation, reports/fix3_band_floor.json). A
# deviation that has persisted ADAPT_AFTER_S with no other world corroborating
# it therefore starts ONE fresh warm-up from the current level; strict gating
# resumes after it, so the release cannot turn into unconditional learning. An
# attack is flagged from its first window; under enforcement the device is
# revoked long before the release, so only a change nobody else objects to is
# ever absorbed. A corroborated deviation restarts the clock.
#
# 900 s from a sweep of off / 300 / 900 / 1800 s on the camera captures, N-BaIoT and
# the lab day (6 Nov 2026): longer holds keep a long attack flagged longer
# (N-BaIoT AUC 0.64 at 300 s, 0.71 at 900 s) but leave a real device flagged
# longer after a harmless change (camera: 85% of one normal session at 1800 s,
# 13% at 900 s). The lab day is the same at every value. Chosen after seeing
# these results, so report the whole sweep, not this value alone.
ADAPT_AFTER_S = 900
# Operating point (19 Nov 2026), chosen on the UNSW IoT attack traces alone and then run unchanged on
# the household, the lab day, the camera and N-BaIoT (experiments/data/results/2026-11-19_xdataset):
# a sweep of the drift test's threshold over 8, 10, 12, 16, 20 and the band's width over 0.8, 0.9,
# 1.0, with the hold rules on. Chosen after seeing these results, so report the sweep.
PH_LAMBDA = 16.0   # Page-Hinkley threshold (CTE_DEVICE_PH_LAMBDA); was 12; lower = fires sooner
BAND_SCALE = 0.9   # scale on the band's width (CTE_DEVICE_BAND_SCALE); was 1.0 (as calibrated)
# Hold rules (on by default since 19 Nov; hold_reset=False or CTE_DEVICE_HOLD_RESET=0 turns them off),
# fixed before measuring:
#   start       a hold starts only on a deviation below HOLD_START_BAND; a mild one (between it and the
#               floor) is neither learned nor held, as before, but no longer arms the release
#   escalation  during a hold, a persisted severity above the band's top and HOLD_ESCALATION_FACTOR
#               times the hold's reference restarts the hold clock, so an escalating campaign
#               (1 -> 10 -> 100 packets/s) cannot wait out the release
# A recovery rule (end a hold once the device's own severities read normal again after a flag, and
# restart the drift test) was tried and dropped: it raised the UNSW catch from 42 to 45 of 51, but on
# the camera an abrupt tripling that the trackers half-learn reads as normal while the drift test
# still flags it, so the rule ended the hold and restarted the drift test during the attack (flagged
# on 5% of its seconds instead of 95%), and a pulsed attack was absorbed.
HOLD_START_BAND = 0.75
HOLD_ESCALATION_FACTOR = 3.0
RECALIBRATION_RESERVOIR = 200  # rolling window of non-flagged severities lo/hi are recomputed from
BAND_FLOOR_STD_MULT = 6.0  # relative floor: widens the band for devices with genuinely wider spread
BAND_FLOOR_ABS_MIN = 4.0   # original absolute floor, kept as a hard minimum underneath the
                           # relative term - the combined floor can only be >= the old one, so
                           # devices whose spread doesn't justify widening (e.g. the simulator's
                           # near-silent devices) see no change at all

# Hybrid scorer (opt-in: DeviceEvidence(scorer="ocsvm") or CTE_DEVICE_SCORER=ocsvm). Fixed before
# measuring: a reservoir of the last SCORER_RESERVOIR events the gate let through, a first fit
# once SCORER_MIN_FIT of them exist, a refit every SCORER_REFIT_EVERY new ones.
SCORER_RESERVOIR = 1000
SCORER_MIN_FIT = 60
SCORER_REFIT_EVERY = 250


def _option(value, env: str, parse, default):
    """An option given to the constructor wins; otherwise the environment variable, if it is set."""
    if value is not None:
        return value
    raw = os.environ.get(env)
    return parse(raw) if raw else default


def _signed_log(x: np.ndarray) -> np.ndarray:
    x = np.where(np.isfinite(x), x, 0.0)
    return np.sign(x) * np.log1p(np.abs(x))


def _scorer_input(names: tuple, payload: float, rate: float, feats: dict | None) -> np.ndarray:
    """A multi-feature scorer's input: signed log of payload, rate and each named flow statistic."""
    extra = [float((feats or {}).get(n, 0.0)) for n in names]
    return _signed_log(np.array([payload, rate] + extra, dtype=float))


class _OneClassScorer:
    """A one-class SVM over this device's own traffic: payload and rate, plus every flow statistic
    the events carry. It is trained ONLY on events the decision gate let into learning (the
    warm-up, then events not flagged), so an attack the engine flagged never enters its training
    set, and it is refit as that set rolls forward, so it follows a device's harmless drift.

      inputs   signed log of each value (byte counts and jitter are heavy-tailed), then
               standardised by the training set's own mean and spread (floor 0.05)
      model    scikit-learn OneClassSVM, nu 0.01, RBF kernel, gamma "scale"
      score    d = -log(kernel sum): the SVM's raw score is a sum of RBF kernels, which flattens to
               0 far from the training data, so it alone could never say "very far"; its log grows
               with the squared distance instead. Then in units of the training set's own spread,
               (d - median) / (99th percentile - median), floored at 0: 1 is as unusual as the most
               unusual 1% of normal traffic. Max-ed with the z-scores like every other component.
    """

    def __init__(self, names):
        self.names = tuple(names)
        self.reservoir: deque = deque(maxlen=SCORER_RESERVOIR)
        self.model = None
        self.since_fit = 0

    @staticmethod
    def _d(model, z: np.ndarray) -> np.ndarray:
        """-log of the SVM's kernel sum: grows with distance instead of flattening at 0."""
        return -np.log(np.maximum(model.score_samples(z), 1e-300))

    @property
    def ready(self) -> bool:
        return self.model is not None

    def vector(self, payload: float, rate: float, feats: dict | None) -> np.ndarray:
        return _scorer_input(self.names, payload, rate, feats)

    def _fit(self) -> None:
        from sklearn.svm import OneClassSVM
        x = np.array(self.reservoir)
        self.mu = x.mean(axis=0)
        self.sd = np.maximum(x.std(axis=0), 0.05)
        z = (x - self.mu) / self.sd
        self.model = OneClassSVM(nu=0.01, gamma="scale").fit(z)
        d = self._d(self.model, z)
        self.med = float(np.median(d))
        self.spread = max(float(np.percentile(d, 99)) - self.med, 1e-9)
        self.since_fit = 0

    def learn(self, v: np.ndarray) -> None:
        self.reservoir.append(v)
        self.since_fit += 1
        if (self.model is None and len(self.reservoir) >= SCORER_MIN_FIT) or \
                (self.model is not None and self.since_fit >= SCORER_REFIT_EVERY):
            self._fit()

    def score(self, v: np.ndarray) -> float:
        if self.model is None:
            return 0.0
        d = float(self._d(self.model, ((v - self.mu) / self.sd)[None, :])[0])
        return max(0.0, (d - self.med) / self.spread)

    def reset(self) -> None:
        self.reservoir.clear()
        self.model = None
        self.since_fit = 0


# Gated half-space trees (opt-in: scorer="hst" or CTE_DEVICE_SCORER=hst; needs `river`). Fixed
# before measuring: river's defaults, as in experiments/compare_models.py, and the same reservoir
# and refresh as the hybrid for the score's scale.
HST_TREES, HST_HEIGHT, HST_WINDOW = 10, 8, 250
HST_MARGIN = 0.10      # the [0, 1] scaling leaves this share of the learned range on each side


class _GatedHalfSpaceTrees:
    """Half-space trees (Tan, Ting and Liu, IJCAI 2011) over the same inputs as the hybrid, as a
    cheaper multi-feature scorer. Left learning every event they score, these trees learn an attack
    as normal (N-BaIoT: AUC 0.078 on one column); frozen after training they reach 0.813 / 0.853 but
    cannot follow a device. Here they learn exactly what the gate lets into learning, like every
    other Device-world baseline, and start over when the release re-baselines.

      inputs   signed log of payload, rate and every flow statistic, scaled to [0, 1] with the
               first HST_WINDOW learned events' minimum and maximum (plus HST_MARGIN), clipped
      model    river HalfSpaceTrees, built once those HST_WINDOW events exist; ready from then
      score    d = -log(1 - s), s the trees' anomaly score. 1 - s is the trees' mass estimate, a
               density; with several inputs nearly every point scores close to 1 (normal traffic
               about 0.96), so s itself cannot say "very far" and, scaled, never reaches the
               step-up line. Its negative log keeps growing (the same correction as the hybrid's).
               Then in units of the learned events' own spread, (d - median) / (99th percentile -
               median), floored at 0; the scale is refreshed every SCORER_REFIT_EVERY learned
               events from the last SCORER_RESERVOIR of them
    """

    def __init__(self, names):
        self.names = tuple(names)
        self.buffer: list[np.ndarray] = []
        self.scores: deque = deque(maxlen=SCORER_RESERVOIR)
        self.model = None
        self.since_scale = 0

    @property
    def ready(self) -> bool:
        return self.model is not None

    def vector(self, payload: float, rate: float, feats: dict | None) -> np.ndarray:
        return _scorer_input(self.names, payload, rate, feats)

    def _d(self, x: dict) -> float:
        """-log of the trees' mass: grows as a point leaves everything learned."""
        return -float(np.log(max(1.0 - self.model.score_one(x), 1e-12)))

    def _x(self, v: np.ndarray) -> dict:
        return dict(enumerate(np.clip((v - self.lo) / self.span, 0.0, 1.0).tolist()))

    def _rescale(self) -> None:
        s = np.array(self.scores, dtype=float)
        self.med = float(np.median(s))
        self.spread = max(float(np.percentile(s, 99)) - self.med, 1e-9)
        self.since_scale = 0

    def _build(self) -> None:
        from river import anomaly
        x = np.array(self.buffer)
        lo, hi = x.min(axis=0), x.max(axis=0)
        pad = np.maximum(hi - lo, 1e-6) * HST_MARGIN
        self.lo, self.span = lo - pad, (hi - lo) + 2 * pad
        self.model = anomaly.HalfSpaceTrees(n_trees=HST_TREES, height=HST_HEIGHT, window_size=HST_WINDOW, seed=0)
        for v in self.buffer:
            self.model.learn_one(self._x(v))
        self.scores.extend(self._d(self._x(v)) for v in self.buffer)
        self._rescale()
        self.buffer = []

    def learn(self, v: np.ndarray) -> None:
        if self.model is None:
            self.buffer.append(v)
            if len(self.buffer) >= HST_WINDOW:
                self._build()
            return
        x = self._x(v)
        self.scores.append(self._d(x))
        self.model.learn_one(x)
        self.since_scale += 1
        if self.since_scale >= SCORER_REFIT_EVERY:
            self._rescale()

    def score(self, v: np.ndarray) -> float:
        if self.model is None:
            return 0.0
        return max(0.0, (self._d(self._x(v)) - self.med) / self.spread)

    def reset(self) -> None:
        self.buffer, self.model, self.since_scale = [], None, 0
        self.scores.clear()


SCORERS = {"ocsvm": _OneClassScorer, "hst": _GatedHalfSpaceTrees}


class _EWStat:
    """Online EWMA mean/variance → robust z-score. O(1) per update."""

    def __init__(self, alpha: float = 0.05):
        self.alpha = alpha
        self.mean: float | None = None
        self.var = 0.0

    def z(self, x: float, rel: float, floor: float) -> float:
        if self.mean is None:
            return 0.0
        std = max(self.var ** 0.5, rel * abs(self.mean), floor)
        return abs(x - self.mean) / std

    def std(self, rel: float, floor: float) -> float:
        m = self.mean or 0.0
        return max(self.var ** 0.5, rel * abs(m), floor)

    def update(self, x: float) -> None:
        if self.mean is None:
            self.mean = x
            return
        d = x - self.mean
        self.mean += self.alpha * d
        self.var = (1 - self.alpha) * (self.var + self.alpha * d * d)


class _PageHinkley:
    """Slow-drift detector (same test SpyGuard used). Self-centering, so a
    steady signal does not accumulate."""

    def __init__(self, delta: float = 0.05, lam: float = 12.0):
        self.delta, self.lam = delta, lam
        self.mean = 0.0
        self.n = 0
        self.m = 0.0
        self.min_m = 0.0

    def peek(self, x: float) -> tuple[bool, tuple]:
        """Non-mutating: what would update(x) produce? Returns (fired,
        state_to_commit) without touching self - so the caller can decide
        whether to commit based on the FINAL flagging decision, the same
        decision-gated-learning principle applied to payload/rate/mahal.
        Committing on every event regardless (the original behavior) let a
        persistent bias in x - itself often caused by payload freezing once
        gated - accumulate in m without limit, since a frozen upstream mean
        never lets this self-centering detector actually re-center."""
        n = self.n + 1
        mean = self.mean + (x - self.mean) / n
        m = self.m + x - mean - self.delta
        min_m = min(self.min_m, m)
        return (m - min_m) > self.lam, (n, mean, m, min_m)

    def commit(self, state: tuple) -> None:
        self.n, self.mean, self.m, self.min_m = state

    def update(self, x: float) -> bool:
        fired, state = self.peek(x)
        self.commit(state)
        return fired


class _EWD:
    def __init__(self, beta: float = 0.3):
        self.beta = beta
        self.ewd = 0.0
        self.prev: float | None = None

    def update(self, x: float) -> float:
        if self.prev is None:
            self.prev = x
            return 0.0
        self.ewd = self.beta * self.ewd + (1 - self.beta) * (x - self.prev)
        self.prev = x
        return self.ewd


class _EWMahal:
    """Online 2-D Mahalanobis on STANDARDIZED features (mean-0/scale-1 inputs), so
    the covariance tracks correlation and a ridge keeps it well-conditioned even
    when one feature is near-constant."""

    def __init__(self, alpha: float = 0.05, ridge: float = 0.25):
        self.alpha, self.ridge = alpha, ridge
        self.mean = np.zeros(2)
        self.cov = np.eye(2)
        self.n = 0

    def score(self, s: np.ndarray) -> float:
        if self.n < 15:
            return 0.0
        cov = self.cov + np.eye(2) * self.ridge
        try:
            inv = np.linalg.inv(cov)
        except np.linalg.LinAlgError:
            return 0.0
        d = s - self.mean
        return float(np.sqrt(max(d @ inv @ d, 0.0)))

    def update(self, s: np.ndarray) -> None:
        self.n += 1
        d = s - self.mean
        self.mean = self.mean + self.alpha * d
        self.cov = (1 - self.alpha) * (self.cov + self.alpha * np.outer(d, d))


class _EWMahalK:
    """Online Mahalanobis over k named flow statistics (k is fixed by the first event that
    carries them). Decided before measuring, for any k:
      - heavy-tailed traffic statistics (byte counts, jitter in ns) are compressed with a
        signed log, so one huge value cannot dominate the covariance
      - mean and covariance are exponentially weighted with alpha 0.01 (about 100 events of
        memory): a k x k covariance needs a longer memory than the 2-D one above; the
        covariance is bias-corrected while that memory is still filling
      - a ridge of 0.25 x each feature's own variance plus a variance floor (0.05 in log units,
        about a 5% change) keeps it invertible when features are collinear or constant
      - the inverse is refreshed every INV_EVERY updates: O(k^2) per event, O(k^3) now and then
    The score is the squared distance's excess over its expected value k, in standard units:
    (d^2 - k) / sqrt(2k), the normal approximation of a chi-square with k degrees of freedom,
    so it reads like the z-scores it is max()-ed with, whatever k is."""

    INV_EVERY = 25
    MIN_N = 30

    def __init__(self, names, alpha: float = 0.01, ridge: float = 0.25, var_floor: float = 0.0025):
        self.names = tuple(names)
        self.k = len(self.names)
        self.alpha, self.ridge, self.var_floor = alpha, ridge, var_floor
        self.mean: np.ndarray | None = None
        self.cov = np.zeros((self.k, self.k))
        self.n = 0
        self._inv: np.ndarray | None = None
        self._since = 0

    def vector(self, feats: dict) -> np.ndarray:
        return _signed_log(np.array([float(feats.get(n, 0.0)) for n in self.names], dtype=float))

    def score(self, x: np.ndarray) -> float:
        if self.n < self.MIN_N or self.mean is None:
            return 0.0
        if self._inv is None or self._since >= self.INV_EVERY:
            cov = self.cov / (1.0 - (1.0 - self.alpha) ** self.n)
            cov = cov + np.diag(self.ridge * np.diag(cov) + self.var_floor)
            try:
                self._inv = np.linalg.inv(cov)
            except np.linalg.LinAlgError:
                self._inv = np.linalg.pinv(cov)
            self._since = 0
        d = x - self.mean
        d2 = float(d @ self._inv @ d)
        return max(0.0, (d2 - self.k) / (2.0 * self.k) ** 0.5)

    def update(self, x: np.ndarray) -> None:
        self.n += 1
        self._since += 1
        if self.mean is None:
            self.mean = x.copy()
            return
        d = x - self.mean
        self.mean = self.mean + self.alpha * d
        self.cov = (1 - self.alpha) * (self.cov + self.alpha * np.outer(d, d))


def _band_value(sev: float, lo: float, hi: float) -> float:
    """Severity -> evidence in [0,1] against a calibrated band: 1.0 at or below lo, 0.0 at hi."""
    return 1.0 - float(np.clip((sev - lo) / (hi - lo), 0.0, 1.0))


def _calibrate(w: np.ndarray, floor_std: float, scale: float = 1.0) -> tuple[float, float]:
    """lo/hi from a calibration set. `w` sets the CENTER (lo, and the
    gap-based term) and may be the rolling, non-flagged-only reservoir -
    but the band-width floor uses `floor_std`, a spread measurement fixed
    at the ORIGINAL, unconditional warm-up (see process()), not `w` itself.
    Using the rolling reservoir's own std here would be circular: only
    events that already pass the CURRENT band get into it, so a band that
    narrows admits an even narrower sample next time, spiralling tighter
    with nothing to stop it. The warm-up sample is taken before any gating
    exists, so it stays a stable, representative measure of this device's
    natural spread for the rest of its life."""
    lo = float(np.percentile(w, 90))
    gap = float(np.percentile(w, 99)) - lo
    hi = lo + scale * max(gap * 3.0, BAND_FLOOR_STD_MULT * floor_std, BAND_FLOOR_ABS_MIN)
    return lo, hi


# Memory of accepted levels (opt-in: level_memory=K or CTE_DEVICE_LEVEL_MEMORY=K). A camera alternates
# between a few bitrate regimes; each release re-baselines from scratch, so every return to a regime
# the engine already accepted was flagged again for a full hold. Fixed before measuring: K = 4
# remembered levels, forgotten after LEVEL_MAX_AGE_S without a visit.
LEVEL_MAX_AGE_S = 7 * 86400
_LEVEL_PARTS = ("payload", "rate", "ph_payload", "mahal", "flow", "scorer", "lo", "hi", "warmup_std",
                "calib_reservoir")


class _Level:
    """A baseline the release once replaced: its trackers, drift test, band and scorer, frozen, plus
    the persistence window of its own severities while the device is being flagged."""

    def __init__(self, st: "_DeviceState", ts: int):
        for name in _LEVEL_PARTS:
            setattr(self, name, copy.deepcopy(getattr(st, name)))
        self.severity_window: deque = deque(maxlen=st.severity_window.maxlen)
        self.last_seen = ts


class _DeviceState:
    def __init__(self, window: int = 6, ph_lam: float = PH_LAMBDA):
        self.payload = _EWStat()
        self.rate = _EWStat()
        self.ewd_rate = _EWD()
        self.ph_lam = ph_lam
        self.ph_payload = _PageHinkley(lam=ph_lam)
        self.mahal = _EWMahal()
        self.flow: _EWMahalK | None = None  # created by the first event that carries flow features
        self.scorer: _OneClassScorer | _GatedHalfSpaceTrees | None = None  # the hybrid scorer, when on
        self.bucket: list | None = None     # aggregation: [second, bytes, packets, flow features]
        self.last_evidence = Evidence(1.0, "cold_start: aggregating", ready=False)
        self.ts_window: deque = deque()
        self.severity_window: deque = deque(maxlen=window)
        self.warmup: list[float] = []
        self.warmup_std: float | None = None  # fixed at calibration, used as the band-floor reference
        self.calib_reservoir: deque = deque(maxlen=RECALIBRATION_RESERVOIR)
        self.n = 0
        self.lo: float | None = None
        self.hi: float | None = None
        self.first_ts: int | None = None    # first event seen: the rate window is full RATE_WINDOW_S later
        self.held_since: int | None = None  # start of the current run of events kept out of learning
        self.held_last: int | None = None   # latest event of that run
        self.levels: list[_Level] = []      # remembered accepted levels (level memory)
        self.flowstats: FlowStats | None = None  # live flow statistics, when extraction is on
        self.last_ewd_raw = 0.0             # this event's rate derivative, shared with the levels
        self.released = False               # a release has re-baselined this device at least once
        self.unforced_sev = 0.0             # this event's severity before the drift test forced it
        self.raw_sev = 0.0                  # the same, before the cap at 50 (escalation compares it)
        self.lo_init: float | None = None   # the first calibration's floor and spread (Day-1 floor)
        self.std_init: float | None = None
        self.raw_window: deque = deque(maxlen=window)  # uncapped, unforced severities (hold resets)
        self.hold_ref = 0.0                 # persisted uncapped severity the current hold is measured from

    def rebaseline(self, ts: int = 0, memory: int = 0, fresh: bool = False) -> None:
        """Start a fresh warm-up from the current level (see DeviceEvidence.process).
        The EWMA trackers keep their state and learn unconditionally through the
        warm-up; the band, its reservoir and the drift test start over, because
        Page-Hinkley centres on the mean of everything it has seen and would keep
        firing on any level that differs from the old one. With level memory, the
        outgoing baseline is remembered first, so a return to it needs no new hold."""
        if memory and self.lo is not None:
            self.levels.append(_Level(self, ts))
            self._trim_levels(ts, memory)
        self.released = True
        self.lo = self.hi = self.warmup_std = self.held_since = None
        self.warmup = []
        self.calib_reservoir.clear()
        self.ph_payload = _PageHinkley(lam=self.ph_lam)
        if self.scorer is not None:  # the new level is learned from scratch, like the band
            self.scorer.reset()
        if fresh:
            # The trackers were frozen at the OLD level for the whole hold (a flagged event is never
            # learned), so a warm-up that kept them crawled from the old level to the new one, its
            # own samples looked like a deviation, the drift test fired, and the band was calibrated
            # far too wide (measured: floor 12 instead of 0.3), leaving the device nearly blind.
            # Starting them fresh makes the warm-up a new device's warm-up, at the current level.
            self.payload, self.rate, self.mahal = _EWStat(), _EWStat(), _EWMahal()
            self.flow = None

    def _trim_levels(self, ts: int, memory: int) -> None:
        self.levels = [lv for lv in self.levels if ts - lv.last_seen <= LEVEL_MAX_AGE_S]
        self.levels.sort(key=lambda lv: lv.last_seen)
        del self.levels[:-memory]

    def return_to(self, level: _Level, ts: int, memory: int) -> None:
        """The device is back at a remembered level: that level becomes the baseline again and the
        one it replaces is remembered in its place. No hold, no warm-up."""
        outgoing = _Level(self, ts)
        self.levels.remove(level)
        for name in _LEVEL_PARTS:
            setattr(self, name, getattr(level, name))
        self.severity_window = deque(level.severity_window, maxlen=self.severity_window.maxlen)
        self.held_since = self.held_last = None
        self.levels.append(outgoing)
        self._trim_levels(ts, memory)

    def clock_stepped_back(self, ts: int) -> None:
        """The event is older than the last one seen: an NTP step on the gateway, or a replay
        that rewinds. Without this the rate window never empties (nothing is older than
        ts - 60), so the rate climbs by one per event and the device looks like a flood, and
        the hold timers sit in the future, so the release can never fire. Durations are
        kept across the step: the window and the warm-up start move back by the size of the
        step, so the rate stays what it was. A hold in progress restarts instead, so a clock
        step can never make a deviation be absorbed sooner."""
        back = self.ts_window[-1] - ts if self.ts_window else 0
        if back <= 0:
            return
        self.ts_window = deque(t - back for t in self.ts_window)
        if self.first_ts is not None:
            self.first_ts -= back
        self.held_since = None

    def events_per_min(self, ts: int) -> int:
        self.ts_window.append(ts)
        while self.ts_window and self.ts_window[0] < ts - RATE_WINDOW_S:
            self.ts_window.popleft()
        return len(self.ts_window)


class DeviceEvidence:
    world = "device"

    def __init__(self, min_events: int = 60, window: int = 6,
                 use_payload: bool = True, use_rate: bool = True, use_flow: bool = True,
                 adapt_after_s: float | None = ADAPT_AFTER_S, scorer: str | None = None,
                 aggregate_s: int | None = None, level_memory: int | None = None,
                 fresh_release: bool | None = None, extract_flow: bool | None = None,
                 day1_floor: bool | None = None, hold_reset: bool | None = None,
                 ph_lambda: float | None = None, band_scale: float | None = None,
                 ungated: bool | None = None):
        self.min_events = min_events
        self.window = window
        # None turns the release off (the original, strictly gated behaviour).
        self.adapt_after_s = adapt_after_s
        # Set by EvidenceEngine before each process(): another world flagged this actor's last event.
        self.corroborated = False
        # Per-FEATURE ablation hooks. Both default True, so normal operation is
        # unchanged. Setting one False removes that feature everywhere it appears
        # (its own z, the joint pair, and the drift test built on it), so a
        # leave-one-feature-out study measures the feature rather than a residue.
        self.use_payload = use_payload
        self.use_rate = use_rate
        self.use_flow = use_flow  # the k-feature flow test (only acts on events that carry features)
        # Hybrid: a one-class SVM trained only on gated traffic; it takes the flow features and
        # replaces the k-feature Mahalanobis test. Off unless asked for; only then is scikit-learn needed.
        # "hst" is the same idea with gated half-space trees (needs river).
        self.scorer = _option(scorer, "CTE_DEVICE_SCORER", str, None)
        if self.scorer is not None and self.scorer not in SCORERS:
            raise ValueError(f"unknown Device-world scorer {self.scorer!r} (use one of {sorted(SCORERS)})")
        # Per-second aggregation: the gateway reports every packet, and one packet's size says little
        # about a stream (a video's sizes are bimodal). With aggregate_s set, each device's packets are
        # summed over that many seconds and each finished bucket is scored once: payload = bytes in
        # the bucket, rate = packets in the trailing RATE_WINDOW_S (what the rate meant per packet).
        # Packets inside a bucket carry the previous bucket's verdict. Off unless asked for.
        self.aggregate_s = _option(aggregate_s, "CTE_DEVICE_AGGREGATE_S", int, None)
        # Level memory: remember up to this many baselines the release replaced, and return to one
        # when the device is back at it (see _Level). 0 = off.
        self.level_memory = _option(level_memory, "CTE_DEVICE_LEVEL_MEMORY", int, 0)
        # Fresh release: the release starts the trackers fresh at the current level (see rebaseline).
        self.fresh_release = _option(fresh_release, "CTE_DEVICE_FRESH_RELEASE", lambda v: v == "1", False)
        # Live flow statistics: compute N-BaIoT's one-directional damped-window statistics from the
        # packets themselves (cte/evidence/flowstats.py) and hand them to the flow test or the hybrid
        # as flow_features. Uses the packet's millisecond time and ports when the gateway sends them.
        self.extract_flow = _option(extract_flow, "CTE_DEVICE_FLOW_EXTRACT", lambda v: v == "1", False)
        # Day-1 floor: after a release the band's floor and spread never drop below the device's first
        # calibration, so the new level moves the band without narrowing it (a bursty media device
        # keeps its jitter tolerance; a quiet one stays as tight as it was). Off unless asked for.
        self.day1_floor = _option(day1_floor, "CTE_DEVICE_DAY1_FLOOR", lambda v: v == "1", False)
        # Hold rules (start, escalation; see HOLD_START_BAND). On by default.
        self.hold_reset = _option(hold_reset, "CTE_DEVICE_HOLD_RESET", lambda v: v != "0", True)
        # Post-release calibration fix (19 Nov): the drift test's forced severity stays out of the
        # warm-up sample and the drift test restarts after calibration. On unless switched off
        # (CTE_DEVICE_RELEASE_CALIB=0), so it can be measured against the engine without it.
        self.release_calib = _option(None, "CTE_DEVICE_RELEASE_CALIB", lambda v: v != "0", True)
        # Sensitivity: the drift test's threshold and a scale on the band's width (see PH_LAMBDA)
        self.ph_lambda = _option(ph_lambda, "CTE_DEVICE_PH_LAMBDA", float, PH_LAMBDA)
        self.band_scale = _option(band_scale, "CTE_DEVICE_BAND_SCALE", float, BAND_SCALE)
        # Ablation only (CTE_UNGATED=1): fold every event into the baseline, flagged or not, so the
        # cost of removing decision-gated learning can be measured. Off in every deployment.
        self.ungated = _option(ungated, "CTE_UNGATED", lambda v: v == "1", False)
        self._state: dict[str, _DeviceState] = {}

    def _band(self, st: _DeviceState, w: np.ndarray) -> tuple[float, float]:
        """lo/hi from a calibration sample; with the Day-1 floor, after a release, neither the floor
        nor the spread the band's width rests on drops below the first calibration's."""
        day1 = self.day1_floor and st.released and st.lo_init is not None
        std = max(st.warmup_std, st.std_init) if day1 else st.warmup_std
        lo, hi = _calibrate(w, std, self.band_scale)
        if day1 and lo < st.lo_init:
            lo, hi = st.lo_init, hi + (st.lo_init - lo)
        return lo, hi

    def _severity(self, st: _DeviceState, payload: float, rate: float,
                  flow: np.ndarray | None = None,
                  vec: np.ndarray | None = None,
                  ewd_raw: float | None = None) -> tuple[float, np.ndarray, tuple | None]:
        """Score the event against the CURRENT baseline. Does NOT update
        st.payload/st.rate/st.mahal/st.ph_payload - decision-gated learning
        (see process()) updates those afterward, only if the event was not
        flagged, so an attack the detector already flagged can never become
        its own new baseline. st.ph_payload is included in this gating
        (peek, not update) because leaving it unconditional let a persistent
        bias in z_payload - itself often caused by st.payload freezing once
        gated - accumulate in its cumulative drift statistic without limit:
        a self-centering detector cannot re-center against a baseline that
        has stopped moving. st.ewd_rate is NOT gated: its update IS its
        current-derivative reading, not just bookkeeping, so there is
        nothing to defer."""
        z_payload = st.payload.z(payload, rel=0.15, floor=4.0) if self.use_payload else 0.0
        z_rate = st.rate.z(rate, rel=0.5, floor=1.0) if self.use_rate else 0.0
        # The rate derivative is about the device's current motion, not its baseline: computed once
        # per event, then reused (ewd_raw) when a remembered level scores the same event.
        if ewd_raw is None:
            ewd_raw = st.last_ewd_raw = abs(st.ewd_rate.update(rate))
        ewd_z = ewd_raw / st.rate.std(rel=0.5, floor=1.0) if self.use_rate else 0.0
        s = np.array([z_payload if (self.use_payload and st.payload.mean) else 0.0,
                      z_rate if (self.use_rate and st.rate.mean) else 0.0])
        mahal = st.mahal.score(s)
        flow_z = st.flow.score(flow) if flow is not None else 0.0
        hybrid_z = st.scorer.score(vec) if vec is not None else 0.0
        sev = max(z_payload, z_rate, ewd_z, mahal, flow_z, hybrid_z)
        st.raw_sev = sev
        st.unforced_sev = min(sev, 50.0)
        ph_fired, ph_state = st.ph_payload.peek(z_payload)
        if self.use_payload and ph_fired:
            sev = max(sev, CUSUM_FORCE)
        return min(sev, 50.0), s, (ph_state if self.use_payload else None)

    def _back_at_known_level(self, st: _DeviceState, ts: int, persisted: float, payload: float, rate: float,
                             flow, vec) -> float:
        """While the current baseline flags the device, score the event against every remembered
        level as well. A level whose own band finds the last `window` events normal (median at or
        below its floor) becomes the baseline again; the persisted severity is then that level's.
        Not while another world corroborates the deviation: then the deviation is held as today."""
        if _band_value(persisted, st.lo, st.hi) >= 1.0 or self.corroborated:
            for lv in st.levels:
                lv.severity_window.clear()
            return persisted
        for lv in st.levels:
            sev, _, _ = self._severity(lv, payload, rate, flow, vec, ewd_raw=st.last_ewd_raw)
            lv.severity_window.append(sev)
        for lv in st.levels:
            full = len(lv.severity_window) == lv.severity_window.maxlen
            if full and lv.lo is not None and _band_value(float(np.median(lv.severity_window)), lv.lo, lv.hi) >= 1.0:
                st.return_to(lv, ts, self.level_memory)
                return float(np.median(st.severity_window))
        return persisted

    def process(self, ev: UniversalEventTuple) -> Evidence:
        st = self._state.setdefault(ev.actor.device_id, _DeviceState(self.window, self.ph_lambda))
        payload = float(ev.observation.get("payload_bytes", 0))
        feats = ev.observation.get("flow_features")
        if self.extract_flow:
            if st.flowstats is None:
                st.flowstats = FlowStats()
            o = ev.observation
            t = o["ts_ms"] / 1000.0 if "ts_ms" in o else float(ev.ts)
            feats = st.flowstats.update(t, payload, ev.target.dst_ip, o.get("src_port"), o.get("dst_port"))
        if not self.aggregate_s:
            return self._score(st, ev.ts, payload, 1, feats)
        sec = ev.ts // self.aggregate_s
        bucket = st.bucket
        if bucket is not None and bucket[0] == sec:
            bucket[1] += payload
            bucket[2] += 1
            bucket[3] = feats or bucket[3]
            return st.last_evidence
        if bucket is not None:   # finished (a clock step also ends it); score it once
            st.last_evidence = self._score(st, bucket[0] * self.aggregate_s, bucket[1], bucket[2], bucket[3])
        st.bucket = [sec, payload, 1, feats]
        return st.last_evidence

    def _score(self, st: _DeviceState, ts: int, payload: float, packets: int, feats: dict | None) -> Evidence:
        """Score one observation: a packet, or with aggregation a finished bucket of `packets`."""
        st.clock_stepped_back(ts)
        for _ in range(packets - 1):          # the rate counts packets, also when they come as a bucket
            st.ts_window.append(ts)
        rate = float(st.events_per_min(ts))
        flow = None
        vec = None
        if self.scorer:
            if st.scorer is None:
                st.scorer = SCORERS[self.scorer](sorted(feats) if feats else ())
            vec = st.scorer.vector(payload, rate, feats)
        elif feats and self.use_flow:
            if st.flow is None:
                st.flow = _EWMahalK(sorted(feats))
            flow = st.flow.vector(feats)

        sev, s, ph_state = self._severity(st, payload, rate, flow, vec)
        st.severity_window.append(sev)
        persisted = float(np.median(st.severity_window))  # median → requires persistence
        if self.level_memory and st.levels and st.lo is not None:
            persisted = self._back_at_known_level(st, ts, persisted, payload, rate, flow, vec)
        st.n += 1
        if st.first_ts is None:
            st.first_ts = ts

        # Release of the learning gate: a deviation held out of learning for
        # adapt_after_s, with no other world corroborating it, starts a fresh
        # warm-up from where the device is now. Bounded on purpose: the band is
        # re-measured once and strict gating resumes, so a deviation shorter than
        # adapt_after_s is still caught after a re-baseline.
        rebaselined = None
        st.raw_window.append(st.raw_sev)
        if st.lo is not None and self.adapt_after_s is not None:
            value = _band_value(persisted, st.lo, st.hi)
            raw_persisted = float(np.median(st.raw_window))
            if value >= 1.0:
                st.held_since = None
            elif self.hold_reset and st.held_since is None and value >= HOLD_START_BAND:
                # A mild deviation starts no hold: else a device whose normal traffic sits just
                # above the floor arms the release on its ordinary jitter.
                pass
            elif (st.held_since is None or self.corroborated
                  or ts - st.held_last > self.adapt_after_s):
                # A corroborated deviation restarts the clock, and so does a silence
                # longer than the hold: a deviation persists only while the device
                # keeps sending. Without this a device that sends a few requests a
                # day re-baselined on its next small deviation, hours later.
                st.held_since, st.hold_ref = ts, raw_persisted
            elif (self.hold_reset and raw_persisted > st.hi
                  and raw_persisted > HOLD_ESCALATION_FACTOR * max(st.hold_ref, st.lo, 1e-9)):
                # Escalation: the deviation is growing, not settling; its clock starts again.
                st.held_since, st.hold_ref = ts, raw_persisted
            elif ts - st.held_since >= self.adapt_after_s:
                rebaselined = ts - st.held_since
                st.rebaseline(ts, self.level_memory, self.fresh_release)
            if value < 1.0:
                st.held_last = ts

        if st.lo is None:
            # Warm-up: learning stays unconditional (no calibration, no
            # flag line exists yet) - otherwise no baseline ever forms.
            st.payload.update(payload)
            st.rate.update(rate)
            st.mahal.update(s)
            if flow is not None:
                if st.flow is None:   # a fresh release on this very event dropped the flow tracker
                    st.flow = _EWMahalK(sorted(feats))
                st.flow.update(flow)
            if ph_state is not None:
                st.ph_payload.commit(ph_state)
            # Calibration samples only count once the rate window is full. Before
            # that, events/min is still counting up from zero, so a fast device
            # (a camera sends ~25 packets/s) would finish a 60-event warm-up in
            # two seconds on a rate a fraction of its real one, and every later
            # event would look like a flood.
            # With the hybrid scorer, its training vectors also wait for a full rate window, and
            # calibration waits for its first fit, so the band is measured on what it will judge.
            if ts - st.first_ts >= RATE_WINDOW_S:
                if vec is not None:
                    st.scorer.learn(vec)
                if vec is None or st.scorer.ready:
                    # After a release the drift test is new and fires on the warm-up's own samples
                    # (the trackers move to the new level as it learns them). Its forced severity
                    # (CUSUM_FORCE) is a verdict, not a measure of this device's spread: calibrated on
                    # it, the band's floor became 12.00 (UNSW replay, LIFX: 0.91 before the release)
                    # and every later attack scoring under 12 read as normal. The sample takes the
                    # severity before forcing; the event's verdict itself is unchanged.
                    st.warmup.append(st.unforced_sev if (st.released and self.release_calib) else sev)
            if len(st.warmup) >= self.min_events:
                w = np.array(st.warmup, dtype=float)
                st.warmup_std = float(np.std(w))
                st.lo, st.hi = self._band(st, w)
                if not st.released and st.lo_init is None:
                    st.lo_init, st.std_init = st.lo, st.warmup_std
                st.calib_reservoir.extend(st.warmup)
                if st.released and self.release_calib:
                    # The drift test learned the same warm-up, the trackers' move to the new level,
                    # so it would keep firing (forcing CUSUM_FORCE) on the level it was just
                    # calibrated at. It restarts here, centred on the level the band now judges.
                    st.ph_payload = _PageHinkley(lam=st.ph_lam)
            note = f", re-baseline after {rebaselined}s uncorroborated" if rebaselined is not None else ""
            return Evidence(1.0, f"cold_start: {len(st.warmup)}/{self.min_events} events{note}", ready=False)

        value = _band_value(persisted, st.lo, st.hi)
        # Decision-gated learning: fold this event into the baseline only if
        # it wasn't flagged (value>=1.0, i.e. persisted severity at or below
        # the calibrated floor st.lo) - an event the detector already
        # considers anomalous must never become the new normal. Threshold
        # matches the surgical-gate harness validated across the Validation
        # Ladder's rounds 2-5 (nbaiot_surgical_gating.json, nbaiot_auc.json).
        if value >= 1.0 or self.ungated:
            st.payload.update(payload)
            st.rate.update(rate)
            st.mahal.update(s)
            if flow is not None:
                st.flow.update(flow)
            if vec is not None:
                st.scorer.learn(vec)
            if ph_state is not None:
                st.ph_payload.commit(ph_state)
            # Periodic recalibration, from non-flagged severities only: an
            # attack severity must never enter this reservoir, or it would
            # re-poison the calibration layer the same way it poisoned the
            # trackers before Fix 1 - defeating that fix from one level up.
            st.calib_reservoir.append(sev)
            st.lo, st.hi = self._band(st, np.array(st.calib_reservoir, dtype=float))
        reason = (f"device_fingerprint: persisted_sev={persisted:.1f} "
                  f"(lo={st.lo:.1f},hi={st.hi:.1f})") if value < 0.5 else "device_normal"
        return Evidence(value, reason, ready=True)
