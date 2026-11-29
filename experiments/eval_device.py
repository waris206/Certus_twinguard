"""Device world on real IoT traffic: the Wi-Fi camera (experiments/extract_camera.py).

Every packet the camera sends is one telemetry event for device "camera-01", with its REAL
timestamp and payload size, so the Device world's rate feature (events per minute, computed from
the timestamps) is exercised on real timing, which N-BaIoT's aggregated features cannot give.

  Learn:   sessions 1 and 2 (normal streaming, ~52 min)
  Normal:  sessions 3 and 4, unseen (false alarms)
  Attacks: injected into a copy of session 3's real traffic from minute 10, one at a time, each on
           its own copy of the trained engine (README.md)
           D1 flood x20 for 60 s        D2 oversized payload x10 for 60 s
           D3 slow drift: payload ramps to x2 over 10 min
           D4 hijack: the stream stops and a 120 B beacon goes out every 2 s for 5 min
           D5 flood sweep x2, x3, x5, x10 for 60 s (smallest change detected)
  Ablation: the same with only the payload feature, and with only the rate feature.

    python experiments/eval_device.py <camera_packets.csv> <report.json>
(run with PYTHONPATH=continuous-trust-engine, see README.md)
"""
import copy, csv, json, sys, time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, "/app")  # the engine image keeps the cte package in /app
from cte.contracts import TelemetryEvent
from cte.engine import CTEngine
from cte.evidence.device import DeviceEvidence
from cte.event_tuple import UniversalEventTuple

DEVICE = "camera-01"
import os
MIN_EVENTS = int(os.environ.get("MIN_EVENTS", "60"))   # the Device world's warm-up (default 60)
# The learning-gate release (device.ADAPT_AFTER_S): unset = the engine's default, "off" = strictly gated.
_ADAPT = os.environ.get("ADAPT_AFTER_S")
ADAPT_KW = {} if _ADAPT is None else {"adapt_after_s": None if _ADAPT == "off" else float(_ADAPT)}
INJECT_AT_S = 600


def load(path):
    sessions = defaultdict(list)
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            if r["src"] == "192.168.1.1":   # what the camera sends
                # (time, bytes, packet detail); the detail feeds the engine's live flow statistics
                meta = (r["dst"], int(r["sport"]) if r["sport"] else None, int(r["dport"]) if r["dport"] else None,
                        r["proto"] or None)
                sessions[r["session"]].append((float(r["ts"]), int(r["payload_bytes"]), meta))
    return {k: sorted(v) for k, v in sessions.items()}


def event(t, n, meta=None):
    """One telemetry event. With packet detail (per-packet unit) it also carries what the gateway
    now reports: the time in milliseconds, the ports and the protocol."""
    extra = {}
    if meta is not None:
        dst, sport, dport, proto = meta
        extra = dict(ts_ms=int(t * 1000), src_port=sport, dst_port=dport, l4_protocol=proto)
    return UniversalEventTuple.from_telemetry(TelemetryEvent(
        ts=int(t), sender_device_id=DEVICE, user_id="camera-owner", resource_id="home-view",
        dst_ip="192.168.1.20", msg_type=1, payload_bytes=max(0, int(n)), policy_status="ALLOW", **extra))


UNIT = "packet"   # packet | second_mean | second_sum (set by main)


def per_second(packets):
    """One event per second: the mean payload (second_mean) or the bytes sent (second_sum), the way
    N-BaIoT's features summarise a time window instead of single packets."""
    buckets = {}
    for t, n, *_ in packets:
        buckets.setdefault(int(t), []).append(n)
    agg = (lambda v: sum(v) / len(v)) if UNIT == "second_mean" else sum
    return [(float(sec), agg(v)) for sec, v in sorted(buckets.items())]


def feed(engine, packets):
    """-> list of (t, flagged, device evidence) per event (a packet, or a one-second summary)."""
    out = []
    for t, n, *meta in (packets if UNIT == "packet" else per_second(packets)):
        d = engine.process(event(t, n, meta[0] if meta else None))
        out.append((t, d is not None and d.decision != "ALLOW", d.evidence.device if d is not None else 1.0))
    return out


def alarms(flags, gap_s=30):
    """Distinct alarm episodes: flagged packets closer than gap_s belong to one episode."""
    eps, last = 0, None
    for t, f, *_ in flags:
        if f:
            if last is None or t - last > gap_s:
                eps += 1
            last = t
    return eps


def inject(packets, kind, factor=None):
    t0 = packets[0][0]
    a, b = t0 + INJECT_AT_S, t0 + INJECT_AT_S + {"D4": 300, "D3": 600}.get(kind, 60)
    out = []
    for t, n, *meta in packets:
        inside = a <= t < b
        if not inside:
            out.append((t, n, *meta))
        elif kind == "flood":
            out.extend([(t, n, *meta)] * factor)
        elif kind == "D2":
            out.append((t, n * 10, *meta))
        elif kind == "D3":
            out.append((t, n * (1 + (t - a) / (b - a)), *meta))
    if kind == "D4":   # stream replaced by a beacon
        meta0 = packets[0][2:]   # the beacon goes to the same place as the stream it replaces
        out = [p for p in out if not (a <= p[0] < b)] + [(a + k * 2.0, 120, *meta0) for k in range(int((b - a) / 2))]
    return sorted(out), (a, b)


def judge(engine, packets, window):
    flags = feed(engine, packets)
    a, b = window
    before = [f for t, f, _ in flags if t < a]
    hit = [t for t, f, _ in flags if f and a <= t < b + 60]
    inside = [(f, v) for t, f, v in flags if a <= t < b]
    return {"detected": bool(hit), "latency_s": round(hit[0] - a, 1) if hit else None,
            "attack_events": len(inside), "flagged_in_attack": sum(f for f, _ in inside),
            "attack_evidence": [round(v, 4) for _, v in inside],
            "flagged_share_in_attack": round(sum(f for f, _ in inside) / max(1, len(inside)), 4),
            "false_alarm_episodes_before": alarms([(t, f) for t, f, _ in flags if t < a]),
            "flagged_share_before": round(sum(before) / max(1, len(before)), 5)}


def run(variant, sessions):
    kw = {"payload_only": dict(use_rate=False), "rate_only": dict(use_payload=False)}.get(variant, {})
    engine = CTEngine([DeviceEvidence(min_events=MIN_EVENTS, **ADAPT_KW, **kw)])
    order = sorted(sessions, key=lambda s: sessions[s][0][0])
    train, test = order[:2], order[2:]
    learn_flags = []
    for s in train:
        learn_flags += feed(engine, sessions[s])
    trained = copy.deepcopy(engine)
    warm = learn_flags[200:]   # after the warm-up
    res = {"variant": variant, "unit": UNIT, "learn": {s: len(sessions[s]) for s in train}, "normal": {}, "attacks": {},
           "flagged_share_while_learning": round(sum(f for _, f, _ in warm) / max(1, len(warm)), 4)}
    for s in test:
        e = copy.deepcopy(trained)
        flags = feed(e, sessions[s])
        hours = (sessions[s][-1][0] - sessions[s][0][0]) / 3600
        res["normal"][s] = {"packets": len(flags), "flagged": sum(f for _, f, _ in flags),
                            "evidence": [round(v, 4) for _, _, v in flags],
                            "flagged_share": round(sum(f for _, f, _ in flags) / len(flags), 5),
                            "false_alarm_episodes": alarms(flags),
                            "false_alarms_per_hour": round(alarms(flags) / hours, 2)}
    # The session the attacks are injected into: the first test session (3) unless INJECT_SESSION
    # names another, so a change can be tuned on session 3 and reported on session 4.
    base = sessions[os.environ.get("INJECT_SESSION") or test[0]]
    cases = [("D1_flood_x20", "flood", 20), ("D2_oversized_x10", "D2", None), ("D3_slow_drift_to_x2", "D3", None),
             ("D4_hijack_beacon", "D4", None)] + [(f"D5_flood_x{k}", "flood", k) for k in (2, 3, 5, 10)]
    for name, kind, factor in cases:
        pk, window = inject(base, kind, factor)
        res["attacks"][name] = judge(copy.deepcopy(trained), pk, window)
    return res


def main(src, dst, unit="packet"):
    global UNIT
    UNIT = unit
    t = time.time()
    sessions = load(src)
    report = {"source": src, "device": DEVICE, "unit": UNIT, "min_events": MIN_EVENTS, "inject_at_s": INJECT_AT_S,
              "adapt_after_s": _ADAPT or "default",
              "sessions": {s: {"packets": len(v), "minutes": round((v[-1][0] - v[0][0]) / 60, 1)} for s, v in sessions.items()},
              "runs": [run(v, sessions) for v in ("both_features", "payload_only", "rate_only")]}
    report["seconds"] = round(time.time() - t)
    Path(dst).write_text(json.dumps(report, indent=2))
    for r in report["runs"]:
        print(f"\n== {UNIT} / {r['variant']}   flagged while learning (after warm-up): {r['flagged_share_while_learning']:.1%}")
        for s, v in r["normal"].items():
            print(f"   normal {s}: flagged {v['flagged_share']:.3%} of packets, {v['false_alarms_per_hour']} false alarms/h")
        for k, v in r["attacks"].items():
            print(f"   {k:22} detected={v['detected']!s:5} latency={v['latency_s']} s  flagged in attack={v['flagged_share_in_attack']:.1%}")


if __name__ == "__main__":
    main(*sys.argv[1:4])
