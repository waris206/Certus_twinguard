"""Authenticated sensor readings (backend/sensor_auth.py): what a forger with access to the broker or
the twin's /sensor can and cannot do once the bridge signs."""

from __future__ import annotations

import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend.sensor_auth import Signer, Verifier  # noqa: E402

KEY = bytes.fromhex("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")
NOW = 1_800_000_000.0


def reading(kind="motion", value=0.0, at=NOW):
    return {"type": kind, "value": value,
            "timestamp": datetime.fromtimestamp(at, timezone.utc).isoformat(timespec="milliseconds")}


def test_a_signed_reading_is_accepted():
    v = Verifier(KEY)
    assert v.check(Signer(KEY, "esp32-1").sign(reading()), now=NOW) is None


def test_an_unsigned_reading_is_dropped():
    """Publishing {"type":"motion","value":1} on home/sensor/data no longer says someone is home."""
    assert Verifier(KEY).check(reading(value=1.0), now=NOW) == "unsigned"


def test_a_changed_value_breaks_the_mac():
    signed = Signer(KEY, "esp32-1").sign(reading(value=0.0))
    assert Verifier(KEY).check({**signed, "value": 1.0}, now=NOW) == "bad_mac"


def test_a_reading_signed_with_another_key_is_dropped():
    other = bytes(32)
    assert Verifier(KEY).check(Signer(other, "esp32-1").sign(reading()), now=NOW) == "bad_mac"


def test_a_replayed_reading_is_dropped():
    v = Verifier(KEY)
    signed = Signer(KEY, "esp32-1").sign(reading(value=1.0))
    assert v.check(signed, now=NOW) is None
    assert v.check(signed, now=NOW) == "replay"
    assert v.stats()["rejected"] == {"replay": 1}


def test_an_old_reading_is_dropped_even_after_a_restart():
    """A twin restart empties the counters; the age limit still stops a recorded reading."""
    signed = Signer(KEY, "esp32-1").sign(reading(at=NOW - 600))
    assert Verifier(KEY, max_age_s=60).check(signed, now=NOW) == "stale"
    assert Verifier(KEY, max_age_s=0).check(signed, now=NOW) is None   # 0: replaying a recorded session


def test_the_counter_keeps_increasing_across_a_bridge_restart():
    first = Signer(KEY, "esp32-1").sign(reading())
    time.sleep(0.05)   # a restart takes far longer than one tick of the clock (about 16 ms on Windows)
    second = Signer(KEY, "esp32-1").sign(reading())   # a new bridge process
    v = Verifier(KEY)
    assert v.check(first, now=NOW) is None and v.check(second, now=NOW) is None


def test_json_round_trip_and_integer_values_still_verify():
    """The MQTT path parses JSON and the HTTP path goes through pydantic (1 becomes 1.0)."""
    signed = Signer(KEY, "esp32-1").sign(reading(kind="contact", value=1))
    wire = json.loads(json.dumps(signed))
    wire["value"] = float(wire["value"])
    assert Verifier(KEY).check(wire, now=NOW) is None


def test_without_a_key_nothing_is_checked_but_shape_is():
    v = Verifier(None)
    assert v.check(reading(value=1.0), now=NOW) is None
    assert v.check({"type": "motion"}, now=NOW) == "malformed"
