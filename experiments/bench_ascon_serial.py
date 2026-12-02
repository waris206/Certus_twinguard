"""Ascon-AEAD128 sealed readings, measured on the real board (firmware/esp32_ascon_sensors) and the twin's
verifier (digital-twin/backend/backend/ascon_auth.py):

  on the board   the official test vectors checked at boot, a timing run at boot (1000 encryptions and
                 decryptions of a 60-byte line), and the encryption time of every line it sends
  on the host    the verifier's time per line, the lines and bytes per second over USB serial against the
                 link's capacity, and every captured line changed five ways (a ciphertext bit, a tag bit,
                 its counter, its board id) or sent again: each must be refused

Stop the bridge first (the port is exclusive). The board is reset at the start (unless --no-reset) so its
boot lines are captured.

    python experiments/bench_ascon_serial.py --port COM5 --seconds 60 --out <out.json> [--key HEX]
"""
from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
import time
from pathlib import Path

import serial

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "digital-twin" / "backend"))
from backend.ascon_auth import AsconVerifier  # noqa: E402
from backend.sensor_line import parse_line  # noqa: E402


def env_key() -> str:
    env = ROOT / "infra" / ".env"
    for line in env.read_text().splitlines() if env.exists() else []:
        if line.startswith("SENSOR_ASCON_KEY="):
            return line.split("=", 1)[1].strip()
    return ""


def flip(hexstr: str, i: int) -> str:
    return hexstr[:i] + format(int(hexstr[i], 16) ^ 1, "x") + hexstr[i + 1:]


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--port", required=True)
    p.add_argument("--seconds", type=float, default=60)
    p.add_argument("--out", required=True)
    p.add_argument("--key", default="")
    p.add_argument("--baud", type=int, default=115200)
    p.add_argument("--no-reset", action="store_true")
    a = p.parse_args()
    key = bytes.fromhex(a.key or env_key())

    s = serial.Serial()
    s.port, s.baudrate, s.timeout = a.port, a.baud, 0.5
    s.dtr = False
    s.rts = False
    s.open()
    if not a.no_reset:                       # EN low through RTS, then run (IO0 stays high: normal boot)
        s.rts = True; time.sleep(0.15); s.rts = False
    s.reset_input_buffer()
    kat, bench, enc, frames = None, {}, [], []
    end = time.time() + a.seconds
    while time.time() < end:
        raw = s.readline()
        if not raw:
            continue
        t, line = time.perf_counter(), raw.decode(errors="replace").strip()
        if line.startswith("# kat"):
            kat = line[2:]
        elif line.startswith("# bench"):
            bench = {k: float(v) for k, v in re.findall(r"(\w+)=([\d.]+)", line)}
        elif line.startswith("# enc_us="):
            enc.append(int(re.search(r"enc_us=(\d+)", line).group(1)))
        elif line.startswith("ASCON1 "):
            frames.append((t, line))
    s.close()
    if not frames:
        sys.exit("no sealed lines received: is the Ascon firmware on the board, and the bridge stopped?")

    v = AsconVerifier(key)
    dec_us, opened = [], 0
    for _, line in frames:
        t0 = time.perf_counter(); text = v.open(line); dec_us.append((time.perf_counter() - t0) * 1e6)
        opened += text is not None
    sample = parse_line(v_text) if (v_text := AsconVerifier(key).open(frames[-1][1])) else None

    attacks = {"ciphertext_bit": 0, "tag_bit": 0, "counter_changed": 0, "board_changed": 0, "replayed": 0}
    for _, line in frames:
        head, sealed = line.rsplit(" ", 1)
        parts = head.split()
        bumped = f"{parts[0]} {parts[1]} {parts[2]} {int(parts[3], 16) + 1:08x}"
        changed = {"ciphertext_bit": f"{head} {flip(sealed, 0)}",
                   "tag_bit": f"{head} {flip(sealed, len(sealed) - 1)}",
                   "counter_changed": f"{bumped} {sealed}",
                   "board_changed": line.replace(parts[1], "esp32-99", 1)}
        for name, forged in changed.items():
            attacks[name] += AsconVerifier(key).open(forged) is None
        once = AsconVerifier(key); once.open(line)
        attacks["replayed"] += once.open(line) is None

    n, span = len(frames), frames[-1][0] - frames[0][0]
    sizes = [len(l) + 1 for _, l in frames]
    link_bytes_s = a.baud / 10
    res = {
        "board": {"kat": kat, "boot_timing_run": bench,
                  "enc_us_per_line": {"n": len(enc), "median": statistics.median(enc) if enc else None,
                                      "max": max(enc) if enc else None}},
        "host": {"lines": n, "opened": opened, "verify_us_median": round(statistics.median(dec_us), 1),
                 "verify_us_max": round(max(dec_us), 1)},
        "serial": {"lines_per_s": round((n - 1) / span, 3) if span > 0 else None,
                   "bytes_per_s": round(sum(sizes[1:]) / span, 1) if span > 0 else None,
                   "bytes_per_line": round(statistics.mean(sizes), 1), "link_bytes_per_s": link_bytes_s,
                   "link_lines_per_s_max": round(link_bytes_s / statistics.mean(sizes), 1)},
        "refused": {k: f"{c}/{n}" for k, c in attacks.items()},
        "sample_reading": sample,
    }
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(res, indent=2))
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
