"""Timelines of the lab day for the paper: what the board read, what the twin concluded, what the engine decided.

Replays the recorded engine inputs exactly as eval_env.py does (same engine, same twin settings) and
writes, for a labelled window, three CSVs in seconds from the window's start:
  <name>_board.csv      t, motion, light_level, humidity, temperature   (the board's raw readings)
  <name>_twin.csv       t, occupancy, alarm, sensors_present             (the snapshots the engine judged)
  <name>_decisions.csv  t, code, environment                             (code 0 ALLOW, 1 STEP_UP, 2 REVOKE)
plus <name>_steps.csv (start, end, label) for the labelled steps inside the window.

    python experiments/paper_timeline.py <engine log> <sessions dir> <readings.jsonl> <out dir> --lock <id>
"""
import argparse, csv, glob, json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from eval_env import TwinSettings, load_sessions, replay  # noqa: E402

CODE = {"ALLOW": 0, "STEP_UP": 1, "REVOKE": 2}
WINDOWS = {  # name: (first session folder suffix, last session folder suffix)
    "unlock_away": ("S04_E1", "A01_E1"),
    "tamper": ("A06_E1", "A06_E1"),
}


def session(root, suffix):
    d = next(p for p in sorted(glob.glob(os.path.join(root, "*"))) if p.endswith(suffix))
    return json.load(open(os.path.join(d, "meta.json")))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("engine_log"); ap.add_argument("sessions"); ap.add_argument("readings"); ap.add_argument("out")
    ap.add_argument("--lock", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    twin = TwinSettings(a.readings, 15, 300)
    decisions = replay(a.engine_log, a.lock, twin)
    steps, _ = load_sessions(a.sessions)
    board = [json.loads(l) for l in open(a.readings)]
    snaps = []
    tw = TwinSettings(a.readings, 15, 300)
    for line in open(a.engine_log):
        r = json.loads(line)
        if r["kind"] == "state":
            snaps.append((r["rec_ts"], tw.apply(r["data"], r["rec_ts"] / 1000)))
    for name, (first, last) in WINDOWS.items():
        t0, t1 = session(a.sessions, first)["start_ms"], session(a.sessions, last)["end_ms"]
        s = lambda ms: round((ms - t0) / 1000, 1)
        with open(f"{a.out}/{name}_board.csv", "w", newline="") as f:
            w = csv.writer(f); w.writerow(["t", "motion", "light_level", "humidity", "temperature"])
            for r in board:
                if t0 <= r["host_ts"] <= t1:
                    d = r["data"]
                    w.writerow([s(r["host_ts"]), int(d.get("motion", 0) > 0), d.get("light_level"), d.get("humidity"), d.get("temperature")])
        with open(f"{a.out}/{name}_twin.csv", "w", newline="") as f:
            w = csv.writer(f); w.writerow(["t", "occupancy", "alarm", "sensors_present"])
            for ms, d in snaps:
                if t0 <= ms <= t1:
                    occ = d["occupancy"]
                    w.writerow([s(ms), "" if occ is None else int(occ), int(bool(d["alarm_armed"])), len(d["sensors"])])
        with open(f"{a.out}/{name}_decisions.csv", "w", newline="") as f:
            w = csv.writer(f); w.writerow(["t", "code", "environment"])
            for d in decisions:
                if t0 <= d["rec_ms"] <= t1:
                    w.writerow([s(d["rec_ms"]), CODE[d["decision"]], round(d["evidence"]["environment"], 3)])
        with open(f"{a.out}/{name}_steps.csv", "w", newline="") as f:
            w = csv.writer(f); w.writerow(["start", "end", "label", "expect"])
            for st in steps:
                if t0 <= st["start_ms"] and st["end_ms"] <= t1 and st["step"] != "setup":
                    w.writerow([s(st["start_ms"]), s(st["end_ms"]), st["step"], st["expect"]])
        print(name, "window", round((t1 - t0) / 1000), "s")


if __name__ == "__main__":
    main()
