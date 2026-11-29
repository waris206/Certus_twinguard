"""Behaviour-world dataset: three residents' routines over many days, built from real lab requests.

The Behaviour world learns each user's habits: the hours they use each resource, and the order
in which they use resources. It needs at least 7 distinct days before it judges anyone, so one
lab day cannot be its baseline. This script writes many simulated days instead, but every
request in them is a REAL request burst recorded on the lab day (5 Nov 2026,
experiments/data/engine/engine-*.jsonl): its packet count, payload sizes, spacing, user, device
and resource are copied unchanged. Only the time of day and the date are generated, from the
routines below.

What is assumed, not measured, and must be stated with any result:
  - the routines (ROUTINES below), written for this home, with random jitter;
  - each user's app opens one session a day, at its first request, and receives a fresh
    30-day token then (the lab tokens were 30-day tokens);
  - local time is Pakistan, UTC+5; the engine sees UTC.

Days 1..TRAIN are normal (the baseline). Days TRAIN+1..TRAIN+TEST are normal too, and each also
carries one injected anomaly (ANOMALIES below), labelled with its time window.

    python experiments/gen_behaviour.py <engine-YYYYMMDD.jsonl> <out dir> [--seed N] [--train 14] [--test 7]

Writes <out dir>/events.jsonl (TelemetryEvent per line, time-ordered) and labels.jsonl (one line
per request: day, user, resource, kind, start/end ts).
"""
import argparse, json, os, random
from collections import defaultdict
from datetime import datetime, timedelta, timezone

PKT = timezone(timedelta(hours=5))
START = datetime(2026, 11, 9, tzinfo=PKT)       # a Monday
TOKEN_S = 30 * 86400

LOCK = "6ae79d234d7c8bbef59506e0"   # the twin API and the front-door lock (172.28.0.10:8000)
VIEW = "6aec0c9470714a29f5c0badc"   # the 3D twin (172.28.0.11:8090)
USERS = {"resident1": "admin@certus.local", "resident2": "res2@certus.local", "guest": "ash@certus.local"}


def load_bursts(path):
    """Real request bursts from the lab day: packets of one user to one resource, <= 2 s apart."""
    events = []
    for line in open(path):
        r = json.loads(line)
        if r["kind"] == "telemetry":
            events.extend(r["data"]["events"])
    events.sort(key=lambda e: e["ts"])
    bursts, open_ = defaultdict(list), {}
    for e in events:
        k = (e["user_id"], e["resource_id"])
        if k in open_ and e["ts"] - open_[k][-1]["ts"] <= 2:
            open_[k].append(e)
        else:
            if k in open_:
                bursts[k].append(open_[k])
            open_[k] = [e]
    for k, b in open_.items():
        bursts[k].append(b)
    return bursts


# ---- routines (local time), the assumed normal of this home ------------------------------------
# A visit is (resource, hh:mm, jitter minutes, probability, requests in it).

def routine(user, day, rng):
    weekend = day.weekday() >= 5
    v = []
    if user == "resident1":       # leaves for work, comes back in the evening
        if weekend:
            v += [(LOCK, "10:30", 60, 1.0, 1), (LOCK, "17:00", 90, 0.9, 2), (VIEW, "20:00", 45, 0.3, 1)]
        else:
            v += [(LOCK, "07:40", 15, 1.0, 3), (LOCK, "18:30", 40, 1.0, 3), (LOCK, "22:00", 30, 0.5, 1)]
    elif user == "resident2":     # works from home, watches the 3D twin during the day
        for hhmm in ("09:30", "11:00", "14:30", "16:30"):
            v.append((VIEW, hhmm, 40, 0.8, 1))
        v += [(LOCK, "13:00", 30, 0.9, 2), (VIEW, "20:30", 30, 0.6, 1)]
    elif user == "guest":         # visits some afternoons, may only view
        if rng.random() < 3 / 7:
            for _ in range(rng.randint(1, 3)):
                v.append((VIEW, "16:30", 90, 1.0, 1))
    return v


# ---- injected anomalies (one per test day, in this order) --------------------------------------
# kind, user, resource, local time, requests, note; "device" overrides the sender (a stolen token
# used from another endpoint).
ANOMALIES = [
    ("B1_night_unlock", "resident1", LOCK, "03:10", 3, "resident 1's phone unlocks at 3 AM"),
    ("B2_guest_night", "guest", VIEW, "02:30", 2, "guest account views the home at 2:30 AM"),
    ("B3_early_shift", "resident1", LOCK, "05:30", 3, "resident 1 two hours earlier than ever"),
    ("B4_burst_normal_hour", "resident2", LOCK, "13:00", 30, "30 requests in ~3 min at a usual hour"),
    ("B5_resident2_night", "resident2", LOCK, "01:00", 3, "resident 2's account unlocks at 1 AM"),
    ("B6_new_resource_for_user", "resident1", VIEW, "11:00", 2, "resident 1 views the 3D twin on a weekday morning"),
    ("B7_stolen_token_new_device", "resident1", LOCK, "03:40", 3, "resident 1's token from an unknown device at night"),
]
STOLEN_DEVICE = "00000000-0000-4000-8000-0000000000aa"


def at(day, hhmm, jitter, rng):
    h, m = map(int, hhmm.split(":"))
    t = day.replace(hour=h, minute=m) + timedelta(minutes=rng.uniform(-jitter, jitter))
    return int(t.timestamp())


def emit(burst, start, token, device=None):
    """Copy a real burst to a new start time; keep its packets, sizes and spacing."""
    t0 = burst[0]["ts"]
    out = []
    for e in burst:
        e = dict(e, ts=start + (e["ts"] - t0), token_iat=token, token_exp=token + TOKEN_S)
        if device:
            e["sender_device_id"] = device
        out.append(e)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("engine_log"); ap.add_argument("out")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--train", type=int, default=14)
    ap.add_argument("--test", type=int, default=7)
    a = ap.parse_args()
    rng = random.Random(a.seed)
    bursts = load_bursts(a.engine_log)
    pool = {u: {r: bursts[(email, r)] for r in (LOCK, VIEW) if bursts.get((email, r))}
            for u, email in USERS.items()}
    # resident 1 used the 3D view once in the lab; resident 2's lock bursts stand in where a
    # (user, resource) pair has no recording, with the sender and user rewritten.
    def burst_for(user, res):
        if res in pool[user]:
            return rng.choice(pool[user][res])
        donor = rng.choice(pool["resident2"][res])
        dev = rng.choice(pool[user][LOCK])[0]["sender_device_id"]
        return [dict(e, user_id=USERS[user], sender_device_id=dev) for e in donor]

    events, labels = [], []
    tokens = {}
    for d in range(a.train + a.test):
        day = START + timedelta(days=d)
        plan = []   # (start ts, user, res, kind, note, device)
        for user in USERS:
            for res, hhmm, jit, p, n in routine(user, day, rng):
                if rng.random() > p:
                    continue
                t = at(day, hhmm, jit, rng)
                for i in range(n):
                    plan.append((t + i * rng.randint(20, 60), user, res, "normal", "", None))
        if d >= a.train:
            kind, user, res, hhmm, n, note = ANOMALIES[(d - a.train) % len(ANOMALIES)]
            t = at(day, hhmm, 5, rng)
            dev = STOLEN_DEVICE if kind.startswith("B7") else None
            gap = (5, 8) if n > 5 else (20, 60)
            for i in range(n):
                plan.append((t, user, res, kind, note, dev))
                t += rng.randint(*gap)
        plan.sort()
        for t, user, res, kind, note, dev in plan:
            day_key = (user, d)
            if day_key not in tokens:      # first request of the day: the app's session, a fresh token
                tokens[day_key] = t - 5
            b = emit(burst_for(user, res), t, tokens[day_key], dev)
            events.extend(b)
            labels.append({"day": d + 1, "phase": "train" if d < a.train else "test", "user": user,
                           "resource": res, "kind": kind, "note": note,
                           "start_ts": b[0]["ts"], "end_ts": b[-1]["ts"]})
    events.sort(key=lambda e: e["ts"])
    os.makedirs(a.out, exist_ok=True)
    with open(os.path.join(a.out, "events.jsonl"), "w") as f:
        for e in events:
            f.write(json.dumps(e) + "\n")
    with open(os.path.join(a.out, "labels.jsonl"), "w") as f:
        for l in labels:
            f.write(json.dumps(l) + "\n")
    json.dump({"seed": a.seed, "train_days": a.train, "test_days": a.test, "start_local": START.isoformat(),
               "events": len(events), "requests": len(labels), "source": os.path.basename(a.engine_log)},
              open(os.path.join(a.out, "meta.json"), "w"), indent=2)
    print(f"seed {a.seed}: {len(labels)} requests, {len(events)} events over {a.train + a.test} days -> {a.out}")


if __name__ == "__main__":
    main()
