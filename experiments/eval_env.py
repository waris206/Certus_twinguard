"""Lab sessions, judged offline: replay the engine's recorded inputs, score each labelled step.

The live engine ran observe-only and recorded every input it received (twin state snapshots,
gateway telemetry). This replays them in order through the SAME four worlds the service builds
(cte/service.py build_engine, default settings), fresh from the start of the recording, and
reads every decision against the session labels (experiments/collect.py):

  per step       the remote requests sent in it, the decisions their events got, the lowest
                 evidence per world, and whether the step was expected normal or an anomaly
  per scenario   detected anomalies, false alarms on normal steps, time to first flag

    python eval_env.py <engine-YYYYMMDD.jsonl> <sessions dir> <report.json> --lock <resource id>
(run in the engine's image, like eval_device.py)
"""
import argparse, glob, json, os, sys
from collections import defaultdict

sys.path.insert(0, "/app")
from cte.contracts import DeviceStateSnapshot, TelemetryEvent
from cte.engine import CTEngine
from cte.event_tuple import UniversalEventTuple
from cte.evidence.behavior import BehaviorEvidence
from cte.evidence.device import DeviceEvidence
from cte.evidence.environment import CATEGORICAL_MIN_OBS, EnvironmentEvidence
from cte.evidence.identity import IdentityEvidence


class ReplayFeed:
    """Latest twin snapshot, fresh for max_age_s of RECORDED time (the live feed uses the wall clock)."""

    def __init__(self, max_age_s=30):
        self.max_age_s, self.snap, self.now = max_age_s, None, 0

    def current(self):
        if self.snap is None or self.now - self.snap.ts > self.max_age_s:
            return None
        return self.snap


def load_sessions(root):
    steps, reqs = [], []
    for d in sorted(glob.glob(os.path.join(root, "*"))):
        meta_p = os.path.join(d, "meta.json")
        if not os.path.exists(meta_p):
            continue
        meta = json.load(open(meta_p))
        opened = {}
        for l in open(os.path.join(d, "labels.jsonl")):
            r = json.loads(l)
            key = (r["step"], r["phase"])
            if r["phase"] == "start":
                opened[r["step"]] = r
            elif r["step"] in opened:
                s = opened.pop(r["step"])
                steps.append({"session": os.path.basename(d), "scenario": r["scenario"], "env": r["env"],
                              "step": r["step"], "expect": r["expect"], "world": r["world"],
                              "start_ms": s["t_ms"], "end_ms": r["t_ms"], "completed": meta.get("completed")})
        for l in open(os.path.join(d, "requests.jsonl")):
            r = json.loads(l)
            r["session"] = os.path.basename(d)
            reqs.append(r)
    return steps, reqs


class TwinSettings:
    """Re-apply the twin's SENSOR_STALE_S and OCCUPANCY_HOLD_S to recorded snapshots, with the twin's
    own code (digital-twin/backend/backend/cte/publisher.py build_snapshot). The lab day ran with both
    off, so the recorded snapshots carry the last values through an unplugged USB and the instant PIR
    reading as occupancy. A sensor counts as seen when the board's raw recording has a line for it."""

    def __init__(self, readings_path, stale_s, hold_s):
        here = os.path.dirname(os.path.abspath(__file__))
        sys.path.insert(0, os.path.join(here, "..", "digital-twin", "backend"))
        from backend.cte.publisher import build_snapshot
        self.build, self.stale_s, self.hold_s = build_snapshot, stale_s, hold_s
        self.board = []   # (seconds, sensor names, motion on)
        for l in open(readings_path):
            r = json.loads(l)
            self.board.append((r["host_ts"] / 1000, set(r["data"]), float(r["data"].get("motion", 0)) > 0))
        self.i, self.seen, self.last_motion = 0, {}, None

    def apply(self, data, now):
        while self.i < len(self.board) and self.board[self.i][0] <= now:
            t, names, motion = self.board[self.i]
            self.seen.update({k: t for k in names})
            if motion:
                self.last_motion = t
            self.i += 1
        alarm = {"alarm": data["alarm_armed"]} if data.get("alarm_armed") is not None else None
        snap = self.build(data["sensors"], alarm, self.seen, self.last_motion, now=now,
                          stale_s=self.stale_s, hold_s=self.hold_s)
        snap["ts"] = data["ts"]   # build_snapshot stamps the wall clock; keep the recorded time
        return snap


def replay(path, lock, twin=None, adapt="default"):
    feed = ReplayFeed()
    akw = {} if adapt == "default" else {"adapt_after_s": None if adapt == "off" else float(adapt)}
    env = EnvironmentEvidence(feed.current, min_obs=CATEGORICAL_MIN_OBS, unlock_resources={lock}, **akw)
    engine = CTEngine([IdentityEvidence(), BehaviorEvidence(min_days=7), DeviceEvidence(min_events=60, **akw), env])
    out = []
    for line in open(path):
        r = json.loads(line)
        if r["kind"] == "state":
            data = twin.apply(r["data"], r["rec_ts"] / 1000) if twin else r["data"]
            snap = DeviceStateSnapshot(**data)
            feed.snap, feed.now = snap, snap.ts
            env.observe_state(snap)
        elif r["kind"] == "telemetry":
            for ev in r["data"]["events"]:
                te = TelemetryEvent(**ev)
                feed.now = max(feed.now, te.ts)
                d = engine.process(UniversalEventTuple.from_telemetry(te))
                if d is not None:
                    out.append({"rec_ms": r["rec_ts"], "user": te.user_id, "device": te.sender_device_id,
                                "resource": te.resource_id, "policy": te.policy_status, "decision": d.decision,
                                "t": d.t_score, "worst": d.worst_world, "reason": d.reason,
                                "evidence": d.evidence.model_dump()})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("engine_log"); ap.add_argument("sessions"); ap.add_argument("report")
    ap.add_argument("--lock", required=True, help="the lock's resource id (CTE_UNLOCK_RESOURCES)")
    ap.add_argument("--readings", help="the board's raw readings.jsonl; needed for --stale-s/--hold-s")
    ap.add_argument("--stale-s", type=float, default=0, help="re-apply the twin's SENSOR_STALE_S")
    ap.add_argument("--hold-s", type=float, default=0, help="re-apply the twin's OCCUPANCY_HOLD_S")
    ap.add_argument("--adapt", default="default", help="learning-gate release: default, off, or seconds")
    a = ap.parse_args()
    steps, reqs = load_sessions(a.sessions)
    twin = None
    if a.stale_s or a.hold_s:
        if not a.readings:
            ap.error("--stale-s/--hold-s need --readings")
        twin = TwinSettings(a.readings, a.stale_s, a.hold_s)
    decisions = replay(a.engine_log, a.lock, twin, a.adapt)
    rows = []
    for s in steps:
        ds = [d for d in decisions if s["start_ms"] <= d["rec_ms"] <= s["end_ms"]]
        on_lock = [d for d in ds if d["resource"] == a.lock]
        flagged = [d for d in ds if d["decision"] != "ALLOW"]
        rq = [r for r in reqs if r["session"] == s["session"] and r["step"] == s["step"]]
        lowest = {w: round(min((d["evidence"][w] for d in ds), default=1.0), 3)
                  for w in ("identity", "device", "behavior", "environment")}
        rows.append({**{k: s[k] for k in ("session", "scenario", "env", "step", "expect", "world", "completed")},
                     "requests": [(r["user"], r["action"], r["http"]) for r in rq],
                     "events": len(ds), "events_on_lock": len(on_lock), "flagged_events": len(flagged),
                     "flagged": bool(flagged),
                     "first_flag_s": round((flagged[0]["rec_ms"] - s["start_ms"]) / 1000, 1) if flagged else None,
                     "decisions": sorted({d["decision"] for d in flagged}),
                     "reasons": sorted({d["reason"][:90] for d in flagged})[:4], "lowest_evidence": lowest})
    judged = [r for r in rows if r["events"]]
    anomalies = [r for r in judged if r["expect"] == "anomaly"]
    normals = [r for r in judged if r["expect"] == "normal"]
    by_scn = defaultdict(lambda: {"anomaly_steps": 0, "detected": 0, "normal_steps": 0, "false_alarms": 0})
    for r in judged:
        k = f"{r['scenario']}/{r['env']}"
        if r["expect"] == "anomaly":
            by_scn[k]["anomaly_steps"] += 1; by_scn[k]["detected"] += r["flagged"]
        else:
            by_scn[k]["normal_steps"] += 1; by_scn[k]["false_alarms"] += r["flagged"]
    report = {"engine_log": a.engine_log, "lock": a.lock, "decisions_replayed": len(decisions),
              "settings": {"stale_s": a.stale_s, "hold_s": a.hold_s, "adapt": a.adapt},
              "steps_total": len(rows), "steps_with_events": len(judged),
              "anomaly_steps": len(anomalies), "anomalies_detected": sum(r["flagged"] for r in anomalies),
              "normal_steps": len(normals), "normal_steps_flagged": sum(r["flagged"] for r in normals),
              "by_scenario": by_scn, "steps": rows}
    json.dump(report, open(a.report, "w"), indent=2)
    print(f"replayed {len(decisions)} decisions; {len(judged)} labelled steps had requests")
    print(f"anomaly steps detected: {report['anomalies_detected']}/{len(anomalies)}   "
          f"normal steps flagged: {report['normal_steps_flagged']}/{len(normals)}")
    for r in judged:
        mark = "FLAG" if r["flagged"] else "ok  "
        print(f"  {r['scenario']}/{r['env']} {r['step']:18} expect={r['expect']:7} {mark} "
              f"env={r['lowest_evidence']['environment']:.2f} {(r['reasons'] or [''])[0][:70]}")


if __name__ == "__main__":
    main()
