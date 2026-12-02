"""Sensor bridge: the ESP32 sensor node over USB serial -> digital twin, and a recorded dataset.

The ESP32 firmware (digital-twin/esp32/) prints one human-readable line every 2 s at 115200 baud,
  "LED:1 Light:3439 Door:1 Flame:0 Gas:0 PIR:1 T:22.5C H:48%",
which is read as it is: the firmware does not change. The older lab sketch's longer line
("light:  1   Photoresistor  2380 ... PIR State  Motion") is read too. Other lines (boot messages) are logged and
skipped. The firmware sends no counter or clock, so the laptop's receipt time is the time of each
reading, and a gap of more than GAP_MS between readings is counted as missing data.

Ways to reach the twin:
  --sink mqtt    publish each reading to MQTT home/sensor/data (the Pi, where mosquitto runs
                 next to the twin). This is what the bridge always did.
  --sink stdout  write each MQTT message as one JSON line on stdout, for a pipe into the broker
                 (docs/RUN.md, step 6: ... | docker compose exec -T backend mosquitto_pub -l). All other output
                 goes to stderr. Used on the laptop, where the client's tunnel routes the home's
                 addresses, the broker's included.
  --sink http    POST each reading to the twin's /api/sensor.

--auth-mode ascon: the board seals each line itself (firmware/esp32_ascon_sensors, Ascon-AEAD128), and the
bridge forwards the sealed lines unread to MQTT home/sensor/ascon, where the twin verifies them
(backend/ascon_auth.py); the board's '#' diagnostic lines are printed, not forwarded. The default,
--auth-mode hmac, parses the plain lines and signs each reading here (backend/sensor_auth.py).

With --record DIR every received line is also written, with the host's clock, to a session
folder, together with the labels you type while it runs. See README.md.

Examples
  Laptop (WSL):     python.exe sensor_bridge.py --port COM7 --sink stdout --record ../experiments/data --participant P01 --scenario S01
                    (the bridge in Windows Python, piped into the twin's broker)
  Pi:               python sensor_bridge.py --port /dev/ttyUSB0 --sink mqtt

While recording, type a line and press Enter to add a label at that instant:
  start <label>   e.g. start walk_in        end <label>   e.g. end walk_in
  note <text>     free text                 quit          stop and write the summary
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import queue
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import serial  # pyserial

from backend.sensor_line import parse_line, readings_to_forward

# The firmware prints every 2 s; a longer silence than this is counted as missing data.
GAP_MS = 4500


def utc_now() -> tuple[int, str]:
    ns = time.time_ns()
    return ns // 1_000_000, datetime.fromtimestamp(ns / 1e9, timezone.utc).isoformat(timespec="milliseconds")



class Recorder:
    """One session folder: session.json, readings.jsonl, labels.jsonl, bridge.log."""

    def __init__(self, root: Path, meta: dict):
        start_ms, start_iso = utc_now()
        self.session_id = f"{datetime.now():%Y%m%d-%H%M%S}_{meta['participant']}_{meta['environment']}_{meta['scenario']}"
        self.dir = root / self.session_id
        self.dir.mkdir(parents=True, exist_ok=False)
        self.meta = {**meta, "session_id": self.session_id, "start_utc": start_iso, "start_ms": start_ms,
                     "host": platform.node(),
                     "clock": "host wall clock, UTC; all host_ts fields share it"}
        self.readings = open(self.dir / "readings.jsonl", "a", encoding="utf-8")
        self.labels = open(self.dir / "labels.jsonl", "a", encoding="utf-8")
        self.log = open(self.dir / "bridge.log", "a", encoding="utf-8")
        self.count = self.bad = self.gaps = 0
        self.last_ms = None
        self._write_meta()

    def _write_meta(self):
        (self.dir / "session.json").write_text(json.dumps(self.meta, indent=2), encoding="utf-8")

    def reading(self, host_ms: int, mono_ms: int, raw: str, data: dict | None, error: str | None):
        rec = {"host_ts": host_ms, "host_mono_ms": mono_ms, "session_id": self.session_id, "raw": raw}
        if data is not None:
            rec["data"] = data
            if self.last_ms is not None and host_ms - self.last_ms > GAP_MS:
                self.gaps += 1
                rec["gap_ms"] = host_ms - self.last_ms
            self.last_ms = host_ms
            self.count += 1
        if error:
            rec["error"] = error
            self.bad += 1
        self.readings.write(json.dumps(rec) + "\n")
        self.readings.flush()

    def label(self, kind: str, value: str):
        host_ms, iso = utc_now()
        rec = {"host_ts": host_ms, "utc": iso, "session_id": self.session_id, "kind": kind, "label": value,
               "participant": self.meta["participant"], "scenario": self.meta["scenario"]}
        self.labels.write(json.dumps(rec) + "\n")
        self.labels.flush()
        print(f"  label {kind} {value} at {iso}")

    def note(self, text: str):
        self.log.write(f"{utc_now()[1]} {text}\n")
        self.log.flush()

    def close(self):
        end_ms, end_iso = utc_now()
        self.meta.update(end_utc=end_iso, end_ms=end_ms, duration_s=round((end_ms - self.meta["start_ms"]) / 1000, 1),
                         messages=self.count, broken_lines=self.bad, gaps_over_2_5s=self.gaps)
        self._write_meta()
        for f in (self.readings, self.labels, self.log):
            f.close()
        print(f"Session {self.session_id}: {self.count} readings, {self.gaps} gaps, {self.bad} broken lines.")


class HttpSink:
    def __init__(self, twin_url: str):
        self.url = twin_url.rstrip("/") + "/api/sensor"
        self.failures = 0

    def send(self, readings: dict[str, float], iso: str):
        for key, value in readings.items():
            body = json.dumps(message(key, value, iso)).encode()
            req = urllib.request.Request(self.url, data=body, headers={"Content-Type": "application/json"})
            try:
                urllib.request.urlopen(req, timeout=2).read()
            except Exception as e:  # keep recording even if the twin is down
                self.failures += 1
                if self.failures in (1, 10, 100) or self.failures % 1000 == 0:
                    print(f"  twin not reachable at {self.url} ({e}); still recording ({self.failures} failures)")


# With SENSOR_HMAC_KEY set every reading is signed (backend/sensor_auth.py), and a twin holding the
# same key drops anything that is not: a reading on the broker or the twin's /sensor that this
# bridge did not produce never reaches the twin's state.
SIGNER = None


def message(key: str, value: float, iso: str) -> dict:
    reading = {"type": key, "value": value, "timestamp": iso}
    return SIGNER.sign(reading) if SIGNER is not None else reading


class MqttSink:
    TOPIC = "home/sensor/data"

    def __init__(self, host: str, port: int):
        import paho.mqtt.client as mqtt
        self.client = mqtt.Client()
        # the bridge's own broker account, the only one the ACL lets publish sensor data
        if os.environ.get("MQTT_USERNAME"):
            self.client.username_pw_set(os.environ["MQTT_USERNAME"], os.environ.get("MQTT_PASSWORD"))
        self.client.connect(host, port, 60)
        self.client.loop_start()

    def send(self, readings: dict[str, float], iso: str):
        for key, value in readings.items():
            self.client.publish(self.TOPIC, json.dumps(message(key, value, iso)))

    def send_sealed(self, line: str):
        self.client.publish("home/sensor/ascon", line)


class StdoutSink:
    """The same messages as MqttSink, one JSON line each, for `mosquitto_pub -l` to publish."""

    def __init__(self, out):
        self.out = out

    def send(self, readings: dict[str, float], iso: str):
        for key, value in readings.items():
            self.out.write(json.dumps(message(key, value, iso)) + "\n")
        self.out.flush()

    def send_sealed(self, line: str):   # piped into: mosquitto_pub -l -t home/sensor/ascon
        self.out.write(line + "\n")
        self.out.flush()


def code_version() -> str:
    """The repository commit this session ran on, so results can be tied to exact code."""
    import subprocess
    try:
        here = Path(__file__).resolve().parent
        rev = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=here, capture_output=True, text=True, timeout=5)
        dirty = subprocess.run(["git", "status", "--porcelain"], cwd=here, capture_output=True, text=True, timeout=5)
        return rev.stdout.strip() + ("+uncommitted" if dirty.stdout.strip() else "") if rev.returncode == 0 else "unknown"
    except Exception:
        return "unknown"


def open_port(port: str, baud: int):
    """Opens a serial port, or a pyserial URL such as socket://127.0.0.1:7777 for testing."""
    while True:
        try:
            # DTR/RTS low before opening: on ESP32 boards they drive EN and GPIO0, and the default
            # (asserted) holds the board in reset, so no reading would ever arrive.
            s = serial.serial_for_url(port, baudrate=baud, timeout=1, do_not_open=True)
            s.dtr = s.rts = False
            s.open()
            return s
        except Exception as e:
            print(f"Cannot open {port} ({e}); retrying in 3 s. Is the board plugged in, and is the "
                  f"Arduino IDE serial monitor (used to flash the ESP32) closed?")
            time.sleep(3)


def read_commands(q: queue.Queue):
    # No stdin (a service, nohup, a closed pipe) is not "quit": the bridge keeps running.
    for line in sys.stdin:
        q.put(line.strip())


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--port", default=os.getenv("SERIAL_PORT", "/dev/ttyUSB0"), help="COM5, /dev/ttyUSB0, ...")
    p.add_argument("--baud", type=int, default=int(os.getenv("BAUD_RATE", "115200")),
                   help="the ESP32 firmware uses 115200")
    p.add_argument("--sink", choices=["mqtt", "stdout", "http", "none"], default=os.getenv("BRIDGE_SINK", "mqtt"))
    p.add_argument("--mqtt-host", default="localhost")
    p.add_argument("--mqtt-port", type=int, default=1883)
    p.add_argument("--twin", default=os.getenv("TWIN_URL", "http://localhost:8000"), help="for --sink http")
    p.add_argument("--record", type=Path, help="folder to create the session folder in")
    p.add_argument("--participant", default="P00", help="pseudonymous id, e.g. P01. Never a name.")
    p.add_argument("--environment", default="E0", help="environment id from the experiment sheet, e.g. E1")
    p.add_argument("--scenario", default="FREE", help="scenario id from the experiment sheet, e.g. S03")
    p.add_argument("--operator", default="", help="who ran the session (pseudonymous id)")
    p.add_argument("--notes", default="", help="conditions: lighting, window, fan, people present ...")
    p.add_argument("--quiet", action="store_true", help="do not print every message")
    p.add_argument("--auth-mode", choices=["hmac", "ascon"], default="hmac",
                   help="hmac: sign each reading here; ascon: forward the board's sealed lines unread")
    args = p.parse_args(argv)
    if args.auth_mode == "ascon" and args.sink not in ("mqtt", "stdout"):
        p.error("--auth-mode ascon needs --sink mqtt or --sink stdout")

    data_out = sys.stdout
    if args.sink == "stdout":
        sys.stdout = sys.stderr   # stdout carries only the messages; everything printed goes to stderr
    global SIGNER
    from backend.sensor_auth import Signer
    SIGNER = Signer.from_env()
    if args.auth_mode == "ascon":
        print("Readings are sealed on the board (Ascon-AEAD128) and forwarded unread; the twin verifies them")
    else:
        print(f"Readings are {'signed as ' + SIGNER.board if SIGNER else 'NOT signed (SENSOR_HMAC_KEY unset)'}")
    sink = {"mqtt": lambda: MqttSink(args.mqtt_host, args.mqtt_port),
            "stdout": lambda: StdoutSink(data_out),
            "http": lambda: HttpSink(args.twin),
            "none": lambda: None}[args.sink]()
    rec = None
    if args.record:
        rec = Recorder(args.record, {"participant": args.participant, "environment": args.environment,
                                     "scenario": args.scenario, "operator": args.operator, "notes": args.notes,
                                     "port": args.port, "baud": args.baud, "sink": args.sink,
                                     "code_version": code_version(),
                                     })
        print(f"Recording to {rec.dir}")
        print("Type: start <label> | end <label> | note <text> | quit")

    cmds: queue.Queue = queue.Queue()
    threading.Thread(target=read_commands, args=(cmds,), daemon=True).start()

    ser = open_port(args.port, args.baud)
    print(f"Bridge running: {args.port} @ {args.baud} -> {args.sink}")
    try:
        while True:
            while not cmds.empty():
                cmd = cmds.get()
                if cmd == "quit":
                    raise KeyboardInterrupt
                if rec and cmd:
                    kind, _, value = cmd.partition(" ")
                    if kind in ("start", "end", "note"):
                        rec.label(kind, value.strip())
                    else:
                        print("  use: start <label> | end <label> | note <text> | quit")
            try:
                raw_bytes = ser.readline()
            except serial.SerialException as e:
                print(f"Serial lost ({e}); reconnecting")
                if rec:
                    rec.note(f"serial lost: {e}")
                try:
                    ser.close()   # Windows refuses to reopen a port this process still holds
                except Exception:
                    pass
                ser = open_port(args.port, args.baud)
                continue
            if not raw_bytes:
                continue
            host_ms, iso = utc_now()
            mono_ms = time.monotonic_ns() // 1_000_000
            line = raw_bytes.decode("utf-8", errors="replace").strip()
            if args.auth_mode == "ascon":
                if line.startswith("ASCON1 "):
                    sink.send_sealed(line)
                    if not args.quiet:
                        print(f"{iso} sealed line forwarded ({len(line)} characters)")
                elif line.startswith("#") and not args.quiet:
                    print(f"board {line}")
                continue
            try:
                data = parse_line(line)
            except ValueError as e:
                if rec:
                    rec.reading(host_ms, mono_ms, line, None, f"broken reading line: {e}")
                continue
            if data is None:  # ESP32 boot messages and anything else that is not a reading
                if rec and line:
                    rec.note(f"board: {line}")
                continue
            if rec:
                rec.reading(host_ms, mono_ms, line, data, None)
            readings = readings_to_forward(data)
            if sink:
                sink.send(readings, iso)
            if not args.quiet:
                print(f"{iso} {readings}")
    except KeyboardInterrupt:
        pass
    finally:
        if rec:
            rec.close()


if __name__ == "__main__":
    main()
