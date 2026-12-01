import os
import time

# Values that mean "the alarm is armed" when they arrive as a device command.
# Arming is a user action, not a reading, so it comes through the command path
# rather than from a sensor. A hardware alarm contact, if one is ever fitted,
# reports on the sensor path instead and takes precedence below.
_ARMED_WORDS = {"armed", "arm", "on", "true", "1", "enabled", "active"}
_DISARMED_WORDS = {"disarmed", "disarm", "off", "false", "0", "disabled", "inactive"}


def _resolve_alarm_armed(sensor_state, device_state):
    """Return True, False, or None for the alarm.

    None means genuinely unknown and is NOT the same as False. The Environment
    world skips a key it is told is unknown; told False, it would instead learn
    that this home's alarm is permanently disarmed, and the safety override that
    depends on the armed state could then never fire. So every path that cannot
    establish the state returns None rather than guessing.
    """
    # A real alarm sensor wins if one is present.
    raw = (sensor_state or {}).get("alarm")
    if raw is None:
        raw = (sensor_state or {}).get("alarm_armed")
    if raw is None:
        # Otherwise the last arm/disarm command the resident issued.
        raw = (device_state or {}).get("alarm")
    if raw is None:
        return None

    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return raw > 0
    token = str(raw).strip().lower()
    if token in _ARMED_WORDS:
        return True
    if token in _DISARMED_WORDS:
        return False
    return None  # an unrecognised value is unknown, not disarmed


def _env_seconds(name):
    try:
        return max(0.0, float(os.environ.get(name, "0") or 0))
    except ValueError:
        return 0.0


def build_snapshot(sensor_state, device_state=None, sensor_seen=None, last_motion=None, now=None,
                   stale_s=0.0, hold_s=0.0, sensor_ts=None):
    """The DeviceStateSnapshot sent to the engine.

    stale_s > 0 (SENSOR_STALE_S): a sensor that has not reported for that long is left out, so
    an unplugged board reads as "unknown", not as its last value forever. Unknown beats stale.
    hold_s > 0 (OCCUPANCY_HOLD_S): occupancy stays true for that long after the last motion.
    A PIR reads 0 whenever someone sits still, so the instantaneous reading says "nobody home"
    while somebody is (a known limitation). Both are 0, off, by default: the demo commands set
    motion once and expect it to hold, and "away" must take effect at once.
    """
    sensors = dict(sensor_state or {})
    if stale_s > 0 and sensor_seen is not None and now is not None:
        sensors = {k: v for k, v in sensors.items() if now - sensor_seen.get(k, now) <= stale_s}
    alarm_armed = _resolve_alarm_armed(sensors, device_state)

    occupancy = None
    if "motion" in sensors:
        occupancy = float(sensors["motion"]) > 0
        # Arming the alarm is the resident saying the home is empty, so it ends the hold.
        # Otherwise the engine's unlock-while-away-and-armed override could not fire for
        # hold_s after the last person left, which is exactly when it matters.
        if (not occupancy and alarm_armed is not True and hold_s > 0
                and last_motion is not None and now is not None):
            occupancy = now - last_motion <= hold_s

    snap = {
        "ts": int(time.time()),
        "sensors": sensors,
        "occupancy": occupancy,
        "alarm_armed": alarm_armed,
    }
    # sensor_ts (wall clock, when each reading arrived): lets the engine judge the age of each
    # observation, since this snapshot is republished every second whether anything new arrived or not.
    if sensor_ts is not None:
        snap["sensor_ts"] = {k: sensor_ts[k] for k in sensors if k in sensor_ts}
        snap["occupancy_ts"] = sensor_ts.get("motion") if occupancy is not None else None
    return snap


def _tls_kwargs():
    """Mutual TLS to the engine (infra/pki/make_home_ca.sh): with TWIN_TLS_CERT, TWIN_TLS_KEY and
    TWIN_TLS_CA set, present the twin certificate and trust only the home CA. The engine accepts
    /state only from that certificate, so nobody else on the home network can forge the snapshot."""
    cert, key, ca = (os.environ.get(k) or "" for k in ("TWIN_TLS_CERT", "TWIN_TLS_KEY", "TWIN_TLS_CA"))
    if not (cert or key or ca):
        return {}
    if not (cert and key and ca):
        raise RuntimeError("set all of TWIN_TLS_CERT, TWIN_TLS_KEY and TWIN_TLS_CA, or none of them")
    return {"cert": (cert, key), "verify": ca}


# Pushes the home's real physical state to the Continuous Trust Engine
def publish_state(sensor_state, device_state=None, sensor_seen=None, last_motion=None, sensor_ts=None):
    cte_url = os.environ.get("CTE_URL")
    if not cte_url:
        return

    if not sensor_state and not device_state:
        return

    payload = build_snapshot(sensor_state, device_state, sensor_seen, last_motion, now=time.monotonic(),
                             stale_s=_env_seconds("SENSOR_STALE_S"), hold_s=_env_seconds("OCCUPANCY_HOLD_S"),
                             sensor_ts=sensor_ts)

    # Imported here, not at the top, so build_snapshot stays importable without it (the offline
    # replay, experiments/eval_env.py, runs in the engine's image, which has no requests).
    import requests

    try:
        requests.post(f"{cte_url}/state", json=payload, timeout=2, **_tls_kwargs())
    except Exception as e:
        print(f"Failed to publish state to CTE: {e}")
        return


if __name__ == "__main__":
    # Self-check for the only branching logic in this module. The Environment
    # world's safety override fires only on alarm_armed True, so getting these
    # outcomes right is what makes that override reachable at all.
    assert _resolve_alarm_armed({}, {}) is None
    assert _resolve_alarm_armed({}, {"alarm": "armed"}) is True
    assert _resolve_alarm_armed({}, {"alarm": "off"}) is False
    assert _resolve_alarm_armed({"alarm": 1}, {"alarm": "off"}) is True   # sensor wins
    assert _resolve_alarm_armed({"alarm_armed": False}, {}) is False
    assert _resolve_alarm_armed({}, {"alarm": "banana"}) is None          # unknown, not False
    assert _resolve_alarm_armed({"motion": 1}, {"lamp": "on"}) is None    # no alarm anywhere
    print("publisher alarm resolution: all checks pass")

    # Staleness and occupancy hold. Off by default: behaviour is exactly as before.
    s = build_snapshot({"motion": 0.0, "temperature": 24.0}, {}, {"motion": 0, "temperature": 0}, 90, now=100)
    assert s["occupancy"] is False and s["sensors"] == {"motion": 0.0, "temperature": 24.0}
    # Hold: motion now 0, last motion 10 s ago, hold 300 s -> still occupied; 400 s ago -> not.
    s = build_snapshot({"motion": 0.0}, {}, {"motion": 100}, 90, now=100, hold_s=300)
    assert s["occupancy"] is True
    s = build_snapshot({"motion": 0.0}, {}, {"motion": 500}, 100, now=500, hold_s=300)
    assert s["occupancy"] is False
    # Armed alarm ends the hold: motion 10 s ago, but the resident armed on leaving -> empty.
    s = build_snapshot({"motion": 0.0}, {"alarm": "armed"}, {"motion": 100}, 90, now=100, hold_s=300)
    assert s["occupancy"] is False and s["alarm_armed"] is True
    # Stale: temperature silent for 60 s with a 15 s limit is dropped; motion stale -> occupancy unknown.
    s = build_snapshot({"motion": 1.0, "temperature": 24.0}, {}, {"motion": 40, "temperature": 40}, 40,
                       now=100, stale_s=15)
    assert s["sensors"] == {} and s["occupancy"] is None
    print("publisher staleness and occupancy hold: all checks pass")
