"""Per-event cost of the trust engine, measured on recorded inputs.

Replays (1) the lab day's recorded engine inputs (twin state snapshots and gateway telemetry, all
four worlds) and (2) one simulated Behaviour dataset (experiments/gen_behaviour.py; Identity,
Behaviour and Device worlds), timing every call into the engine with a monotonic clock. Reports the
count, mean, median, 95th and 99th percentiles and maximum per call, in microseconds, separately
for telemetry events (a full decision) and for state snapshots (the Environment world folding in
one reading). Python's peak memory for the engine's state is reported from tracemalloc.

    python experiments/bench_engine.py <engine-YYYYMMDD.jsonl> <behaviour dataset dir> <report.json> --lock <id>
(run with the engine importable: PYTHONPATH=continuous-trust-engine, or in the engine's image)
"""
import argparse, json, os, platform, statistics, sys, time, tracemalloc

sys.path.insert(0, "/app")
from cte.contracts import DeviceStateSnapshot, TelemetryEvent
from cte.engine import CTEngine
from cte.evidence.behavior import BehaviorEvidence
from cte.evidence.device import DeviceEvidence
from cte.evidence.environment import EnvironmentEvidence
from cte.evidence.identity import IdentityEvidence
from cte.event_tuple import UniversalEventTuple


def stats(ns):
    us = sorted(x / 1000 for x in ns)
    pick = lambda q: us[min(len(us) - 1, int(q * (len(us) - 1)))]
    out = {"n": len(us), "mean_us": round(statistics.fmean(us), 1), "p50_us": round(pick(0.50), 1),
           "p95_us": round(pick(0.95), 1), "p99_us": round(pick(0.99), 1), "max_us": round(us[-1], 1)}
    if os.environ.get("BENCH_SAMPLES"):   # every timed call, for a distribution plot
        out["samples_us"] = [round(x, 1) for x in us]
    return out


def lab(path, lock):
    snap = {"s": None}
    env = EnvironmentEvidence(lambda: snap["s"], unlock_resources={lock})
    engine = CTEngine([IdentityEvidence(), BehaviorEvidence(min_days=7), DeviceEvidence(min_events=60), env])
    tel, st = [], []
    for line in open(path):
        r = json.loads(line)
        if r["kind"] == "state":
            s = DeviceStateSnapshot(**r["data"])
            t0 = time.perf_counter_ns(); snap["s"] = s; env.observe_state(s); st.append(time.perf_counter_ns() - t0)
        elif r["kind"] == "telemetry":
            for e in r["data"]["events"]:
                tup = UniversalEventTuple.from_telemetry(TelemetryEvent(**e))
                t0 = time.perf_counter_ns(); engine.process(tup); tel.append(time.perf_counter_ns() - t0)
    return {"telemetry_event": stats(tel), "state_snapshot": stats(st)}


def behaviour(ds):
    engine = CTEngine([IdentityEvidence(), BehaviorEvidence(min_days=7), DeviceEvidence(min_events=60)])
    tel = []
    for line in open(os.path.join(ds, "events.jsonl")):
        tup = UniversalEventTuple.from_telemetry(TelemetryEvent(**json.loads(line)))
        t0 = time.perf_counter_ns(); engine.process(tup); tel.append(time.perf_counter_ns() - t0)
    return {"telemetry_event": stats(tel)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("engine_log"); ap.add_argument("behaviour_ds"); ap.add_argument("report")
    ap.add_argument("--lock", required=True)
    a = ap.parse_args()
    # Timing first, with no tracer: tracemalloc itself slows every allocation, so the memory
    # figures come from a second, separate pass whose timings are discarded.
    out = {"python": platform.python_version(), "machine": platform.machine(),
           "lab_day_all_four_worlds": lab(a.engine_log, a.lock),
           "behaviour_three_worlds": behaviour(a.behaviour_ds)}
    tracemalloc.start()
    lab(a.engine_log, a.lock)
    out["lab_peak_traced_mib"] = round(tracemalloc.get_traced_memory()[1] / 2**20, 2)
    tracemalloc.reset_peak()
    behaviour(a.behaviour_ds)
    out["behaviour_peak_traced_mib"] = round(tracemalloc.get_traced_memory()[1] / 2**20, 2)
    tracemalloc.stop()
    json.dump(out, open(a.report, "w"), indent=2)
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
