"""The board's reading lines -> sensor readings. Shared by the sensor bridge, which parses the plain
lines, and the digital twin, which parses the lines it has decrypted itself (backend/ascon_auth.py)."""
from __future__ import annotations

import re

# Recorded but not sent: a unit conversion of "temperature", which would give the engine a
# second, perfectly correlated stream to learn.
NOT_FORWARDED = {"temperatureF"}


# The ESP32 firmware prints one human-readable line per second, e.g.
#   light:  1   Photoresistor  2380  Door Sensor  0 Flame Sensor: 0  TEMP  = 24.00 C   Temp 75.20
#   humidity  = 51.00 Smoke Sensor  0     PIR State  Motion
# (all on one line). Each field below is (key sent to the twin, pattern, converter).
_NUM = r"(-?\d+(?:\.\d+)?|nan|NAN|ovf|inf)"
LAB_SKETCH_FIELDS = [
    ("light", r"light:\s*(\d+)", int),
    ("light_level", r"Photoresistor\s+(\d+)", int),
    ("contact", r"Door Sensor\s+(\d+)", int),
    ("flame", r"Flame Sensor:\s*(\d+)", int),
    ("temperature", r"TEMP\s*=\s*" + _NUM, float),
    ("temperatureF", r"C\s+Temp\s+" + _NUM, float),
    ("humidity", r"humidity\s*=\s*" + _NUM, float),
    ("smoke", r"Smoke Sensor\s+(\d+)", int),
    ("motion", r"PIR State\s+(Motion|NO)", lambda s: 1 if s == "Motion" else 0),
]


# The firmware flashed on the board (seen on COM7, 4 Nov 2026), every 2 s:
#   LED:1 Light:3439 Door:1 Flame:0 Gas:0 PIR:1 T:22.5C H:48%
FLASHED_FIELDS = [
    ("light", r"LED:\s*(\d+)", int),
    ("light_level", r"Light:\s*(\d+)", int),
    ("contact", r"Door:\s*(\d+)", int),
    ("flame", r"Flame:\s*(\d+)", int),
    ("smoke", r"Gas:\s*(\d+)", int),
    ("motion", r"PIR:\s*(\d+)", int),
    ("temperature", r"\bT:\s*" + _NUM, float),
    ("humidity", r"\bH:\s*" + _NUM, float),
]
# (anchor words that mark the format, its fields)
FORMATS = [(("LED:", "PIR:"), FLASHED_FIELDS), (("Photoresistor", "PIR State"), LAB_SKETCH_FIELDS)]


def _lab_value(conv, text):
    value = conv(text) if conv is not float else float(text) if text.lower() not in ("nan", "ovf", "inf") else None
    return None if isinstance(value, float) and value != value else value  # nan -> None (failed DHT read)


def parse_line(line: str) -> dict | None:
    """A board line -> dict of readings, or None if it is not a reading at all.

    Raises ValueError when a reading line is cut short or garbled.
    """
    for anchors, fields in FORMATS:
        if all(a in line for a in anchors):
            data = {}
            for key, pattern, conv in fields:
                m = re.search(pattern, line)
                if not m:
                    raise ValueError(f"reading line without {key}")
                data[key] = _lab_value(conv, m.group(1))
            return data
    return None


def readings_to_forward(data: dict) -> dict[str, float]:
    """The sensor values the twin should get: numbers only, no bookkeeping, no nulls."""
    out = {}
    for key, value in data.items():
        if key in NOT_FORWARDED or value is None or isinstance(value, bool):
            continue
        if isinstance(value, (int, float)):
            out[key] = float(value)
    return out
