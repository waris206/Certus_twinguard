"""Authenticated sensor readings, from the sensor bridge to the digital twin.

The twin's readings are an authorisation input: the engine revokes an unlock because the twin says
nobody is home. So a reading must come from the board, not from anyone who can reach the MQTT
broker or the twin's POST /sensor. With SENSOR_HMAC_KEY set (hex, shared by the bridge and the twin
only), the bridge signs every reading and the twin drops any reading that is unsigned, altered,
replayed or old:

    {"type": "motion", "value": 0.0, "timestamp": "...", "board": "esp32-1", "ctr": 1731480000000123,
     "mac": HMAC-SHA256(key, canonical(board, ctr, type, value, timestamp))}

- ctr only ever increases per board (the bridge seeds it from the clock in microseconds, so a bridge
  restart keeps increasing it); a reading whose ctr is not above the last accepted one is a replay.
- timestamp must be within SENSOR_MAX_AGE_S (default 60 s) of the twin's clock, which also bounds a
  replay across a twin restart, when the counters start empty. 0 disables the check, for replaying a
  recorded session.

A dropped reading is not stored, so the sensor goes silent; with SENSOR_STALE_S set the twin then
reports it missing and the engine scores missing sensors as a step-up. A forger can therefore make
a sensor look absent, which demands proof, but cannot make it say "someone is home".

The trust anchor is the bridge's key: the board talks to the bridge over USB. A board that signs its
own readings (firmware change) would move the anchor onto the board; the format is the same.

Without SENSOR_HMAC_KEY nothing is checked, as before, and the twin says so at start.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import sys
import threading
import time
from datetime import datetime

FIELDS = ("type", "value", "timestamp")


def _key_from_env() -> bytes | None:
    raw = (os.environ.get("SENSOR_HMAC_KEY") or "").strip()
    if not raw:
        return None
    key = bytes.fromhex(raw)
    if len(key) < 16:
        raise RuntimeError("SENSOR_HMAC_KEY must be at least 16 bytes (32 hex characters)")
    return key


def canonical(board: str, ctr: int, kind: str, value: float, timestamp: str) -> bytes:
    # value as a float, so 1 and 1.0 (JSON vs pydantic) sign the same way
    return json.dumps([board, int(ctr), kind, float(value), timestamp], separators=(",", ":")).encode()


def mac(key: bytes, board: str, ctr: int, kind: str, value: float, timestamp: str) -> str:
    return hmac.new(key, canonical(board, ctr, kind, value, timestamp), hashlib.sha256).hexdigest()


class Signer:
    """The bridge's side: adds board, ctr and mac to each reading."""

    def __init__(self, key: bytes, board: str):
        self.key, self.board = key, board
        self._ctr = time.time_ns() // 1000
        self._lock = threading.Lock()

    def sign(self, reading: dict) -> dict:
        with self._lock:
            self._ctr = max(self._ctr + 1, time.time_ns() // 1000)
            ctr = self._ctr
        return {**reading, "board": self.board, "ctr": ctr,
                "mac": mac(self.key, self.board, ctr, reading["type"], reading["value"], reading["timestamp"])}

    @classmethod
    def from_env(cls) -> "Signer | None":
        key = _key_from_env()
        return cls(key, os.environ.get("SENSOR_BOARD_ID") or "esp32-1") if key else None


def _age_s(timestamp: str, now: float) -> float | None:
    try:
        return abs(now - datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp())
    except (ValueError, AttributeError):
        return None


class Verifier:
    """The twin's side. check() returns None for a good reading, else why it was dropped."""

    def __init__(self, key: bytes | None, max_age_s: float = 60.0):
        self.key = key
        self.max_age_s = max_age_s
        self.last_ctr: dict[str, int] = {}
        self.accepted = 0
        self.rejected: dict[str, int] = {}
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return self.key is not None

    @classmethod
    def from_env(cls) -> "Verifier":
        return cls(_key_from_env(), float(os.environ.get("SENSOR_MAX_AGE_S", "60") or 60))

    def check(self, reading: dict, now: float | None = None) -> str | None:
        why = self._why(reading, time.time() if now is None else now)
        with self._lock:
            if why is None:
                self.accepted += 1
            else:
                self.rejected[why] = self.rejected.get(why, 0) + 1
        return why

    def _why(self, r: dict, now: float) -> str | None:
        if not all(k in r for k in FIELDS):
            return "malformed"
        if not self.enabled:
            return None
        board, ctr, tag = r.get("board"), r.get("ctr"), r.get("mac")
        if not isinstance(board, str) or not isinstance(ctr, int) or not isinstance(tag, str):
            return "unsigned"
        try:
            expected = mac(self.key, board, ctr, r["type"], r["value"], r["timestamp"])
        except (TypeError, ValueError):
            return "malformed"
        if not hmac.compare_digest(expected, tag):
            return "bad_mac"
        if self.max_age_s > 0:
            age = _age_s(r["timestamp"], now)
            if age is None or age > self.max_age_s:
                return "stale"
        with self._lock:   # check and advance together, so two copies cannot both pass
            if ctr <= self.last_ctr.get(board, -1):
                return "replay"
            self.last_ctr[board] = ctr
        return None

    def stats(self) -> dict:
        with self._lock:
            return {"enabled": self.enabled, "accepted": self.accepted, "rejected": dict(self.rejected),
                    "boards": sorted(self.last_ctr)}


# the twin's one verifier, shared by the MQTT and HTTP paths so a reading replayed from one to the
# other is still a replay
VERIFIER = Verifier.from_env()
if not VERIFIER.enabled:
    print("[sensor-auth] SENSOR_HMAC_KEY is not set: sensor readings are NOT authenticated", file=sys.stderr)


def _main(argv: list[str]) -> int:
    """python -m backend.sensor_auth sign <type> <value>: one reading as the bridge would send it
    (signed when SENSOR_HMAC_KEY is set), for the simulated readings of docs/RUN.md, step 6."""
    if len(argv) != 3 or argv[0] != "sign":
        print("usage: python -m backend.sensor_auth sign <type> <value>")
        return 2
    from datetime import timezone
    signer = Signer.from_env()
    reading = {"type": argv[1], "value": float(argv[2]),
               "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds")}
    print(json.dumps(signer.sign(reading) if signer else reading))
    return 0


def accept(reading: dict) -> dict | None:
    """The reading's type, value and timestamp if it may update the twin, else None (and logged)."""
    why = VERIFIER.check(reading)
    if why is not None:
        print(f"[sensor-auth] dropped a {reading.get('type', '?')} reading: {why}")
        return None
    return {k: reading[k] for k in FIELDS}


if __name__ == "__main__":
    import sys
    raise SystemExit(_main(sys.argv[1:]))
