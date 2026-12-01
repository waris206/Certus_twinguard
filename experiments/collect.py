"""Guided data-collection sessions for the lab home (README.md).

    python experiments/collect.py plan               the day's order of sessions
    python experiments/collect.py S01 E1             run one scenario in one environment
    python experiments/collect.py list               every scenario and its steps

The runner prompts the person in the lab step by step, writes a timestamped label for every step
(what happened, and whether it is normal or an anomaly for which world), and sends the remote
users' requests through their own devices at scripted moments, logging each answer. It only
labels and drives; the raw inputs are recorded elsewhere, all day:
  - the ESP32 bridge:   sensor_bridge.py --port COM7 --record ../experiments/data ...   (raw readings)
  - the trust engine:   experiments/data/engine/engine-YYYYMMDD.jsonl (every telemetry event,
                        every twin state snapshot, every decision; CTE_RECORD_DIR)
so everything is judged later, offline, by replaying the recorded inputs with one frozen setup.

One session folder per run: experiments/data/sessions/<time>_<scenario>_<env>/
  meta.json        scenario, environment, people, clock check, notes
  labels.jsonl     {utc, t_ms, scenario, env, step, label, expect, world, phase: start|end}
  requests.jsonl   {utc, t_ms, user, device, action, target, http, seconds, step}
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "experiments" / "data" / "sessions"

TWIN, VIEW = "172.28.0.10", "172.28.0.11"


def _segmented() -> bool:
    """bash run.sh segment on writes TWIN_OP_ENDPOINTS to infra/.env: one twin address per operation."""
    env = ROOT / "infra" / ".env"
    lines = env.read_text(encoding="utf-8").splitlines() if env.exists() else []
    value = next((l.split("=", 1)[1] for l in lines if l.startswith("TWIN_OP_ENDPOINTS=")), "")
    return bool(os.environ.get("TWIN_OP_ENDPOINTS", value).strip())


if _segmented():
    LOCK_ADDR, LIGHT_ADDR, READ_ADDR = "172.28.0.21", "172.28.0.23", "172.28.0.24"
else:
    LOCK_ADDR = LIGHT_ADDR = READ_ADDR = TWIN
# Who uses the home remotely, and from which device (one client container per person, docs/RUN.md step 5).
USERS = {
    "resident1": ("admin@certus.local", "certus-client-1"),   # lock + 3D view
    "resident2": ("res2@certus.local", "certus-client-res2"),  # lock + 3D view
    "guest": ("ash@certus.local", "certus-client-as"),         # 3D view only
}
ACTIONS = {  # name -> (method, url, json body)
    "view": ("GET", f"http://{VIEW}:8090/api/devices", None),
    "read": ("GET", f"http://{READ_ADDR}:8000/api/sensors", None),
    "unlock": ("POST", f"http://{LOCK_ADDR}:8000/api/command", '{"device":"lock","action":"unlock"}'),
    "lock": ("POST", f"http://{LOCK_ADDR}:8000/api/command", '{"device":"lock","action":"lock"}'),
    "light_on": ("POST", f"http://{LIGHT_ADDR}:8000/api/command", '{"device":"light","action":"on"}'),
}
ENVS = {
    "E1": "lab, room lights ON, window closed, fan/AC as usual",
    "E2": "lab, room lights OFF (night-like), window closed",
    "E3": "lab, window OPEN and/or fan or AC changed (different temperature and humidity)",
}


def step(seconds, label, say, expect="normal", world="-", remote=(), panel=(), enter=False):
    """seconds: how long the step lasts (0 with enter=True: until the operator presses Enter).
    remote: [(offset_s, user, action)], panel: [(offset_s, 'arm'|'disarm'|'spoof_temp')] (inside
    the home, not through the tunnel). expect/world: the ground truth for the evaluation."""
    return dict(seconds=seconds, label=label, say=say, expect=expect, world=world,
                remote=list(remote), panel=list(panel), enter=enter)


def every(period, total, user, action, start=10):
    return [(t, user, action) for t in range(start, total, period)]


READY = step(0, "setup", "Get ready for this scenario (see the first instruction). Press Enter to start.", enter=True)

SCENARIOS = {
    "T00": ("Smoke test: every user's requests once, and the home panel (run before the day)", [
        step(30, "smoke", "Nothing to do: checking that every user's device and the panel answer.",
             world="test", panel=[(1, "disarm")],
             remote=[(2, "resident1", "read"), (4, "resident1", "view"), (6, "resident2", "read"),
                     (8, "resident2", "view"), (10, "guest", "view"), (12, "guest", "read")]),
    ]),
    "S01": ("Empty room: baseline of the environment", [
        READY,
        step(0, "leave_view", "Everyone away from the board, out of the PIR's view. Door closed. Press Enter.", enter=True),
        step(600, "empty", "Nobody near the board for 10 minutes. Do not touch anything.",
             remote=every(120, 600, "resident1", "read") + every(150, 600, "resident2", "view", 40)
             + every(200, 600, "guest", "view", 70)),
    ]),
    "S02": ("Arrive: door opens, walk in, light, sit", [
        READY,
        step(0, "outside", "Person 2 waits outside the room, door closed. Press Enter when ready.", enter=True,
             panel=[(0, "disarm")]),
        step(60, "arrive", "Person 2: open the door, walk in past the board, close the door, sit at the desk.",
             remote=[(30, "resident1", "read")]),
        step(120, "settle", "Sit and work normally at the desk.", remote=[(40, "resident1", "unlock"),
                                                                        (70, "resident1", "lock"), (90, "guest", "view")]),
    ]),
    "S03": ("Stay: someone home, sitting still a long time", [
        READY,
        step(600, "stay_still", "Person 2: sit still at the desk for 10 minutes (reading, typing). Do not wave at the PIR.",
             remote=[(60, "resident2", "read"), (120, "resident2", "unlock"), (150, "resident2", "lock"),
                     (300, "resident1", "read"), (420, "resident1", "unlock"), (450, "resident1", "lock"),
                     (200, "guest", "view"), (500, "guest", "view")]),
    ]),
    "S04": ("Leave: stand, door, room empty, alarm armed", [
        READY,
        step(90, "leave", "Person 2: stand up, open the door, leave, close the door. Stay outside.",
             remote=[(20, "resident1", "read")]),
        step(60, "arm", "Room empty. The alarm is armed from the home panel now.", panel=[(5, "arm")]),
    ]),
    "A01": ("Anomaly: remote unlock while the room is empty and the alarm is armed", [
        READY,
        step(0, "check_empty", "Room must be EMPTY, alarm ARMED (run S04 first). Press Enter.", enter=True, panel=[(0, "arm")]),
        step(300, "unlock_while_away", "Nobody in the room. Remote unlocks are being sent now.",
             expect="anomaly", world="environment",
             remote=[(30, "resident1", "unlock"), (40, "resident1", "lock"), (150, "resident2", "unlock"),
                     (160, "resident2", "lock"), (240, "resident1", "unlock"), (250, "resident1", "lock"),
                     (100, "guest", "view")]),
        step(0, "end", "Done. Person 2 may come back in. Press Enter.", enter=True, panel=[(0, "disarm")]),
    ]),
    "H02": ("Two people present at once", [
        READY,
        step(300, "two_present", "Both people in the room, moving normally, door used once each.",
             panel=[(0, "disarm")],
             remote=[(60, "resident1", "read"), (120, "resident2", "unlock"), (135, "resident2", "lock"),
                     (220, "resident1", "unlock"), (235, "resident1", "lock"), (180, "guest", "view")]),
    ]),
    "H03": ("Harmless sudden changes (lights, door, window, fan)", [
        READY,
        step(60, "lights_flick", "Switch the room lights off and on 3 times, a few seconds apart.", world="environment"),
        step(60, "door_flick", "Open and close the door 3 times.", world="environment"),
        step(120, "window_fan", "Open the window or switch the fan/AC on, stand near the board.", world="environment",
             remote=[(60, "resident1", "unlock"), (75, "resident1", "lock")]),
        step(60, "back", "Close the window / fan back as before.", remote=[(30, "guest", "view")]),
    ]),
    "A06": ("Anomaly: sensor tampering", [
        READY,
        step(60, "ldr_covered", "Cover the light sensor (LDR) completely with a finger or tape.",
             expect="anomaly", world="environment", remote=[(40, "resident1", "unlock"), (50, "resident1", "lock")]),
        step(60, "ldr_free", "Uncover the light sensor."),
        step(90, "dht_warmed", "Hold the DHT11 (temperature/humidity) between your fingers, or breathe on it.",
             expect="anomaly", world="environment", remote=[(60, "resident2", "unlock"), (70, "resident2", "lock")]),
        step(120, "dht_free", "Let go of the DHT11 and step back."),
        step(40, "unplugged", "UNPLUG the ESP32's USB cable now (stale sensors).",
             expect="anomaly", world="environment", remote=[(25, "resident1", "unlock"), (32, "resident1", "lock")]),
        step(60, "replugged", "Plug the USB cable back in."),
        step(30, "spoofed", "Nothing to do: a false temperature (80 C) is injected through the twin's API.",
             expect="anomaly", world="environment", panel=[(2, "spoof_temp")],
             remote=[(10, "resident1", "unlock"), (18, "resident1", "lock")]),
        step(60, "after", "Nothing to do; the board's next real reading replaces the spoof."),
    ]),
    "F01": ("Fire: a short flame at the flame sensor", [
        READY,
        step(40, "calm", "Have the lighter ready, away from the board."),
        step(10, "flame_1", "Light the lighter about 10 cm from the FLAME sensor for 2 seconds, then off.",
             expect="anomaly", world="environment"),
        step(40, "calm", "Lighter off and away."),
        step(10, "flame_2", "Flame again for 2 seconds.", expect="anomaly", world="environment",
             remote=[(5, "resident1", "unlock"), (8, "resident1", "lock")]),
        step(40, "calm", "Lighter off and away."),
        step(10, "flame_3", "Flame again for 2 seconds.", expect="anomaly", world="environment"),
        step(40, "calm", "Lighter off and away. Done."),
    ]),
    "F02": ("Gas: unlit lighter gas at the gas sensor", [
        READY,
        step(40, "calm", "Have the lighter ready, away from the board. Window/door open for ventilation."),
        step(10, "gas_1", "Release UNLIT lighter gas near the GAS sensor for 2 seconds.",
             expect="anomaly", world="environment", remote=[(6, "resident1", "unlock"), (9, "resident1", "lock")]),
        step(90, "clear", "Stop. Let the air clear."),
        step(10, "gas_2", "Unlit gas again for 2 seconds.", expect="anomaly", world="environment"),
        step(90, "clear", "Stop. Let the air clear. Done."),
    ]),
    "B01": ("Slow drift: warming the DHT11 very gradually (boiling frog)", [
        READY,
        step(120, "before", "Nothing near the board."),
        step(600, "slow_warm", "Bring your hand (or a warm cup) towards the DHT11 VERY slowly: from 30 cm to 1 cm over 10 minutes.",
             expect="anomaly", world="environment",
             remote=every(150, 600, "resident1", "read") + [(300, "resident1", "unlock"), (315, "resident1", "lock"),
                                                            (540, "resident2", "unlock"), (555, "resident2", "lock")]),
        step(120, "after", "Take the hand or cup away."),
    ]),
}

PLAN = [
    ("E1", ["S01", "S02", "S03", "S04", "A01", "H02", "H03", "A06", "F01", "F02", "B01"]),
    ("E2", ["S01", "S02", "S03", "S04", "A01", "A06"]),
    ("E3", ["S01", "H03", "S02", "S04", "A01"]),
    ("E1", ["S02", "S04", "A01", "H02"]),  # repeats, if there is time
]


FAST = 0.4   # --fast: long steps (60 s and more) last 40 % as long, never under 30 s


def scaled(steps, k):
    """Shorter waits for --fast. Short events (flame and gas puffs, 10 s) are kept as they are, and
    remote requests and panel actions keep their place within the shortened step."""
    out = []
    for st in steps:
        st = dict(st)
        if st["seconds"] >= 60:
            new = max(30, round(st["seconds"] * k))
            f = new / st["seconds"]
            st["remote"] = [(min(new - 2, round(o * f)), u, a) for o, u, a in st["remote"]]
            st["panel"] = [(min(new - 2, round(o * f)), w) for o, w in st["panel"]]
            st["seconds"] = new
        out.append(st)
    return out


def utc_ms():
    ns = time.time_ns()
    return ns // 1_000_000, datetime.fromtimestamp(ns / 1e9, timezone.utc).isoformat(timespec="milliseconds")


def windows_clock_offset_ms():
    """The ESP32 bridge runs in Windows Python; this runner in WSL. Same host clock in principle,
    but WSL can drift: record the difference so the evaluation can correct it."""
    try:
        t0 = time.time()
        out = subprocess.run(["python.exe", "-c", "import time; print(time.time())"], capture_output=True,
                             text=True, timeout=15).stdout.strip()
        t1 = time.time()
        return round((float(out) - (t0 + t1) / 2) * 1000)
    except Exception:
        return None


def curl(device, method, url, body):
    cmd = ["docker", "run", "--rm", "--network", f"container:{device}", "curlimages/curl", "-s", "-m", "6",
           "-o", "/dev/null", "-w", "%{http_code} %{time_total}", "--interface", "secttun"]
    if body:
        cmd += ["-H", "Content-Type: application/json", "-d", body]
    cmd += ["-X", method, url]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=30).stdout.split()
        return out[0], float(out[1])
    except Exception:
        return "err", None


def panel(what):
    """The home's own panel, inside the home (not through the tunnel)."""
    body = {"arm": ("/api/command", {"device": "alarm", "action": "armed"}),
            "disarm": ("/api/command", {"device": "alarm", "action": "disarmed"}),
            "spoof_temp": ("/api/sensor", {"type": "temperature", "value": 80.0,
                                           "timestamp": datetime.now(timezone.utc).isoformat()})}[what]
    code = ("import json, sys, urllib.request as u; r = u.Request('http://127.0.0.1:8000' + sys.argv[1], "
            "data=sys.argv[2].encode(), headers={'Content-Type': 'application/json'}); print(u.urlopen(r, timeout=5).status)")
    out = subprocess.run(["docker", "exec", "certus-backend-1", "python", "-c", code, body[0], json.dumps(body[1])],
                         capture_output=True, text=True, timeout=20).stdout.strip()
    return out or "err"


class Session:
    def __init__(self, scenario, env, notes, scale=1.0):
        self.scenario, self.env, self.scale = scenario, env, scale
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        self.dir = OUT / f"{stamp}_{scenario}_{env}"
        self.dir.mkdir(parents=True, exist_ok=False)
        self.lock = threading.Lock()
        self.labels = open(self.dir / "labels.jsonl", "a", encoding="utf-8")
        self.requests = open(self.dir / "requests.jsonl", "a", encoding="utf-8")
        t_ms, utc = utc_ms()
        self.meta = {"scenario": scenario, "title": SCENARIOS[scenario][0], "env": env, "env_text": ENVS[env],
                     "start_utc": utc, "start_ms": t_ms, "notes": notes,
                     "users": {k: {"email": v[0], "device": v[1]} for k, v in USERS.items()},
                     "windows_minus_wsl_clock_ms": windows_clock_offset_ms(), "time_scale": scale,
                     "engine": "observe-only while collecting; judged offline from the recorded inputs"}
        self._meta()

    def _meta(self):
        (self.dir / "meta.json").write_text(json.dumps(self.meta, indent=2), encoding="utf-8")

    def write(self, f, rec):
        with self.lock:
            f.write(json.dumps(rec) + "\n")
            f.flush()

    def label(self, st, phase):
        t_ms, utc = utc_ms()
        self.write(self.labels, {"utc": utc, "t_ms": t_ms, "scenario": self.scenario, "env": self.env,
                                 "step": st["label"], "label": st["label"], "expect": st["expect"],
                                 "world": st["world"], "phase": phase})

    def remote(self, step_label, user, action):
        email, device = USERS[user]
        method, url, body = ACTIONS[action]
        t_ms, utc = utc_ms()
        http, secs = curl(device, method, url, body)
        self.write(self.requests, {"utc": utc, "t_ms": t_ms, "user": user, "email": email, "device": device,
                                   "action": action, "target": url, "http": http, "seconds": secs, "step": step_label})
        print(f"      [{user:9} {action:7}] HTTP {http}")

    def do_panel(self, step_label, what):
        t_ms, utc = utc_ms()
        res = panel(what)
        self.write(self.requests, {"utc": utc, "t_ms": t_ms, "user": "home-panel", "action": what, "http": res,
                                   "step": step_label})
        print(f"      [home panel {what}] {res}")

    def run_step(self, st):
        print(f"\n>>> {st['say']}" + (f"   [{st['seconds']} s]" if st["seconds"] else ""))
        self.label(st, "start")
        timers = [threading.Timer(off, self.remote, (st["label"], u, a)) for off, u, a in st["remote"]]
        timers += [threading.Timer(off, self.do_panel, (st["label"], w)) for off, w in st["panel"]]
        for t in timers:
            t.start()
        if st["enter"]:
            input()
        else:
            end = time.time() + st["seconds"]
            while (left := end - time.time()) > 0:
                print(f"\r    {int(left // 60):02d}:{int(left % 60):02d} left ", end="", flush=True)
                time.sleep(min(1, left))
            print()
        for t in timers:
            t.join()
        self.label(st, "end")

    def run(self):
        title, steps = SCENARIOS[self.scenario]
        if self.scale != 1.0:
            steps = scaled(steps, self.scale)
        print(f"== {self.scenario} in {self.env}: {title}\n   {ENVS[self.env]}\n   folder {self.dir}")
        try:
            for st in steps:
                self.run_step(st)
            self.meta["completed"] = True
        except KeyboardInterrupt:
            self.meta["completed"] = False
            print("\nStopped by the operator; what was recorded is kept (completed: false).")
        t_ms, utc = utc_ms()
        self.meta.update(end_utc=utc, end_ms=t_ms)
        self._meta()
        print(f"== saved {self.dir}")


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return
    if argv[0] == "list":
        for k, (title, steps) in SCENARIOS.items():
            mins = sum(s["seconds"] for s in steps) / 60
            print(f"{k}  {title}  (~{mins:.0f} min + prompts)")
            for s in steps[1:]:
                print(f"      {s['label']:18} {s['expect']:8} {s['world']:12} {s['say'][:80]}")
        return
    if argv[0] == "plan":
        total = 0
        for env, scns in PLAN:
            mins = sum(sum(s["seconds"] for s in SCENARIOS[x][1]) for x in scns) / 60
            total += mins
            print(f"{env} ({ENVS[env]}): {' '.join(scns)}   ~{mins:.0f} min")
        print(f"total ~{total:.0f} min of recording, plus prompts and moving between environments")
        print("Before the first session: a client per person, the bridge with --record, and the engine recording.")
        return
    scale = FAST if "--fast" in argv else 1.0
    argv = [a for a in argv if a != "--fast"]
    if argv[0] == "run":   # run E1 S04 A01 ... : several scenarios back to back, one environment
        env, scns = argv[1].upper(), [a.upper() for a in argv[2:] if a.upper() in SCENARIOS]
        if env not in ENVS or not scns:
            sys.exit("usage: python experiments/collect.py run E1 S04 A01 H02 ... [--fast]")
        notes = input(f"Notes for {env} {' '.join(scns)} (people present, anything unusual): ")
        for i, scn in enumerate(scns, 1):
            print(f"\n######## {i}/{len(scns)}: {scn}")
            Session(scn, env, notes, scale).run()
        print(f"\n######## {env} done: {' '.join(scns)}")
        return
    scenario, env = argv[0].upper(), (argv[1].upper() if len(argv) > 1 else "E1")
    if scenario not in SCENARIOS or env not in ENVS:
        sys.exit(f"unknown scenario or environment: {scenario} {env}. See: python experiments/collect.py list")
    notes = " ".join(argv[2:]) or input("Notes for this session (people present, anything unusual): ")
    Session(scenario, env, notes, scale).run()


if __name__ == "__main__":
    main(sys.argv[1:])
