"""
Telemetry simulator — stands in for the connector's MSG_DATA emit during
standalone development. Produces `TelemetryEvent`s that obey the frozen input
contract, so the CTE cannot tell simulator traffic from real connector traffic.

Two things it must do well:
  1. Generate REALISTIC NORMAL telemetry for a home — per-(user,resource)
     hour-of-day actuation patterns + per-device heartbeat rhythms — so the
     Evidence Engine learns something meaningful.
  2. Provide labelled ANOMALY INJECTORS (off-hours actuation, high-rate/oversized
     bursts, out-of-sequence actions) that later phases score against. Injected
     events carry `is_attack`/`attack_type` in a side-channel list, never inside
     the frozen contract (which has no such field).

Deterministic under a seed so tests and evaluation are reproducible.
"""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from datetime import datetime, timezone

from cte.contracts import TelemetryEvent

DAY = 86400
HOUR = 3600


@dataclass
class DeviceProfile:
    device_id: str
    user_id: str
    resource_id: str
    dst_ip: str
    # actuation hours: weight per hour-of-day (0..23); higher = more likely.
    hour_weights: list[float]
    actuations_per_day: int          # how many times/day this (user,resource) is actuated
    heartbeat_secs: int              # background control cadence (0 = none)
    payload_mean: float
    payload_std: float


@dataclass
class HomeProfile:
    """A synthetic home: a few users, devices, resources with learned-able
    hour-of-day habits and device rhythms."""

    home_id: str = "home-1"
    devices: list[DeviceProfile] = field(default_factory=list)

    @staticmethod
    def default(seed: int = 7) -> "HomeProfile":
        rng = random.Random(seed)

        # Off-pattern hours are a hard zero in the simulator so NORMAL traffic is
        # cleanly separated from injected anomalies. (Real homes have occasional
        # off-pattern legitimate actions; that false-positive tension is discussed
        # in docs/EXPLANATION.md and softened by cold-start + step-up.)
        def morning_evening():
            # busy 07-09 and 18-22, zero overnight — the UC-1.1 pattern.
            w = [0.0] * 24
            for h in (7, 8, 9):
                w[h] = 1.0
            for h in (18, 19, 20, 21, 22):
                w[h] = 1.2
            return w

        def daytime():
            w = [0.0] * 24
            for h in range(8, 22):
                w[h] = 1.0
            return w

        devs = [
            DeviceProfile("dev-frontlock", "alice@home.local", "r_frontlock", "172.28.0.10",
                          morning_evening(), actuations_per_day=4, heartbeat_secs=0,
                          payload_mean=64, payload_std=6),
            DeviceProfile("dev-thermostat", "alice@home.local", "r_thermostat", "172.28.0.11",
                          daytime(), actuations_per_day=6, heartbeat_secs=300,
                          payload_mean=64, payload_std=4),
            DeviceProfile("dev-garage", "bob@home.local", "r_garage", "172.28.0.12",
                          morning_evening(), actuations_per_day=2, heartbeat_secs=0,
                          payload_mean=80, payload_std=8),
            DeviceProfile("dev-camera", "alice@home.local", "r_camera", "172.28.0.13",
                          daytime(), actuations_per_day=10, heartbeat_secs=300,
                          payload_mean=512, payload_std=64),
            # Routine-only devices: actuations_per_day=0, so generate_normal never
            # draws them at a random hour. They are actuated ONLY by
            # generate_routine, in a fixed order.
            #
            # Why they exist. Without them every device is also actuated randomly,
            # which saturates the sequence model: with three resources and 21 days
            # of random activity all 27 possible triples get observed, no context
            # stays deterministic (measured p_max 0.39 to 0.58 against a 0.85 bar),
            # and sequence novelty becomes impossible to express. A real home does
            # have fixed sub-sequences (unlock the door, hall light on, start the
            # coffee); the fully random generator was the unrealistic part. These
            # two devices restore that structure so an out-of-sequence break is
            # genuinely novel and the sequence model gets a fair test.
            DeviceProfile("dev-halllight", "alice@home.local", "r_hall_light", "172.28.0.14",
                          morning_evening(), actuations_per_day=0, heartbeat_secs=0,
                          payload_mean=48, payload_std=4),
            DeviceProfile("dev-coffee", "alice@home.local", "r_coffee", "172.28.0.15",
                          morning_evening(), actuations_per_day=0, heartbeat_secs=0,
                          payload_mean=56, payload_std=5),
        ]
        return HomeProfile(devices=devs)


def _weighted_hour(rng: random.Random, weights: list[float]) -> int:
    return rng.choices(range(24), weights=weights, k=1)[0]


def generate_normal(home: HomeProfile, days: int, start_day: int = 0,
                    seed: int = 13) -> list[TelemetryEvent]:
    """Realistic normal telemetry for `days` days. Deterministic under `seed`."""
    rng = random.Random(seed)
    events: list[TelemetryEvent] = []
    for d in range(start_day, start_day + days):
        day_base = d * DAY
        for dev in home.devices:
            # actuations, placed at hours drawn from the device's habit distribution
            for _ in range(dev.actuations_per_day):
                hour = _weighted_hour(rng, dev.hour_weights)
                ts = day_base + hour * HOUR + rng.randint(0, HOUR - 1)
                events.append(_mk(dev, ts, msg_type=1, rng=rng))
            # background heartbeats (control frames), evenly spaced
            if dev.heartbeat_secs:
                t = day_base
                while t < day_base + DAY:
                    events.append(_mk(dev, int(t), msg_type=2, rng=rng, payload_override=dev.payload_mean))
                    t += dev.heartbeat_secs
    events.sort(key=lambda e: e.ts)
    return events


def _mk(dev: DeviceProfile, ts: int, msg_type: int, rng: random.Random,
        payload_override: float | None = None, policy: str = "ALLOW") -> TelemetryEvent:
    payload = payload_override if payload_override is not None else max(
        1, int(rng.gauss(dev.payload_mean, dev.payload_std)))
    return TelemetryEvent(
        ts=ts, sender_device_id=dev.device_id, user_id=dev.user_id,
        resource_id=dev.resource_id, dst_ip=dev.dst_ip, msg_type=msg_type,
        payload_bytes=int(payload), policy_status=policy,
    )


# --------------------------------------------------------------------------
# Labelled anomaly injectors (for evaluation). Each returns (event, attack_type).
# --------------------------------------------------------------------------

@dataclass
class LabelledEvent:
    event: TelemetryEvent
    is_attack: bool
    attack_type: str


def inject_off_hours_actuation(home: HomeProfile, day: int, device_id: str = "dev-frontlock",
                               hour: int = 3, seed: int = 99) -> LabelledEvent:
    """UC-1.1: a policy-allowed actuation at ~3 AM for a device whose habit is
    morning/evening only."""
    rng = random.Random(seed)
    dev = _find(home, device_id)
    ts = day * DAY + hour * HOUR + rng.randint(0, HOUR - 1)
    return LabelledEvent(_mk(dev, ts, msg_type=1, rng=rng), True, "off_hours_actuation")


def inject_high_rate_burst(home: HomeProfile, day: int, device_id: str = "dev-thermostat",
                           hour: int = 12, n: int = 40, interval_ms: int = 200,
                           payload_mult: float = 8.0, seed: int = 101) -> list[LabelledEvent]:
    """UC-3.1: a stolen-token burst — many oversized frames at millisecond spacing
    instead of the device's ~60 s heartbeat rhythm."""
    rng = random.Random(seed)
    dev = _find(home, device_id)
    base = day * DAY + hour * HOUR
    out = []
    for i in range(n):
        ts = base + (i * interval_ms) // 1000
        ev = _mk(dev, ts, msg_type=1, rng=rng, payload_override=dev.payload_mean * payload_mult)
        out.append(LabelledEvent(ev, True, "high_rate_burst"))
    return out


# --------------------------------------------------------------------------
# HARDER, more realistic scenarios (for the defensible evaluation).
# These deliberately do NOT cleanly crash one dimension.
# --------------------------------------------------------------------------

def legit_offpattern_noise(home: HomeProfile, days: int, start_day: int,
                           per_day: float = 1.0, seed: int = 71) -> list[LabelledEvent]:
    """LEGITIMATE but unusual actuations (label = NOT attack) at off-pattern hours —
    'Alice genuinely up at 3 AM once'. A good system should tolerate these; a naive
    one false-positives. This is what makes the measured FPR realistic (> 0)."""
    rng = random.Random(seed)
    out = []
    devs = [d for d in home.devices]
    for d in range(start_day, start_day + days):
        k = 1 if rng.random() < (per_day - int(per_day)) else 0
        for _ in range(int(per_day) + k):
            dev = rng.choice(devs)
            hour = rng.choice([0, 1, 2, 3, 4, 5, 23])  # genuinely off-pattern hours
            ts = d * DAY + hour * HOUR + rng.randint(0, HOUR - 1)
            out.append(LabelledEvent(_mk(dev, ts, msg_type=1, rng=rng), False, "legit_offpattern"))
    return out


def inject_borderline_off_hours(home: HomeProfile, day: int, device_id: str = "dev-frontlock",
                                hour: int = 6, seed: int = 202) -> LabelledEvent:
    """HARD: an actuation just OUTSIDE the normal window (06:00, next to the 07:00
    start) — only mildly unusual, so temporal smoothing may treat it as normal."""
    rng = random.Random(seed)
    dev = _find(home, device_id)
    ts = day * DAY + hour * HOUR + rng.randint(0, HOUR - 1)
    return LabelledEvent(_mk(dev, ts, msg_type=1, rng=rng), True, "borderline_off_hours")


def inject_subtle_burst(home: HomeProfile, day: int, device_id: str = "dev-thermostat",
                        hour: int = 12, n: int = 12, interval_s: int = 8,
                        payload_mult: float = 1.6, seed: int = 203) -> list[LabelledEvent]:
    """HARD: a MILD rate/size increase (≈1.6×, seconds apart) — far below the obvious
    burst (×8, ms apart). Tests whether small deviations still trip the device world."""
    rng = random.Random(seed)
    dev = _find(home, device_id)
    base = day * DAY + hour * HOUR
    return [LabelledEvent(_mk(dev, base + i * interval_s, msg_type=1, rng=rng,
                              payload_override=dev.payload_mean * payload_mult), True, "subtle_burst")
            for i in range(n)]


def inject_slow_exfil(home: HomeProfile, day: int, device_id: str = "dev-camera",
                      n: int = 40, ramp_to: float = 1.6, seed: int = 204) -> list[LabelledEvent]:
    """HARD: slow data exfiltration — valid device, payload creeps up GRADUALLY
    (×1.0 → ×ramp_to across n events, each step tiny and within-band). This is the
    case an online-EWMA baseline can MASK (it adapts to the drift). Honest stress test."""
    rng = random.Random(seed)
    dev = _find(home, device_id)
    base = day * DAY + 12 * HOUR
    out = []
    for i in range(n):
        mult = 1.0 + (ramp_to - 1.0) * (i / max(n - 1, 1))
        ts = base + i * 30  # steady cadence, only the size drifts
        out.append(LabelledEvent(_mk(dev, ts, msg_type=1, rng=rng,
                                     payload_override=dev.payload_mean * mult), True, "slow_exfil"))
    return out


def _find(home: HomeProfile, device_id: str) -> DeviceProfile:
    for d in home.devices:
        if d.device_id == device_id:
            return d
    raise KeyError(device_id)


# --------------------------------------------------------------------------
# Sequence (2nd-order Markov) helpers — a clean recurring routine + injector.
# --------------------------------------------------------------------------

# Alice's fixed morning routine, in order, at in-pattern hours (so the hour
# histogram is happy and ONLY the sequence changes under attack).
# The morning routine, in fixed order. The middle pair are routine-only devices
# (never actuated randomly), so the context (r_hall_light, r_coffee) is genuinely
# deterministic and is always followed by r_thermostat.
_ROUTINE = [("dev-frontlock", 7), ("dev-halllight", 7), ("dev-coffee", 7),
            ("dev-thermostat", 8), ("dev-camera", 9)]


def mk_actuation(home: HomeProfile, device_id: str, ts: int, seed: int = 5) -> TelemetryEvent:
    return _mk(_find(home, device_id), ts, msg_type=1, rng=random.Random(seed))


def generate_routine(home: HomeProfile, days: int, start_day: int = 0) -> list[TelemetryEvent]:
    """A clean recurring actuation sequence (front-lock → thermostat → camera each
    morning) so the 2nd-order Markov has learnable structure."""
    events = []
    for d in range(start_day, start_day + days):
        for k, (dev_id, hour) in enumerate(_ROUTINE):
            ts = d * DAY + hour * HOUR + k * 60
            events.append(mk_actuation(home, dev_id, ts))
    return events


def inject_out_of_sequence(home: HomeProfile, day: int) -> list[LabelledEvent]:
    """Break the learned routine. In training the context
    (r_frontlock, r_hall_light) is ALWAYS followed by r_coffee, 21 times out of 21,
    because the hall light and coffee maker are actuated only as part of the fixed
    morning routine. Here the same context is followed by the camera instead, a
    triple that never occurs in training.

    The context is chosen deliberately, from measurement rather than assumption.
    An earlier version used (front-lock, thermostat), but both of those devices are
    also actuated at random hours, so that context was not deterministic (measured
    p_max 0.49 against a 0.85 bar) and the supposedly anomalous continuation had
    itself been seen 12 times. That scenario was testing something that was not
    anomalous. (r_hall_light, r_coffee) was also rejected for the same reason: at
    p_max 0.52 it is diluted by random front-lock activity in the same hour.

    Hours stay in-pattern so only the SEQUENCE is unusual. Returns
    [set-context x2, anomaly]; the last event is the one that should flag."""
    base = day * DAY
    return [
        LabelledEvent(mk_actuation(home, "dev-frontlock", base + 7 * HOUR), False, "seq_setup"),
        LabelledEvent(mk_actuation(home, "dev-halllight", base + 7 * HOUR + 60), False, "seq_setup"),
        LabelledEvent(mk_actuation(home, "dev-camera", base + 7 * HOUR + 120), True, "out_of_sequence"),
    ]
